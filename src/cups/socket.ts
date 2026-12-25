// Cup events on a connection (thin: the runner does the work); logged-in players only, every event acked.
import { GameError } from '../game.js';
import { warmDictionary } from '../games/wordhunt/dictionary.js';
import type { SocketUser } from '../models.js';
import { RTC_ICE_SERVERS } from '../config.js';
import { SWITCH_TEXT } from '../switches.js';
import { ADMIN_WATCH_TEXT, CUP_VOICE_TEXT, type CupRtcSignal, type CupView, type CupVoiceJoin } from '../types.js';
import { parseBoard, parseCupAction, parseCupCode, parseCupId, parseCupRtc, parseCupSettings, parseFlag, parseMatchId, parsePairs, parseSeedOrder, parseShownEntry, parseSideId, parseUserId } from '../validate.js';
import type { CupApp, CupSocketCtx, CupUser } from './model.js';
import { memberOf } from './rooms.js';
import { tableKey, type CupRunner } from './runner.js';
import { CUP_TEXT } from './text.js';
import { viewFor } from './view.js';
import { cupVoiceRoom } from './voice.js';

/** registers every cup:* event on one connection */
export function registerCupHandlers(ctx: CupSocketCtx): void {
  const { on, socket } = ctx;
  /** cups need accounts: none on a guest-only server, and a guest is asked to log in */
  const run = (): CupRunner => {
    const r = ctx.runner();
    if (!r) throw new GameError(CUP_TEXT.noAccounts);
    return r;
  };
  const me = (): SocketUser => {
    if (!ctx.user) throw new GameError(CUP_TEXT.logIn);
    return ctx.user;
  };
  const both = () => ({ r: run(), u: me() });
  /** the account as a cup shows it (avatar and level read now) */
  const cupUser = async (u: SocketUser): Promise<CupUser> => {
    const a = await ctx.accountOf(u);
    return { id: u.id, username: u.username, displayName: u.displayName, avatar: a?.avatar ?? null, level: a?.level ?? null };
  };
  /** this connection follows the cup's cup:update from now on */
  const follow = (cup: CupView) => {
    void socket.join(`cup:${cup.id}`);
    // who is online is for the people in the cup
    return { cup: viewFor(cup, ctx.user?.id) };
  };
  /** a lookup by a cup's code: refused while this network guessed too many codes, and a code that is no cup counts as a guess */
  const byCode = async <T>(look: () => Promise<T>): Promise<T> => {
    ctx.codes?.open();
    try {
      return await look();
    } catch (err) {
      if (err instanceof GameError && err.message === CUP_TEXT.notFound) ctx.codes?.miss();
      throw err;
    }
  };
  const app = (): CupApp => ({
    games: Array.isArray(socket.data.games) ? [...(socket.data.games as string[])] : [],
    hasRang: socket.data.hasRang === true,
  });

  // ---------- cup voice: one channel per cup, across its match rooms and its page ----------

  /** voice is on for the app and for cups (admin switches) */
  const voiceAllowed = () => {
    if (ctx.switches.chat().voice === false) throw new GameError(SWITCH_TEXT.voice);
    if (ctx.switches.chat().cupVoice === false) throw new GameError(SWITCH_TEXT.cupVoice);
  };
  /** the cup's host and players; it must be open on this server (cup:open first) */
  const voiceInfo = (id: string) => {
    const info = run().voiceInfo(id);
    if (!info) throw new GameError(CUP_TEXT.notFound);
    return info;
  };

  // into a cup's voice (or out of it, or the mic on or off): one cup's voice at a time per account
  on('cup:voice', async (p): Promise<CupVoiceJoin> => {
    const id = parseCupId(p.id);
    const on = parseFlag(p.on, 'Cup voice');
    const mic = p.mic === undefined ? false : parseFlag(p.mic, 'Mic');
    if (!ctx.user) throw new GameError(CUP_VOICE_TEXT.logIn);
    const u = ctx.user;
    if (!on) {
      if (ctx.voice.leave(id, u.id, socket.id)) ctx.voiceSync([id]);
      void socket.leave(cupVoiceRoom(id));
      return { iceServers: [], state: null };
    }
    voiceAllowed();
    // a hidden admin in one of this cup's match rooms is in nobody's voice list
    if (ctx.unseenIn?.()?.cupMatch?.cupId === id) throw new GameError(ADMIN_WATCH_TEXT.first);
    const info = voiceInfo(id);
    const a = await ctx.accountOf(u);
    const changed = ctx.voice.join(id, info, u.id, { socketId: socket.id, name: u.displayName, username: u.username, avatar: a?.avatar ?? null }, mic);
    for (const other of changed) if (other !== id) void socket.leave(cupVoiceRoom(other));
    await socket.join(cupVoiceRoom(id));
    ctx.voiceSync(changed);
    return { iceServers: RTC_ICE_SERVERS, state: ctx.voice.state(id) };
  });

  // a connection message straight to one other account in the same cup's voice
  on('cup:rtc', (p) => {
    const { id, to, sdp } = parseCupRtc(p);
    if (!ctx.user) throw new GameError(CUP_VOICE_TEXT.logIn);
    voiceAllowed();
    if (ctx.voice.socketOf(id, ctx.user.id) !== socket.id) throw new GameError(CUP_VOICE_TEXT.notIn);
    const target = ctx.voice.socketOf(id, to);
    if (!target) throw new GameError(CUP_VOICE_TEXT.gone);
    const signal: CupRtcSignal = { cupId: id, from: ctx.user.id, sdp };
    ctx.toSocket(target, 'cup:rtc', signal);
  });

  // the host: watchers may talk or not, and one person's mic off (or back on) for the cup
  on('cup:voiceHost', async (p) => {
    const u = me();
    const id = parseCupId(p.id);
    const info = voiceInfo(id);
    if (p.watchTalk !== undefined) ctx.voice.setWatchTalk(id, info, u.id, parseFlag(p.watchTalk, 'Watchers can talk'));
    if (p.mute !== undefined) ctx.voice.setMuted(id, info, u.id, parseUserId(p.mute), true);
    if (p.unmute !== undefined) ctx.voice.setMuted(id, info, u.id, parseUserId(p.unmute), false);
    ctx.voiceSync([id]);
    // kept with the cup, so a server restart keeps the host's choices
    const now = ctx.voice.settingsOf(id);
    if (now) await run().saveVoice(id, now);
  });

  on('cup:create', async (p) => {
    const { r, u } = both();
    return follow(await r.create(await cupUser(u), parseCupSettings(p.settings)));
  });

  // opening a cup page (and again after a reconnect: socket rooms are lost with the connection)
  on('cup:open', async (p) => {
    const { r } = both();
    return follow(await byCode(() => r.open(parseCupCode(p.code))));
  });

  on('cup:close', (p) => {
    void socket.leave(`cup:${parseCupId(p.id)}`);
  });

  // entry: the coins the app showed; a cup that costs more is refused
  on('cup:join', async (p) => {
    const { r, u } = both();
    const joiner = await cupUser(u);
    return follow(await byCode(() => r.join(joiner, parseCupCode(p.code), parseShownEntry(p.entry))));
  });

  on('cup:leave', async (p) => {
    const { r, u } = both();
    await r.leave(u.id, parseCupId(p.id));
  });

  on('cup:settings', async (p) => {
    const { r, u } = both();
    await r.setSettings(u.id, parseCupId(p.id), parseCupSettings(p.settings));
  });

  on('cup:teams', async (p) => {
    const { r, u } = both();
    await r.setTeams(u.id, parseCupId(p.id), parsePairs(p.pairs));
  });

  on('cup:seeds', async (p) => {
    const { r, u } = both();
    await r.setSeeds(u.id, parseCupId(p.id), parseSeedOrder(p.order));
  });

  on('cup:remove', async (p) => {
    const { r, u } = both();
    await r.remove(u.id, parseCupId(p.id), parseUserId(p.entrant));
  });

  on('cup:start', async (p) => {
    const { r, u } = both();
    await r.start(u.id, parseCupId(p.id));
  });

  // open cups: I want a game now (Play now), or not any more
  on('cup:queue', async (p) => {
    const { r, u } = both();
    return { cup: viewFor(await r.wantGame(u.id, parseCupId(p.id), parseFlag(p.on, 'Play now')), u.id) };
  });

  // walkover: side gets the match (the others lose it), or absent: these sides lose it
  on('cup:host', async (p) => {
    const { r, u } = both();
    const absent = Array.isArray(p.absent) ? p.absent.slice(0, 8).map((s) => parseSideId(s)) : undefined;
    const side = p.side === undefined || p.side === null ? undefined : parseSideId(p.side);
    await r.host(u.id, parseCupId(p.id), parseMatchId(p.match), parseCupAction(p.action), side, absent);
  });

  on('cup:end', async (p) => {
    const { r, u } = both();
    await r.end(u.id, parseCupId(p.id));
  });

  on('cup:again', async (p) => {
    const { r, u } = both();
    return follow(await r.again(await cupUser(u), parseCupId(p.id), parseShownEntry(p.entry)));
  });

  on('cup:invite', async (p) => {
    const { r, u } = both();
    return r.invite(await cupUser(u), parseCupId(p.id), parseUserId(p.userId));
  });

  on('cup:nudge', (p) => {
    const { r, u } = both();
    return r.nudge(u.id, parseCupId(p.id), parseMatchId(p.match));
  });

  // my seat at my table of a match: its room (opened now if it has none, or its room is gone), one tap at a time per table
  on('cup:play', async (p) => {
    const { r, u } = both();
    const id = parseCupId(p.id);
    const matchId = parseMatchId(p.match);
    const board = r.playTable(u.id, id, matchId, app()).t.board;
    // the account is read first: nothing waits between letting other rooms go and taking this seat
    const account = await ctx.accountOf(u);
    return r.lockTable(tableKey(id, matchId, board), async () => {
      const { d, m, t } = r.playTable(u.id, id, matchId, app());
      if (t.room) await ctx.freshRoom(t.room);
      const open = t.room ? ctx.rooms.peek(t.room) : null;
      const room = open?.cupMatch?.cupId === d._id && open.cupMatch.matchId === m.id ? open : null;
      if (room) {
        // already in it (another tab, or back to the game): this connection takes that seat
        const mine = memberOf(room, u.id);
        if (mine) {
          ctx.attach({ room, member: mine });
          ctx.publish(room, []);
          return { code: room.code, token: mine.token };
        }
        ctx.releaseOthers(room);
        const member = room.addMember(u.displayName, account, false);
        ctx.attach({ room, member });
        ctx.publish(room, [room.note('room', `${member.name} joined`)]);
        return { code: room.code, token: member.token };
      }
      if (ctx.switches.maintenanceOn) throw new GameError(SWITCH_TEXT.maintenance);
      ctx.releaseOthers(null);
      const { config, link } = r.roomSetup(d, m, t);
      const made = ctx.rooms.create(u.displayName, account, '');
      made.room.config = config;
      made.room.cupMatch = link;
      try {
        await r.setRoom(id, matchId, t.board, made.room.code, t.room);
      } catch (err) {
        ctx.rooms.remove(made.room);
        throw err;
      }
      ctx.created(config.game);
      if (config.game === 'wordhunt') warmDictionary();
      ctx.attach(made);
      ctx.publish(made.room, []);
      return { code: made.room.code, token: made.member.token };
    });
  });

  // a watcher's seat in a match's room (a board, else the live table): no host's yes; the room's member limit holds
  on('cup:watch', async (p) => {
    const { r, u } = both();
    const id = parseCupId(p.id);
    const code = r.watchRoom(id, parseMatchId(p.match), parseBoard(p.board));
    const account = await ctx.accountOf(u);
    await ctx.freshRoom(code);
    const room = ctx.rooms.peek(code);
    if (!room || room.cupMatch?.cupId !== id) throw new GameError(CUP_TEXT.noRoom);
    const mine = memberOf(room, u.id);
    if (mine) {
      ctx.attach({ room, member: mine });
      ctx.publish(room, []);
      return { code, token: mine.token };
    }
    ctx.releaseOthers(room);
    const member = room.addMember(u.displayName, account, true);
    ctx.attach({ room, member });
    ctx.publish(room, [room.note('room', member.watching ? `${member.name} is watching` : `${member.name} joined`)]);
    return { code, token: member.token };
  });
}
