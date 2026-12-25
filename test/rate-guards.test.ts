// Rate limits at the critical places: wrong room codes per network, wrong PINs per room, the backstop over /api and new accounts per network
import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_LIMIT_TEXT, SIGNUP_LIMIT_TEXT } from '../src/http/middleware.js';
import { CODE_GUESSES, CODE_LOCK_TEXT, CodeGuard, PIN_ROOM_GUESSES, PIN_ROOM_TEXT, PinGuard } from '../src/pinGuard.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { PIN_GUESSES, PIN_TEXT } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const MIN = 60_000;
/** codes with O in them are never a room's (rooms use no I or O) */
const wrongCode = (i: number) => `OOO${'ABCDEFGHJKLMNPQRSTUVWXYZ'[i]}`;

describe('wrong room codes per network, in memory', () => {
  it(`locks a network for 10 minutes after ${CODE_GUESSES.max} misses; a right code clears nothing`, async () => {
    const g = new CodeGuard();
    for (let i = 0; i < CODE_GUESSES.max - 1; i++) g.miss('net1', i);
    // a right code in between
    await g.look('net1', async () => true);
    expect(() => g.assertOpen('net1', 20)).not.toThrow();
    g.miss('net1', 20);
    expect(() => g.assertOpen('net1', 21)).toThrow(CODE_LOCK_TEXT(10));
    expect(() => g.assertOpen('net1', 20 + 4 * MIN)).toThrow(CODE_LOCK_TEXT(6));
    expect(() => g.assertOpen('net2', 21)).not.toThrow();
    expect(() => g.assertOpen('net1', 20 + CODE_GUESSES.lockMs)).not.toThrow();
  });

  it('old misses are forgotten, and the map is swept', () => {
    const g = new CodeGuard();
    for (let i = 0; i < CODE_GUESSES.max - 1; i++) g.miss('net', i);
    g.miss('net', CODE_GUESSES.windowMs + 5);
    expect(() => g.assertOpen('net', CODE_GUESSES.windowMs + 6)).not.toThrow();
    g.sweep(3 * CODE_GUESSES.windowMs);
    expect(g['misses'].size).toBe(0);
  });

  it('many lookups at once are taken one by one: only the allowed misses reach the lookup', async () => {
    const g = new CodeGuard();
    let lookups = 0;
    const all = await Promise.allSettled(
      Array.from({ length: 40 }, () =>
        g.look('net', async () => {
          lookups++;
          await new Promise((r) => setTimeout(r, 2));
          return false;
        }),
      ),
    );
    expect(lookups).toBe(CODE_GUESSES.max);
    expect(all.filter((r) => r.status === 'rejected')).toHaveLength(40 - CODE_GUESSES.max);
    await expect(g.look('net', async () => true)).rejects.toThrow(CODE_LOCK_TEXT(10));
    expect(g['turns'].size).toBe(0);
  });
});

