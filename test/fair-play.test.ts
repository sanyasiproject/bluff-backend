import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountInfo, GameRecord } from '../src/models.js';
import { RoomManager, DEFAULT_ROOM_LIMITS, Room } from '../src/rooms.js';
import { safe } from '../src/safe.js';
import { rankedSeats } from '../src/services/ranked.js';
import { registerHandlers } from '../src/socket.js';
import { TurnClock } from '../src/turnClock.js';
import type { Announcement, CoinResult, RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string; code?: string; token?: string };

// held seats: 400 ms casual, 250 ms on staked tables
const GRACE = { ms: 400, strictMs: 250 };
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
  // two fake accounts with coins, so staked tables work without a database
  const users: Record<string, { id: string; username: string; displayName: string }> = {
    ta: { id: 'u-a', username: 'asha', displayName: 'Asha' },
    tb: { id: 'u-b', username: 'ravi', displayName: 'Ravi' },
    tc: { id: 'u-c', username: 'neha', displayName: 'Neha' },
  };
  const handlers = registerHandlers(
    io,
    rooms,
    {
      resolveUser: async (t) => users[t] ?? null,
      getAccounts: async (ids) => new Map(ids.map((id) => [id, { coins: 1000, level: 1, avatar: null, habits: null } as unknown as AccountInfo])),
      onGameEnd: async (record) => {
        saved.push(record);
        return [] as CoinResult[];
      },
    },
    undefined,
    1_000,
    0.05,
    {},
    GRACE,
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

async function client(auth?: Record<string, unknown>): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth }), state: null, notes: [] };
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

/** a Bluff game on between the given clients (the first hosts); returns the room code and seat tokens */
async function dealt(players: Client[], config: object = {}) {
  const [host, ...rest] = players;
  const created = await send(host, 'room:create', { name: 'Host' });
  const tokens = [created.token!];
  for (const [i, c] of rest.entries()) tokens.push((await send(c, 'room:join', { code: created.code, name: `P${i}` })).token!);
  expect(await send(host, 'room:config', { decks: 1, bluffRule: 'all', ...config })).toEqual({ ok: true });
  expect(await send(host, 'room:start')).toEqual({ ok: true });
  await until(() => players.every((c) => c.state?.phase === 'playing'));
  return { code: created.code!, tokens };
}

