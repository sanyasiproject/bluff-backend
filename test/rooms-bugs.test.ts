import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BotDriver } from '../src/bots/driver.js';
import { Crazy7Bots } from '../src/crazy7/driver.js';
import type { AccountInfo, GameRecord, StakeHold } from '../src/models.js';
import { DEFAULT_ROOM_LIMITS, Room, RoomManager } from '../src/rooms.js';
import { freezeRoom, isFrozen, safe } from '../src/safe.js';
import { registerHandlers } from '../src/socket.js';
import { SERVER_RESTART_TEXT, botStakeCap, type Announcement, type CoinResult, type GameConfig, type RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string; code?: string; token?: string };

let io: Server;
let rooms: RoomManager;
let handlers: ReturnType<typeof registerHandlers>;
let url = '';
const saved: GameRecord[] = [];
const holds: StakeHold[] = [];
const released: StakeHold[] = [];
const opened: Client[] = [];
/** getAccounts waits on this, so a test can act while Start is checking */
let gate: Promise<void> = Promise.resolve();
/** holdStakes answers these ids as unable to pay */
let unpaid: string[] = [];

const users: Record<string, { id: string; username: string; displayName: string }> = {};
for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) users[`t${n}`] = { id: `${n.repeat(24)}`, username: `user_${n}`, displayName: `User ${n.toUpperCase()}` };

