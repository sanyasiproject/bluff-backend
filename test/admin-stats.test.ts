import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId, type Document } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Collections, GameDoc } from '../src/db/documents.js';
import { connectMongo, type MongoConnection } from '../src/db/mongo.js';
import type { LiveRoomsCollection } from '../src/persist/types.js';
import { createBluffServer } from '../src/server.js';
import { AdminStatsService } from '../src/services/adminStats.js';
import { readDbSpace, type SpaceDb } from '../src/services/dbSpace.js';
import { createStore, type Store } from '../src/services/store.js';
import { DB_SPACE_LIMIT_MB, type AdminDbSpace, type AdminStats, type GameKind } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (throwaway databases are created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const STAMP = Date.now();
const NAMES = (db: string) => ({ db, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' });
const ADMIN_KEY = 'test-admin-key-stats';

/** a database that refuses every stats call, as a locked-down plan might */
const refuse = async (): Promise<never> => {
  throw new Error('not authorized on bluff to execute command { dbStats: 1 }');
};
const refusing = { command: refuse, listCollections: () => ({ toArray: refuse }), collection: () => ({ aggregate: () => ({ toArray: refuse }) }) } as unknown as SpaceDb;
const UNKNOWN: AdminDbSpace = { limitBytes: DB_SPACE_LIMIT_MB * 1024 * 1024, stats: null, top: null };

describe('database space reader', () => {
  it('shows unknown, never an error, without a database or when every stats call is refused', async () => {
    expect(UNKNOWN.limitBytes).toBe(512 * 1024 * 1024);
    await expect(readDbSpace(null)).resolves.toEqual(UNKNOWN);
    await expect(readDbSpace(refusing)).resolves.toEqual(UNKNOWN);
    // calls that throw before they even start
    const boom = () => {
      throw new Error('command not allowed on this plan');
    };
    await expect(readDbSpace({ command: boom, listCollections: boom, collection: boom } as unknown as SpaceDb)).resolves.toEqual(UNKNOWN);
  });
});

async function dropDb(name: string) {
  const client = new MongoClient(MONGO!);
  await client.connect();
  await client.db(name).dropDatabase();
  await client.close();
}

describe.skipIf(!MONGO)('GET /api/admin/stats', () => {
  const DB = `bluff_test_stats_api_${STAMP}`;
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let adminToken = '';
  let userToken = '';
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES(DB), { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    const reg = (username: string, displayName: string) => request(server.app).post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName });
    adminToken = (await reg('stats_boss', 'Bossman')).body.token;
    userToken = (await reg('stats_player', 'Ashaji')).body.token;
    expect(adminToken && userToken).toBeTruthy();
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'stats_boss' }).expect(200);
  });

  afterAll(async () => {
    for (const s of sockets) s.disconnect();
    server.close();
    await dropDb(DB);
    await store.close();
  });

  const stats = (token?: string) => {
    const req = request(server.app).get('/api/admin/stats');
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  it('needs a login (401) and the admin role (403)', async () => {
    expect((await stats()).status).toBe(401);
    expect((await stats(userToken)).status).toBe(403);
    expect((await stats(adminToken)).status).toBe(200);
  });

  it('counts live sockets, rooms and seats from memory, with no personal data', async () => {
    const guest = connect(url, { transports: ['websocket'], forceNew: true });
    const player = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: userToken } });
    sockets.push(guest, player);
    await Promise.all([guest, player].map((s) => new Promise<void>((r) => s.once('connect', () => r()))));
    const made = (await guest.timeout(3000).emitWithAck('room:create', { name: 'Gita' })) as { ok: boolean };
    expect(made.ok).toBe(true);

    const res = await stats(adminToken);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.body as AdminStats;
    expect(body.now).toMatchObject({ sockets: 2, users: 1, guests: 1, players: 1, watchers: 0, bots: 0, savedRoomsWaiting: 0 });
    expect(body.now.rooms).toEqual({ total: 1, playing: 0, lobby: 1, byGame: [{ kind: 'bluff', playing: 0, lobby: 1 }] });
    expect(body.server).toMatchObject({ node: process.version, roomsRestored: 0, maxSocketsPerIp: 2 });
    expect(body.server.uptimeSec).toBeGreaterThanOrEqual(0);
    expect(body.server.rssMb).toBeGreaterThan(0);
    expect(body.days).toHaveLength(14);
    expect(body.totals.accounts).toBe(2);
    expect(body.today.newAccounts).toBe(2);
    // counts only: no names, usernames, emails or addresses
    const text = JSON.stringify(body);
    for (const bad of ['stats_boss', 'stats_player', 'Bossman', 'Ashaji', 'Gita', '127.0.0.1', '::1', '@']) expect(text).not.toContain(bad);
  });

  it('shows how full the database is against the 512 MB plan, with its biggest collections', async () => {
    const space = (await stats(adminToken)).body.space as AdminDbSpace;
    expect(space.limitBytes).toBe(DB_SPACE_LIMIT_MB * 1048576);
    const s = space.stats!;
    expect(Object.keys(s).sort()).toEqual(['dataBytes', 'indexBytes', 'objects', 'storageBytes', 'usedBytes']);
    expect(s.usedBytes).toBe(s.dataBytes + s.indexBytes);
    expect(s.usedBytes).toBeGreaterThan(0);
    expect(s.storageBytes).toBeGreaterThan(0);
    expect(s.objects).toBeGreaterThanOrEqual(2);
    const top = space.top!;
    expect(top.length).toBeGreaterThanOrEqual(1);
    expect(top.length).toBeLessThanOrEqual(5);
    expect(top.map((c) => c.bytes)).toEqual(top.map((c) => c.bytes).sort((a, b) => b - a));
    for (const c of top) {
      // names and sizes only: nothing about the host
      expect(Object.keys(c).sort()).toEqual(['bytes', 'name']);
      expect(c.bytes).toBeGreaterThan(0);
      expect(c.name.startsWith('system.')).toBe(false);
    }
  });

  it('answers with unknown space when the database refuses its stats', async () => {
    const conn = await connectMongo(MONGO!, NAMES(DB));
    const before = store.adminStats;
    store.adminStats = new AdminStatsService(conn.cols, store.liveRooms, Date.now, refusing);
    try {
      const res = await stats(adminToken);
      expect(res.status).toBe(200);
      const body = res.body as AdminStats;
      expect(body.space).toEqual(UNKNOWN);
      expect(body.days).toHaveLength(14);
      expect(body.totals.accounts).toBe(2);
    } finally {
      store.adminStats = before;
      await conn.client.close();
    }
  });
});

