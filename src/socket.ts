import { randomBytes } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { BotDriver } from './bots/driver.js';
import { Crazy7Auto } from './crazy7/auto.js';
import { TurnClock } from './turnClock.js';
import { freezeRoom, onRoomCrash, safe } from './safe.js';
import { clientIpOf } from './clientIp.js';
import { SeatGuard, type SeatGrace } from './seatGuard.js';
import { Crazy7Bots } from './crazy7/driver.js';
import { RangAuto } from './rang/auto.js';
import { RangBots } from './rang/driver.js';
import { RangClock } from './rang/clock.js';
import { PluggedDriver } from './games/driver.js';
import type { GameExtraSale, PluggedGame } from './games/module.js';
import { moduleOf } from './games/registry.js';
import { applySettlement, chessFinishOf, chessOf, loadChessBadges } from './games/chess/settle.js';
import { warmDictionary } from './games/wordhunt/dictionary.js';
import { rankPlural } from './cards.js';
import { GameError } from './game.js';
import type { AccountInfo, GameEvent, GameRecord, Member, MemberAccount, PlayerLook, SocketHooks, SocketUser, StakeHold, WatchRequest } from './models.js';
import { RTC_ICE_SERVERS } from './config.js';
import { Presence } from './presence.js';
import { freshRoom, roomChanged } from './persist/index.js';
import { CodeGuard, PinGuard } from './pinGuard.js';
import { adminRoomOps, type AdminRoomOps } from './adminRooms.js';
import type { CupRoomOps } from './cups/model.js';
import { registerCupHandlers } from './cups/socket.js';
import { CupVoice, cupVoiceRoom } from './cups/voice.js';
import { CUP_TEXT } from './cups/text.js';
import { gameName, SWITCH_TEXT, Switches } from './switches.js';
import { STAKED_GAME_TEXT } from './services/escrow.js';
import { banKeys, parseJoinPin, parsePin } from './removeVote.js';
import { botStakeText, type Room, type RoomManager } from './rooms.js';
import {
  BLOCKED_NAME_TEXT,
  BOT_LEVEL_NAMES,
  botStakeCap,
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  type Announcement,
  type FriendOnlineEvent,
  type GiftEvent,
  type GiftReceived,
  type InviteEvent,
  type LiveVoiceJoin,
  type RtcSignal,
  type ServerInfo,
  stakeLevelOf,
  GAME_CATALOG,
  chatSetOf,
  ludoLookOk,
  isPlugged,
  type GameConfig,
  type GameKind,
  FORFEIT_TEXT,
  GAME_ERROR_TEXT,
  SERVER_RESTART_TEXT,
  STRICT_STOP_TEXT,
  type ForfeitReason,
  SETTINGS_EVENT,
  type ServerRestarting,
  REMOVE_VOTE,
  VOTE_TEXT,
  type VoteOutcome,
  WATCH_TALK_TEXT,
  type RoomKickedEvent,
  type SeatPeekEvent,
  BIG_GAP_MS,
  COIN_TEXT,
  EXTRA_NOTES,
  extraOpen,
  extraPrice,
  gameInfo,
  paidChoices,
  SOUND_GAP_MS,
  startGive,
  IDLE_ROOM_TEXT,
  startPrice,
  THROW_BACK_COUNT,
  THROWS,
  type BigEvent,
  type CoinPrices,
  type ExtraKind,
  type ExtraOffer,
  type SoundEvent,
  type ThrowEvent,
  type CoinsBackEvent,
  COHOST_TEXT,
  ADMIN_WATCH_TEXT,
  SEAT_SLOW_TEXT,
} from './types.js';
import {
  asPayload,
  parseBet,
  parseBig,
  parseCardId,
  parseCardIds,
  parseCardIndex,
  parseChat,
  parseRoomText,
  parseCode,
  parseConfig,
  parseFlag,
  parseGameExtra,
  parseGames,
  parsePluggedMove,
  parseGift,
  parseMemberId,
  parseRev,
  parseName,
  parsePlayId,
  parseRank,
  parseSuit,
  parseRangCardId,
  parseRangCardIds,
  parseRangColor,
  parseTargetId,
  parseShield,
  parseRtcSignal,
  parseGameLooks,
  parseSaza,
  parseSide,
  parseSlot,
  parseSound,
  parseThrow,
  parseThrowIndex,
  parseToken,
  parseUserId,
  type Payload,
} from './validate.js';

const RATE_WINDOW_MS = 10_000;
/** an emoji at everyone and three thrown back: each takes off this much after the one before */
const THROW_ALL_STEP_MS = 120;
const THROW_BACK_STEP_MS = 250;
/** an extra's price that couldn't be given back is tried again after these waits */
const GIVE_BACK_AGAIN_MS = [1_000, 5_000, 15_000];
/** the same people starting again within this long is a rematch (analytics) */
const REMATCH_WINDOW_MS = 10 * 60_000;
/** the most a guest connection may send at once: every guest event is far smaller */
const GUEST_MAX_PACKET = 16 * 1024;
const RATE_MAX_EVENTS = 40;
/** this many times past the limit is a script, not a person: the connection is cut */
const FLOOD_CUT = 4;
/** connections cut for flooding before their network waits, and for how long */
const FLOOD_STRIKES = { max: 3, windowMs: 10 * 60_000, blockMs: 5 * 60_000 };
/** answers waiting for a phone that isn't reading them: past this the connection is cut (the app comes back by itself) */
const MAX_QUEUED_BYTES = 1_000_000;
const QUEUE_CHECK_MS = 5_000;
/** the chat list for someone who came in: the newest lines, up to this much text */
const CHAT_LIST_CHARS = 64 * 1024;
/** a full server closes a lobby nobody has touched for this long, so a new room can open */
const IDLE_LOBBY_MS = 10 * 60_000;
/** what a hidden admin is told when the room they watch closes because everyone left */
const EMPTY_ROOM_TEXT = 'This room closed: everyone left';
const SWEEP_EVERY_MS = 30_000;
/** open connections allowed per network (IP) by default; friends on one Wi-Fi share an address */
export const MAX_CONNECTIONS_PER_IP = 50;
/** the same friend can be invited again after this long */
const INVITE_GAP_MS = 30_000;
/** friend invites and join asks one account may send, counted before the database is read */
const FRIEND_ASKS = { max: 60, ms: 10 * 60_000 } as const;
export const FRIEND_ASKS_TEXT = "You're asking friends too often. Try again in a few minutes";

/** when friends hear "came online" */
export interface OnlineAlertTimes {
  /** only after being away at least this long, so a quick reconnect says nothing */
  awayMs: number;
  /** a restart brings everyone back at once: no alerts this soon after the server starts */
  quietMs: number;
}

const ONLINE_ALERTS: OnlineAlertTimes = { awayMs: 15_000, quietMs: 2 * 60_000 };
/** forget when someone went offline after this long (they count as long gone anyway) */
const OFFLINE_MEMORY_MS = 24 * 60 * 60_000;

/** the caller's network address, the same way the HTTP rate limits read it */
export function clientIp(socket: Socket): string {
  return clientIpOf(socket.handshake.headers, socket.handshake.address);
}

type Reply = (res: object) => void;
type Seat = { room: Room; member: Member };

const formatCoins = (n: number) => n.toLocaleString('en-IN');
/** the note after a stopped game: whose rank points moved */
const rankMovedText = (moves: { name: string; change: number }[]) => `🏅 Rank points: ${moves.map((m) => `${m.name} ${m.change > 0 ? '+' : '−'}${Math.abs(m.change)}`).join(' · ')}`;
/** the room's note when a player ends a staked game before anyone finished 1st */
const stakesLostText = (name: string, stake: number) => `${name} ended the game before anyone won. Everyone lost their ${formatCoins(stake)} coin stake`;
const listNames = (members: Member[]) => members.map((m) => m.name).join(', ');

