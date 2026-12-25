import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountInfo, GameRecord } from '../src/models.js';
import { DEFAULT_ROOM_LIMITS, Room, RoomManager } from '../src/rooms.js';
import { rankedSeats } from '../src/services/ranked.js';
import { registerHandlers } from '../src/socket.js';
import { HOST_AWAY_STOP_SEC, STOP_TEXT, type Announcement, type CoinResult, type RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string; code?: string; token?: string };

let io: Server;
let rooms: RoomManager;
let stop: () => void;
let url = '';
const saved: GameRecord[] = [];
const opened: Client[] = [];

beforeAll(async () => {
  const http = createServer();
  io = new Server(http);
  rooms = new RoomManager({ ...DEFAULT_ROOM_LIMITS, createsPerIp: 10_000, liveRoomsPerIp: 10_000 });
  // any token is an account: "asha-2" is Asha, account u-asha-2 (each game brings its own three)
  const NAMES: Record<string, string> = { asha: 'Asha', ravi: 'Ravi', neha: 'Neha' };
  const userOf = (t: string) => ({ id: `u-${t}`, username: t.replace('-', '_'), displayName: NAMES[t.split('-')[0]] ?? t });
  const handlers = registerHandlers(
    io,
    rooms,
    {
      resolveUser: async (t) => userOf(t),
      getAccounts: async (ids) => new Map(ids.map((id) => [id, { coins: 1000, level: 1, avatar: null, habits: null } as unknown as AccountInfo])),
      onGameEnd: async (record) => {
        saved.push(record);
        return [] as CoinResult[];
      },
    },
    undefined,
    1_000,
    // real seconds: no turn clock or held seat runs out during a test
    1,
    {},
    { ms: 600_000, strictMs: 600_000 },
  );
  stop = handlers.stop;
  await new Promise<void>((resolve) => http.listen(0, resolve));
  url = `http://localhost:${(http.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  stop();
  void io.close();
});

async function client(token: string): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { token } }), state: null, notes: [] };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  c.socket.on('announce', (n: Announcement) => c.notes.push(n));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(2000).emitWithAck(event, payload);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(10);
  }
}

/** Asha hosts a free Bluff game; Ravi plays; Neha plays too, or watches */
let games = 0;
async function game(nehaWatches: boolean, hostWatches = false) {
  const n = ++games;
  const [a, b, c] = [await client(`asha-${n}`), await client(`ravi-${n}`), await client(`neha-${n}`)];
  const { code } = await send(a, 'room:create', {});
  expect((await send(b, 'room:join', { code })).ok).toBe(true);
  expect((await send(c, 'room:join', { code, watch: nehaWatches })).ok).toBe(true);
  if (hostWatches) expect((await send(a, 'room:watch', { watching: true })).ok).toBe(true);
  await until(() => a.state?.players.length === 3 - Number(nehaWatches) - Number(hostWatches));
  expect(await send(a, 'room:start')).toEqual({ ok: true });
  await until(() => [a, b, c].every((x) => x.state?.phase === 'playing'));
  return { a, b, c, code: code!, room: rooms.get(code!) };
}

/** the host's app drops; lastSeen is when */
async function hostDrops(a: Client, room: Room) {
  a.socket.disconnect();
  await until(() => room.members.find((m) => m.id === room.hostId)!.socketId === null);
  return room.members.find((m) => m.id === room.hostId)!;
}

describe('Stop while the host is away (item 19)', () => {
  it('keeps the host-only rule while the host is online', async () => {
    const { b, c } = await game(true);
    expect(await send(b, 'room:lobby')).toEqual({ ok: false, error: 'Only the host can end the game' });
    expect(await send(c, 'room:lobby')).toEqual({ ok: false, error: 'Only the host can end the game' });
  });

  it('refuses a watcher always, a player for the first 60 s, then lets the player stop; the host who walked away comes last', async () => {
    const { a, b, c, room } = await game(true);
    const hostId = a.state!.meId;
    const host = await hostDrops(a, room);
    const before = saved.length;

    // a watcher never ends a game, however long the host is gone
    expect(await send(c, 'room:lobby')).toEqual({ ok: false, error: STOP_TEXT.playersOnly });
    // a player waits for the host first
    const early = await send(b, 'room:lobby');
    expect(early.ok).toBe(false);
    expect(early.error).toMatch(/^The host is away\. You can end the game in (59|60)s$/);
    host.lastSeen -= 30_000;
    expect((await send(b, 'room:lobby')).error).toMatch(/^The host is away\. You can end the game in (29|30)s$/);
    expect(room.phase).toBe('playing');
    expect(saved.length).toBe(before);

    host.lastSeen -= (HOST_AWAY_STOP_SEC - 30) * 1000;
    expect(await send(c, 'room:lobby')).toEqual({ ok: false, error: STOP_TEXT.playersOnly });
    expect(await send(b, 'room:lobby')).toEqual({ ok: true });
    await until(() => b.state?.phase === 'lobby' && saved.length === before + 1);
    expect(b.notes.at(-1)!.text).toBe('Ravi stopped the game: the host was away. No coins moved');
    await until(() => c.notes.at(-1)?.text === 'Ravi stopped the game: the host was away. No coins moved');
    expect(c.notes.at(-1)!.text).toBe('Ravi stopped the game: the host was away. No coins moved');

    // the host walked away from a game they were still playing: they are the one who comes last
    const record = saved.at(-1)!;
    expect(record).toMatchObject({ status: 'ended_early', stoppedBy: hostId });
    const seats = rankedSeats(record);
    const rankOf = (memberId: string) => seats.find((s) => s.memberId === memberId)!;
    expect(rankOf(hostId).rank).toBeGreaterThan(rankOf(b.state!.meId).rank);
    expect(rankOf(b.state!.meId).safe).toBe(true);
  });

  it('counts against the stopper, as before, when the host was not playing that game', async () => {
    const { a, b, c, room } = await game(false, true);
    const host = await hostDrops(a, room);
    const before = saved.length;
    expect((await send(b, 'room:lobby')).error).toMatch(/^The host is away/);
    host.lastSeen -= HOST_AWAY_STOP_SEC * 1000;
    expect(await send(b, 'room:lobby')).toEqual({ ok: true });
    await until(() => c.state?.phase === 'lobby' && saved.length === before + 1);
    expect(saved.at(-1)!.stoppedBy).toBe(b.state!.meId);
    expect(c.notes.at(-1)!.text).toBe('Ravi stopped the game: the host was away. No coins moved');
  });

  it('the host’s own Stop reads as before', async () => {
    const { a, b } = await game(true);
    const before = saved.length;
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => b.state?.phase === 'lobby' && saved.length === before + 1);
    expect(b.notes.at(-1)!.text).toBe('Asha stopped the game. No coins moved');
    expect(saved.at(-1)!.stoppedBy).toBe(a.state!.meId);
  });
});

describe('Room.assertCanStop', () => {
  /** three guests in a Bluff game, the host offline since `ago` ms */
  function table(ago: number) {
    const r = new Room('STOP');
    const [host, p, out] = ['Asha', 'Ravi', 'Meena'].map((n) => r.addMember(n));
    const watcher = r.addMember('Wali', null, true);
    for (const m of r.members) m.socketId = `s-${m.id}`;
    r.setConfig(host.id, parseConfig({ decks: 1, bluffRule: 'one' }));
    r.start(host.id);
    const now = Date.now();
    host.socketId = null;
    host.lastSeen = now - ago;
    return { r, host, p, out, watcher, now };
  }

  it('says how many seconds are left, and opens at exactly HOST_AWAY_STOP_SEC', () => {
    const { r, p, now } = table(0);
    expect(() => r.assertCanStop(p.id, undefined, now)).toThrow(STOP_TEXT.hostAway(60));
    expect(() => r.assertCanStop(p.id, undefined, now + 59_001)).toThrow(STOP_TEXT.hostAway(1));
    expect(() => r.assertCanStop(p.id, undefined, now + 60_000)).not.toThrow();
  });

  it('refuses a watcher and someone already out of the game, before and after the wait', () => {
    const { r, out, watcher, p, now } = table(120_000);
    // Meena has no cards left: out of the game
    r.game!.hands.set(out.id, []);
    expect(r.inPlay(out.id)).toBe(false);
    expect(() => r.assertCanStop(watcher.id, undefined, now)).toThrow(STOP_TEXT.playersOnly);
    expect(() => r.assertCanStop(out.id, undefined, now)).toThrow(STOP_TEXT.playersOnly);
    expect(() => r.assertCanStop(p.id, undefined, now)).not.toThrow();
    // the host always may, and once the game is over anyone goes back to the lobby
    expect(() => r.assertCanStop(r.hostId, undefined, now)).not.toThrow();
    expect(r.stopBlame(p.id)).toBe(r.hostId);
    r.game!.hands.set(r.hostId, []);
    expect(r.stopBlame(p.id)).toBe(p.id);
  });
});
