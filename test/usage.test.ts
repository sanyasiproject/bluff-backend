import type { AddressInfo } from 'node:net';
import { MongoClient, type Collection } from 'mongodb';
import { io as connect } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { readRenderUsage, sumByDay } from '../src/services/renderUsage.js';
import { createStore, type Store } from '../src/services/store.js';
import { guess, UsageService, type UsageDailyDoc } from '../src/services/usage.js';
import { UsageMeter } from '../src/services/usageMeter.js';
import { USAGE_BUILD, USAGE_LIMITS, type AdminUsage, type UsageBar } from '../src/types.js';

const MONGO = process.env.TEST_MONGODB_URI;
const DB = `usage_test_${Date.now()}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1e9;
const bar = (u: AdminUsage, id: UsageBar['id']) => u.bars.find((b) => b.id === id)!;
const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const series = (source: string, points: [string, number][], unit = 'GB') => ({ labels: [{ field: 'service', value: 'srv-1' }, { field: 'trafficSource', value: source }], values: points.map(([timestamp, value]) => ({ timestamp, value })), unit });

describe('the guess for the month', () => {
  const end = Date.UTC(2027, 0, 1);
  const from = Date.UTC(2026, 11, 1);
  it('goes on at the same speed', () => {
    const g = guess(2, 5, from, from + 10 * DAY, end);
    expect(g.expect).toBeCloseTo(6.2);
    // 0.2 a day: 5 is reached after 25 days
    expect(g.fullOn).toBe('2026-12-26');
  });
  it('says nothing too early, and no day when the month ends first', () => {
    expect(guess(1, 5, from, from + HOUR, end)).toEqual({ expect: null, fullOn: null });
    expect(guess(1, 5, from, from + 10 * DAY, end).fullOn).toBeNull();
    expect(guess(0, 5, from, from + 10 * DAY, end).expect).toBeNull();
  });
  it('is full now once the limit is passed', () => expect(guess(6, 5, from, Date.UTC(2026, 11, 9, 20), end).fullOn).toBe('2026-12-10'));
});

describe("Render's numbers", () => {
  it('adds hours up by day, only the total, in any unit', () => {
    const d = sumByDay([series('http', [['2026-12-01T01:00:00Z', 9]]), series('total', [['2026-12-01T01:00:00Z', 0.5], ['2026-12-01T02:00:00Z', 0.25], ['2026-12-02T00:00:00Z', 1]])]);
    expect([...d]).toEqual([['2026-12-01', 0.75 * GB], ['2026-12-02', GB]]);
    expect(sumByDay([series('total', [['2026-12-01T01:00:00Z', 3]], 'MB')]).get('2026-12-01')).toBe(3e6);
  });
  it('says why it has no numbers and never throws', async () => {
    const key = { apiKey: 'k', serviceId: 'srv-1' };
    expect((await readRenderUsage({ apiKey: '', serviceId: 'srv-1' })).state).toBe('missing');
    expect((await readRenderUsage(null)).state).toBe('missing');
    expect((await readRenderUsage(key, Date.now(), answer({}, 401))).state).toBe('refused');
    expect((await readRenderUsage(key, Date.now(), answer({}, 500))).state).toBe('failed');
    expect((await readRenderUsage(key, Date.now(), answer({ not: 'a list' }))).state).toBe('failed');
    expect((await readRenderUsage(key, Date.now(), (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).state).toBe('failed');
  });
});

describe.skipIf(!MONGO)('usage with a database', () => {
  let mongo: MongoClient;
  let col: Collection<UsageDailyDoc>;
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let admin = '';
  let player = '';
  const now = Date.UTC(2026, 11, 11);
  const make = (key: { apiKey: string; serviceId: string } | null = null, get?: typeof fetch) => new UsageService(col, new UsageMeter(), key, async () => ({ limitBytes: 1, stats: null, top: null }), () => now, get);

  beforeAll(async () => {
    mongo = await new MongoClient(MONGO!).connect();
    col = mongo.db(DB).collection<UsageDailyDoc>('usage_unit');
    store = await createStore(MONGO!, { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' }, { defaultCoins: 100, sessionTtlDays: 1 });
    server = createBluffServer({ store });
    await new Promise<void>((r) => server.httpServer.listen(0, r));
    url = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    const sign = async (username: string) => (await request(url).post('/api/auth/register').send({ username, password: 'local-test-1' })).body.token as string;
    [admin, player] = [await sign('usage_admin'), await sign('usage_player')];
    await mongo.db(DB).collection('users').updateOne({ username: 'usage_admin' }, { $set: { role: 'admin' } });
  });
  afterAll(async () => {
    server?.close();
    await store?.close();
    await mongo?.db(DB).dropDatabase();
    await mongo?.close();
  });
  beforeEach(() => col.deleteMany({}));

  it('adds a month up, leaves older days out and guesses the end', async () => {
    await col.insertMany([
      { _id: '2026-11-30', from: new Date(now - 11 * DAY), api: 9 * GB },
      { _id: '2026-12-01', from: new Date(now - 10 * DAY), api: GB, live: GB / 2, db: GB / 2, awakeSec: 36_000, dbOpsMax: 95, wide: 100, hours: { 20: 7 } },
      { _id: '2026-12-08', from: new Date(now - 3 * DAY), dbOpsMax: 71, rssMax: 300 * 1_048_576, upright: 10, hours: { 20: 3 } },
    ]);
    const u = await make().report();
    expect(bar(u, 'renderGb')).toMatchObject({ used: 2, limit: 5, estimate: true, fullOn: '2026-12-26' });
    expect(bar(u, 'renderHours').used).toBeCloseTo(10, 1);
    // the peak is of the last 7 days, not of the 1st
    expect(bar(u, 'dbOps').used).toBe(71);
    expect(bar(u, 'memoryMb').used).toBeGreaterThanOrEqual(300);
    expect(bar(u, 'dbMb').used).toBeNull();
    expect(bar(u, 'vercelFiles').used).toBe(100 * USAGE_BUILD.wide.files + 10 * USAGE_BUILD.upright.files);
    expect(u.hours[20]).toBe(10);
    expect(u.split).toEqual({ api: GB, live: GB / 2, db: GB / 2 });
    expect(u.render).toBe('missing');
  });

  it("uses Render's number for a day when there is one, and keeps the biggest", async () => {
    await col.insertOne({ _id: '2026-12-10', from: new Date(now - DAY), api: 3 * GB });
    const s = make({ apiKey: 'k', serviceId: 'srv-1' }, answer([series('total', [['2026-12-10T05:00:00Z', 1], ['2026-12-09T05:00:00Z', 0.5]])]));
    await s.pullRender();
    const u = await s.report();
    expect(bar(u, 'renderGb')).toMatchObject({ used: 1.5, estimate: false });
    expect(u.render).toBe('ok');
    await make({ apiKey: 'k', serviceId: 'srv-1' }, answer([series('total', [['2026-12-10T05:00:00Z', 0.2]])])).pullRender();
    expect((await col.findOne({ _id: '2026-12-10' }))?.render).toBe(GB);
  });

  it('counts real bytes, live games apart from the API, and database calls', async () => {
    await store.usage.report();
    const read = async () => (await request(url).get('/api/admin/usage').set('Authorization', `Bearer ${admin}`)).body as AdminUsage;
    const before = await read();
    for (let i = 0; i < 5; i++) await request(url).get('/api/settings');
    const s = connect(url, { transports: ['websocket'], auth: { token: player } });
    await new Promise<void>((r, no) => (s.on('connect', () => r()), s.on('connect_error', no)));
    await new Promise((r) => setTimeout(r, 200));
    const after = await read();
    s.close();
    expect(after.split.api - before.split.api).toBeGreaterThan(5000);
    expect(after.split.live).toBeGreaterThan(before.split.live + 50);
    expect(after.split.db).toBeGreaterThan(before.split.db);
    expect(after.days.at(-1)!.dbOps).toBeGreaterThan(before.days.at(-1)!.dbOps);
    expect(bar(after, 'dbOps').used).toBeGreaterThan(0);
    expect(bar(after, 'dbMb').used).toBeGreaterThan(0);
  });

  it('is for admins only; limits are checked, saved and logged', async () => {
    const put = (token: string, body: object) => request(url).put('/api/admin/usage/limits').set('Authorization', `Bearer ${token}`).send(body);
    expect((await request(url).get('/api/admin/usage')).status).toBe(401);
    expect((await request(url).get('/api/admin/usage').set('Authorization', `Bearer ${player}`)).status).toBe(403);
    expect((await put(player, { renderGb: 9 })).status).toBe(403);
    for (const bad of [{ renderGb: 0 }, { renderGb: -1 }, { renderGb: '9' }, { other: 5 }, { constructor: 5 }, {}, { renderGb: 1e12 }]) expect((await put(admin, bad)).status, JSON.stringify(bad)).toBe(400);
    const ok = (await put(admin, { renderGb: 25, dbOps: 500 })).body as AdminUsage;
    expect(ok.limits).toEqual({ ...USAGE_LIMITS, renderGb: 25, dbOps: 500 });
    expect(bar(ok, 'renderGb').limit).toBe(25);
    expect(JSON.stringify(await mongo.db(DB).collection('audit_log').find().toArray())).toContain('renderGb 25');
  });

  it('counts a new version per app', async () => {
    const say = (body: object) => request(url).post('/api/usage/build').send(body);
    expect((await say({ app: 'wide' })).status).toBe(204);
    for (const bad of [{ app: 'other' }, { app: 'toString' }, {}]) expect((await say(bad)).status).toBe(400);
    expect(bar(await store.usage.report(), 'vercelFiles').used).toBe(USAGE_BUILD.wide.files);
  });
});