/** Wires socket events to rooms; returns stop (the sweep timer) and live account updates */
export function registerHandlers(
  io: Server,
  rooms: RoomManager,
  hooks: SocketHooks = {},
  presence: Presence = new Presence(),
  maxConnectionsPerIp = MAX_CONNECTIONS_PER_IP,
  /** bots' thinking pace: 1 = human-like; tests use a small number */
  botSpeed = 1,
  alertTimes: Partial<OnlineAlertTimes> = {},
  /** how long an offline seat is held mid-game; tests use small numbers */
  seatGrace?: SeatGrace,
  /** how long a remove vote stays open; tests use small numbers */
  voteMs: number = REMOVE_VOTE.ms,
): {
  stop: () => void;
  lookChanged: (userId: string, look: PlayerLook) => void;
  /** coins paid outside a room (rescue coins): the room that account sits in shows them */
  coinsChanged: (userId: string, coins: number) => void;
  /** the voice switch went off: live voice ends in every room (cupsOnly: only in cup match rooms) */
  voiceOff: (cupsOnly?: boolean) => void;
  /** tells every open app the server is about to restart */
  restarting: () => void;
  /** shutdown: every room stops taking moves and its timers do nothing, before the final save */
  freeze: () => void;
  /** the idle sweep now (tests) */
  sweep: (now?: number) => void;
  /** game saves and chess settlements still running, for a clean shutdown */
  pending: () => Promise<unknown>[];
  /** disconnects an account's open apps (blocked, logged out everywhere), or only those using one login token */
  signOut: (userId: string, token?: string) => void;
  /** the most open connections from one network right now */
  maxSocketsPerIp: () => number;
  /** admin Rooms: list, close a room, remove a player */
  adminRooms: AdminRoomOps;
  /** cups: start, stop and close match rooms */
  cupRooms: CupRoomOps;
  /** game prices changed (before: the ones until now): lobbies and result pages of those games hear their new one; told false: they only show it */
  pricesChanged: (before: CoinPrices, told?: boolean) => void;
} {
  const alerts = { ...ONLINE_ALERTS, ...alertTimes };
  /** set on shutdown: no more events are taken */
  let frozen = false;
  const startedAt = Date.now();
  /** when each account's last connection closed while this server ran */
  const wentOffline = new Map<string, number>();
  /** cup voice: one channel per cup across its match rooms and its page */
  const cupVoice = new CupVoice();
  const cupVoiceSync = (ids: string[]) => {
    for (const id of new Set(ids)) io.to(cupVoiceRoom(id)).emit('cup:voiceState', cupVoice.state(id));
  };
  // every player gets their own view so hands stay private; bots then plan their next move
  /** real-time movement games: when views last went out, and a planned push that carries the moves since */
  const lastPush = new WeakMap<Room, number>();
  const livePush = new Map<Room, ReturnType<typeof setTimeout>>();
  const broadcast = (room: Room) => {
    // someone poorer sat down, or a game or a message cost coins: the stake comes down before anyone sees the lobby or the result page
    const settled = room.phase === 'lobby' || (room.phase === 'over' && room.coinResults !== null);
    const lowered = settled && !room.starting && !room.cupMatch && room.capStake() ? room.note('room', stakeLoweredText(room)) : null;
    // saved soon; a restored room resumes its clocks before anything reads them
    roomChanged(room);
    // who can pay for the game's extra now: its pauses depend on it
    setBuyers(room);
    // the turn clock and held seats first, so every view carries their time left
    clock.wake(room);
    guard.wake(room);
    lastPush.set(room, Date.now());
    const pending = livePush.get(room);
    if (pending) clearTimeout(pending);
    livePush.delete(room);
    // every view says what the room's game costs, or gives, now; a game on keeps what it began with
    const state = stateFor(room);
    // hidden admins get their own view too
    for (const m of [...room.members, ...room.unseen]) {
      if (!m.socketId) continue;
      io.to(m.socketId).emit('state', state(m));
    }
    // a cup match room: the cup checks it right after (seats, the next game, a full table starting)
    if (room.cupMatch) hooks.cups?.onRoom(room);
    bots.wake(room);
    c7bots.wake(room);
    c7auto.wake(room);
    rangbots.wake(room);
    rangauto.wake(room);
    rangclock.wake(room);
    plugged.wake(room);
    if (lowered) io.to(room.code).emit('announce', lowered);
  };

  /** what one member's app is sent: their own view, with what the room's game costs or gives now */
  const stateFor = (room: Room) => {
    const playing = room.phase === 'playing';
    const fee = playing && room.give > 0 ? 0 : priceFor(room);
    const give = playing ? room.give : giveFor(room);
    return (m: Member) => {
      const extra = offerFor(room, m);
      return { ...room.view(m.id), ...(fee > 0 && { fee }), ...(give > 0 && { give }), ...(extra && { extra }) };
    };
  };

  /** one person's view to them alone: a hidden admin coming in moves nobody else's screen */
  const sendView = (room: Room, m: Member) => {
    if (m.socketId) io.to(m.socketId).emit('state', stateFor(room)(m));
  };

  /** hidden admins of a room that is closing hear it like anyone whose room closed, and are gone from it */
  const tellUnseen = (room: Room, kicked: RoomKickedEvent) => {
    for (const m of room.unseen) {
      if (!m.socketId) continue;
      io.sockets.sockets.get(m.socketId)?.leave(room.code);
      io.to(m.socketId).emit('room:kicked', kicked);
    }
    room.unseen = [];
  };
  // a room that emptied or was swept away: nobody else is left to tell
  rooms.gone = (room) => tellUnseen(room, { code: room.code, cup: EMPTY_ROOM_TEXT });

  const publish = (room: Room, notes: Announcement[]) => {
    broadcast(room);
    for (const note of notes) io.to(room.code).emit('announce', note);
  };

  /** wrong room PINs per network */
  const pins = new PinGuard();
  /** wrong room codes per network */
  const codes = new CodeGuard();
  /** each room's running remove vote deadline */
  const voteTimers = new Map<Room, ReturnType<typeof setTimeout>>();
  const clearVoteTimer = (room: Room) => {
    const t = voteTimers.get(room);
    if (t) clearTimeout(t);
    voteTimers.delete(room);
  };

  const voteNote = (room: Room, outcome: VoteOutcome, target: Member, byName: string): Announcement => ({
    ...room.note('room', VOTE_TEXT[outcome].en(target.name, byName)),
    vote: { outcome, target: target.id, targetName: target.name, byName },
  });

  /** removes a voted-out player: kept out a while; mid-game a kick (nothing paid) at strict tables and in ranked games, else a forfeit; a removed host's role moves on */
  const voteOut = (room: Room, target: Member, byName: string) => {
    const sock = target.socketId ? io.sockets.sockets.get(target.socketId) : undefined;
    room.banFor(banKeys(target.userId, (sock?.data.ip as string | undefined) ?? '', target.name));
    // a shared seat plays on with the partner still here: no seat forfeits
    const seat = room.seatOf(target.id);
    const playsOn = room.playsOnWithout(target.id);
    const { events, forfeit, newHost } = room.voteOut(target.id);
    sock?.leave(room.code);
    const kicked: RoomKickedEvent = { code: room.code, vote: true, banMin: Math.round(REMOVE_VOTE.banMs / 60_000), ...(forfeit ? { forfeit: true } : {}) };
    sock?.emit('room:kicked', kicked);
    const notes = [voteNote(room, 'passed', target, byName)];
    if (forfeit && !playsOn) notes.push(forfeitNote(room, seat, target.name, 'removed'));
    if (newHost) notes.push(room.note('room', `👑 ${newHost.name} is the host now`));
    refundRemoved(room, target);
    afterExit(room, events, notes);
  };

  /** moves a vote on once it can: approve asks the host (timer re-armed), failed / declined announce, passed removes */
  const settleVote = (room: Room): boolean => {
    const res = room.settleVote();
    if (!res) return false;
    const { outcome, target } = res;
    const byName = room.members.find((m) => m.id === res.by)?.name ?? 'Someone';
    if (outcome === 'approve') {
      armVote(room);
      publish(room, [voteNote(room, 'approve', target, byName)]);
      return true;
    }
    clearVoteTimer(room);
    if (outcome === 'passed') voteOut(room, target, byName);
    else publish(room, [voteNote(room, outcome, target, byName)]);
    return true;
  };

  /** the vote fails (or passes on the last count) when its time is up */
  const armVote = (room: Room) => {
    clearVoteTimer(room);
    if (!room.vote) return;
    const timer = setTimeout(() => {
      voteTimers.delete(room);
      if (rooms.isOpen(room)) safe(room, 'remove vote', () => void settleVote(room));
    }, Math.max(0, room.vote.endsAt - Date.now()));
    timer.unref?.();
    voteTimers.set(room, timer);
  };

  /** saves and settlements still running; a shutdown waits for them */
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inFlight.add(p);
    const done = () => void inFlight.delete(p);
    p.then(done, done);
    return p;
  };

  /** remote switches; a server without them has everything on */
  const switches = hooks.switches ?? new Switches();
  const kindOf = (room: Room): GameKind => room.config.game ?? 'bluff';
  /** coins each person pays when this room's game starts now: 0 in a cup match room, or on a server without accounts */
  const priceFor = (room: Room): number => (room.cupMatch || !hooks.takeFees ? 0 : startPrice(switches.prices(), room.config));
  /** coins each person with an account gets for playing this room's game to the end now, by the same rules */
  const giveFor = (room: Room): number => (room.cupMatch || !hooks.takeFees ? 0 : startGive(switches.prices(), room.config));
  /** what the game on sells, while it's on sale here: friendly tables only (no stake, no cup) */
  const saleOf = (room: Room): { g: PluggedGame; sale: GameExtraSale; price: number; turn: string } | null => {
    const g = room.plugged;
    if (!g || g.over || room.strict || !hooks.payTalk || !isPlugged(g.config.game)) return null;
    const mod = moduleOf(g.config.game);
    const price = mod.extra ? extraPrice(switches.prices(), mod.extra.kind) : 0;
    return mod.extra && price > 0 ? { g, sale: mod.extra, price, turn: mod.turnKey(g) } : null;
  };
  /** what they lost in the bets of a game they left that is still on */
  const owed = (m: Member): number => (m.userId ? rooms.owed(m.userId) : 0);
  /** these coins are already lost in bets, here or in a game they left: the winners get them first */
  const lostInBets = (room: Room, m: Member, price: number): boolean => !room.canSpend(m, price) || (owed(m) > 0 && (m.coins ?? 0) < price + owed(m));
  // what they are paying right now still counts: a view sent meanwhile must not end the offer they took
  const canPay = (room: Room, m: Member, price: number): boolean => !!m.userId && !!m.hasExtras && !!m.socketId && (m.coins ?? 0) + (buying.get(m) ?? 0) >= price + owed(m) && room.canSpend(m, price);
  /** tells the game whose seats could pay for its extra, so it waits a little longer only for them */
  const setBuyers = (room: Room) => {
    const g = room.plugged;
    const sale = g && isPlugged(g.config.game) ? moduleOf(g.config.game).extra : undefined;
    if (!g || !sale) return;
    const on = saleOf(room);
    sale.setBuyers(g, new Set(on ? g.order.filter((seat) => room.seatPeople(seat).some((m) => canPay(room, m, on.price))) : []));
  };
  /** coins were spent without new views: the game hears who can still pay, and its timers follow */
  const buyersMoved = (room: Room) => {
    setBuyers(room);
    plugged.wake(room);
  };
  /** what this member can buy in the game right now (RoomView.extra) */
  const offerFor = (room: Room, m: Member): ExtraOffer | null => {
    const on = saleOf(room);
    const seat = room.seatOf(m.id);
    if (!on || !on.g.order.includes(seat) || !canPay(room, m, on.price)) return null;
    const offer = on.sale.offer(on.g, seat);
    return offer && { kind: on.sale.kind, ms: offer.ms };
  };
  /** why a paid choice in the settings (Ludo's two dice) can't be had now; null: it's on sale, and today is one of its days */
  const choiceClosed = (kind: ExtraKind): string | null =>
    !hooks.takeFees || extraPrice(switches.prices(), kind) === 0 ? COIN_TEXT.twoDiceOff : extraOpen(kind) ? null : COIN_TEXT.twoDiceDays;
  const assertChoiceOpen = (kind: ExtraKind): void => {
    const why = choiceClosed(kind);
    if (why) throw new GameError(why);
  };
  /** settings without the paid choices that can't be had now */
  const withoutClosed = (config: GameConfig): GameConfig => {
    const closed = gameInfo(config.game).options.filter((o) => o.choices.some((c) => c.extra && c.value === config.opts?.[o.id] && choiceClosed(c.extra)));
    if (closed.length === 0) return config;
    return { ...config, opts: Object.fromEntries(Object.entries(config.opts ?? {}).filter(([id]) => !closed.some((o) => o.id === id))) };
  };
  /** said when the bots at the table, or the poorest person's coins, brought the stake down */
  const stakeLoweredText = (room: Room) => {
    const { who } = room.stakeCap();
    if (who) return COIN_TEXT.stakeDown(who.name, room.config.stake);
    const level = BOT_LEVEL_NAMES[stakeLevelOf(room.config)];
    if (room.config.stake > 0) return `Stake lowered to ${formatCoins(room.config.stake)} for ${level} bots`;
    // without a stake the game itself can still cost coins
    return priceFor(room) > 0 ? botStakeText(room.config) : `${level} bots play only free games, so this game is now free`;
  };
  /** a guest's typed name: checked, and refused when it has a blocked word */
  const guestName = (raw: unknown): string => {
    const name = parseName(raw);
    if (switches.words.hasBlocked(name)) throw new GameError(BLOCKED_NAME_TEXT);
    return name;
  };
  /** analytics: who sat down at each game's start, and the last game's group and end time per room (rematches) */
  const startedGroup = new WeakMap<Room, string>();
  const lastGroup = new WeakMap<Room, { key: string; at: number }>();
  const groupOf = (room: Room) =>
    room
      .players()
      .filter((m) => !m.bot)
      .map((m) => m.userId ?? `g:${m.name}`)
      .sort()
      .join('|');
  /** a game is over: counted once per game */
  const countEnd = (room: Room, record: GameRecord, how: 'finished' | 'stopped' | 'abandoned') => {
    const key = startedGroup.get(room);
    if (key === undefined) return;
    startedGroup.delete(room);
    lastGroup.set(room, { key, at: record.endedAt.getTime() });
    hooks.gameStats?.ended(record.config.game ?? 'bluff', how, (record.endedAt.getTime() - record.startedAt.getTime()) / 60_000, record.endedAt);
  };

  /** a seat forfeits mid-game but stays in the room: the note says who and why */
  const forfeitNote = (room: Room, playerId: string, name: string, reason: ForfeitReason): Announcement => {
    hooks.gameStats?.forfeit(kindOf(room), reason);
    return { ...room.note('room', FORFEIT_TEXT[reason].en(name)), forfeit: { playerId, name, reason } };
  };

  /** a cup room's game the cup itself stopped: its end isn't reported back to the cup */
  let cupQuiet: Room | null = null;
  /** saves in the background, then shows everyone the coin changes */
  const saveGame = (room: Room, record: GameRecord | null, abandoned = false) => {
    settleChess(room);
    if (record) countEnd(room, record, abandoned ? 'abandoned' : record.status === 'finished' ? 'finished' : 'stopped');
    // a cup match's result, read while the table is still there (before the save, which a guest-only server skips)
    if (record && room.cupMatch && room !== cupQuiet) hooks.cups?.onGame(room, record, abandoned ? 'abandoned' : record.status === 'finished' ? 'finished' : 'stopped');
    if (!record || !hooks.onGameEnd) return;
    const game = room.table;
    const paid = rooms.paying(record);
    // a quick rematch waits for this, so coin balances are settled before they're checked
    room.saving = track(hooks.onGameEnd(record))
      .then((results) => {
        for (const r of results) {
          const m = room.members.find((x) => x.id === r.playerId);
          if (m && r.coins !== null) m.coins = r.coins;
          if (m && r.level !== null) m.level = r.level;
          // seats and lobby rows show the new rank straight away
          if (m && r.rank) m.rank = { division: r.rank.division, points: r.rank.after };
          if (m && typeof r.winStreak === 'number') m.streak = r.winStreak;
        }
        if (room.table === game) room.coinResults = results;
        // a stopped game has no result page: the table hears whose rank points moved
        const moved = record.status === 'finished' ? [] : results.filter((r) => r.rank && r.rank.after !== r.rank.before);
        if (moved.length > 0) publish(room, [room.note('room', rankMovedText(moved.map((r) => ({ name: record.players.find((p) => p.memberId === r.playerId)?.name ?? 'Someone', change: r.rank!.after - r.rank!.before }))))]);
        else broadcast(room);
        // rescue coins: every open app of that account shows them, at the table or not
        for (const r of results) {
          const userId = r.rescue ? record.players.find((p) => p.memberId === r.playerId)?.userId : null;
          if (userId) for (const id of presence.socketsOf(userId)) io.to(id).emit('coins:rescue', r.rescue);
        }
        // not at the table any more: their own app hears that the price came back
        for (const r of results) {
          const userId = r.feeBack && !room.members.some((m) => m.id === r.playerId) ? record.players.find((p) => p.memberId === r.playerId)?.userId : null;
          if (userId) tellBack(room, userId, r.feeBack!);
        }
      })
      .catch((err: Error) => console.error('[games] could not save game:', err.message))
      .finally(paid);
  };

  /** coins:back to every open app of an account whose game's price came back */
  const tellBack = (room: Room, userId: string, coins: number) => {
    const event: CoinsBackEvent = { game: kindOf(room), coins };
    for (const id of presence.socketsOf(userId)) io.to(id).emit('coins:back', event);
  };

  /** removed from a running game: its price goes back now, not when the game ends */
  const refundRemoved = (room: Room, m: Member) => {
    const amount = room.removedFee(m);
    if (amount === 0 || !hooks.returnFees) return;
    track(hooks.returnFees({ room: room.code, gameId: room.gameId, userIds: [m.userId!], amount }))
      .then((coins) => {
        if (coins) tellBack(room, m.userId!, coins);
      })
      .catch((err: Error) => console.error('[fees] could not give a game price back:', err.message));
  };

  /** a finished chess game: stored with its ratings moved (rated games), then the table shows the change */
  const settleChess = (room: Room) => {
    const g = chessOf(room);
    if (!g || !g.over || g.settling || !hooks.onChessEnd) return;
    g.settling = true;
    track(hooks.onChessEnd(chessFinishOf(room, g)))
      .then((s) =>
        safe(room, 'chess settle', () => {
          applySettlement(g, s);
          if (rooms.isOpen(room)) broadcast(room);
        }),
      )
      .catch((err: Error) => console.error('[chess] could not save game:', err.message));
  };

  /** live moves (positions) go out with the next view, at most one push every `ms` */
  const pushSoon = (room: Room, ms: number) => {
    plugged.wake(room);
    if (livePush.has(room)) return;
    const wait = Math.max(0, (lastPush.get(room) ?? 0) + ms - Date.now());
    const timer = setTimeout(() => {
      livePush.delete(room);
      if (rooms.isOpen(room)) safe(room, 'live push', () => broadcast(room));
    }, wait);
    livePush.set(room, timer);
  };

  /** the live part of the registry game on, if it has one */
  const liveOf = (room: Room) => {
    const g = room.plugged;
    return g && isPlugged(g.config.game) ? (moduleOf(g.config.game).live ?? null) : null;
  };

  /** exit: these events come from someone leaving or giving up their seat */
  const afterMove = (room: Room, events: GameEvent[], notes: Announcement[] = [], exit = notes.some((n) => n.forfeit)) => {
    if (events.length > 0) room.movedAt = new Date();
    const live = liveOf(room);
    // only moves: no replay step, no announcer, a coalesced view push
    if (live && notes.length === 0 && events.length > 0 && events.every((e) => live.is(e))) return pushSoon(room, live.ms);
    // once no person holds cards against the bots, the result is settled
    const all = [...events, ...room.endIfOnlyBots()];
    const over = all.some((e) => e.kind === 'gameOver');
    bots.observe(room, all);
    c7bots.observe(room, all);
    rangbots.observe(room, all);
    plugged.observe(room, all);
    const said = [...notes, ...room.announce(all), ...(over ? room.settleSaza() : [])];
    // the replay keeps each move with what the table heard
    if (all.length > 0 || said.length > 0) room.recordStep(said.map((a) => a.text), all);
    // over in its first minute because someone walked out: a false start, the price goes back like after a Stop (an aborted game's own line says so)
    if (over && exit && !room.table?.aborted && room.stopFees()) said.push(room.note('room', COIN_TEXT.back(room.feeOf())));
    publish(room, said);
    if (over) saveGame(room, room.snapshot(room.table?.aborted ? 'ended_early' : 'finished'));
  };

  /** after someone leaves: a room with no person left never carries on with bots alone */
  const afterExit = (room: Room, events: GameEvent[], notes: Announcement[]) => {
    if (room.hasPeople) return afterMove(room, events, notes, true);
    const all = [...events, ...room.endGameNow()];
    room.recordStep([...notes, ...room.announce(all)].map((a) => a.text), all);
    const over = all.some((e) => e.kind === 'gameOver');
    if (over) room.stopFees();
    if (over) saveGame(room, room.snapshot(room.table?.aborted ? 'ended_early' : 'finished'), true);
    room.clearBots();
    bots.forget(room);
    c7bots.forget(room);
    c7auto.forget(room);
    rangbots.forget(room);
    rangauto.forget(room);
    rangclock.forget(room);
    plugged.forget(room);
    clock.forget(room);
    guard.forget(room);
    rooms.dropIfEmpty(room);
  };

  /** every timer a room's game has running */
  const forgetGame = (room: Room) => {
    bots.forget(room);
    c7bots.forget(room);
    c7auto.forget(room);
    rangbots.forget(room);
    rangauto.forget(room);
    rangclock.forget(room);
    plugged.forget(room);
    clock.forget(room);
    guard.forget(room);
  };

  /** a stopped game that can't be saved: what it cost goes straight back */
  const returnFees = (room: Room) => {
    if (room.feePaid.size === 0 || !hooks.returnFees) return;
    const fee: StakeHold = { room: room.code, gameId: room.gameId, userIds: [...room.feePaid.keys()], amount: Math.max(...room.feePaid.values()) };
    track(hooks.returnFees(fee)).catch((err: Error) => console.error('[fees] could not give a game price back:', err.message));
  };

  /** an unexpected error in a room's game: stop just that game, move no coins and tell the table */
  const stopForError = (room: Room) => {
    if (!rooms.isOpen(room)) return;
    let record: GameRecord | null = null;
    let text: string = GAME_ERROR_TEXT.en;
    if (room.phase === 'playing') {
      // what the game cost goes back, however long it ran
      room.stopFees(true);
      text = room.stopLine(text);
      try {
        record = room.snapshot('ended_early');
      } catch {
        // nothing worth saving
        returnFees(room);
      }
    }
    forgetGame(room);
    room.backToLobby(room.hostId);
    if (record) saveGame(room, record);
    publish(room, [{ ...room.note('room', text), error: true }]);
  };
  const unhook = onRoomCrash({ owns: (room) => rooms.isOpen(room), crash: (room) => stopForError(room) });

  // offline seats mid-game: held for a while, then forfeited as if they had left (a shared seat once all its people are offline)
  const guard = new SeatGuard(
    (room, seat) => afterMove(room, room.forfeit(seat.id), [forfeitNote(room, seat.id, seat.name, 'offline')]),
    (room) => rooms.isOpen(room),
    seatGrace,
  );

  // bots' emoji and quick lines go out only while quick chat is on
  const botChat = (room: Room, chat: import('./types.js').ChatEvent): void => {
    if (switches.chat().quick) io.to(room.code).emit('chat', chat);
  };

  const bots = new BotDriver(
    {
      onMove: (room, events) => afterMove(room, events),
      onPeek: (room, bot) => publish(room, [room.note('room', `${bot.name} used a peek 🔍`)]),
      onChat: (room, chat) => botChat(room, chat),
    },
    (room) => rooms.isOpen(room),
    botSpeed,
  );

  // turn timer: a safe move for a person whose time ran out
  const clock = new TurnClock(
    (room, events, notes) => afterMove(room, events, notes),
    (room) => rooms.isOpen(room),
    botSpeed,
    // the same brain the bots use plays the turn
    (room, id) => (room.plugged ? plugged.playFor(room, id) : room.rang ? rangbots.playFor(room, id) : room.c7 ? c7bots.playFor(room, id) : bots.playFor(room, id)),
  );

  // registry games (Ludo and every game after it): automatic steps, bots, game time and timed-out turns
  const plugged = new PluggedDriver(
    {
      onMove: (room, events) => afterMove(room, events),
      onChat: (room, chat) => botChat(room, chat),
    },
    (room) => rooms.isOpen(room),
    botSpeed,
  );

  // Crazy 7's automatic picks and passes, one at a time at a pace people can follow
  const c7auto = new Crazy7Auto((room, events) => afterMove(room, events), (room) => rooms.isOpen(room), botSpeed);

  // Rang's game time: ends the game when it runs out
  const rangclock = new RangClock((room, events) => afterMove(room, events), (room) => rooms.isOpen(room));

  // Rang's automatic picks and passes, and its bots, the same way
  const rangauto = new RangAuto((room, events) => afterMove(room, events), (room) => rooms.isOpen(room), botSpeed);
  const rangbots = new RangBots(
    {
      onMove: (room, events) => afterMove(room, events),
      onChat: (room, chat) => botChat(room, chat),
    },
    (room) => rooms.isOpen(room),
    botSpeed,
  );

  // Crazy 7 bots: same table, their own brain
  const c7bots = new Crazy7Bots(
    {
      onMove: (room, events) => afterMove(room, events),
      onChat: (room, chat) => botChat(room, chat),
    },
    (room) => rooms.isOpen(room),
    botSpeed,
  );

  /** Start or Play again from a host whose app shows prices: refused when the game costs more now than that app showed */
  const assertPriceShown = (room: Room, by: Member, shown: unknown) => {
    const fee = priceFor(room);
    if (by.id !== room.hostId || !by.hasCoins || fee <= (Number.isFinite(shown) ? (shown as number) : 0)) return;
    // the new price is on their screen before they tap again
    broadcast(room);
    throw new GameError(COIN_TEXT.priceUp(gameName(kindOf(room)), fee));
  };

  /** Start or Play again from a host whose app shows settings that someone else changed since (rev: the version it saw; older apps send none) */
  const assertSettingsSeen = (room: Room, by: Member, rev: unknown) => {
    if (by.id === room.hostId && room.staleFor(by.id, parseRev(rev))) throw new GameError(COHOST_TEXT.staleStart);
  };

  /** who pays the game's price: every seated person with an account, each partner of a shared seat too; people on older apps play free */
  const feePayers = (room: Room, fee: number): Member[] => {
    if (fee === 0) return [];
    const people = room.players().filter((m) => !m.bot && m.hasCoins);
    const guests = people.filter((m) => !m.userId);
    // guests may play free, but not with a choice that costs coins of its own (two dice)
    if (guests.length > 0 && (!switches.prices().guestsFree || paidChoices(room.config).length > 0)) throw new GameError(COIN_TEXT.guests(listNames(guests), gameName(kindOf(room))));
    return people.filter((m) => m.userId);
  };

  /** before a game starts: guests who logged in (or came over from the other app) while the last one was on play as their account */
  const signInSeats = async (room: Room): Promise<void> => {
    const lines: Announcement[] = [];
    for (const m of [...room.members]) {
      if (m.userId || !m.socketId) continue;
      const signIn = io.sockets.sockets.get(m.socketId)?.data.signInSeat as (() => Promise<Announcement[]>) | undefined;
      if (signIn) lines.push(...(await signIn()));
    }
    if (lines.length > 0) publish(room, lines);
  };

  /** coin checks for a staked game or one that costs coins, then deal; shared by Start and Play again */
  const startGame = async (room: Room, member: Member, label: string) => {
    // a game switched off by an admin: the one running finished, no new one starts
    if (!switches.enabled(kindOf(room))) throw new GameError(SWITCH_TEXT.disabled(kindOf(room)));
    // two dice picked on Sunday can't start on Monday, or once they're off
    for (const kind of paidChoices(room.config)) assertChoiceOpen(kind);
    const stake = room.config.stake;
    // the price at the tap: one that changes while the checks below wait is for the next game
    const fee = priceFor(room);
    const give = giveFor(room);
    const payers = feePayers(room, fee);
    const shortText = (short: Member[]) =>
      short.some((m) => payers.includes(m)) ? COIN_TEXT.short(listNames(short), gameName(kindOf(room)), fee, stake) : `Not enough coins for a ${formatCoins(stake)} stake: ${listNames(short)}`;
    // the settings Start was tapped with: a change while the checks below wait is refused
    const tapped = JSON.stringify(room.config);
    const sameSettings = () => {
      if (JSON.stringify(room.config) !== tapped) throw new GameError('Settings changed, tap Start again');
    };
    const gameId = randomBytes(12).toString('hex');
    let held = new Map<string, number>();
    let fees = new Map<string, number>();
    /** the game doesn't start: whatever was taken for it goes back */
    const giveBack = async () => {
      const failed = (err: Error) => console.error('[coins] could not give coins back:', err.message);
      if (held.size > 0) await hooks.releaseStakes?.({ room: room.code, gameId, userIds: [...held.keys()], amount: stake }).catch(failed);
      if (fees.size > 0) await hooks.returnFees?.({ room: room.code, gameId, userIds: [...fees.keys()], amount: fee }).catch(failed);
    };
    if (stake > 0 || payers.length > 0) {
      if (room.starting) throw new GameError('Already starting');
      const seated = room.players();
      // a bot sharing a person's seat doesn't cap the stake
      if (stake > botStakeCap(room.config) && room.seatBots().length > 0) throw new GameError(botStakeText(room.config));
      // bots have no coins: only the people pay in
      const people = seated.filter((m) => !m.bot && m.userId);
      const guests = seated.filter((m) => !m.bot && !m.userId);
      if (stake > 0 && guests.length > 0) {
        throw new GameError(`${listNames(guests)}: guests can only play Free games. Log in or set the stake to Free`);
      }
      if (!hooks.getAccounts) throw new GameError('Coins are not available on this server');
      room.starting = true;
      try {
        await room.saving;
        // an extra still being paid would be missing from the balances read next (new ones wait for the start)
        while (people.some((m) => buying.has(m))) await new Promise((r) => setTimeout(r, 20));
        // coins only move at the end; here we just make sure everyone can pay
        const accounts = await hooks.getAccounts(people.map((m) => m.userId!));
        for (const m of people) {
          const a = accounts.get(m.userId!);
          m.coins = a?.coins ?? 0;
          if (a) {
            m.stats = a.stats;
            m.habits = a.habits;
          }
        }
        // coins spent elsewhere since the lobby last read them: the stake comes down first, and the host sees it before starting
        if (stake > 0) sameSettings();
        if (stake > 0 && room.capStake()) {
          const text = stakeLoweredText(room);
          publish(room, [room.note('room', text)]);
          throw new GameError(`${text}. Tap again to start`);
        }
        // coins lost in the bets of a game they left go to its winners first
        const cost = (m: Member) => stake + (payers.includes(m) ? fee : 0);
        const short = people.filter((m) => cost(m) > 0 && (m.coins ?? 0) < cost(m) + owed(m));
        if (short.length > 0) {
          broadcast(room);
          throw new GameError(shortText(short));
        }
        const now = room.players();
        if (now.length !== seated.length || now.some((m, i) => m !== seated[i])) throw new GameError('Players changed, tap Start again');
        sameSettings();
        // the game's price leaves each account first, then the stake
        if (payers.length > 0) {
          fees = new Map(payers.map((m) => [m.userId!, fee]));
          const unpaid = await hooks.takeFees!({ room: room.code, gameId, userIds: [...fees.keys()], amount: fee });
          if (unpaid.length > 0) {
            // the others have theirs back already
            fees = new Map();
            throw new GameError(shortText(payers.filter((m) => unpaid.includes(m.userId!))));
          }
        }
        // the stake leaves each account now and comes back with the result (or in full if the game stops)
        if (stake > 0 && hooks.holdStakes) {
          const hold: StakeHold = { room: room.code, gameId, userIds: people.map((m) => m.userId!), amount: stake };
          held = new Map(hold.userIds.map((id) => [id, stake]));
          const unpaid = await hooks.holdStakes(hold);
          if (unpaid.length > 0) {
            held = new Map();
            throw new GameError(shortText(people.filter((m) => unpaid.includes(m.userId!))));
          }
          // read again now that the stakes are out: what was bought elsewhere meanwhile (shop, gifts, a hard mission) can't be bet
          const left = await hooks.getAccounts(hold.userIds);
          for (const m of people) m.coins = (left.get(m.userId!)?.coins ?? 0) + stake + (payers.includes(m) ? fee : 0);
        }
        const after = room.players();
        // someone left or the settings changed while the coins were taken: they all go back
        if ((held.size > 0 || fees.size > 0) && (!rooms.isOpen(room) || after.length !== seated.length || after.some((m, i) => m !== seated[i]) || JSON.stringify(room.config) !== tapped)) {
          throw new GameError(after.length !== seated.length ? 'Players changed, tap Start again' : 'Settings changed, tap Start again');
        }
      } catch (err) {
        await giveBack();
        throw err;
      } finally {
        room.starting = false;
      }
    } else if (room.players().some((m) => m.bot) && (room.config.game ?? 'bluff') === 'bluff') {
      // Bluff bots size people up from their latest record; staked games read it above with the balances
      if (room.starting) throw new GameError('Already starting');
      room.starting = true;
      try {
        await refreshReads(room);
      } finally {
        room.starting = false;
      }
      sameSettings();
    }
    try {
      room.start(member.id, gameId, held, fees, give);
    } catch (err) {
      // the game didn't start: the stakes taken go back
      await giveBack();
      throw err;
    }
    // what each person has left; the stake still counts in it (betRoom takes it off), the game's price is gone
    for (const m of payers) m.coins = Math.max(0, (m.coins ?? 0) - fee);
    const table = room.table!;
    if (hooks.gameStats) {
      const key = groupOf(room);
      const last = lastGroup.get(room);
      const seated = room.players();
      startedGroup.set(room, key);
      hooks.gameStats.started({
        kind: kindOf(room),
        seats: table.order.length,
        bots: seated.filter((m) => m.bot).length,
        accounts: seated.flatMap((m) => (m.userId && !m.bot ? [m.userId] : [])),
        rematch: !!last && last.key === key && Date.now() - last.at <= REMATCH_WINDOW_MS,
      });
    }
    // chess seats show each person's rating in this game's pool once it's read
    const chess = chessOf(room);
    if (chess && hooks.chessBadges) {
      void loadChessBadges(chess, hooks.chessBadges)
        .then((read) => {
          if (read && rooms.isOpen(room) && room.plugged === chess) broadcast(room);
        })
        .catch((err: Error) => console.error('[chess] could not read ratings:', err.message));
    }
    // games where everyone moves at once (Raja Mantri) have nobody going first
    const first = table.turnId ? `. ${room.nameOf(table.turnId)} goes first` : '';
    // shared seats: everyone at a seat pays in
    const pot = stake > 0 ? `. Pot: ${formatCoins(stake * room.potSeats())} coins` : '';
    // Crazy 7's first turn may already have picked a card for that player
    const opening = room.c7?.opening ?? room.rang?.opening ?? (room.plugged as { opening?: GameEvent[] } | null)?.opening ?? [];
    c7bots.observe(room, opening);
    rangbots.observe(room, opening);
    // the Kismat card is read out with the deal, so nobody misses it
    const kismat = room.game?.kismat;
    const wild = kismat ? [room.note('round', `🍀 Kismat card: ${rankPlural(kismat)} are wild this game`)] : [];
    const said = [room.note('round', `${label}${first}${pot}`), ...wild, ...room.announce(opening)];
    room.replay?.addStartLines(said.map((a) => a.text));
    const coins = fees.size > 0 ? COIN_TEXT.paid(fee) : give > 0 && room.players().some((m) => m.userId && !m.bot) ? COIN_TEXT.gives(give) : null;
    publish(room, coins ? [...said, room.note('room', coins)] : said);
  };

  /** before a free deal with bots: each person's latest lifetime numbers and habits, so the bots size them up from their last games too */
  const refreshReads = async (room: Room) => {
    const people = room.players().filter((m) => !m.bot && m.userId);
    if (people.length === 0 || !hooks.getAccounts) return;
    try {
      const accounts = await hooks.getAccounts(people.map((m) => m.userId!));
      for (const m of people) {
        const a = accounts.get(m.userId!);
        if (!a) continue;
        m.stats = a.stats;
        m.habits = a.habits;
        m.level = a.level;
      }
    } catch {
      // the bots go with what they read when each person joined
    }
  };

  /** sends an emoji or message, once its price is paid; the speed limit is checked before, at the tap, so a double tap never pays twice. Free ones (no price, an older app) go out at once.
   * Returns the coins left when it was paid */
  const talk = async (room: Room, member: Member, what: 'emoji' | 'ready' | 'typed', send: () => void): Promise<{ coins: number } | void> => {
    const { [what]: price, guestsFree } = switches.prices();
    if (price === 0 || !member.hasCoins || !hooks.payTalk || (!member.userId && guestsFree)) return send();
    if (!member.userId) throw new GameError(COIN_TEXT.talkGuest(price));
    // coins lost in bets wait for their winner, like gifts and shop buys wait for a staked game's end
    if (lostInBets(room, member, price)) throw new GameError(STAKED_GAME_TEXT);
    const left = await track(hooks.payTalk(member.userId, price));
    if (left === null) throw new GameError(COIN_TEXT.talk(price));
    // the room closed or they left while it was paid: nothing is sent and the coins go back
    if (!rooms.isOpen(room) || !room.members.includes(member)) {
      await track(hooks.returnTalk?.(member.userId, price) ?? Promise.resolve()).catch((err: Error) => console.error("[coins] could not give a message's price back:", err.message));
      return;
    }
    // counted down from what the table shows: a held stake is still in it, but not in the account's coins
    if (member.coins !== null) member.coins = Math.max(0, member.coins - price);
    buyersMoved(room);
    send();
    return { coins: left };
  };

  /** what each member is paying for an extra right now: a second tap waits for the first */
  const buying = new Map<Member, number>();

  /** an extra's price now, times what it's for; refused before anything is taken when it's off, for guests, or dearer than their app showed */
  const extraCost = (room: Room, member: Member, kind: ExtraKind, shown: unknown, times = 1): number => {
    const price = extraPrice(switches.prices(), kind) * times;
    if (price === 0 || !hooks.payTalk) throw new GameError(COIN_TEXT.extraOff);
    if (!member.userId) throw new GameError(COIN_TEXT.extraGuest(price));
    if (price > (Number.isFinite(shown) ? (shown as number) : 0)) throw new GameError(COIN_TEXT.extraUp(price));
    if (lostInBets(room, member, price)) throw new GameError(STAKED_GAME_TEXT);
    return price;
  };

  /** sells an extra: refused() says why it can't be had (asked before paying, and again after), then go() does it. Whatever goes wrong after the coins left gives them back.
   * Returns the coins left */
  const sell = (room: Room, member: Member, price: number, refused: () => string | null, go: () => void): Promise<{ coins: number }> => track(sellNow(room, member, price, refused, go));
  const sellNow = async (room: Room, member: Member, price: number, refused: () => string | null, go: () => void): Promise<{ coins: number }> => {
    if (buying.has(member) || room.starting) throw new GameError(COIN_TEXT.extraBusy);
    const why = refused();
    if (why) throw new GameError(why);
    buying.set(member, price);
    // counted down at the tap, so coins on their way out can't be bet or spent again
    const off = Math.min(member.coins ?? 0, price);
    if (member.coins !== null) member.coins -= off;
    let paid = false;
    try {
      const left = await hooks.payTalk!(member.userId!, price, 'extras');
      if (left === null) throw new GameError(COIN_TEXT.extraShort(price));
      paid = true;
      if (!rooms.isOpen(room) || !room.members.includes(member) || refused()) throw new GameError(COIN_TEXT.extraLate);
      go();
      return { coins: left };
    } catch (err) {
      if (member.coins !== null) member.coins += off;
      if (paid) await giveBack(room, member, price);
      throw err;
    } finally {
      buying.delete(member);
      // what they have left shows at once, and so do coins that came back
      if (rooms.isOpen(room)) broadcast(room);
    }
  };

  /** an extra's price goes back; when the database doesn't answer, it is tried again for a while in the background */
  const giveBack = async (room: Room, member: Member, price: number): Promise<void> => {
    const back = async () => {
      await hooks.returnTalk?.(member.userId!, price, 'extras');
      // they left and came back meanwhile: their new seat read the account without these coins
      for (const m of room.members) if (m !== member && m.userId === member.userId && m.coins !== null) m.coins += price;
    };
    const later = async () => {
      for (const ms of GIVE_BACK_AGAIN_MS) {
        await new Promise((r) => setTimeout(r, ms));
        try {
          return await back();
        } catch (err) {
          console.error("[coins] could not give an extra's price back:", (err as Error).message);
        }
      }
    };
    await back().catch((err: Error) => {
      console.error("[coins] could not give an extra's price back, trying again:", err.message);
      void track(later());
    });
  };

  /** let a waiting person in (watching mid-game, a seat back in the lobby); their app rejoins with the seat token */
  const admit = (room: Room, req: WatchRequest) => {
    // they closed the app while waiting
    if (!io.sockets.sockets.get(req.socketId)) {
      broadcast(room);
      return;
    }
    try {
      // their choice when asking through a friend; mid-game everyone new watches anyway
      const added = room.addMember(req.name, req.account, req.watch ?? false);
      io.to(req.socketId).emit('watch:admitted', { code: room.code, token: added.token, name: added.name });
      publish(room, [room.note('room', added.watching ? `${added.name} is watching` : `${added.name} joined`)]);
    } catch (err) {
      io.to(req.socketId).emit('watch:denied', { code: room.code, reason: err instanceof GameError ? err.message : undefined });
      broadcast(room);
    }
  };

  const accountOf = async (u: SocketUser | undefined): Promise<MemberAccount | null> => {
    if (!u) return null;
    let fresh: AccountInfo | undefined;
    try {
      fresh = (await hooks.getAccounts?.([u.id]))?.get(u.id);
    } catch {
      // shown as unknown until the next game ends
    }
    return {
      userId: u.id,
      username: u.username,
      coins: fresh?.coins ?? null,
      level: fresh?.level ?? null,
      stats: fresh?.stats ?? null,
      avatar: fresh?.avatar ?? null,
      back: fresh?.back ?? DEFAULT_CARD_BACK,
      table: fresh?.table ?? DEFAULT_TABLE_THEME,
      habits: fresh?.habits ?? null,
      shop: fresh?.shop,
      rank: fresh?.rank,
      streak: fresh?.streak,
    };
  };

  /** an account's app opened after a while away: its friends who are online hear about it */
  const cameOnline = async (u: SocketUser, seenBefore: Date | null) => {
    const now = Date.now();
    const left = wentOffline.get(u.id);
    wentOffline.delete(u.id);
    // right after a restart everyone comes back at once; that isn't news
    if (left === undefined && now - startedAt < alerts.quietMs) return;
    const away = left !== undefined ? now - left : seenBefore ? now - seenBefore.getTime() : Infinity;
    if (away < alerts.awayMs || !hooks.friendIdsOf) return;
    // friends already in the same room know: they share the table
    const sameRoom = (id: string) => {
      const here = rooms.roomOfUser(u.id);
      return here !== null && rooms.roomOfUser(id) === here;
    };
    const online = (await hooks.friendIdsOf(u.id)).filter((id) => presence.isOnline(id) && !sameRoom(id));
    // they may have closed the app again meanwhile
    if (online.length === 0 || !presence.isOnline(u.id)) return;
    let avatar: string | null = null;
    try {
      avatar = (await hooks.getAccounts?.([u.id]))?.get(u.id)?.avatar ?? null;
    } catch {
      // the first letter shows instead
    }
    const event: FriendOnlineEvent = { id: u.id, name: u.displayName, username: u.username, avatar };
    // checked again: someone may have joined the same table during the lookups
    for (const id of online) if (!sameRoom(id)) for (const sid of presence.socketsOf(id)) io.to(sid).emit('friend:online', event);
  };

  /** accounts on or off, and whether guests may play right now */
  const serverInfo = (): ServerInfo => ({
    accounts: !!hooks.resolveUser,
    guestsAllowed: hooks.guestsAllowed ? hooks.guestsAllowed() : true,
    pushInvites: hooks.pushInvitesOn ? hooks.pushInvitesOn() : false,
  });

  /** when each player last invited each friend, so nobody's phone gets spammed */
  const invitedAt = new Map<string, number>();
  /** when each account sent its friend invites and join asks */
  const friendAsks = new Map<string, number[]>();
  /** counts one friend invite or join ask for this account; throws past FRIEND_ASKS */
  const tapFriendAsk = (userId: string) => {
    const now = Date.now();
    const times = (friendAsks.get(userId) ?? []).filter((t) => now - t < FRIEND_ASKS.ms);
    if (times.length >= FRIEND_ASKS.max) throw new GameError(FRIEND_ASKS_TEXT);
    times.push(now);
    friendAsks.set(userId, times);
  };

  // a login token in the handshake makes this socket that account; no or bad token means guest
  const connections = new Map<string, number>();
  /** when each network opened connections in the last minute, and the networks cut off for flooding */
  const connectedAt = new Map<string, number[]>();
  const floods = new Map<string, { times: number[]; until: number }>();
  io.use((socket, next) => {
    const ip = clientIp(socket);
    const now = Date.now();
    const recent = (connectedAt.get(ip) ?? []).filter((t) => now - t < 60_000);
    if ((connections.get(ip) ?? 0) >= maxConnectionsPerIp || recent.length >= maxConnectionsPerIp * 2 || (floods.get(ip)?.until ?? 0) > now) {
      return next(new Error('Too many connections from your network'));
    }
    recent.push(now);
    connectedAt.set(ip, recent);
    // counted here, before the login is looked up, so many at once can't slip past the limit
    connections.set(ip, (connections.get(ip) ?? 0) + 1);
    socket.conn.once('close', () => {
      const left = (connections.get(ip) ?? 1) - 1;
      if (left > 0) connections.set(ip, left);
      else connections.delete(ip);
    });
    socket.data.ip = ip;
    // apps with the lobby's Ready button say so; older ones never hold up a start
    socket.data.hasReady = (socket.handshake.auth as { ready?: unknown } | undefined)?.ready === true;
    // apps that show the Kismat card and Seedhi claims say so too
    socket.data.hasTwists = (socket.handshake.auth as { twists?: unknown } | undefined)?.twists === true;
    // and apps with Rang and Crazy 7's power cards
    socket.data.hasRang = (socket.handshake.auth as { rang?: unknown } | undefined)?.rang === true;
    // and the registry games (Ludo and after) the app has
    socket.data.games = parseGames((socket.handshake.auth as { games?: unknown } | undefined)?.games);
    // and apps that show shared seats
    socket.data.hasPairs = (socket.handshake.auth as { pairs?: unknown } | undefined)?.pairs === true;
    // and apps that show what games and messages cost; people on older ones pay nothing
    socket.data.hasCoins = (socket.handshake.auth as { coins?: unknown } | undefined)?.coins === true;
    // and apps with the paid extras and Ludo's two dice
    // (only with coins: one that hid the prices would play with two dice for nothing)
    socket.data.hasExtras = socket.data.hasCoins && (socket.handshake.auth as { extras?: unknown } | undefined)?.extras === true;
    next();
  });

  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    if (typeof token !== 'string' || !token || !hooks.resolveUser) return next();
    hooks
      .resolveUser(token)
      .then((user) => {
        if (user) {
          socket.data.user = user;
          // a logout ends this connection too
          socket.data.token = token;
        }
      })
      .catch((err: Error) => console.error('[auth] token check failed:', err.message))
      .finally(() => next());
  });

  io.on('connection', (socket) => {
    const hits: number[] = [];
    /** game:move in a real-time registry game (Fruit, Spikes) counts here, against that game's own allowance */
    const moveHits: number[] = [];
    const user = socket.data.user as SocketUser | undefined;
    const ip = socket.data.ip as string;
    // every guest event is small: a guest connection sending anything big is cut off before it's read
    if (!user) {
      socket.conn.on('packet', (packet: { data?: unknown }) => {
        const d = packet.data;
        const size = typeof d === 'string' ? d.length : d instanceof ArrayBuffer || ArrayBuffer.isView(d) ? d.byteLength : 0;
        if (size > GUEST_MAX_PACKET) socket.disconnect(true);
      });
    }
    if (user) {
      const wasOnline = presence.isOnline(user.id);
      presence.add(user.id, socket.id);
      // in the background: a DB hiccup never blocks a connection
      if (!wasOnline) {
        void (hooks.markSeen?.(user.id) ?? Promise.resolve(null))
          .then((before) => cameOnline(user, before))
          .catch((err: Error) => console.error('[friends] online alert failed:', err.message));
      }
    }
    // the app shows Log in and the guest lock from this even when its /health check is blocked
    socket.emit('server:info', serverInfo());
    socket.emit(SETTINGS_EVENT, switches.publicView());
    /** a room this connection asked to watch, waiting for the host */
    let pendingIn: Room | null = null;
    // logged-in players always use their account name
    const nameFrom = (p: Payload) => user?.displayName ?? guestName(p.name);
    let seat: Seat | null = null;

    const detach = (): Room | null => {
      if (!seat) return null;
      const { room, member } = seat;
      socket.leave(room.code);
      if (member.socketId === socket.id) {
        member.socketId = null;
        member.lastSeen = Date.now();
      }
      seat = null;
      return room;
    };

    const attach = (next: Seat) => {
      const prev = detach();
      if (prev && prev !== next.room) broadcast(prev);
      const { room, member } = next;
      // same seat opened on another tab or device: the newest one wins
      if (member.socketId && member.socketId !== socket.id) {
        const old = io.sockets.sockets.get(member.socketId);
        old?.emit('session:replaced');
        old?.disconnect(true);
      }
      member.socketId = socket.id;
      member.lastSeen = Date.now();
      // a fresh connection starts with live voice off, so others never wait on a phone that isn't in it
      room.dropLive(member.id);
      member.hasReady = socket.data.hasReady === true;
      member.hasTwists = socket.data.hasTwists === true;
      member.hasRang = socket.data.hasRang === true;
      member.games = Array.isArray(socket.data.games) ? [...(socket.data.games as string[])] : [];
      member.hasPairs = socket.data.hasPairs === true;
      member.hasCoins = socket.data.hasCoins === true;
      member.hasExtras = socket.data.hasExtras === true;
      socket.join(room.code);
      seat = next;
    };

    const current = (): Seat => {
      if (!seat) throw new GameError('Join a room first');
      // a hidden admin only watches: every action waits for "Show me to everyone"
      if (seat.room.unseen.includes(seat.member)) throw new GameError(ADMIN_WATCH_TEXT.first);
      // the host may have removed this player since
      if (!seat.room.members.includes(seat.member)) {
        seat = null;
        throw new GameError('You were removed from this room');
      }
      return seat;
    };

    /** for reading only (the chat list, the cards after a game): a hidden admin's seat counts too */
    const looking = (): Seat => (seat && seat.room.unseen.includes(seat.member) ? seat : current());

    /** a hidden admin goes without a word to anyone; false: this connection isn't one */
    const leaveUnseen = (): boolean => {
      if (!seat || !seat.room.unseen.includes(seat.member)) return false;
      seat.room.dropUnseen(seat.member.id);
      detach();
      return true;
    };

    /** going hidden in a cup's match room: out of that cup's voice, so its list doesn't show them */
    const quitCupVoice = (room: Room) => {
      const cup = room.cupMatch?.cupId;
      if (!cup || !user || !cupVoice.leave(cup, user.id, socket.id)) return;
      void socket.leave(cupVoiceRoom(cup));
      cupVoiceSync([cup]);
    };

    /** for game moves: the member and the game seat they play for (their own, or their side's owner's while sharing one) */
    const actor = (): Seat & { seatId: string } => {
      const s = current();
      return { ...s, seatId: s.room.seatOf(s.member.id) };
    };

    /** the game on at this seat's table lets moves come faster than other events (null: the usual limit) */
    const fastMoveRate = (): number | null => {
      const g = seat?.room.plugged;
      return g && isPlugged(g.config.game) ? (moduleOf(g.config.game).moveRate ?? null) : null;
    };

    const on = (event: string, handler: (p: Payload) => object | void | Promise<object | void>) => {
      socket.on(event, async (raw: unknown, ack?: unknown) => {
        const reply: Reply = typeof ack === 'function' ? (ack as Reply) : () => {};
        try {
          const now = Date.now();
          const fast = event === 'game:move' ? fastMoveRate() : null;
          const log = fast ? moveHits : hits;
          while (log.length > 0 && now - log[0] > RATE_WINDOW_MS) log.shift();
          // a phone that stopped reading its answers is cut before they pile up in memory
          if (queuedChars(socket) > MAX_QUEUED_BYTES) return socket.conn.close(true);
          if (log.push(now) > (fast ?? RATE_MAX_EVENTS)) {
            if (log.length > (fast ?? RATE_MAX_EVENTS) * FLOOD_CUT) return cutFlood(socket, ip, now);
            throw new GameError('Too fast, slow down');
          }
          // shutting down: the next server carries on from the final save
          if (frozen) throw new GameError(SERVER_RESTART_TEXT.en);
          reply({ ok: true, ...((await handler(asPayload(raw))) ?? {}) });
          // a hidden admin never keeps a forgotten lobby open
          if (seat && !seat.room.unseen.includes(seat.member)) seat.room.activeAt = now;
        } catch (err) {
          if (!(err instanceof GameError)) console.error(`[${event}]`, err);
          reply({ ok: false, error: err instanceof GameError ? err.message : 'Something went wrong' });
        }
      });
    };

    /** one room at a time: an old lobby or watcher seat elsewhere is given up; a game you're playing must be finished or left */
    const releaseOthers = (target: Room | null) => {
      const old: Seat[] = [];
      // a hidden admin's seat is given up below, once nothing else refuses
      const unseen = seat && rooms.isOpen(seat.room) && seat.room.unseen.includes(seat.member) ? seat : null;
      // a seat taken away (removed, or the room closed by an admin) is simply let go
      if (seat && !unseen && (!rooms.isOpen(seat.room) || !seat.room.members.includes(seat.member))) detach();
      if (seat && !unseen && seat.room !== target) old.push(seat);
      const other = user ? rooms.roomOfUser(user.id) : null;
      if (other && other !== target && !old.some((o) => o.room === other)) {
        old.push({ room: other, member: other.members.find((m) => m.userId === user!.id)! });
      }
      for (const { room, member } of old) {
        if (member.socketId && member.socketId !== socket.id) {
          throw new GameError(`You're already in room ${room.code} on another device or tab. Leave it there first`);
        }
        const seat = room.seatOf(member.id);
        if (room.phase === 'playing' && room.table?.order.includes(seat) && room.inPlay(seat)) {
          throw new GameError(`You're in a game in room ${room.code}. Finish it or leave it first`);
        }
      }
      // nobody is told that a hidden admin went, in the room they are entering either
      if (unseen && seat === unseen) leaveUnseen();
      for (const { room, member } of old) {
        if (seat?.member === member) detach();
        afterExit(room, room.removeMember(member.id), [room.note('room', `${member.name} left`)]);
      }
      if (pendingIn && pendingIn !== target && pendingIn.dropWatchRequests(socket.id)) broadcast(pendingIn);
    };

    // an admin can turn guest play off; guests already in a room keep their seat
    const assertMayPlay = () => {
      if (!user && hooks.guestsAllowed && !hooks.guestsAllowed()) {
        // this app may have missed the switch: it shows the log-in card straight away
        socket.emit('server:info', serverInfo());
        throw new GameError('Guest play is off right now. Log in to play');
      }
    };

    /** maintenance: no new rooms and no joining (rejoins still work) */
    const assertNotMaintenance = () => {
      if (switches.maintenanceOn) throw new GameError(SWITCH_TEXT.maintenance);
    };

    on('room:create', async (p) => {
      assertMayPlay();
      assertNotMaintenance();
      const name = nameFrom(p);
      // the game tapped on the home grid; older apps don't send it
      const game = (p as { game?: unknown } | undefined)?.game;
      const kind: GameKind = typeof game === 'string' && GAME_CATALOG.some((g) => g.kind === game) ? (game as GameKind) : 'bluff';
      if (!switches.enabled(kind)) throw new GameError(SWITCH_TEXT.disabled(kind));
      // the account is read first: nothing waits between letting other rooms go and taking this one (two tabs can't make two rooms)
      const account = await accountOf(user);
      releaseOthers(null);
      // full: the lobby nobody has touched for longest makes room
      const idle = rooms.full ? rooms.idlest(Date.now() - IDLE_LOBBY_MS) : null;
      if (idle) closeIdleLobby(idle);
      const next = rooms.create(name, account, ip);
      if (kind !== 'bluff' || game === 'bluff') next.room.config = { ...next.room.config, game: kind };
      // an admin's option defaults for this game, checked like any lobby setting
      const defaults = switches.defaultsOf(kind);
      if (defaults) next.room.config = parseConfig({ ...next.room.config, opts: { ...next.room.config.opts, ...defaults } });
      hooks.gameStats?.created(kind);
      if (next.room.config.game === 'wordhunt') warmDictionary();
      attach(next);
      // nobody else is in a new room yet, so there is nothing to announce
      publish(next.room, []);
      return { code: next.room.code, token: next.member.token };
    });

    /** an account waits by account before asking again; a guest by network and name */
    const requestKey = (name: string) => (user ? `u:${user.id}` : `g:${ip}:${name.toLowerCase()}`);
    const watchFlag = (p: Payload) => (p.watch === undefined ? false : parseFlag(p.watch, 'Watch'));

    /** watch: sit out and watch (lobby); once a game is on, every join is a request to the host */
    const joinRoom = async (room: Room, name: string, watch: boolean) => {
      // read before letting other rooms go, so another tab can't take a room in between
      const account = await accountOf(user);
      if (!rooms.isOpen(room)) throw new GameError('Room not found');
      releaseOthers(room);
      // a game is running: ask the host first; they answer from their requests list
      if (room.needsApproval) {
        room.requestWatch(name, account, socket.id, requestKey(name));
        pendingIn = room;
        broadcast(room);
        return { code: room.code, pending: true };
      }
      const next = rooms.join(room.code, name, account, watch);
      attach(next);
      const joined = next.member.watching ? `${next.member.name} is watching` : `${next.member.name} joined`;
      publish(next.room, [next.room.note('room', joined)]);
      return { code: next.room.code, token: next.member.token };
    };

    /** voted out of this room lately: kept out; a locked room needs its PIN (not for an account already in it) */
    const assertMayEnter = (room: Room, name: string, pin: unknown, checkPin: boolean) => {
      const left = room.bannedMs(banKeys(user?.id ?? null, ip, name));
      if (left > 0) throw new GameError(`You were voted out of this room. Try again in ${Math.ceil(left / 60_000)} min`);
      if (!checkPin || !room.pin || (user && room.members.some((m) => m.userId === user.id))) return;
      pins.check(ip, parseJoinPin(pin), room.pin, Date.now(), room.code);
    };

    /** a guest who logged in at the table keeps the seat, now as their account (in the lobby); the lines to say in the room */
    const signInSeat = async ({ room, member }: Seat, stillReady = false): Promise<Announcement[]> => {
      if (!user || member.userId || member.bot || room.phase !== 'lobby' || room.cupMatch) return [];
      const account = await accountOf(user);
      try {
        assertMayEnter(room, user.displayName, undefined, false);
        releaseOthers(room);
      } catch (err) {
        // the account can't sit here now (voted out, or busy in another room): the seat stays a guest's, and only they hear why
        if (!(err instanceof GameError)) throw err;
        socket.emit('announce', room.note('room', err.message));
        return [];
      }
      const { name: was, ready } = member;
      if (!account || !room.signIn(member, user.displayName, account)) return [];
      if (stillReady) member.ready = ready;
      return was === member.name ? [] : [room.note('room', `${was} logged in as ${member.name}`)];
    };
    // the next game's start asks for every seat, whoever taps it (signInSeats)
    socket.data.signInSeat = () => (seat ? signInSeat(seat, true) : Promise.resolve([]));

    on('room:join', async (p) => {
      assertMayPlay();
      assertNotMaintenance();
      const code = parseCode(p.code);
      const name = nameFrom(p);
      // after a restart the room may still be only in the database
      // a network with too many wrong codes is refused before any lookup; a code that is no room counts
      await codes.look(ip, async () => {
        await freshRoom(code);
        return rooms.peek(code) !== null;
      });
      const room = rooms.get(code);
      assertMayEnter(room, name, p.pin, true);
      return joinRoom(room, name, watchFlag(p));
    });

    // straight from the Friends list: join or watch their room in the lobby, ask the host once a game is on
    on('friend:join', async (p) => {
      if (!user) throw new GameError('Log in to join friends');
      assertNotMaintenance();
      const friendId = parseUserId(p.userId);
      const watch = watchFlag(p);
      tapFriendAsk(user.id);
      if (!hooks.areFriends || !(await hooks.areFriends(user.id, friendId))) throw new GameError('You can only join friends');
      const room = rooms.roomOfUser(friendId);
      if (!room) throw new GameError('Your friend is not in a room right now');
      if (room === seat?.room) throw new GameError("You're already in this room");
      // never straight in: the friend gets a card and says yes or no (lobby or game)
      const friend = room.members.find((m) => m.userId === friendId);
      if (!friend) throw new GameError('Your friend is not in a room right now');
      // the friend says yes or no, so no PIN; a vote ban still holds
      assertMayEnter(room, user.displayName, undefined, false);
      releaseOthers(room);
      room.requestWatch(user.displayName, await accountOf(user), socket.id, requestKey(user.displayName), { askedOf: friend.id, watch });
      pendingIn = room;
      broadcast(room);
      return { code: room.code, pending: true, askedOf: friend.name };
    });

    // admin Rooms: watch any room (no PIN, no host's yes); always a watcher seat, never a playing one
    on('admin:watch', async (p) => {
      const token = socket.data.token as string | undefined;
      if (!user || !token || !hooks.isAdmin || !(await hooks.isAdmin(token))) throw new GameError('Admins only');
      const code = parseCode(p.code);
      await freshRoom(code);
      const room = rooms.get(code);
      if (seat?.room === room && (room.members.includes(seat.member) || room.unseen.includes(seat.member))) return { code: room.code, token: seat.member.token };
      const account = await accountOf(user);
      if (!account || !rooms.isOpen(room)) throw new GameError('Room not found');
      releaseOthers(room);
      // their own ask to watch goes; only then does the host's list move
      if (room.dropWatchRequests(socket.id)) {
        pendingIn = null;
        broadcast(room);
      }
      // seated here the usual way on another device: that seat stays what it is
      if (room.members.some((m) => m.userId === user.id)) throw new GameError('Your account is already in this room');
      // hidden (ADMIN_WATCH): no note, no list, no count; their hidden seat from another tab is taken over
      const member = room.unseen.find((m) => m.userId === user.id) ?? room.addUnseen(user.displayName, account);
      quitCupVoice(room);
      attach({ room, member });
      sendView(room, member);
      return { code: room.code, token: member.token };
    });

    // an admin who came in hidden shows themselves to everyone as a watcher (on), or hides again (off)
    on('admin:show', (p) => {
      const show = parseFlag(p.on, 'Show');
      if (!seat || !seat.member.adminSeat) throw new GameError('Admins only');
      const { room, member } = seat;
      if (!rooms.isOpen(room) || (!room.members.includes(member) && !room.unseen.includes(member))) throw new GameError('You were removed from this room');
      if (show) {
        if (room.showAdmin(member.id)) publish(room, [room.note('room', `${member.name} is watching`)]);
        return;
      }
      const events = room.hideAdmin(member.id);
      if (!events) return;
      quitCupVoice(room);
      // for everyone else they left; a room with nobody else in it closes
      afterExit(room, events, [room.note('room', `${member.name} left`)]);
      if (room.vote && rooms.isOpen(room) && room.hasPeople) settleVote(room);
    });

    on('room:rejoin', async (p) => {
      const code = parseCode(p.code);
      const token = parseToken(p.token);
      const mine = () => !!rooms.peek(code)?.members.some((m) => m.token === token) || !!rooms.peek(code)?.unseen.some((m) => m.token === token);
      // after a restart (or a deploy overlap) the room may still be only in the database
      // a seat that is here is no guess: it comes back even while its network waits; a token that is no seat counts as a wrong code
      if (mine()) await freshRoom(code);
      else
        await codes.look(ip, async () => {
          await freshRoom(code);
          return mine();
        });
      const next = rooms.rejoin(code, token);
      // an account's seat opens only for that account: knowing its seat token is not enough
      if (next.member.userId && next.member.userId !== user?.id) throw new GameError('Your seat in this room is gone');
      if (next.room.unseen.includes(next.member)) {
        // a hidden seat is an admin's only: one who isn't any more loses it
        const login = socket.data.token as string | undefined;
        if (!login || !hooks.isAdmin || !(await hooks.isAdmin(login))) {
          next.room.dropUnseen(next.member.id);
          throw new GameError('Your seat in this room is gone');
        }
        if (!next.room.unseen.includes(next.member)) throw new GameError('Your seat in this room is gone');
        // back without a word: nobody else's screen moves
        attach(next);
        sendView(next.room, next.member);
        return { code: next.room.code };
      }
      attach(next);
      publish(next.room, await signInSeat(next));
      return { code: next.room.code };
    });

    // mid-game this is a forfeit: the player loses and still pays a stake
    on('room:leave', () => {
      // a hidden admin just goes: no note, nothing changes for anyone
      if (leaveUnseen()) return;
      const { room, member, seatId } = actor();
      // a player who already finished just leaves: no forfeit
      const inGame = room.phase === 'playing' && !!room.table?.order.includes(seatId) && room.inPlay(seatId);
      // a shared seat plays on with the partner still here
      const playsOn = inGame && room.playsOnWithout(member.id);
      if (inGame && !playsOn) hooks.gameStats?.forfeit(kindOf(room), 'left');
      const events = room.removeMember(member.id);
      detach();
      const note = room.note('room', playsOn ? `${member.name} left the game. ${room.nameOf(seatId)} plays on` : inGame ? `${member.name} left the game` : `${member.name} left`);
      afterExit(room, events, [inGame && !playsOn ? { ...note, forfeit: { playerId: seatId, name: member.name, reason: 'left' } } : note]);
      // a voter leaving may settle the remove vote
      if (room.vote && rooms.isOpen(room) && room.hasPeople) settleVote(room);
    });

    on('room:cancelRequest', () => {
      if (pendingIn?.dropWatchRequests(socket.id)) broadcast(pendingIn);
      pendingIn = null;
    });

    // the host lets someone watch the game in progress, or not
    on('room:admit', (p) => {
      const { room, member } = current();
      const accept = parseFlag(p.accept, 'Answer');
      const req = room.takeWatchRequest(member.id, parseMemberId(p.requestId), accept);
      if (!accept) {
        io.to(req.socketId).emit('watch:denied', { code: room.code });
        broadcast(room);
        return;
      }
      admit(room, req);
    });

    on('room:config', (p) => {
      const { room, member } = current();
      const parsed = parseConfig(p);
      const switching = (parsed.game ?? 'bluff') !== kindOf(room);
      // switching to a game an admin turned off is refused; staying on it is not
      if (switching && !switches.enabled(parsed.game ?? 'bluff')) throw new GameError(SWITCH_TEXT.disabled(parsed.game ?? 'bluff'));
      // so is a paid choice that is off or closed today; one left from when this game was picked before just goes
      const config = switching ? withoutClosed(parsed) : parsed;
      const had = paidChoices(room.config);
      for (const kind of paidChoices(config)) if (!had.includes(kind)) assertChoiceOpen(kind);
      // rev: the settings version this app saw (older apps send none)
      const { stakeLowered, readyAgain } = room.setConfig(member.id, config, parseRev(p.rev));
      if (room.config.game === 'wordhunt') warmDictionary();
      const notes = stakeLowered ? [room.note('room', stakeLoweredText(room))] : [];
      if (readyAgain) notes.push(room.note('room', 'Settings changed: tap Ready again'));
      publish(room, notes);
    });

    // lobby: ready to start, or not yet (wait a minute); the host's Start opens once every other person is ready
    // host buzzes the players who aren't ready: their phones vibrate (10 s cooldown)
    on('room:nudge', () => {
      const { room, member } = current();
      const waiting = room.nudge(member.id);
      for (const m of waiting) if (m.socketId) io.to(m.socketId).emit('room:nudged', { from: member.name });
      return { count: waiting.length };
    });

    on('room:ready', async (p) => {
      const ready = parseFlag(p.ready, 'Ready');
      // each call sends the room to everyone: a few in a short while
      const tapped = current();
      tapped.room.tapCheap(tapped.member.id, 'ready');
      // logged in (or came over from the other app) while a game was on: the guest's seat becomes their account's now
      const lines = await signInSeat(current());
      const { room, member } = current();
      room.setReady(member.id, ready);
      const others = room.players().filter((m) => !m.bot && m.id !== room.hostId);
      const everyone = member.ready && others.length > 0 && room.waitingFor().length === 0;
      publish(room, everyone ? [...lines, room.note('room', 'Everyone is ready ✅')] : lines);
    });

    // fee: the game's price as the host's app showed it (older apps send nothing)
    on('room:start', async (p) => {
      await signInSeats(current().room);
      const { room, member } = current();
      // the cup starts its matches by itself once everyone is here
      if (room.cupMatch) throw new GameError(CUP_TEXT.roomLocked);
      room.assertCanStart(member.id);
      assertSettingsSeen(room, member, p.rev);
      assertPriceShown(room, member, p.fee);
      // a shutdown waits for it, so coins taken for it are never left behind
      await track(startGame(room, member, 'Game started'));
    });

    on('room:rematch', async (p) => {
      const { room, member } = current();
      // before the table is cleared, so the result page stays with the new price on it
      assertSettingsSeen(room, member, p.rev);
      assertPriceShown(room, member, p.fee);
      room.rematch(member.id);
      try {
        await signInSeats(room);
        room.assertCanStart(member.id);
        await track(startGame(room, member, 'Rematch'));
      } catch (err) {
        // can't deal again (e.g. someone is short of coins): everyone lands in the lobby instead
        broadcast(room);
        throw err;
      }
    });

    on('room:lobby', () => {
      const { room, member } = current();
      const wasPlaying = room.phase === 'playing';
      // a staked table before anyone is 1st: Stop ends the game for everyone and every player's stake is lost
      const stakesLost = wasPlaying && room.stopEndsAll;
      // staked tables, cups and rated chess: Stop from someone still playing is their forfeit, and the rest play on
      if (wasPlaying && room.fairLocked) {
        // a shared seat's Stop gives up the seat, like any move for it
        const seat = room.seatOf(member.id);
        if (!room.table!.order.includes(seat) || !room.inPlay(seat)) throw new GameError(STRICT_STOP_TEXT);
        if (!stakesLost) {
          afterMove(room, room.forfeit(seat), [forfeitNote(room, seat, member.name, 'stopped')]);
          return;
        }
      }
      // checked before anything is saved: a Stop that's refused settles no coins
      // (a staked table keeps its own rule: a player may end it as soon as the host is offline)
      room.assertCanStop(member.id, stakesLost ? 0 : undefined);
      // a player ended it because the host was away: the line says so, and a host still playing comes last, not them
      const hostAway = wasPlaying && !stakesLost && member.id !== room.hostId;
      const blame = hostAway ? room.stopBlame(member.id) : member.id;
      const stoppedText = hostAway ? `${member.name} stopped the game: the host was away` : `${member.name} stopped the game`;
      const endedText = stakesLost ? stakesLostText(member.name, room.table!.config.stake) : `${stoppedText}. No coins moved`;
      if (wasPlaying) room.recordStep([stakesLost ? endedText : stoppedText], []);
      // snapshot before the game is cleared; a stopped game moves no coins
      // (stakesLost: every player's held stake is taken instead of given back)
      const notes = wasPlaying ? [room.note('room', room.stopLine(endedText))] : [];
      const record = wasPlaying ? room.snapshot('ended_early') : null;
      if (record && stakesLost) record.stakesLost = true;
      // whoever stops a game comes last in rank
      if (record) record.stoppedBy = blame;
      saveGame(room, record);
      room.backToLobby(member.id);
      publish(room, notes);
      // anyone still waiting to watch can simply come in now
      for (const req of room.takeAllWatchRequests()) admit(room, req);
    });

    // yourself, or (host only) anyone else in the room
    on('room:watch', (p) => {
      const { room, member } = current();
      const watching = parseFlag(p.watching, 'Watching');
      const targetId = p.memberId === undefined ? member.id : parseMemberId(p.memberId);
      room.tapSeatMove(member.id);
      const target = room.setWatching(member.id, targetId, watching);
      const now = watching ? 'watching' : 'playing';
      const text = target === member ? `${target.name} is ${now}` : `${member.name} moved ${target.name} to ${now}`;
      publish(room, [room.note('room', text)]);
    });

    // the host seats a bot; with bots the stake is capped
    on('room:addBot', () => {
      const { room, member } = current();
      const { bot, stakeLowered } = bots.add(room, member.id);
      const notes = [room.note('room', `${member.name} added ${bot.name} 🤖`)];
      if (stakeLowered) notes.push(room.note('room', stakeLoweredText(room)));
      publish(room, notes);
    });

    on('room:slot', (p) => {
      const { room, member } = current();
      room.moveToSlot(member.id, parseSlot(p.slot));
      broadcast(room);
    });

    on('room:swap', (p) => {
      const { room, member } = current();
      room.tapSeatMove(member.id);
      const target = room.askSwap(member.id, parseMemberId(p.memberId));
      // 2v2 swaps places, Pair up swaps sides
      const what = room.pairsOn ? 'sides' : 'places';
      // bots always say yes
      if (target.bot) {
        const stake = room.config.stake;
        room.answerSwap(target.id, member.id, true);
        const notes = [room.note('room', `${member.name} and ${target.name} swapped ${what}`)];
        if (room.config.stake < stake) notes.push(room.note('room', stakeLoweredText(room)));
        publish(room, notes);
        return;
      }
      publish(room, [room.note('room', `${member.name} asked ${target.name} to swap ${what}`)]);
    });

    on('room:swapAnswer', (p) => {
      const { room, member } = current();
      const accept = parseFlag(p.accept, 'Answer');
      const what = room.pairsOn ? 'sides' : 'places';
      const stake = room.config.stake;
      const from = room.answerSwap(member.id, parseMemberId(p.memberId), accept);
      const notes = [room.note('room', accept ? `${from.name} and ${member.name} swapped ${what}` : `${member.name} said no to swapping`)];
      // Pair up: a bot may now play a seat of its own
      if (room.config.stake < stake) notes.push(room.note('room', stakeLoweredText(room)));
      publish(room, notes);
    });

    // shared seats: move yourself to a side with room
    on('room:side', (p) => {
      const { room, member } = current();
      const lowered = room.moveToSide(member.id, parseSide(p.side));
      publish(room, lowered ? [room.note('room', stakeLoweredText(room))] : []);
    });

    // shared seats: the host deals everyone onto the sides at random
    on('room:pairs', () => {
      const { room, member } = current();
      const lowered = room.shufflePairs(member.id);
      const notes = [room.note('room', `${member.name} shuffled the pairs`)];
      if (lowered) notes.push(room.note('room', stakeLoweredText(room)));
      publish(room, notes);
    });

    on('room:teams', () => {
      const { room, member } = current();
      room.shuffleTeams(member.id);
      publish(room, [room.note('room', `${member.name} shuffled the teams`)]);
    });

    on('room:host', (p) => {
      const { room, member } = current();
      const target = room.transferHost(member.id, parseMemberId(p.memberId));
      publish(room, [room.note('room', `${member.name} made ${target.name} the host`)]);
    });

    // the host picks, moves or takes back the co-host (memberId null); the co-host passes the role on or gives it up
    on('room:cohost', (p) => {
      const { room, member } = current();
      const { made, ended } = room.setCoHost(member.id, p.memberId === null ? null : parseMemberId(p.memberId));
      publish(room, made ? [room.note('room', COHOST_TEXT.made(made.name))] : ended ? [room.note('room', COHOST_TEXT.ended(ended.name))] : []);
    });

    on('room:end', () => {
      const { room, member } = current();
      afterMove(room, room.endGame(member.id));
    });

    // game over: everything one player put down, for the lie reveal (refused while the game runs or when lies are secret)
    on('room:plays', (p) => {
      const { room } = looking();
      return room.playsOf(parseMemberId(p.playerId));
    });

    on('room:saza', (p) => {
      const { room, member } = current();
      publish(room, room.pickSaza(member.id, parseSaza(p.badge)));
    });

    // Ludo looks picked on the phone: their gotis and dice for everyone, and the table's board when they're host; locked looks fall back to the free one
    on('ludo:look', (p) => {
      const { room, member } = current();
      const level = member.level ?? 1;
      const next = { board: ludoLookOk('board', p.board, level), goti: ludoLookOk('goti', p.goti, level), dice: ludoLookOk('dice', p.dice, level) };
      const was = member.ludoLook;
      if (was.board === next.board && was.goti === next.goti && was.dice === next.dice) return;
      member.ludoLook = next;
      // the pick is kept; past the limit the others see it with the room's next change
      room.tapCheap(member.id, 'ludoLook');
      broadcast(room);
    });

    // looks picked on the phone for every game with looks (watchers too); shown in the room's game as their level allows, so only a change there is sent
    on('game:looks', (p) => {
      const { room, member } = current();
      if (!room.setGameLooks(member.id, parseGameLooks(p))) return;
      // the picks are kept; past the limit the others see them with the room's next change
      room.tapCheap(member.id, 'looks');
      broadcast(room);
    });

    // host locks the room with a 4-digit PIN, changes it, or unlocks it (pin null)
    on('room:pin', (p) => {
      const { room, member } = current();
      const pin = parsePin(p.pin);
      room.tapCheap(member.id, 'pin');
      const was = room.pin;
      room.setPin(member.id, pin);
      if (was === pin) return broadcast(room);
      const text = pin ? (was ? `🔒 ${member.name} changed the room PIN` : `🔒 ${member.name} locked the room with a PIN`) : `🔓 ${member.name} unlocked the room`;
      publish(room, [room.note('room', text)]);
    });

    // a seated player starts a vote to remove someone; their own yes counts
    // (a partner on a shared seat counts as seated)
    on('room:voteRemove', (p) => {
      const { room, member } = current();
      // the host's answer window scales with the vote's (tests run short votes)
      const target = room.startVote(member.id, parseMemberId(p.target), Date.now(), voteMs, Math.round((REMOVE_VOTE.approveMs * voteMs) / REMOVE_VOTE.ms));
      armVote(room);
      publish(room, [voteNote(room, 'started', target, member.name)]);
      // a lone voter's yes already asks the host
      settleVote(room);
    });

    on('room:vote', (p) => {
      const { room, member } = current();
      room.castVote(member.id, parseFlag(p.yes, 'Vote'));
      if (!settleVote(room)) broadcast(room);
    });

    // the host removes (yes) or keeps (no) someone everyone voted to remove
    on('room:voteApprove', (p) => {
      const { room, member } = current();
      const res = room.approveVote(member.id, parseFlag(p.yes, 'Answer'));
      clearVoteTimer(room);
      const byName = room.members.find((m) => m.id === res.by)?.name ?? 'Someone';
      if (res.outcome === 'passed') voteOut(room, res.target, byName);
      else publish(room, [voteNote(room, 'declined', res.target, byName)]);
    });

    // host lets watchers chat and talk, or mutes them; any time
    on('room:watchTalk', (p) => {
      const { room, member } = current();
      const talk = parseFlag(p.on, 'Watchers can talk');
      room.tapCheap(member.id, 'watchTalk');
      if (!room.setWatchTalk(member.id, talk)) return broadcast(room);
      publish(room, [room.note('room', talk ? WATCH_TALK_TEXT.on(member.name) : WATCH_TALK_TEXT.off(member.name))]);
    });

    on('room:kick', (p) => {
      const { room, member } = current();
      const { kicked, events } = room.hostKick(member.id, parseMemberId(p.memberId));
      if (kicked.socketId) {
        const target = io.sockets.sockets.get(kicked.socketId);
        target?.leave(room.code);
        target?.emit('room:kicked', { code: room.code });
      }
      refundRemoved(room, kicked);
      afterExit(room, events, [room.note('room', `${kicked.name} was removed by the host`)]);
    });

    on('friend:invite', async (p) => {
      const { room, member } = current();
      if (!user) throw new GameError('Log in to invite friends');
      if (room.cupMatch) throw new GameError(CUP_TEXT.roomLocked);
      const friendId = parseUserId(p.userId);
      tapFriendAsk(user.id);
      if (!hooks.areFriends || !(await hooks.areFriends(user.id, friendId))) throw new GameError('You can only invite friends');
      // someone already in a room is never invited, whether it's this room or another one
      const theirRoom = rooms.roomOfUser(friendId);
      if (theirRoom === room) throw new GameError('Your friend is already in this room');
      if (theirRoom) throw new GameError('Your friend is already in another room');
      const now = Date.now();
      for (const [k, at] of invitedAt) if (now - at >= INVITE_GAP_MS) invitedAt.delete(k);
      const pair = `${user.id}:${friendId}`;
      if (invitedAt.has(pair)) throw new GameError('You just invited them. Try again in a few seconds');
      const invite: InviteEvent = { fromId: user.id, fromName: user.displayName, code: room.code, game: room.config.game };
      const sockets = presence.socketsOf(friendId);
      if (sockets.length > 0) {
        // the host's invite to a locked room carries the PIN (never in a push notification)
        const withPin: InviteEvent = room.pin && member.id === room.hostId ? { ...invite, pin: room.pin } : invite;
        for (const id of sockets) io.to(id).emit('invite', withPin);
        invitedAt.set(pair, now);
        return;
      }
      // offline: a notification on their phone, if they turned them on (and an admin hasn't switched them off)
      const on = hooks.pushInvitesOn?.() ?? false;
      const sent = on && hooks.pushInvite ? await hooks.pushInvite(friendId, invite) : 0;
      if (sent === 0) {
        throw new GameError(on ? "Your friend is offline and hasn't turned on notifications. Send the WhatsApp link instead" : 'Your friend is offline. Send the WhatsApp link instead');
      }
      invitedAt.set(pair, now);
      return { pushed: true };
    });

    // game moves are made for the seat: either partner of a shared seat moves for it
    on('game:play', (p) => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireGame().play(seatId, parseCardIds(p.cardIds), parseRank(p.rank), parseShield(p.shield)));
    });

    on('game:pass', () => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireGame().pass(seatId));
    });

    on('game:bluff', (p) => {
      const { room, member, seatId } = actor();
      room.markActive(seatId);
      const game = room.requireGame();
      const bet = room.checkBet(member, parseBet(p.bet));
      afterMove(room, game.callBluff(seatId, parsePlayId(p.playId), parseCardIndex(p.cardIndex), bet));
    });

    // Rang: one card (a colour for a wild, a player for a 7 with 7-0 on), pick, end the turn, say last card, or challenge a +4
    on('rang:play', (p) => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireRang().play(seatId, parseRangCardId(p.cardId), { color: parseRangColor(p.color), targetId: parseTargetId(p.targetId), extra: parseRangCardIds(p.extraIds) }));
    });

    on('rang:pick', () => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireRang().pick(seatId));
    });

    on('rang:pass', () => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireRang().pass(seatId));
    });

    on('rang:call', () => {
      const { room, seatId } = actor();
      afterMove(room, room.requireRang().call(seatId));
    });

    on('rang:challenge', () => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireRang().challenge(seatId));
    });

    // registry games (Ludo and after): one event for every move, { kind, move }; the game's module checks and plays it
    on('game:move', (p) => {
      const { room, member, seatId } = actor();
      const g = room.requirePlugged();
      const kind = g.config.game as Parameters<typeof moduleOf>[0];
      const move = parsePluggedMove(p, kind);
      room.markActive(seatId);
      // a cup match: giving up chess (an abort before both sides moved too) is that player's own forfeit, so the cup knows who
      const type = (move as { type?: unknown }).type;
      if (room.cupMatch && kind === 'chess' && (type === 'resign' || type === 'abort')) {
        if (type === 'resign' && room.gameId && member.userId) room.cupResign = { gameId: room.gameId, userId: member.userId };
        afterMove(room, room.forfeit(seatId), [forfeitNote(room, seatId, member.name, 'stopped')]);
        return;
      }
      afterMove(room, moduleOf(kind).move(g, seatId, move));
    });

    // Crazy 7: one card on the pile, pick from the deck, end the turn, or say last card
    on('c7:play', (p) => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireCrazy7().play(seatId, parseCardId(p.cardId), parseSuit(p.suit)));
    });

    on('c7:pick', () => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireCrazy7().pick(seatId));
    });

    on('c7:pass', () => {
      const { room, seatId } = actor();
      room.markActive(seatId);
      afterMove(room, room.requireCrazy7().pass(seatId));
    });

    on('c7:call', () => {
      const { room, seatId } = actor();
      afterMove(room, room.requireCrazy7().call(seatId));
    });

    // the card goes back only to this player (and their partners at a shared seat); everyone else just learns a peek happened
    on('game:peek', (p) => {
      const { room, member, seatId } = actor();
      const playId = parsePlayId(p.playId);
      const cardIndex = parseCardIndex(p.cardIndex) ?? -1;
      const card = room.requireGame().peek(seatId, playId, cardIndex);
      const peeked: SeatPeekEvent = { by: member.id, playId, cardIndex, card };
      for (const m of room.seatPeople(seatId)) if (m !== member && m.socketId) io.to(m.socketId).emit('game:peeked', peeked);
      publish(room, [room.note('room', `${member.name} used a peek 🔍`)]);
      return { card };
    });

    on('chat:send', (p) => {
      const { room, member } = current();
      const { kind, index, on } = parseChat(p, room.config.game);
      if (!switches.chat().quick) throw new GameError(SWITCH_TEXT.quickChat);
      room.assertCanTalk(member.id);
      const event = room.chat(member.id, kind, index, on);
      const line = chatSetOf(room.config.game).messages[index];
      return talk(room, member, kind === 'message' ? 'ready' : 'emoji', () => {
        io.to(room.code).emit('chat', event);
        // Quick Chat lines go into the room's chat list too
        if (kind === 'message' && !on) io.to(room.code).emit('room:msg', room.addMessage(member.id, line, true));
      });
    });

    // room chat: type a line; everyone in the room gets it in their list
    on('room:say', (p) => {
      const { room, member } = current();
      if (!switches.chat().room) throw new GameError(SWITCH_TEXT.roomChat);
      room.assertCanTalk(member.id);
      // blocked words show as *** for everyone, and are kept that way
      const text = switches.words.mask(parseRoomText(p.text));
      room.tapChat(member.id);
      return talk(room, member, 'typed', () => {
        io.to(room.code).emit('room:msg', room.addMessage(member.id, text, false, true));
      });
    });

    // the room's whole chat list, for someone who just came in or reconnected
    on('room:messages', () => {
      const { room } = looking();
      // the newest lines up to a fixed size: a room filled with long lines can't be asked for again and again
      let chars = 0;
      let from = room.messages.length;
      while (from > 0 && (chars += room.messages[from - 1].text.length + 80) <= CHAT_LIST_CHARS) from--;
      return { messages: room.messages.slice(from) };
    });

    // an emoji flies from one person to another; everyone in the room sees it
    on('chat:throw', (p) => {
      const { room, member } = current();
      const { to, index } = parseThrow(p);
      room.assertCanTalk(member.id);
      const event = room.throwAt(member.id, to, index);
      return talk(room, member, 'emoji', () => {
        io.to(room.code).emit('throw', event);
        room.noteHit(event);
      });
    });

    // paid extras: each says the price its app showed, and answers with the coins left
    // a sound button: everyone in the room hears it, one at a time
    on('room:sound', (p) => {
      const { room, member } = current();
      const index = parseSound(p.index);
      if (!switches.chat().quick) throw new GameError(SWITCH_TEXT.quickChat);
      room.assertCanTalk(member.id);
      const price = extraCost(room, member, 'sound', p.price);
      room.tapChat(member.id);
      const wait = () => (Date.now() - (room.soundAt ?? 0) < SOUND_GAP_MS ? COIN_TEXT.soundWait : null);
      return sell(room, member, price, wait, () => {
        room.soundAt = Date.now();
        const sound: SoundEvent = { from: member.id, name: member.name, index };
        io.to(room.code).emit('sound', sound);
      });
    });

    // their own words across every screen, and in the room's chat list; not in cups or with a stake, nor over a fast game
    on('room:big', (p) => {
      const { room, member } = current();
      if (!switches.chat().room) throw new GameError(SWITCH_TEXT.roomChat);
      room.assertCanTalk(member.id);
      const text = switches.words.mask(parseBig(p.text));
      const price = extraCost(room, member, 'big', p.price);
      const refused = () => {
        if (room.strict) return COIN_TEXT.extraFriendly;
        if (room.phase === 'playing' && gameInfo(kindOf(room)).realtime) return COIN_TEXT.bigFast;
        return Date.now() - (room.bigAt ?? 0) < BIG_GAP_MS ? COIN_TEXT.bigWait : null;
      };
      const no = refused();
      if (no) throw new GameError(no);
      room.tapChat(member.id);
      return sell(room, member, price, refused, () => {
        room.bigAt = Date.now();
        const big: BigEvent = { from: member.id, name: member.name, text };
        io.to(room.code).emit('big', big);
        io.to(room.code).emit('room:msg', room.addMessage(member.id, text, false, true, true));
      });
    });

    // one emoji at everybody with a seat; the price is for each person hit
    on('chat:throwAll', (p) => {
      const { room, member } = current();
      const index = parseThrowIndex(p.index);
      if (!switches.chat().quick) throw new GameError(SWITCH_TEXT.quickChat);
      room.assertCanTalk(member.id);
      const hit = room.tableMates(member.id);
      if (hit.length === 0) throw new GameError(COIN_TEXT.throwNobody);
      const price = extraCost(room, member, 'throwAll', p.price, hit.length);
      room.tapChat(member.id);
      // someone left or got up while it was paid: they'd pay for a person who isn't there
      const gone = () => {
        const mates = room.tableMates(member.id);
        return hit.every((m) => mates.includes(m)) ? null : COIN_TEXT.extraLate;
      };
      return sell(room, member, price, gone, () => {
        for (const [i, m] of hit.entries()) {
          const t: ThrowEvent = { from: member.id, to: m.id, index, pack: 'all', ...(i > 0 && { delay: i * THROW_ALL_STEP_MS }) };
          io.to(room.code).emit('throw', t);
          room.noteHit(t);
        }
        publish(room, [room.note('room', EXTRA_NOTES.throwAll(member.name, THROWS[index]))]);
      });
    });

    // whoever threw at them last gets three of the same back
    on('chat:throwBack', (p) => {
      const { room, member } = current();
      if (!switches.chat().quick) throw new GameError(SWITCH_TEXT.quickChat);
      room.assertCanTalk(member.id);
      const price = extraCost(room, member, 'throwBack', p.price);
      const hit = room.hitOn(member.id);
      // someone else threw meanwhile: never at another person than the one on their card
      if (!hit || (p.to !== undefined && p.to !== hit.from.id)) throw new GameError(COIN_TEXT.throwBackLate);
      return sell(room, member, price, () => (room.members.includes(hit.from) ? null : COIN_TEXT.throwBackLate), () => {
        room.forgetHit(member.id, hit.at);
        for (let i = 0; i < THROW_BACK_COUNT; i++) {
          const t: ThrowEvent = { from: member.id, to: hit.from.id, index: hit.index, pack: 'back', ...(i > 0 && { delay: i * THROW_BACK_STEP_MS }) };
          io.to(room.code).emit('throw', t);
          room.noteHit(t);
        }
        publish(room, [room.note('room', EXTRA_NOTES.throwBack(member.name, hit.from.name, THROWS[hit.index]))]);
      });
    });

    // something the game on sells: back with one heart, that dart again, a radar
    on('extra:buy', (p) => {
      const { room, member, seatId } = actor();
      const kind = parseGameExtra(p.kind);
      const g = room.requirePlugged();
      const price = extraCost(room, member, kind, p.price);
      const tapped = saleOf(room)?.turn;
      const sale = () => {
        const on = saleOf(room);
        // another dart thrown while it was paid isn't the one they wanted back
        if (kind === 'rethrow' && on?.turn !== tapped) return null;
        return on && on.g === g && on.sale.kind === kind && g.order.includes(seatId) && on.sale.offer(g, seatId) ? on.sale : null;
      };
      const refused = () => (room.strict ? COIN_TEXT.extraFriendly : sale() ? null : COIN_TEXT.extraNotNow);
      return sell(room, member, price, refused, () => {
        room.markActive(seatId);
        afterMove(room, sale()!.buy(g, seatId));
      });
    });

    // live voice on or off: everyone's state says who's in it, so phones connect to and drop each other by themselves
    on('voice:live', (p) => {
      const { room, member } = current();
      const live = parseFlag(p.on, 'Live voice');
      // whether their mic is on, so everyone's seat shows it (older apps don't say: off)
      const mic = p.mic === undefined ? false : parseFlag(p.mic, 'Mic');
      if (live && switches.chat().voice === false) throw new GameError(SWITCH_TEXT.voice);
      if (live && room.cupMatch && switches.chat().cupVoice === false) throw new GameError(SWITCH_TEXT.cupVoice);
      // a few in a short while; turning voice off always works, and past the limit it is told only when it changed something
      const slow = !room.cheapOk(member.id, 'voice');
      if (live && slow) throw new GameError(SEAT_SLOW_TEXT);
      const was = room.isLive(member.id);
      room.setLive(member.id, live, mic);
      if (!slow || was) broadcast(room);
      const join: LiveVoiceJoin = { iceServers: live ? RTC_ICE_SERVERS : [] };
      return join;
    });

    // a live voice connection message goes straight to the one player it's for; only between two players in live voice
    on('rtc:signal', (p) => {
      const { room, member } = current();
      const { to, sdp } = parseRtcSignal(p);
      if (switches.chat().voice === false) throw new GameError(SWITCH_TEXT.voice);
      if (room.cupMatch && switches.chat().cupVoice === false) throw new GameError(SWITCH_TEXT.cupVoice);
      if (!room.isLive(member.id)) throw new GameError('Turn live voice on first');
      const target = room.members.find((m) => m.id === to);
      if (!target?.socketId || !room.isLive(to)) throw new GameError('They left live voice');
      const signal: RtcSignal = { from: member.id, sdp };
      io.to(target.socketId).emit('rtc:signal', signal);
    });

    // cups (src/cups/socket.ts): every cup:* event
    registerCupHandlers({
      socket,
      user,
      on,
      runner: () => hooks.cups?.runner() ?? null,
      rooms,
      switches,
      accountOf,
      attach,
      releaseOthers,
      publish,
      freshRoom,
      created: (kind) => hooks.gameStats?.created(kind),
      voice: cupVoice,
      voiceSync: cupVoiceSync,
      toSocket: (socketId, event, payload) => io.to(socketId).emit(event, payload),
      codes: { open: () => codes.assertOpen(ip), miss: () => codes.miss(ip) },
      unseenIn: () => (seat && seat.room.unseen.includes(seat.member) ? seat.room : null),
    });

    // coins for a friend, picked in the friends list (userId) or in this room (memberId)
    on('friend:gift', async (p) => {
      if (!user) throw new GameError('Log in to send coins');
      if (!hooks.giftCoins || !hooks.areFriends) throw new GameError('Coins are not available on this server');
      const amount = parseGift(p.amount);
      // coins stay put while the sender plays a staked game
      if (rooms.inStakedGame(user.id)) throw new GameError(STAKED_GAME_TEXT);
      let friendId: string;
      if (p.memberId !== undefined) {
        const target = current().room.members.find((m) => m.id === parseMemberId(p.memberId));
        if (!target?.userId) throw new GameError('Only logged-in friends can get coins');
        friendId = target.userId;
      } else {
        friendId = parseUserId(p.userId);
      }
      if (!(await hooks.areFriends(user.id, friendId))) throw new GameError('You can only send coins to friends');
      const res = await hooks.giftCoins(user.id, friendId, amount);
      // rooms show the new balances at once; in a shared room everyone sees the coins fly
      const fromRoom = rooms.roomOfUser(user.id);
      const toRoom = rooms.roomOfUser(friendId);
      const giver = fromRoom?.members.find((m) => m.userId === user.id);
      const taker = toRoom?.members.find((m) => m.userId === friendId);
      if (giver) giver.coins = res.fromCoins;
      // the stake held for the game they're playing still counts in what the table shows
      const held = toRoom?.phase === 'playing' && taker && toRoom.table?.order.includes(toRoom.seatOf(taker.id)) ? (toRoom.held.get(friendId) ?? 0) : 0;
      if (taker) taker.coins = res.toCoins + held;
      for (const r of new Set([fromRoom, toRoom])) if (r) broadcast(r);
      if (fromRoom && fromRoom === toRoom && giver && taker) {
        const gift: GiftEvent = { from: giver.id, to: taker.id, amount };
        io.to(fromRoom.code).emit('gift', gift);
      }
      const received: GiftReceived = { fromName: user.displayName, amount };
      for (const id of presence.socketsOf(friendId)) io.to(id).emit('gift:received', received);
      return { coins: res.fromCoins, giftLeft: res.giftLeft };
    });

    socket.on('disconnect', () => {
      try {
        dropped();
      } catch (err) {
        console.error('[disconnect]', err);
      }
    });
    const dropped = () => {
      cupVoiceSync(cupVoice.dropSocket(socket.id));
      if (user) {
        presence.remove(user.id, socket.id);
        if (!presence.isOnline(user.id)) {
          wentOffline.set(user.id, Date.now());
          hooks.markSeen?.(user.id).catch(() => {});
        }
      }
      if (pendingIn?.dropWatchRequests(socket.id)) broadcast(pendingIn);
      // a hidden admin's app closing changes nothing for anyone
      const unseen = !!seat && seat.room.unseen.includes(seat.member);
      const room = detach();
      // a voter going offline may settle the remove vote
      if (room && !unseen && !settleVote(room)) broadcast(room);
    };
  });

  /** text waiting in a connection's queue: the engine's own list and the socket under it */
  const queuedChars = (socket: Socket): number => {
    const conn = socket.conn as unknown as { writeBuffer?: { data?: unknown }[]; transport?: { socket?: { bufferedAmount?: number } } };
    const waiting = (conn.writeBuffer ?? []).reduce((n, p) => n + (typeof p.data === 'string' ? p.data.length : 0), 0);
    return waiting + (conn.transport?.socket?.bufferedAmount ?? 0);
  };
  /** cuts a flooding connection; a network cut FLOOD_STRIKES.max times in a while waits before it may connect again */
  const cutFlood = (socket: Socket, ip: string, now: number) => {
    const f = floods.get(ip) ?? { times: [], until: 0 };
    f.times = [...f.times.filter((t) => now - t < FLOOD_STRIKES.windowMs), now];
    if (f.times.length >= FLOOD_STRIKES.max) f.until = now + FLOOD_STRIKES.blockMs;
    floods.set(ip, f);
    // closed at once, what waits for it thrown away: a polite goodbye would wait for a reader that never reads
    socket.conn.close(true);
  };
  /** the server is full: a lobby nobody has touched for a while closes, and its people hear why */
  const closeIdleLobby = (room: Room) => {
    const kicked: RoomKickedEvent = { code: room.code, cup: IDLE_ROOM_TEXT };
    for (const m of room.members) {
      if (!m.socketId) continue;
      io.sockets.sockets.get(m.socketId)?.leave(room.code);
      io.to(m.socketId).emit('room:kicked', kicked);
    }
    tellUnseen(room, kicked);
    // a save is queued now; it finds the room closed and deletes its saved copy
    roomChanged(room);
    room.members = [];
    room.hostId = '';
    rooms.remove(room);
  };
  // connections that take what the room sends but never read it
  const queueTimer = setInterval(() => {
    const now = Date.now();
    for (const s of io.sockets.sockets.values()) if (queuedChars(s) > MAX_QUEUED_BYTES) s.conn.close(true);
    for (const [ip, f] of floods) if (f.until <= now && f.times.every((t) => now - t >= FLOOD_STRIKES.windowMs)) floods.delete(ip);
    for (const [ip, times] of connectedAt) if (times.every((t) => now - t >= 60_000)) connectedAt.delete(ip);
  }, QUEUE_CHECK_MS);
  queueTimer.unref();
  const timer = setInterval(() => {
    try {
      sweep();
    } catch (err) {
      console.error('[sweep]', err);
    }
  }, SWEEP_EVERY_MS);
  /** a room dropped mid-game by the idle sweep: saved as ended early (held stakes go back; the game's price is spent, like for anyone who walks out) and its timers let go */
  const sweptMidGame = (room: Room) => {
    let record: GameRecord | null = null;
    try {
      record = room.snapshot('ended_early');
    } catch {
      // nothing worth saving
      returnFees(room);
    }
    forgetGame(room);
    if (record) saveGame(room, record, true);
  };
  const sweep = (now = Date.now()) => {
    for (const room of rooms.sweep(now, sweptMidGame)) safe(room, 'sweep', () => broadcast(room));
    for (const [id, at] of wentOffline) if (now - at > OFFLINE_MEMORY_MS) wentOffline.delete(id);
    bots.prune();
    c7bots.prune();
    c7auto.prune();
    rangbots.prune();
    rangauto.prune();
    rangclock.prune();
    plugged.prune();
    clock.prune();
    guard.prune();
    pins.sweep();
    codes.sweep();
    for (const [id, times] of friendAsks) if (times.every((t) => now - t >= FRIEND_ASKS.ms)) friendAsks.delete(id);
  };
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      clearInterval(queueTimer);
      bots.stop();
      c7bots.stop();
      c7auto.stop();
      rangbots.stop();
      rangauto.stop();
      rangclock.stop();
      plugged.stop();
      for (const t of livePush.values()) clearTimeout(t);
      livePush.clear();
      for (const t of voteTimers.values()) clearTimeout(t);
      voteTimers.clear();
      clock.stop();
      guard.stop();
      unhook();
    },
    freeze: () => {
      frozen = true;
      for (const room of rooms.all()) freezeRoom(room);
    },
    sweep: (now?: number) => sweep(now),
    restarting: () => {
      const msg: ServerRestarting = { at: Date.now(), text: SERVER_RESTART_TEXT.en };
      io.emit('server:restarting', msg);
    },
    pending: () => [...inFlight],
    maxSocketsPerIp: () => Math.max(0, ...connections.values()),
    adminRooms: adminRoomOps({ io, rooms, forgetGame, saveGame, refundRemoved, afterExit }),
    cupRooms: {
      start: async (room, label) => {
        const by = room.members.find((m) => m.id === room.hostId) ?? room.players()[0];
        if (!by) throw new GameError('Nobody is here');
        await startGame(room, by, label);
      },
      publish: (room, notes) => publish(room, notes),
      stop: (room, note) => {
        if (room.phase !== 'playing') return;
        room.recordStep([note], []);
        const record = room.snapshot('ended_early');
        forgetGame(room);
        cupQuiet = room;
        try {
          saveGame(room, record);
        } finally {
          cupQuiet = null;
        }
        room.backToLobby(room.hostId);
        publish(room, [room.note('room', note)]);
      },
      close: (room, reason) => {
        if (!rooms.isOpen(room)) return;
        const record = room.phase === 'playing' ? room.snapshot('ended_early') : null;
        forgetGame(room);
        const kicked: RoomKickedEvent = { code: room.code, cup: reason };
        for (const m of room.members) {
          if (!m.socketId) continue;
          io.sockets.sockets.get(m.socketId)?.leave(room.code);
          io.to(m.socketId).emit('room:kicked', kicked);
        }
        tellUnseen(room, kicked);
        // a save is queued now; it finds the room closed and deletes its saved copy
        roomChanged(room);
        room.members = [];
        room.hostId = '';
        rooms.remove(room);
        if (record) {
          cupQuiet = room;
          try {
            saveGame(room, record);
          } finally {
            cupQuiet = null;
          }
        }
      },
      forfeit: (room, memberId) => {
        const m = room.members.find((x) => x.id === memberId);
        if (!m) return;
        afterMove(room, room.forfeit(memberId), [forfeitNote(room, memberId, m.name, 'left')]);
      },
    },
    signOut: (userId: string, token?: string) => {
      for (const id of presence.socketsOf(userId)) {
        const s = io.sockets.sockets.get(id);
        if (s && (token === undefined || s.data.token === token)) s.disconnect(true);
      }
    },
    /** a player changed their avatar, card back or table: their seat in any room shows it at once */
    coinsChanged: (userId: string, coins: number) => {
      const room = rooms.roomOfUser(userId);
      if (!room) return;
      // rescue coins never come while a stake is held, so this is all they have
      for (const m of room.members) if (m.userId === userId) m.coins = coins;
      broadcast(room);
    },
    lookChanged: (userId: string, look: PlayerLook) => {
      const room = rooms.roomOfUser(userId);
      const member = room?.members.find((m) => m.userId === userId);
      if (!room || !member) return;
      member.avatar = look.avatar;
      member.back = look.back;
      member.table = look.table;
      if (look.shop) member.shop = look.shop;
      if (look.name) member.name = look.name;
      broadcast(room);
    },
    pricesChanged: (before: CoinPrices, told = true) => {
      for (const room of rooms.all()) {
        const kind = kindOf(room);
        const was = room.cupMatch || !hooks.takeFees ? 0 : startPrice(before, room.config);
        const fee = priceFor(room);
        const gave = room.cupMatch || !hooks.takeFees ? 0 : startGive(before, room.config);
        const give = giveFor(room);
        // a game on carries on with what was paid; one an admin switched off isn't free, it just can't start; older apps show no prices
        if (room.cupMatch || (fee === was && give === gave) || room.phase === 'playing' || !switches.enabled(kind) || !room.members.some((m) => m.hasCoins)) continue;
        safe(room, 'prices', () => {
          const wasReady = told && fee > was && room.resetReady();
          // nobody is here right now: they see it when they come back
          if (!room.members.some((m) => m.socketId)) return;
          if (!told) return broadcast(room);
          const notes = [room.note('room', COIN_TEXT.price(gameName(kind), fee, give))];
          if (wasReady && room.phase === 'lobby') notes.push(room.note('room', 'Settings changed: tap Ready again'));
          publish(room, notes);
        });
      }
    },
    /** the admin turned live voice off for the whole app: every room drops it at once */
    voiceOff: (cupsOnly = false) => {
      cupVoiceSync(cupVoice.clear());
      for (const room of rooms.all()) {
        if (cupsOnly && !room.cupMatch) continue;
        const live = room.members.filter((m) => room.isLive(m.id));
        for (const m of room.members) room.dropLive(m.id);
        if (live.length > 0) broadcast(room);
      }
    },
  };
}