describe('wrong PINs per room, in memory', () => {
  it("a right PIN in another room does not clear a network's misses in this one", () => {
    const g = new PinGuard();
    for (let i = 0; i < PIN_GUESSES.max - 1; i++) expect(() => g.check('net', '0000', '1234', i, 'AAAA')).toThrow(PIN_TEXT.wrong);
    // their own locked room
    g.check('net', '7777', '7777', 10, 'BBBB');
    expect(() => g.check('net', '0001', '1234', 11, 'AAAA')).toThrow(PIN_TEXT.locked);
    expect(() => g.check('net', '1234', '1234', 12, 'AAAA')).toThrow(PIN_TEXT.locked);
    // locked for that room only
    expect(() => g.check('net', '7777', '7777', 13, 'BBBB')).not.toThrow();
  });

  it('a right PIN clears that room only', () => {
    const g = new PinGuard();
    for (let i = 0; i < PIN_GUESSES.max - 1; i++) {
      expect(() => g.check('net', '0000', '1234', i, 'AAAA')).toThrow(PIN_TEXT.wrong);
      expect(() => g.check('net', '0000', '7777', i, 'BBBB')).toThrow(PIN_TEXT.wrong);
    }
    g.check('net', '1234', '1234', 10, 'AAAA');
    expect(() => g.check('net', '0000', '1234', 11, 'AAAA')).toThrow(PIN_TEXT.wrong);
    expect(() => g.check('net', '0000', '7777', 12, 'BBBB')).toThrow(PIN_TEXT.locked);
  });

  it(`${PIN_ROOM_GUESSES.max} wrong PINs from all networks together close the room to new PINs for 10 minutes`, () => {
    const g = new PinGuard();
    let t = 0;
    // four misses each, so no network is locked by itself
    for (let n = 0; t < PIN_ROOM_GUESSES.max; n++) {
      for (let i = 0; i < PIN_GUESSES.max - 1 && t < PIN_ROOM_GUESSES.max; i++) expect(() => g.check(`net${n}`, '0000', '1234', t++, 'AAAA')).toThrow(PIN_TEXT.wrong);
    }
    // nobody new gets in, right PIN or none
    expect(() => g.check('fresh', '1234', '1234', t, 'AAAA')).toThrow(PIN_ROOM_TEXT(10));
    expect(() => g.check('fresh', null, '1234', t, 'AAAA')).toThrow(PIN_ROOM_TEXT(10));
    // another room is untouched
    expect(() => g.check('fresh', '7777', '7777', t, 'BBBB')).not.toThrow();
    expect(() => g.check('fresh', '1234', '1234', t + 3 * MIN, 'AAAA')).toThrow(PIN_ROOM_TEXT(7));
    expect(() => g.check('fresh', '1234', '1234', t + PIN_ROOM_GUESSES.lockMs, 'AAAA')).not.toThrow();
    g.sweep(t + 3 * PIN_ROOM_GUESSES.lockMs);
    expect(g['rooms'].size).toBe(0);
    expect(g['misses'].size).toBe(0);
  });
});

type Res = { ok: boolean; error?: string; code?: string; token?: string };

