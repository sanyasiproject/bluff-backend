// Cup events on a connection (thin: the runner does the work); logged-in players only, every event acked.
import { GameError } from '../game.js';
import { warmDictionary } from '../games/wordhunt/dictionary.js';
import type { SocketUser } from '../models.js';
import { SWITCH_TEXT } from '../switches.js';
import type { CupView } from '../types.js';
import { parseBoard, parseCupAction, parseCupCode, parseCupId, parseCupSettings, parseMatchId, parsePairs, parseSeedOrder, parseSideId, parseUserId } from '../validate.js';
import type { CupApp, CupSocketCtx, CupUser } from './model.js';
import { memberOf } from './rooms.js';
import { tableKey, type CupRunner } from './runner.js';
import { CUP_TEXT } from './text.js';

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
    return { cup };
  };
  const app = (): CupApp => ({
    games: Array.isArray(socket.data.games) ? [...(socket.data.games as string[])] : [],
    hasRang: socket.data.hasRang === true,
  });

  on('cup:create', async (p) => {
    const { r, u } = both();
    return follow(await r.create(await cupUser(u), parseCupSettings(p.settings)));
  });

  // opening a cup page (and again after a reconnect: socket rooms are lost with the connection)
  on('cup:open', async (p) => {
    const { r } = both();
    return follow(await r.open(parseCupCode(p.code)));
  });

  on('cup:close', (p) => {
    void socket.leave(`cup:${parseCupId(p.id)}`);
  });

  on('cup:join', async (p) => {
    const { r, u } = both();
    return follow(await r.join(await cupUser(u), parseCupCode(p.code)));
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
    return follow(await r.again(await cupUser(u), parseCupId(p.id)));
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
