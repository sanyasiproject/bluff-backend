import type { AddressInfo } from 'node:net';
import type { Request, Response } from 'express';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rateLimit } from '../src/http/middleware.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_health_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-health';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('HTTP rate limit', () => {
  it('counts by the same client address as the game socket (Cloudflare header, else the last proxy hop)', () => {
    const limit = rateLimit(1, 60_000);
    const hit = (headers: Record<string, string>) => {
      let error: unknown = null;
      const req = { headers, socket: { remoteAddress: '10.0.0.1' }, ip: '10.0.0.1' } as unknown as Request;
      const res = { setHeader: () => {} } as unknown as Response;
      limit(req, res, (err?: unknown) => (error = err ?? null));
      return error === null;
    };
    expect(hit({ 'cf-connecting-ip': '1.1.1.1' })).toBe(true);
    expect(hit({ 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '9.9.9.9' })).toBe(false);
    // a forged first hop doesn't buy a fresh window
    expect(hit({ 'x-forwarded-for': '5.5.5.5, 2.2.2.2' })).toBe(true);
    expect(hit({ 'x-forwarded-for': '6.6.6.6, 2.2.2.2' })).toBe(false);
  });
});

describe.skipIf(!MONGO)('server health (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000 });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    server.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
    await store.close();
  });

  const api = () => request(server.app);
  const register = async (username: string) => (await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' })).body as { token: string; user: { id: string } };
  const open = async (token: string) => {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token } });
    sockets.push(s);
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    return s;
  };

  it('indexes sessions by account', async () => {
    const client = new MongoClient(MONGO!);
    await client.connect();
    const indexes = await client.db(DB).collection('sessions').indexes();
    await client.close();
    expect(indexes.some((i) => JSON.stringify(i.key) === '{"userId":1}')).toBe(true);
  });

  it('deletes games older than 30 days, chess too, keeping recent ones and games not yet in the head-to-head totals', async () => {
    const client = new MongoClient(MONGO!);
    await client.connect();
    const games = client.db(DB).collection('games');
    const chessGames = client.db(DB).collection('chess_games');
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
    const base = { roomCode: 'OLDG', players: [], awards: [], config: { game: 'bluff' } };
    const docs = [
      { tag: 'stopped-old', status: 'ended_early', endedAt: daysAgo(40), durationSec: 50 },
      { tag: 'stopped-new', status: 'ended_early', endedAt: daysAgo(10), durationSec: 50 },
      { tag: 'finished-old-counted', status: 'finished', endedAt: daysAgo(31), durationSec: 300, rivalsCounted: true },
      { tag: 'finished-old-short', status: 'finished', endedAt: daysAgo(40), durationSec: 5 },
      { tag: 'finished-old-uncounted', status: 'finished', endedAt: daysAgo(200), durationSec: 300 },
      { tag: 'finished-new', status: 'finished', endedAt: daysAgo(29), durationSec: 300, rivalsCounted: true },
      { tag: 'chess-old', status: 'finished', endedAt: daysAgo(400), durationSec: 300, rivalsCounted: true, config: { game: 'chess' } },
    ];
    await games.insertMany(docs.map((d) => ({ _id: new ObjectId(), ...base, startedAt: d.endedAt, ...d })));
    await chessGames.insertMany([
      { _id: new ObjectId(), tag: 'chess-list-old', userIds: [], endedAt: daysAgo(31) },
      { _id: new ObjectId(), tag: 'chess-list-new', userIds: [], endedAt: daysAgo(5) },
    ]);
    expect(await store.games.clearOldGames()).toBe(5);
    const left = (await games.find({ roomCode: 'OLDG' }).toArray()).map((g) => g.tag).sort();
    const chessLeft = (await chessGames.find({ tag: /^chess-list/ }).toArray()).map((g) => g.tag);
    await client.close();
    expect(left).toEqual(['finished-new', 'finished-old-uncounted', 'stopped-new']);
    expect(chessLeft).toEqual(['chess-list-new']);
  });

  it('runs the old-games clean-up once per IST month', async () => {
    const client = new MongoClient(MONGO!);
    await client.connect();
    const games = client.db(DB).collection('games');
    const at = (iso: string) => new Date(iso);
    const old = () => games.insertOne({ _id: new ObjectId(), roomCode: 'MONTH', players: [], awards: [], config: { game: 'bluff' }, status: 'ended_early', startedAt: at('2026-01-01T00:00:00Z'), endedAt: at('2026-01-01T00:00:00Z'), durationSec: 50 });
    await old();
    // 1 Apr 00:30 IST is still 31 Mar in UTC
    const left = () => games.countDocuments({ roomCode: 'MONTH' });
    expect(await store.games.clearOldGamesMonthly(at('2030-03-31T19:00:00Z'))).not.toBeNull();
    expect(await left()).toBe(0);
    await old();
    expect(await store.games.clearOldGamesMonthly(at('2030-04-20T10:00:00Z'))).toBeNull();
    expect(await left()).toBe(1);
    expect(await store.games.clearOldGamesMonthly(at('2030-05-01T10:00:00Z'))).toBe(1);
    expect(await left()).toBe(0);
    await client.close();
  });

  it('a failed monthly clean-up gives the month back, so the next check runs it again', async () => {
    const at = new Date('2031-07-02T10:00:00Z');
    const real = store.games.clearOldGames.bind(store.games);
    store.games.clearOldGames = async () => {
      throw new Error('timeout');
    };
    try {
      await expect(store.games.clearOldGamesMonthly(at)).rejects.toThrow('timeout');
    } finally {
      store.games.clearOldGames = real;
    }
    expect(await store.games.clearOldGamesMonthly(at)).not.toBeNull();
    expect(await store.games.clearOldGamesMonthly(at)).toBeNull();
  });

  it('a logout ends that login’s game connection only; blocking ends them all', async () => {
    const kim = await register('health_kim');
    const second = (await api().post('/api/auth/login').send({ username: 'health_kim', password: 'secret-pass-1' })).body.token as string;
    const [one, two] = [await open(kim.token), await open(second)];
    expect((await api().post('/api/auth/logout').set({ Authorization: `Bearer ${kim.token}` })).status).toBe(204);
    for (let i = 0; i < 100 && one.connected; i++) await wait(10);
    expect(one.connected).toBe(false);
    expect(two.connected).toBe(true);

    await register('health_boss');
    const boss = (await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'health_boss' })).body;
    const bossToken = (await api().post('/api/auth/login').send({ username: 'health_boss', password: 'secret-pass-1' })).body.token as string;
    expect(boss).toBeTruthy();
    const blocked = await api().post(`/api/admin/users/${kim.user.id}`).set({ Authorization: `Bearer ${bossToken}` }).send({ blocked: true });
    expect(blocked.status).toBe(200);
    for (let i = 0; i < 100 && two.connected; i++) await wait(10);
    expect(two.connected).toBe(false);
  });
});