describe('room codes and PINs over sockets', () => {
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const opened: Socket[] = [];
  /** ip: a made-up client address (X-Forwarded-For) */
  const client = async (ip: string): Promise<Socket> => {
    const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { 'x-forwarded-for': ip } });
    opened.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    return socket;
  };
  const send = (s: Socket, event: string, payload: object = {}) => s.timeout(4000).emitWithAck(event, payload) as Promise<Res>;

  beforeAll(async () => {
    server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    opened.forEach((s) => s.disconnect());
    server.close();
  });

  it(`after ${CODE_GUESSES.max} wrong codes a network is refused, a real code too; another network and a seat already taken are not`, async () => {
    const host = await client('10.20.0.1');
    const made = await send(host, 'room:create', { name: 'Host' });
    // someone seated on the network that will guess
    const seated = await client('10.20.0.9');
    const seat = await send(seated, 'room:join', { code: made.code, name: 'Seated' });
    expect(seat).toMatchObject({ ok: true });
    const guesser = await client('10.20.0.9');
    for (let i = 0; i < CODE_GUESSES.max - 1; i++) expect(await send(guesser, 'room:join', { code: wrongCode(i), name: 'G' })).toEqual({ ok: false, error: `Room ${wrongCode(i)} not found` });
    // a right code clears nothing; a seat token that is no seat counts like a wrong code
    expect(await send(guesser, 'room:join', { code: made.code, name: 'G' })).toMatchObject({ ok: true });
    expect(await send(guesser, 'room:leave')).toEqual({ ok: true });
    expect(await send(guesser, 'room:rejoin', { code: made.code, token: 'a'.repeat(32) })).toEqual({ ok: false, error: 'Your seat in this room is gone' });
    const locked = { ok: false, error: CODE_LOCK_TEXT(10) };
    expect(await send(guesser, 'room:join', { code: made.code, name: 'G' })).toEqual(locked);
    expect(await send(guesser, 'room:join', { code: wrongCode(20), name: 'G' })).toEqual(locked);
    expect(await send(guesser, 'room:rejoin', { code: made.code, token: 'b'.repeat(32) })).toEqual(locked);
    // the same network on a new connection waits too
    expect(await send(await client('10.20.0.9'), 'room:join', { code: made.code, name: 'G2' })).toEqual(locked);
    // a seat that is there comes back; another network joins
    expect(await send(seated, 'room:rejoin', { code: made.code, token: seat.token })).toEqual({ ok: true, code: made.code });
    expect(await send(await client('10.20.0.2'), 'room:join', { code: made.code, name: 'Other' })).toMatchObject({ ok: true });
  });

  it('wrong PINs in one room are not cleared by getting into another room', async () => {
    const victim = await client('10.21.0.1');
    const room = await send(victim, 'room:create', { name: 'Victim' });
    expect(await send(victim, 'room:pin', { pin: '4321' })).toEqual({ ok: true });
    // the guesser's own locked room, on their network
    const mate = await client('10.21.0.9');
    const own = await send(mate, 'room:create', { name: 'Mate' });
    expect(await send(mate, 'room:pin', { pin: '7777' })).toEqual({ ok: true });
    const guesser = await client('10.21.0.9');
    for (let i = 0; i < PIN_GUESSES.max - 1; i++) expect(await send(guesser, 'room:join', { code: room.code, name: 'G', pin: `000${i}` })).toEqual({ ok: false, error: PIN_TEXT.wrong });
    expect(await send(guesser, 'room:join', { code: own.code, name: 'G', pin: '7777' })).toMatchObject({ ok: true });
    expect(await send(guesser, 'room:join', { code: room.code, name: 'G', pin: '0009' })).toEqual({ ok: false, error: PIN_TEXT.locked });
    expect(await send(guesser, 'room:join', { code: room.code, name: 'G', pin: '4321' })).toEqual({ ok: false, error: PIN_TEXT.locked });
    // their own room still opens
    expect(await send(guesser, 'room:leave')).toEqual({ ok: true });
    expect(await send(guesser, 'room:join', { code: own.code, name: 'G', pin: '7777' })).toMatchObject({ ok: true });
  });

  it(`${PIN_ROOM_GUESSES.max} wrong PINs from many networks close a room to new people; the seated stay`, async () => {
    const host = await client('10.22.0.1');
    const room = await send(host, 'room:create', { name: 'Host' });
    expect(await send(host, 'room:pin', { pin: '4321' })).toEqual({ ok: true });
    let wrong = 0;
    for (let n = 0; wrong < PIN_ROOM_GUESSES.max; n++) {
      const s = await client(`10.22.1.${n + 1}`);
      for (let i = 0; i < PIN_GUESSES.max - 1 && wrong < PIN_ROOM_GUESSES.max; i++, wrong++) {
        expect(await send(s, 'room:join', { code: room.code, name: `N${n}`, pin: `000${i}` })).toEqual({ ok: false, error: PIN_TEXT.wrong });
      }
    }
    const late = await client('10.22.2.1');
    expect(await send(late, 'room:join', { code: room.code, name: 'Late', pin: '4321' })).toEqual({ ok: false, error: PIN_ROOM_TEXT(10) });
    expect(await send(late, 'room:join', { code: room.code, name: 'Late' })).toEqual({ ok: false, error: PIN_ROOM_TEXT(10) });
    // the host's seat is untouched, and other rooms open as before
    expect(await send(host, 'room:rejoin', { code: room.code, token: room.token })).toEqual({ ok: true, code: room.code });
    const other = await send(await client('10.22.3.1'), 'room:create', { name: 'Other' });
    expect(await send(late, 'room:join', { code: other.code, name: 'Late' })).toMatchObject({ ok: true });
  });
});

