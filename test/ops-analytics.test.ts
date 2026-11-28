import type { AddressInfo } from 'node:net';
import { MongoClient, type Collection } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GameDailyDoc } from '../src/db/documents.js';
import { hllAdd, hllCount, hllMerge, type HllRegisters } from '../src/hll.js';
import { createBluffServer } from '../src/server.js';
import { GameStatsService } from '../src/services/gameStats.js';
import { createStore, type Store } from '../src/services/store.js';
import { GAME_CATALOG, LOW_PLAY, type GameAnalytics, type RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_analytics_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-analytics';

describe('HyperLogLog uniques', () => {
  it('counts small sets exactly enough and large ones within 15%', () => {
    const small: HllRegisters = {};
    for (let i = 0; i < 20; i++) hllAdd(small, `acct-${i}`);
    for (let i = 0; i < 20; i++) hllAdd(small, `acct-${i}`);
    expect(Math.abs(hllCount(small) - 20)).toBeLessThanOrEqual(2);
    const big: HllRegisters = {};
    for (let i = 0; i < 5000; i++) hllAdd(big, `user-${i}`);
    expect(Math.abs(hllCount(big) - 5000) / 5000).toBeLessThan(0.15);
    expect(hllCount({})).toBe(0);
  });

  it('a union of days counts each account once', () => {
    const a: HllRegisters = {};
    const b: HllRegisters = {};
    for (let i = 0; i < 50; i++) hllAdd(a, `u${i}`);
    for (let i = 25; i < 75; i++) hllAdd(b, `u${i}`);
    expect(Math.abs(hllCount(hllMerge([a, b])) - 75)).toBeLessThanOrEqual(6);
  });
});

describe.skipIf(!MONGO)('game analytics counters', () => {
  let client: MongoClient;
  let col: Collection<GameDailyDoc>;

  beforeAll(async () => {
    client = new MongoClient(MONGO!);
    await client.connect();
    col = client.db(`${DB}_unit`).collection<GameDailyDoc>('game_daily');
  });
  afterAll(async () => {
    await client.db(`${DB}_unit`).dropDatabase();
    await client.close();
  });
  beforeEach(async () => {
    await col.deleteMany({});
  });

  it('adds in memory, writes with $inc on flush, and keeps IST days and hours', async () => {
    const s = new GameStatsService(col);
    // 18:29 UTC is 23:59 IST; 18:31 UTC is the next IST day at 00:01
    const late = new Date('2026-11-10T18:29:00Z');
    const next = new Date('2026-11-10T18:31:00Z');
    s.created('ludo', late);
    s.started({ kind: 'ludo', seats: 4, bots: 2, accounts: ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb'], rematch: false, at: late });
    s.ended('ludo', 'finished', 12.5, late);
    s.forfeit('ludo', 'offline', late);
    s.started({ kind: 'ludo', seats: 2, bots: 0, accounts: ['aaaaaaaaaaaaaaaaaaaaaaaa'], rematch: true, at: next });
    s.ended('ludo', 'stopped', 3, next);
    expect(await col.countDocuments()).toBe(0);
    await s.flush();
    s.started({ kind: 'ludo', seats: 2, bots: 1, accounts: [], rematch: false, at: next });
    await s.flush();
    const d1 = await col.findOne({ _id: '2026-11-10:ludo' });
    const d2 = await col.findOne({ _id: '2026-11-11:ludo' });
    expect(d1).toMatchObject({ day: '2026-11-10', kind: 'ludo', created: 1, started: 1, finished: 1, minutes: 12.5, seats: 4, botSeats: 2, players: { '4': 1 }, hours: { '23': 1 }, forfeits: { offline: 1 } });
    expect(d2).toMatchObject({ started: 2, stopped: 1, rematches: 1, seats: 4, botSeats: 1, players: { '2': 2 }, hours: { '0': 2 } });
    expect(d2?.minutes ?? 0).toBe(0);
    // never an account ID, only registers
    const raw = JSON.stringify(await col.find({}).toArray());
    expect(raw).not.toContain('aaaaaaaa');
    expect(raw).not.toContain('bbbbbbbb');
    expect(Object.values(d1!.hll!).every((v) => typeof v === 'number')).toBe(true);
  });

  it('a failed flush keeps the counts for the next one', async () => {
    let fail = true;
    const flaky = { bulkWrite: async (...args: Parameters<Collection<GameDailyDoc>['bulkWrite']>) => (fail ? Promise.reject(new Error('down')) : col.bulkWrite(...args)) } as unknown as Collection<GameDailyDoc>;
    const s = new GameStatsService(flaky);
    const at = new Date('2026-11-12T06:00:00Z');
    s.created('dots', at);
    await expect(s.flush()).rejects.toThrow('down');
    s.created('dots', at);
    fail = false;
    await s.flush();
    expect(await col.findOne({ _id: '2026-11-12:dots' })).toMatchObject({ created: 2 });
  });

  it('report: totals, rates, trend, busy hours and the low-play list', async () => {
    const s = new GameStatsService(col);
    const now = new Date('2026-11-20T06:00:00Z');
    const day = (n: number) => new Date(now.getTime() - n * 86_400_000);
    for (let i = 0; i < 60; i++) {
      s.started({ kind: 'bluff', seats: 4, bots: 1, accounts: [`p${i % 30}`], rematch: i % 3 === 0, at: day(i % 5) });
      s.ended('bluff', 'finished', 10, day(i % 5));
    }
    for (let i = 0; i < 40; i++) s.started({ kind: 'ludo', seats: 2, bots: 0, accounts: [`p${i}`], rematch: false, at: day(1) });
    s.started({ kind: 'darts', seats: 2, bots: 1, accounts: [], rematch: false, at: day(2) });
    // 40 days ago: outside 7 and 30 days
    s.started({ kind: 'gomoku', seats: 2, bots: 0, accounts: [], rematch: false, at: day(40) });
    const r: GameAnalytics = await s.report(7, (k) => k === 'darts', now);
    expect(r).toMatchObject({ days: 7, from: '2026-11-14', to: '2026-11-20', totals: { started: 101, finished: 60 } });
    const bluff = r.games.find((g) => g.kind === 'bluff')!;
    expect(bluff).toMatchObject({ started: 60, finished: 60, finishRate: 1, minutes: 600, avgMinutes: 10, rematches: 20, rematchRate: 0.333, botShare: 0.25, players: { '4': 60 } });
    expect(Math.abs(bluff.uniquePlayers - 30)).toBeLessThanOrEqual(3);
    expect(bluff.trend).toHaveLength(7);
    expect(bluff.trend.reduce((a, b) => a + b, 0)).toBe(60);
    expect(r.games[0].kind).toBe('bluff');
    expect(r.games).toHaveLength(GAME_CATALOG.length);
    expect(r.hours[11]).toBe(101);
    expect(r.daily.at(-1)).toMatchObject({ day: '2026-11-20', started: 12 });
    // darts: 1 of 101 starts is under 2% and under 20 games; unplayed games are low too
    const low = r.lowPlay.map((g) => g.kind);
    expect(low).toContain('darts');
    expect(low).toContain('gomoku');
    expect(low).not.toContain('ludo');
    expect(low).not.toContain('bluff');
    expect(r.lowPlay.find((g) => g.kind === 'darts')).toMatchObject({ started: 1, hidden: true });
    expect(r.lowPlayRule).toEqual(LOW_PLAY);
    // 90 days sees the old gomoku game
    expect((await s.report(90, () => false, now)).games.find((g) => g.kind === 'gomoku')!.started).toBe(1);
  });
});

describe.skipIf(!MONGO)('game analytics from real rooms', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let admin = '';
  const opened: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    admin = (await request(server.app).post('/api/auth/register').send({ username: 'an_boss', password: 'secret-pass-1', displayName: 'Boss' })).body.token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'an_boss' }).expect(200);
  });
  afterAll(async () => {
    opened.forEach((s) => s.disconnect());
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  async function player(token?: string) {
    const c = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: token ? { token } : {} }), state: null as RoomView | null };
    c.socket.on('state', (s: RoomView) => (c.state = s));
    await new Promise<void>((r) => c.socket.once('connect', () => r()));
    opened.push(c.socket);
    return c;
  }
  const send = (c: { socket: Socket }, ev: string, p: object = {}) => c.socket.timeout(3000).emitWithAck(ev, p) as Promise<{ ok: boolean; code?: string; error?: string }>;
  async function until(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it('counts rooms, starts, stops, rematches, forfeits and finishes; the admin report shows them', async () => {
    const token = (await request(server.app).post('/api/auth/register').send({ username: 'an_pl', password: 'secret-pass-1', displayName: 'Pl' })).body.token;
    const a = await player(token);
    const b = await player();
    const made = await send(a, 'room:create', { name: 'A' });
    await send(b, 'room:join', { code: made.code, name: 'B' });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing');
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'lobby');
    // the same two start again within 10 minutes: a rematch
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing');
    // B walks out: a forfeit, and with one person left the game is over
    expect(await send(b, 'room:leave')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'over' || a.state?.phase === 'lobby');

    const res = await request(server.app).get('/api/admin/analytics?days=7').set('Authorization', `Bearer ${admin}`).expect(200);
    const r = res.body as GameAnalytics;
    const bluff = r.games.find((g) => g.kind === 'bluff')!;
    expect(bluff).toMatchObject({ created: 1, started: 2, stopped: 1, finished: 1, rematches: 1, players: { '2': 2 }, botShare: 0 });
    expect(bluff.forfeits.left).toBe(1);
    expect(bluff.uniquePlayers).toBe(1);
    const raw = JSON.stringify(await store.users['cols'].gameDaily.find({}).toArray());
    expect(raw).not.toMatch(/[a-f0-9]{24}/);
    expect((await request(server.app).get('/api/admin/analytics?days=12').set('Authorization', `Bearer ${admin}`)).status).toBe(400);
    expect((await request(server.app).get('/api/admin/analytics?days=7')).status).toBe(401);
  });
});
