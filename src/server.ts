import { createServer } from 'node:http';
import { Server } from 'socket.io';
import * as ioParser from 'socket.io-parser';
import { isAllowedOrigin } from './config.js';
import { GameError } from './game.js';
import { adminLiveOf } from './adminLive.js';
import { createApi } from './http/app.js';
import { stopChessBots } from './games/chess/pool.js';
import { ApiError } from './http/errors.js';
import { Presence } from './presence.js';
import { DEFAULT_ROOM_LIMITS, RoomManager, type RoomLimits } from './rooms.js';
import { friendSpinNotice } from './services/invites.js';
import type { Store } from './services/store.js';
import type { PlayerLook } from './models.js';
import { ADMIN_QUERIES_EVENT, SETTINGS_EVENT, type AppSettings } from './types.js';
import { Switches } from './switches.js';
import { giftLeftOf } from './services/users.js';
import { MAX_CONNECTIONS_PER_IP, registerHandlers, type OnlineAlertTimes } from './socket.js';
import type { SeatGrace } from './seatGuard.js';
import { freshRoom, startLivePersist, type PersistTimes } from './persist/index.js';
import { CupRunner } from './cups/runner.js';
import type { CupTimes } from './cups/model.js';

/** how often the server checks whether a booked ranked season is due */
const SEASON_CHECK_MS = 60_000;
/** how often Home's most-played order is worked out again */
const POPULAR_REFRESH_MS = 15 * 60_000;
/** how often prices paid for games that never got saved are looked for */
const FEE_ORPHAN_MS = 30 * 60_000;
/** how often old replays are cleared */
const REPLAY_SWEEP_MS = 6 * 60 * 60_000;
/** how often the server checks whether this month's old-games clean-up is due */
const GAME_SWEEP_MS = 6 * 60 * 60_000;
/** how often one line of memory, room and socket counts is logged */
const HEALTH_LOG_MS = 5 * 60_000;

export interface ServerDeps {
  /** MongoDB-backed accounts, coins, friends and game history; omit for guest-only */
  store?: Store | null;
  adminApiKey?: string;
  authAttempts?: number;
  /** logged-out password-change asks per IP per hour (default 5) */
  passwordAsks?: number;
  /** every /api route together, per IP per minute (default API_PER_MINUTE; follows authAttempts when that is higher) */
  apiPerMinute?: number;
  /** new accounts per IP per hour (default SIGNUPS_PER_HOUR; follows authAttempts when that is higher) */
  signUps?: number;
  /** abuse limits per network; defaults suit production */
  limits?: Partial<RoomLimits & { connectionsPerIp: number }>;
  /** bots' thinking pace: 1 = human-like (tests use a small number) */
  botSpeed?: number;
  /** when friends hear that someone came online; defaults suit production */
  onlineAlerts?: Partial<OnlineAlertTimes>;
  /** how long an offline seat is held mid-game; defaults suit production */
  seatGrace?: SeatGrace;
  /** how long a remove vote stays open; defaults to REMOVE_VOTE.ms */
  voteMs?: number;
  /** save live rooms to the database so they survive a restart (needs a store; tests may shorten the timings) */
  persistRooms?: boolean | Partial<PersistTimes>;
  /** cups' timings (auto start, next game, grace after a lost room, checks, lobby and idle ends, a minute of the time to join); tests shorten them */
  cupTimes?: Partial<CupTimes>;
}

/** the standard decoder, allowing a single binary attachment per message */
class OneAttachmentDecoder extends ioParser.Decoder {
  constructor() {
    super({ maxAttachments: 1 });
  }
}