describe('backstop over every /api route', () => {
  const servers: ReturnType<typeof createBluffServer>[] = [];
  const boot = async (deps: Parameters<typeof createBluffServer>[0] = {}) => {
    const server = createBluffServer(deps);
    servers.push(server);
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    return `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  };
  const get = (url: string, path: string, net: string) => fetch(`${url}${path}`, { headers: { 'X-Forwarded-For': net } });
  afterAll(() => servers.forEach((s) => s.close()));

  it('300 requests a minute per network, then 429 with Retry-After; other networks and /health go on', async () => {
    const url = await boot();
    const got: number[] = [];
    while (got.length < 300) got.push(...(await Promise.all(Array.from({ length: 50 }, () => get(url, '/api/settings', '203.0.113.20')))).map((r) => r.status));
    expect(got.every((s) => s === 200)).toBe(true);
    const refused = await get(url, '/api/settings', '203.0.113.20');
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: API_LIMIT_TEXT });
    const retry = Number(refused.headers.get('retry-after'));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);
    // any other /api path counts the same
    expect((await get(url, '/api/auth/login', '203.0.113.20')).status).toBe(429);
    expect((await get(url, '/api/settings', '203.0.113.21')).status).toBe(200);
    expect((await get(url, '/health', '203.0.113.20')).status).toBe(200);
  });

  it('can be set where the server is made, and follows a raised authAttempts', async () => {
    const small = await boot({ apiPerMinute: 3 });
    for (let i = 0; i < 3; i++) expect((await get(small, '/api/settings', '203.0.113.30')).status).toBe(200);
    expect((await get(small, '/api/settings', '203.0.113.30')).status).toBe(429);
    const raised = await boot({ authAttempts: 1000 });
    const got: number[] = [];
    while (got.length < 350) got.push(...(await Promise.all(Array.from({ length: 50 }, () => get(raised, '/api/settings', '203.0.113.31')))).map((r) => r.status));
    expect(got.every((s) => s === 200)).toBe(true);
  });
});

describe.skipIf(!MONGO)('new accounts per network (MongoDB)', () => {
  const DB = `bluff_test_rate_guards_${Date.now()}`;
  const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
  let store: Store;
  const servers: ReturnType<typeof createBluffServer>[] = [];
  const boot = async (deps: Parameters<typeof createBluffServer>[0] = {}) => {
    const server = createBluffServer({ store, ...deps });
    servers.push(server);
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    return `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  };
  const post = (url: string, path: string, net: string, body: object) =>
    fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': net }, body: JSON.stringify(body) });
  const signUp = (url: string, net: string, username: string) => post(url, '/api/auth/register', net, { username, password: 'secret-pass-1' });

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
  });
  afterAll(async () => {
    servers.forEach((s) => s.close());
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  it('10 new accounts an hour per network, apart from login; another network signs up', async () => {
    const url = await boot();
    for (let i = 0; i < 10; i++) expect((await signUp(url, '203.0.113.40', `rg_a_${i}`)).status).toBe(201);
    const refused = await signUp(url, '203.0.113.40', 'rg_a_10');
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: SIGNUP_LIMIT_TEXT });
    const retry = Number(refused.headers.get('retry-after'));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(await store.users['cols'].users.countDocuments({ username: 'rg_a_10' })).toBe(0);
    // logging in is its own count
    expect((await post(url, '/api/auth/login', '203.0.113.40', { username: 'rg_a_0', password: 'secret-pass-1' })).status).toBe(200);
    expect((await signUp(url, '203.0.113.41', 'rg_a_other')).status).toBe(201);
  }, 30_000);

  it('a sign-up that made no account is not counted; the limit can be set, and follows a raised authAttempts', async () => {
    const url = await boot({ signUps: 2 });
    expect((await signUp(url, '203.0.113.50', 'rg_b_0')).status).toBe(201);
    for (let i = 0; i < 3; i++) expect((await signUp(url, '203.0.113.50', 'rg_b_0')).status).toBe(409);
    expect((await signUp(url, '203.0.113.50', 'rg_b_1')).status).toBe(201);
    expect((await signUp(url, '203.0.113.50', 'rg_b_2')).status).toBe(429);
    const raised = await boot({ authAttempts: 1000 });
    for (let i = 0; i < 12; i++) expect((await signUp(raised, '203.0.113.51', `rg_c_${i}`)).status).toBe(201);
  }, 30_000);
});