beforeAll(async () => {
  const http = createServer();
  io = new Server(http);
  rooms = new RoomManager({ ...DEFAULT_ROOM_LIMITS, createsPerIp: 10_000, liveRoomsPerIp: 10_000 });
  handlers = registerHandlers(
    io,
    rooms,
    {
      resolveUser: async (t) => users[t] ?? null,
      getAccounts: async (ids) => {
        await gate;
        return new Map(ids.map((id) => [id, { coins: 1000, level: 1, avatar: null, habits: null } as unknown as AccountInfo]));
      },
      holdStakes: async (h) => {
        holds.push(h);
        return h.userIds.filter((id) => unpaid.includes(id));
      },
      releaseStakes: async (h) => void released.push(h),
      onGameEnd: async (record) => {
        saved.push(record);
        return [] as CoinResult[];
      },
    },
    undefined,
    1_000,
    0.05,
  );
  await new Promise<void>((resolve) => http.listen(0, resolve));
  url = `http://localhost:${(http.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  handlers.stop();
  void io.close();
});

async function client(token?: string): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { games: ['chess'], ...(token ? { token } : {}) } }), state: null, notes: [] };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  c.socket.on('announce', (n: Announcement) => c.notes.push(n));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(3000).emitWithAck(event, payload);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(10);
  }
}

/** a lobby: the first client hosts, the rest join */
async function lobby(players: Client[]) {
  const [host, ...rest] = players;
  const created = await send(host, 'room:create', { name: 'Host' });
  expect(created.ok).toBe(true);
  for (const [i, c] of rest.entries()) expect((await send(c, 'room:join', { code: created.code, name: `P${i}` })).ok).toBe(true);
  await until(() => host.state?.players.length === players.length);
  return created.code!;
}

const base = (more: object = {}): GameConfig => parseConfig({ decks: 1, bluffRule: 'all', ...more });

/** a room with a host and two more seats (one may watch), straight from the manager */
function roomOf(watcher = false) {
  const { room, member: host } = rooms.create('Host');
  const b = room.addMember('Bina');
  const c = room.addMember('Chetan', null, watcher);
  return { room, host, b, c };
}

describe('chess bots cap the stake by their level (R0)', () => {
  it('reads opts.level: level 1 plays free only, a lower level brings the stake down', () => {
    const { room, member: host } = rooms.create('Host');
    room.setConfig(host.id, base({ game: 'chess', opts: { level: 7 } }));
    room.addBot(host.id, 'Bot');
    expect(botStakeCap(room.config)).toBe(1_000);
    room.setConfig(host.id, base({ game: 'chess', stake: 1_000, opts: { level: 7 } }));
    expect(room.config.stake).toBe(1_000);
    // the weakest bot: the stake comes down to free
    const { stakeLowered } = room.setConfig(host.id, base({ game: 'chess', stake: 1_000, opts: { level: 1 } }));
    expect(stakeLowered).toBe(true);
    expect(room.config.stake).toBe(0);
    // and a stake above it is refused while the level stays
    expect(() => room.setConfig(host.id, base({ game: 'chess', stake: 100, opts: { level: 1 } }))).toThrow('Normal bots play only without a stake');
    expect(() => room.setConfig(host.id, base({ game: 'chess', stake: 1_000, opts: { level: 4 } }))).not.toThrow();
    expect(room.config.stake).toBe(100);
  });
});

describe('nothing changes while Start checks coins (R1)', () => {
  it('refuses settings, bots and seat changes while starting', () => {
    const { room, host, b } = roomOf();
    room.starting = true;
    expect(() => room.setConfig(host.id, base({ stake: 100 }))).toThrow('The game is starting');
    expect(() => room.addBot(host.id, 'Bot')).toThrow('The game is starting');
    expect(() => room.setWatching(b.id, b.id, true)).toThrow('The game is starting');
    room.starting = false;
    expect(() => room.setConfig(host.id, base({ stake: 100 }))).not.toThrow();
  });

  it('a stake raised while Start waits is refused over the socket, and a changed setting stops the start', async () => {
    const [a, b] = [await client('ta'), await client('tb')];
    const code = await lobby([a, b]);
    expect(await send(a, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 })).toEqual({ ok: true });
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    const start = send(a, 'room:start');
    await wait(50);
    expect(await send(a, 'room:config', { decks: 1, bluffRule: 'all', stake: 1_000 })).toEqual({ ok: false, error: 'The game is starting. Try again in a moment' });
    // a change that slipped past (any path): the start is refused, nothing is held
    const room = rooms.get(code);
    room.config = { ...room.config, stake: 1_000 };
    const before = holds.length;
    open();
    expect(await start).toEqual({ ok: false, error: 'Settings changed, tap Start again' });
    expect(holds.length).toBe(before);
    expect(room.phase).toBe('lobby');
    gate = Promise.resolve();
  });
});

describe('watchers at strict tables (R4)', () => {
  it('a staked Bluff game hides every hand from watchers until it is over; casual tables still show them', () => {
    const strict = roomOf(true);
    strict.room.setConfig(strict.host.id, base({ stake: 100 }));
    strict.room.start(strict.host.id);
    const w = strict.room.view(strict.c.id);
    expect(w.watch).toBeNull();
    expect(JSON.stringify(w)).not.toContain(JSON.stringify(strict.room.game!.hand(strict.host.id)[0]));
    // a seated player still sees only their own hand
    expect(strict.room.view(strict.b.id).hand.length).toBeGreaterThan(0);
    const casual = roomOf(true);
    casual.room.setConfig(casual.host.id, base());
    casual.room.start(casual.host.id);
    expect(Object.keys(casual.room.view(casual.c.id).watch!.hands)).toHaveLength(2);
  });

  it('Rang watchers see no hands at a staked table', () => {
    const { room, host, b, c } = roomOf(true);
    host.hasRang = true;
    b.hasRang = true;
    room.setConfig(host.id, base({ game: 'rang', stake: 100 }));
    room.start(host.id);
    expect(room.view(c.id).rang!.watch).toBeNull();
  });
});

describe('stakes and one room per account (R5)', () => {
  it('two tabs creating at once leave the account in one room', async () => {
    const [t1, t2] = [await client('tc'), await client('tc')];
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    const both = Promise.all([send(t1, 'room:create', {}), send(t2, 'room:create', {})]);
    await wait(50);
    open();
    const res = await both;
    // the second tab is told the account is in a room already
    expect(res.filter((r) => r.ok)).toHaveLength(1);
    expect(res.find((r) => !r.ok)!.error).toMatch(/already in room .* on another device or tab/);
    gate = Promise.resolve();
    expect(rooms.all().filter((r) => r.members.some((m) => m.userId === users.tc.id))).toHaveLength(1);
  });

  it('holds the stake from each person at the start; the saved game carries the hold, a stop gives it back', async () => {
    const [a, b] = [await client('td'), await client('te')];
    const code = await lobby([a, b]);
    expect(await send(a, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 })).toEqual({ ok: true });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    const hold = holds.at(-1)!;
    expect(hold).toMatchObject({ room: code, amount: 100, userIds: [users.td.id, users.te.id] });
    const room = rooms.get(code);
    expect(room.gameId).toBe(hold.gameId);
    // a staked game is strict: the host's Stop is their forfeit, so the game goes on; an error stop ends it with nothing moved
    const record = room.snapshot('ended_early')!;
    expect(record.gameId).toBe(hold.gameId);
    expect(record.held).toEqual({ [users.td.id]: 100, [users.te.id]: 100 });
  });

  it("someone who can't pay: the start is refused and nothing starts", async () => {
    const [a, b] = [await client('tf'), await client('tg')];
    const code = await lobby([a, b]);
    expect(await send(a, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 })).toEqual({ ok: true });
    unpaid = [users.tg.id];
    const res = await send(a, 'room:start');
    unpaid = [];
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Not enough coins for a 100 stake: User G');
    expect(rooms.get(code).phase).toBe('lobby');
  });
});

describe('bot drivers let go of closed rooms (R6)', () => {
  it('prune drops stand-ins of rooms without bots', () => {
    let open = true;
    const room = new Room('ZZZZ');
    const host = room.addMember('Host');
    room.addMember('Bina');
    room.setConfig(host.id, base({ stake: 100 }));
    room.start(host.id);
    const driver = new BotDriver({ onMove: () => {}, onPeek: () => {}, onChat: () => {} }, () => open, 0.01);
    driver.wake(room);
    const standins = (driver as unknown as { standins: Map<Room, unknown> }).standins;
    expect(standins.has(room)).toBe(true);
    open = false;
    driver.prune();
    expect(standins.has(room)).toBe(false);
    // a closed room gets no new stand-ins
    driver.wake(room);
    expect(standins.has(room)).toBe(false);
  });

  it('Crazy 7 prune does the same', () => {
    let open = true;
    const room = new Room('ZZZY');
    const host = room.addMember('Host');
    room.addMember('Bina');
    room.setConfig(host.id, base({ game: 'crazy7', turnTimer: true }));
    room.start(host.id);
    const driver = new Crazy7Bots({ onMove: () => {}, onChat: () => {} }, () => open, 0.01);
    driver.wake(room);
    const standins = (driver as unknown as { standins: Map<Room, unknown> }).standins;
    expect(standins.has(room)).toBe(true);
    open = false;
    driver.prune();
    expect(standins.has(room)).toBe(false);
  });
});

describe('saves and leaves (R7, R8, R10)', () => {
  it('the last person leaving an aborted chess game saves it as ended early, not finished', async () => {
    const a = await client('th');
    const created = await send(a, 'room:create', {});
    expect(await send(a, 'room:config', { decks: 1, bluffRule: 'one', game: 'chess', opts: { level: 1, color: 'white', time: 'none' } })).toEqual({ ok: true });
    expect((await send(a, 'room:addBot')).ok).toBe(true);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing');
    expect(await send(a, 'room:leave')).toEqual({ ok: true });
    await until(() => saved.some((r) => r.roomCode === created.code));
    expect(saved.find((r) => r.roomCode === created.code)!.status).toBe('ended_early');
  });

  it('a player who already finished leaves without a forfeit', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    const code = await lobby([a, b, c]);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b, c].every((x) => x.state?.phase === 'playing'));
    const g = rooms.get(code).game!;
    const cId = c.state!.meId;
    // c is out: no cards left and nothing of theirs open to a call
    g.hands.set(cId, []);
    expect(rooms.get(code).inPlay(cId)).toBe(false);
    expect(await send(c, 'room:leave')).toEqual({ ok: true });
    await until(() => a.notes.some((n) => n.text === 'P1 left'));
    expect(a.notes.some((n) => n.forfeit)).toBe(false);
  });

  it('removing someone who already gave up keeps them a loser: the stake and lost bets are not given back', () => {
    const { room, host, b } = roomOf();
    room.setConfig(host.id, base({ stake: 100, bets: true }));
    room.start(host.id);
    room.game!.leave(b.id);
    room.kick(host.id, b.id);
    expect(room.members.some((m) => m.id === b.id)).toBe(false);
    expect(room.game!.forfeited.has(b.id)).toBe(true);
    expect(room.game!.kicked.has(b.id)).toBe(false);
  });

  it('table lines still name a player who left the running game', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    const code = await lobby([a, b, c]);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    const room = rooms.get(code);
    const gone = room.members[1].id;
    const name = room.nameOf(gone);
    expect(name).not.toBe('Someone');
    expect(await send(b, 'room:leave')).toMatchObject({ ok: true });
    expect(room.members.some((m) => m.id === gone)).toBe(false);
    expect(room.nameOf(gone)).toBe(name);
    expect(room.nameOf('nobody')).toBe('Someone');
  });

  it('the idle sweep saves a room it drops mid-game as ended early', async () => {
    const [a, b] = [await client(), await client()];
    const code = await lobby([a, b]);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing');
    a.socket.disconnect();
    b.socket.disconnect();
    await until(() => rooms.get(code).members.every((m) => m.socketId === null));
    handlers.sweep(Date.now() + 3 * 60 * 60_000);
    expect(() => rooms.get(code)).toThrow();
    await until(() => saved.some((r) => r.roomCode === code));
    expect(saved.find((r) => r.roomCode === code)!.status).toBe('ended_early');
  });
});

describe('shutdown freeze (R11)', () => {
  it('a frozen room runs no timer code', () => {
    const room = new Room('FRZN');
    let ran = 0;
    safe(room, 'test', () => ran++);
    freezeRoom(room);
    safe(room, 'test', () => ran++);
    expect(ran).toBe(1);
    expect(isFrozen(room)).toBe(true);
  });

  // runs last: it freezes this server
  it('after freeze every event is refused and the rooms stop', async () => {
    const [a, b] = [await client(), await client()];
    const code = await lobby([a, b]);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    handlers.freeze();
    expect(isFrozen(rooms.get(code))).toBe(true);
    expect(await send(a, 'room:say', { text: 'hi' })).toEqual({ ok: false, error: SERVER_RESTART_TEXT.en });
  });
});