export function createBluffServer(deps: ServerDeps = {}) {
  const store = deps.store ?? null;
  const presence = new Presence();
  // remote switches: the store's (loaded at boot), or everything on for a guest-only server
  const switches = store?.settings.switches ?? new Switches();
  // set once Socket.IO exists; the API is created first because the http server needs it
  let notifyFriends = (_userId: string) => {};
  let settingsChanged = (_settings: AppSettings) => {};
  let lookChanged = (_userId: string, _look: PlayerLook) => {};
  let coinsChanged = (_userId: string, _coins: number) => {};
  let signOut = (_userId: string, _token?: string) => {};
  // cups need accounts; built once the socket layer can open match rooms
  let cups: CupRunner | null = null;
  const app = createApi(store, {
    adminApiKey: deps.adminApiKey ?? '',
    authAttempts: deps.authAttempts,
    passwordAsks: deps.passwordAsks,
    apiPerMinute: deps.apiPerMinute,
    signUps: deps.signUps,
    presence,
    notifyFriends: (userId) => notifyFriends(userId),
    roomOfUser: (userId) => {
      const room = rooms.roomOfUser(userId);
      return room ? { code: room.code, phase: room.phase } : null;
    },
    stakes: { inStakedGame: (userId) => rooms.inStakedGame(userId), liveGameOf: (code) => rooms.liveGameOf(code), coinsChanged: (userId, coins) => coinsChanged(userId, coins) },
    onSettingsChanged: (settings) => settingsChanged(settings),
    switches,
    // every open app gets the new switches at once
    onSwitchesChanged: () => {
      tellPrices(true);
      // voice switched off for the whole app: every room drops live voice now
      if (switches.chat().voice === false) handlers.voiceOff();
      // voice in cups switched off: cup match rooms drop live voice now
      else if (switches.chat().cupVoice === false) handlers.voiceOff(true);
    },
    onLookChanged: (userId, look) => lookChanged(userId, look),
    onSignOut: (userId, token) => signOut(userId, token),
    adminLive: () =>
      adminLiveOf({ io, rooms, presence, maxSocketsPerIp: () => handlers.maxSocketsPerIp(), roomsRestored: () => persist?.restoredCount ?? 0 }),
    adminRooms: () => handlers.adminRooms,
    cups: () => cups,
    // private messages reach every open app of both people
    // with `only`: that account's apps alone (a player's copy says 'support' where an admin's id would be)
    onDirectMessage: (msg, only) => {
      for (const id of only ? presence.socketsOf(only) : [...presence.socketsOf(msg.to), ...presence.socketsOf(msg.from)]) io.to(id).emit('dm', msg);
    },
    onDmRead: (event, only) => {
      for (const id of only ? presence.socketsOf(only) : [...presence.socketsOf(event.reader), ...presence.socketsOf(event.other)]) io.to(id).emit('dm:read', event);
    },
    onDmDeleted: (event, only) => {
      for (const id of only ? presence.socketsOf(only) : [...presence.socketsOf(event.from), ...presence.socketsOf(event.to)]) io.to(id).emit('dm:deleted', event);
    },
    onDmCleared: (event) => {
      for (const id of [...presence.socketsOf(event.by), ...presence.socketsOf(event.other)]) io.to(id).emit('dm:cleared', event);
    },
  });
  const httpServer = createServer(app);
  // live game connections are counted apart from the API (admin Usage)
  httpServer.on('upgrade', (_req, socket) => store?.usage.meter.live(socket));

  const io = new Server(httpServer, {
    cors: { origin: (origin, cb) => cb(null, isAllowedOrigin(origin)) },
    // CORS does not cover WebSocket upgrades, so check the origin here too
    allowRequest: (req, cb) => cb(null, isAllowedOrigin(req.headers.origin)),
    // room for one live voice connection message (RTC_MAX_SDP) with plenty to spare; everything else is far smaller
    maxHttpBufferSize: 128 * 1024,
    // at most one binary part per message, so a client can't make the server hold several half-sent ones
    parser: { ...ioParser, Decoder: OneAttachmentDecoder },
  });

  notifyFriends = (userId) => {
    for (const id of presence.socketsOf(userId)) io.to(id).emit('friends:changed');
  };
  // every open app hears about it, so home screens show or hide guest play right away
  settingsChanged = (settings) => {
    io.emit('settings:changed', {
      guestsAllowed: settings.guestsAllowed,
      pushInvites: !!store?.push.ready && settings.pushInvites,
      rankedSeason: settings.rankedSeason,
      nextSeasonAt: settings.nextSeasonAt ?? null,
    });
    // the season strip on Home and in lobbies follows bookings and starts
    io.emit(SETTINGS_EVENT, switches.publicView());
  };
  // a booked ranked season starts by itself once its time comes; every open app then reads its account again
  const startDueSeason = async () => {
    if (!store) return;
    try {
      if ((await store.ranked.startDueSeason()) !== null) settingsChanged(await store.settings.view());
    } catch (err) {
      console.error('[ranked] could not start the booked season:', (err as Error).message);
    }
  };
  void startDueSeason();
  const seasonTimer = setInterval(() => void startDueSeason(), SEASON_CHECK_MS);
  seasonTimer.unref();
  /** the coin prices every open app and room knows */
  let prices = switches.prices();
  /** the most played games were counted once: until then a new price is only this server starting up, not a change */
  let counted = false;
  /** new prices reach every open app, then the rooms whose game's price changed; always: the switches go out even when no price changed */
  const tellPrices = (always = false) => {
    const before = prices;
    prices = switches.prices();
    const changed = JSON.stringify(prices) !== JSON.stringify(before);
    if (changed || always) io.emit(SETTINGS_EVENT, switches.publicView());
    if (changed) handlers.pricesChanged(before, counted);
  };
  // Home orders games by everyone's plays: worked out at start and every 15 minutes (apps read it with the settings)
  const refreshPopular = async () => {
    if (!store) return;
    try {
      switches.popular = await store.gameStats.popular();
      // the most played games cost the most
      tellPrices();
      counted = true;
    } catch (err) {
      console.error('[popular] could not count plays:', (err as Error).message);
    }
  };
  void refreshPopular();
  const popularTimer = setInterval(() => void refreshPopular(), POPULAR_REFRESH_MS);
  popularTimer.unref();
  // replays older than REPLAY_KEEP_DAYS are dropped at start and every 6 hours, so saved games don't grow the database forever
  const clearReplays = () => void store?.games.clearOldReplays().catch((err: Error) => console.error('[games] could not clear old replays:', err.message));
  clearReplays();
  const replayTimer = setInterval(clearReplays, REPLAY_SWEEP_MS);
  replayTimer.unref();
  // games older than 30 days (chess too) are deleted once a month, on the first check from the 1st (IST)
  const clearGames = () =>
    void store?.games
      .clearOldGamesMonthly()
      .then((n) => n !== null && console.log(`[games] monthly clean-up deleted ${n} old games`))
      .catch((err: Error) => console.error('[games] could not delete old games:', err.message));
  const gamesTimer = setInterval(clearGames, GAME_SWEEP_MS);
  gamesTimer.unref();
  // the free plan sleeps, so a day may never pass: also once a minute after start
  const gamesFirst = setTimeout(clearGames, 60_000);
  gamesFirst.unref();
  // one short line every 5 minutes, to see memory against the 512 MB plan
  const mb = (n: number) => Math.round(n / 1048576);
  const healthTimer = setInterval(() => {
    const m = process.memoryUsage();
    console.log(`[health] rss ${mb(m.rss)} MB, heap ${mb(m.heapUsed)}/${mb(m.heapTotal)} MB, ext ${mb(m.external)} MB, rooms ${rooms.size}, sockets ${io.engine.clientsCount}`);
  }, HEALTH_LOG_MS);
  healthTimer.unref();

  const rooms = new RoomManager({ ...DEFAULT_ROOM_LIMITS, ...deps.limits });
  // coins, rank, missions and pass change at a table without a request: those accounts' shared login check is dropped once the write is over
  const fresh = <T>(work: Promise<T>, userIds: Iterable<string | null | undefined>): Promise<T> => work.finally(() => store?.users.forgetUsers(userIds));
  const handlers = registerHandlers(
    io,
    rooms,
    store
      ? {
          switches,
          gameStats: store.gameStats,
          resolveUser: async (token) => {
            const user = await store.users.userForToken(token);
            return user ? { id: user._id.toHexString(), username: user.username, displayName: user.displayName } : null;
          },
          // read at the time of asking, so a role taken away counts at once
          isAdmin: async (token) => (await store.users.userForToken(token))?.role === 'admin',
          getAccounts: (userIds) => store.users.getAccounts(userIds),
          // staked games: the stake leaves each account at the start (escrow)
          holdStakes: (hold) => fresh(store.escrow.hold(hold, (code) => rooms.liveGameOf(code)), hold.userIds),
          releaseStakes: (hold) => fresh(store.escrow.release(hold), hold.userIds),
          // games and messages that cost coins: the price leaves the account right away
          takeFees: (fee) => fresh(store.gameFees.take(fee), fee.userIds),
          returnFees: (fee) => fresh(store.gameFees.giveBack(fee), fee.userIds),
          payTalk: (userId, coins, why) => fresh(store.users.payTalk(userId, coins, why), [userId]),
          returnTalk: (userId, coins, why) => fresh(store.users.returnTalk(userId, coins, why), [userId]),
          // the socket layer runs this in the background; a DB hiccup must never break the game
          onGameEnd: (record) => fresh(store.games.save(record), record.players.map((p) => p.userId)),
          chessBadges: (userIds, perf) => store.chess.badges(userIds, perf),
          onChessEnd: (finish) => fresh(store.chess.settle(finish), Object.values(finish.players).map((p) => p.userId)),
          areFriends: (a, b) => store.friends.areFriends(a, b),
          markSeen: (userId) => store.users.markSeen(userId),
          friendIdsOf: (userId) => store.friends.friendIdsOf(userId),
          guestsAllowed: () => store.settings.guestsAllowed,
          pushInvitesOn: () => store.push.ready && store.settings.pushInvites,
          pushInvite: (toUserId, invite) => (store.push.ready && store.settings.pushInvites ? store.push.sendInvite(toUserId, invite) : Promise.resolve(0)),
          cups: {
            runner: () => cups,
            onRoom: (room) => cups?.onRoom(room),
            onGame: (room, record, how) => cups?.onGame(room, record, how),
          },
          giftCoins: async (fromId, toId, amount) => {
            try {
              const { from, to } = await fresh(store.users.giftCoins(fromId, toId, amount), [fromId, toId]);
              return { fromCoins: from.coins, giftLeft: giftLeftOf(from), toCoins: to.coins };
            } catch (err) {
              throw err instanceof ApiError ? new GameError(err.message) : err;
            }
          },
        }
      : { switches },
    presence,
    deps.limits?.connectionsPerIp ?? MAX_CONNECTIONS_PER_IP,
    deps.botSpeed,
    deps.onlineAlerts,
    deps.seatGrace,
    deps.voteMs,
  );

  lookChanged = handlers.lookChanged;
  coinsChanged = handlers.coinsChanged;
  if (store) {
    // a friend I brought has played enough: my open apps hear it, or my phone when none is open
    store.invites.onSpin = (userId, event) => {
      const open = presence.socketsOf(userId);
      for (const id of open) io.to(id).emit('friend:spin', event);
      if (open.length > 0 || !store.push.ready || !store.settings.pushInvites) return;
      void store.push.sendNotice(userId, friendSpinNotice(event), 86_400).catch((err: Error) => console.error('[invites] push:', err.message));
    };
    // a player wrote to the admins or an admin answered: every admin with the app open reads Queries again (roles read now, never kept)
    store.messages.onQueries = () =>
      void store.queries
        .adminsAmong(presence.ids())
        .then((admins) => admins.forEach((a) => presence.socketsOf(a).forEach((id) => io.to(id).emit(ADMIN_QUERIES_EVENT))))
        .catch((err: Error) => console.error('[queries] could not tell the admins:', err.message));
    const runner = new CupRunner({
      io,
      rooms,
      presence,
      switches,
      store: store.cups,
      ops: handlers.cupRooms,
      // gated like friend invites: push set up and switched on by an admin
      pushOn: () => store.push.ready && store.settings.pushInvites,
      push: (userId, notice, ttlSec) => (store.push.ready && store.settings.pushInvites ? store.push.sendNotice(userId, notice, ttlSec) : Promise.resolve(0)),
      areFriends: (a, b) => store.friends.areFriends(a, b),
      friendIdsOf: (userId) => store.friends.friendIdsOf(userId),
      freshRoom,
      times: deps.cupTimes,
    });
    cups = runner;
    // unfinished cups come back into memory with their timers
    void runner.boot().catch((err: Error) => console.error('[cups] could not load cups:', err.message));
  }
  // stakes held for games that are long gone (a crash before the save) go back at boot
  void store?.escrow
    .refundOrphans((code) => rooms.liveGameOf(code))
    .then((n) => n > 0 && console.log(`[escrow] gave back ${n} held stakes of games that never settled`))
    .catch((err: Error) => console.error('[escrow] could not give back old held stakes:', err.message));
  // the same for prices paid for games that never got saved, and again every 30 minutes
  const refundFees = () =>
    void store?.gameFees
      .refundOrphans((code) => rooms.liveGameOf(code))
      .then((n) => n > 0 && console.log(`[fees] gave back the price of ${n} games that never settled`))
      .catch((err: Error) => console.error('[fees] could not give back old game prices:', err.message));
  refundFees();
  const feeTimer = setInterval(refundFees, FEE_ORPHAN_MS);
  feeTimer.unref();
  // rooms are saved as they change and come back after a restart
  const persist = store && deps.persistRooms ? startLivePersist(rooms, store.liveRooms, typeof deps.persistRooms === 'object' ? deps.persistRooms : {}) : null;
  signOut = handlers.signOut;

  return {
    httpServer,
    io,
    rooms,
    app,
    /** live-room saving; null without a store or persistRooms */
    persist,
    /** tells every open app a restart is coming */
    restarting: handlers.restarting,
    /** shutdown: rooms take no more moves and their timers stop, so the last save is the final state */
    freeze: () => {
      handlers.freeze();
      cups?.freeze();
    },
    /** game saves, chess settlements and cup writes still running */
    pending: () => [...handlers.pending(), ...(cups?.pending() ?? [])],
    /** the cups runner (null without accounts) */
    cups: () => cups,
    /** works out the most played games and their prices now (tests; it runs by itself every 15 minutes) */
    refreshPopular,
    close: () => {
      clearInterval(seasonTimer);
      clearInterval(popularTimer);
      clearInterval(feeTimer);
      clearInterval(replayTimer);
      clearInterval(gamesTimer);
      clearTimeout(gamesFirst);
      clearInterval(healthTimer);
      handlers.stop();
      cups?.close();
      persist?.stop();
      void stopChessBots();
      io.close();
    },
  };
}