describe('fair play', () => {
  it('holds an offline seat with a countdown, then forfeits it as if they had left', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    await dealt([a, b, c]);
    const cId = c.state!.meId;
    c.socket.disconnect();
    await until(() => a.state!.players.find((p) => p.id === cId)?.connected === false);
    const left = a.state!.players.find((p) => p.id === cId)!.seatMsLeft!;
    expect(left).toBeGreaterThan(200);
    expect(left).toBeLessThanOrEqual(GRACE.ms);
    expect(a.state!.strict).toBe(false);
    await until(() => a.notes.some((n) => n.forfeit?.reason === 'offline'));
    expect(a.notes.find((n) => n.forfeit)!).toMatchObject({ forfeit: { playerId: cId, reason: 'offline' }, text: expect.stringMatching(/offline too long/) });
    // they lost their cards but the other two play on
    await until(() => a.state!.players.find((p) => p.id === cId)?.cardCount === 0);
    expect(a.state!.phase).toBe('playing');
    expect(a.state!.players.find((p) => p.id === cId)!.seatMsLeft).toBeNull();
  });

  it('keeps the seat of someone who comes back within the grace', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    const { code, tokens } = await dealt([a, b, c]);
    const cId = c.state!.meId;
    const cards = c.state!.hand.length;
    c.socket.disconnect();
    await until(() => a.state!.players.find((p) => p.id === cId)?.seatMsLeft != null);
    await wait(150);
    const back = await client();
    expect(await send(back, 'room:rejoin', { code, token: tokens[2] })).toMatchObject({ ok: true });
    await until(() => a.state!.players.find((p) => p.id === cId)?.connected === true);
    expect(a.state!.players.find((p) => p.id === cId)!.seatMsLeft).toBeNull();
    await wait(GRACE.ms + 150);
    expect(a.notes.some((n) => n.forfeit)).toBe(false);
    expect(back.state!.hand.length).toBe(cards);
  });

  it('on a staked table, Stop before anyone is 1st ends the game for everyone and every stake is lost', async () => {
    const [a, b] = [await client({ token: 'ta' }), await client({ token: 'tb' })];
    await dealt([a, b], { stake: 100 });
    expect(a.state!.strict).toBe(true);
    expect(a.state!.stopEndsAll).toBe(true);
    // the turn timer runs even though the host left it off
    expect(a.state!.config.turnTimer).toBe(false);
    expect(a.state!.turnMsLeft).not.toBeNull();
    const before = saved.length;
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => b.state?.phase === 'lobby');
    await until(() => saved.length > before);
    const record = saved.at(-1)!;
    expect(record).toMatchObject({ status: 'ended_early', stakesLost: true });
    expect(record.players.some((p) => p.won)).toBe(false);
    expect(b.notes.some((n) => /ended the game before anyone won\. Everyone lost their 100 coin stake/.test(n.text))).toBe(true);
    expect(b.notes.some((n) => n.forfeit)).toBe(false);
    a.socket.disconnect();
    b.socket.disconnect();
  });

  it('every game is ranked: a stopped staked game names who stopped it, and they are last while the other can only gain', async () => {
    const [a, b] = [await client({ token: 'ta' }), await client({ token: 'tb' })];
    await dealt([a, b], { stake: 100 });
    expect([a.state!.ranked, b.state!.ranked]).toEqual([true, true]);
    expect([a.state!.stopCostsRank, b.state!.stopCostsRank]).toEqual([true, true]);
    const [aId, bId] = [a.state!.meId, b.state!.meId];
    const before = saved.length;
    expect(await send(b, 'room:lobby')).toEqual({ ok: false, error: 'Only the host can end the game' });
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => saved.length > before);
    const record = saved.at(-1)!;
    expect(record).toMatchObject({ status: 'ended_early', stakesLost: true, stoppedBy: aId });
    const seats = rankedSeats(record);
    expect(seats.find((s) => s.memberId === bId)).toMatchObject({ userId: 'u-b', won: false, safe: true });
    expect(seats.find((s) => s.memberId === aId)!.rank).toBeGreaterThan(seats.find((s) => s.memberId === bId)!.rank);
    a.socket.disconnect();
    b.socket.disconnect();
  });

  it('once someone is 1st on a staked table, Stop is only the stopper’s forfeit and the 1st keeps the win', async () => {
    const [a, b, c] = [await client({ token: 'ta' }), await client({ token: 'tb' }), await client({ token: 'tc' })];
    const { code } = await dealt([a, b, c], { stake: 100 });
    expect(rooms.get(code).stopEndsAll).toBe(true);
    // Neha has already gone out first
    const cId = c.state!.meId;
    const game = rooms.get(code).game!;
    game.hands.set(cId, []);
    game.places.push(cId);
    expect(rooms.get(code).firstPlaced).toBe(true);
    expect(rooms.get(code).stopEndsAll).toBe(false);
    const before = saved.length;
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => b.notes.some((n) => n.forfeit?.reason === 'stopped'));
    await until(() => saved.length > before);
    const record = saved.at(-1)!;
    expect(record.status).toBe('finished');
    expect(record.stakesLost).toBeUndefined();
    expect(record.players.find((p) => p.userId === 'u-c')).toMatchObject({ won: true, place: 1 });
    expect(record.players.find((p) => p.userId === 'u-a')).toMatchObject({ loser: true });
    for (const x of [a, b, c]) x.socket.disconnect();
  });

  it('on a staked table, an offline seat forfeits after the shorter grace', async () => {
    const [a, b] = [await client({ token: 'ta' }), await client({ token: 'tb' })];
    await dealt([a, b], { stake: 100 });
    const before = saved.length;
    const bId = b.state!.meId;
    b.socket.disconnect();
    await until(() => a.state!.players.find((p) => p.id === bId)?.seatMsLeft != null);
    expect(a.state!.players.find((p) => p.id === bId)!.seatMsLeft!).toBeLessThanOrEqual(GRACE.strictMs);
    await until(() => saved.length > before);
    expect(saved.at(-1)!.players.find((p) => p.userId === 'u-b')).toMatchObject({ loser: true });
    a.socket.disconnect();
  });

  it('a casual game keeps today’s Stop: back to the lobby, no coins moved', async () => {
    const [a, b] = [await client(), await client()];
    await dealt([a, b]);
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => b.state?.phase === 'lobby');
    expect(b.notes.some((n) => /stopped the game. No coins moved/.test(n.text))).toBe(true);
    expect(b.notes.some((n) => n.forfeit)).toBe(false);
  });

  it('an unexpected error in a game stops only that room, with a note and no coins moved', async () => {
    const [a, b] = [await client(), await client()];
    const { code } = await dealt([a, b]);
    const [c, d] = [await client(), await client()];
    const other = await dealt([c, d]);
    safe(rooms.get(code), 'test', () => {
      throw new Error('boom');
    });
    await until(() => a.state?.phase === 'lobby' && b.notes.some((n) => n.error));
    expect(rooms.get(other.code).phase).toBe('playing');
    expect(d.notes.some((n) => n.error)).toBe(false);
  });
});

describe('strict turn timer', () => {
  it('runs on staked tables even with the timer off, and stays off on casual ones', () => {
    const run = (stake: number) => {
      const r = new Room('TIME');
      const people = ['Asha', 'Ravi'].map((n) => r.addMember(n));
      people.forEach((m) => (m.socketId = `s-${m.id}`));
      r.setConfig(people[0].id, parseConfig({ decks: 1, bluffRule: 'one', stake }));
      r.start(people[0].id);
      const clock = new TurnClock(() => {}, () => true, 0.01);
      clock.wake(r);
      const timed = r.turnClock !== null;
      clock.stop();
      return { r, timed };
    };
    expect(run(0).timed).toBe(false);
    const { r: staked, timed } = run(100);
    expect(timed).toBe(true);
    expect(staked.strict).toBe(true);
    expect(staked.view(staked.members[0].id).strict).toBe(true);
  });
});