describe.skipIf(!MONGO)('admin stats numbers (MongoDB)', () => {
  const DB = `bluff_test_stats_db_${STAMP}`;
  let conn: MongoConnection;
  let cols: Collections;
  let liveRooms: LiveRoomsCollection;
  // 12:00 IST on 10 March 2026; that IST day started at 18:30 UTC on 9 March
  const NOW = Date.parse('2026-03-10T06:30:00Z');
  const A = new ObjectId();
  const B = new ObjectId();
  const C = new ObjectId();

  const user = (_id: ObjectId, createdAt: string, lastSeenAt?: string) =>
    ({ _id, username: _id.toHexString(), displayName: 'x', role: 'user', coins: 0, stats: {}, createdAt: new Date(createdAt), lastLoginAt: null, ...(lastSeenAt ? { lastSeenAt: new Date(lastSeenAt) } : {}) }) as never;
  const player = (userId: ObjectId | null, coinChange = 0) => ({ userId, name: 'x', guest: !userId, place: null, won: coinChange > 0, loser: false, kicked: false, coinChange, bonus: 0, stats: {} });
  const game = (kind: GameKind, endedAt: string, players: ReturnType<typeof player>[], status: GameDoc['status'] = 'finished', stake = 0) =>
    ({ _id: new ObjectId(), roomCode: 'ABCD', config: { game: kind }, status, startedAt: new Date(Date.parse(endedAt) - 60_000), endedAt: new Date(endedAt), durationSec: 60, stake, pot: 0, players, winnerName: null, loserName: null, awards: [] }) as never;

  beforeAll(async () => {
    conn = await connectMongo(MONGO!, NAMES(DB));
    cols = conn.cols;
    liveRooms = conn.client.db(DB).collection('live_rooms') as unknown as LiveRoomsCollection;
    await cols.users.insertMany([
      user(A, '2026-03-09T18:00:00Z', '2026-03-09T12:00:00Z'), // 23:30 IST on the 9th: yesterday
      user(B, '2026-03-09T19:00:00Z'), // 00:30 IST on the 10th: today
      user(C, '2026-02-01T00:00:00Z', '2026-03-10T05:00:00Z'), // opened the app today
    ]);
    await cols.games.insertMany([
      game('bluff', '2026-03-09T18:29:00Z', [player(A), player(null)]), // 23:59 IST: yesterday
      game('ludo', '2026-03-09T18:31:00Z', [player(A, 100), player(B, -100)], 'finished', 100), // 00:01 IST: today
      game('bluff', '2026-03-10T03:00:00Z', [player(B)], 'ended_early'),
      game('bluff', '2026-03-01T10:00:00Z', [player(C)]),
      game('chess', '2026-02-15T10:00:00Z', [player(A), player(C)]), // older than 14 days
    ]);
    const chess = (rated: boolean, endedAt: string) => ({ _id: new ObjectId(), userIds: [A], rated, endedAt: new Date(endedAt) }) as never;
    await cols.chessGames.insertMany([chess(true, '2026-03-08T10:00:00Z'), chess(false, '2026-03-08T10:00:00Z'), chess(true, '2026-02-28T10:00:00Z')]);
    await liveRooms.replaceOne({ _id: 'OPEN1' }, { _id: 'OPEN1', savedAt: new Date(NOW), phase: 'lobby', game: 'bluff', people: 1, v: 1, state: '{}' }, { upsert: true });
    await liveRooms.replaceOne({ _id: 'SAVED' }, { _id: 'SAVED', savedAt: new Date(NOW), phase: 'playing', game: 'bluff', people: 2, v: 1, state: '{}' }, { upsert: true });
  });

  afterAll(async () => {
    await conn.client.db(DB).dropDatabase();
    await conn.client.close();
  });

  it('splits days at IST midnight and counts today, the 14 days and the totals', async () => {
    const s = await new AdminStatsService(cols, liveRooms, () => NOW).get(['OPEN1']);
    expect(s.dbAt).toBe(new Date(NOW).toISOString());
    expect(s.today).toEqual({ day: '2026-03-10', finished: 1, finishedByGame: { ludo: 1 }, stopped: 1, newAccounts: 1, active: 3, coinsWon: 100, coinsLost: 100 });
    expect(s.days).toHaveLength(14);
    expect(s.days[0].day).toBe('2026-02-25');
    expect(s.days[13]).toEqual({ day: '2026-03-10', games: 1, byGame: { ludo: 1 }, newAccounts: 1, active: 3 });
    expect(s.days[12]).toEqual({ day: '2026-03-09', games: 1, byGame: { bluff: 1 }, newAccounts: 1, active: 1 });
    expect(s.days.find((d) => d.day === '2026-03-01')).toEqual({ day: '2026-03-01', games: 1, byGame: { bluff: 1 }, newAccounts: 0, active: 1 });
    expect(s.days.reduce((n, d) => n + d.games, 0)).toBe(3);
    expect(s.topKinds).toEqual(['bluff', 'ludo']);
    expect(s.totals).toEqual({ accounts: 3, games: 5, topGames7d: [{ kind: 'bluff', games: 1 }, { kind: 'ludo', games: 1 }], chessRated7d: 1 });
    expect(s.savedRoomsWaiting).toBe(1);
    // no database handed in: the space shows as unknown
    expect(s.space).toEqual(UNKNOWN);
  });

  it('keeps each part of the space when only the other part is refused', async () => {
    const db = conn.client.db(DB);
    const noSizes = { command: (c: Document) => db.command(c), listCollections: db.listCollections.bind(db), collection: () => refusing.collection('x') } as unknown as SpaceDb;
    const a = (await new AdminStatsService(cols, liveRooms, () => NOW, noSizes).get()).space;
    // users 3, games 5, chess games 3, live rooms 2
    expect(a.stats!.objects).toBeGreaterThanOrEqual(13);
    expect(a.stats!.usedBytes).toBe(a.stats!.dataBytes + a.stats!.indexBytes);
    expect(a.top).toBeNull();
    const noTotals = { command: refuse, listCollections: db.listCollections.bind(db), collection: db.collection.bind(db) } as unknown as SpaceDb;
    const b = (await new AdminStatsService(cols, liveRooms, () => NOW, noTotals).get()).space;
    expect(b.stats).toBeNull();
    expect(b.top).toHaveLength(5);
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    for (const c of b.top!) expect(names).toContain(c.name);
  });

  it('keeps the database part for 60 seconds and reads once for callers at the same time', async () => {
    let now = NOW;
    const svc = new AdminStatsService(cols, liveRooms, () => now);
    const [first, same] = await Promise.all([svc.get(), svc.get()]);
    expect(same).toBe(first);
    expect(first.today.finished).toBe(1);
    await cols.games.insertOne(game('snakes', '2026-03-10T04:00:00Z', [player(B)]));
    now += 59_000;
    expect((await svc.get()).today.finished).toBe(1);
    now += 2_000;
    const fresh = await svc.get();
    expect(fresh.today.finished).toBe(2);
    expect(fresh.today.finishedByGame).toEqual({ ludo: 1, snakes: 1 });
    expect(fresh.dbAt).toBe(new Date(now).toISOString());
  });
});
