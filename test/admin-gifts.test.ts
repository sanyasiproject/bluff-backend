import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import { createBluffServer } from '../src/server.js';
import { coinLedger } from '../src/services/coinLedger.js';
import { GIFT_KEEP_CLAIMED, MAX_LIVE_GIFTS, parseGiftRequest, type GiftDoc } from '../src/services/gifts.js';
import { createStore, type Store } from '../src/services/store.js';
import { GIFT_CLAIM_DAYS, GIFT_MAX_COINS, GIFT_MESSAGE_MAX, type AdminGiftsResponse, type GiftClaim } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_gifts_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-gifts';
const DAY_MS = 86_400_000;

describe('gift request checks', () => {
  const ok = { coins: 500, audience: { kind: 'all' }, message: 'Sorry for the downtime' };
  it('accepts a good request and trims the message', () => {
    expect(parseGiftRequest({ ...ok, message: '  Hi  all  ' })).toEqual({ coins: 500, audience: { kind: 'all' }, message: 'Hi all' });
    expect(parseGiftRequest({ ...ok, audience: { kind: 'active', days: 7 } }).audience).toEqual({ kind: 'active', days: 7 });
    expect(parseGiftRequest({ ...ok, audience: { kind: 'active', days: 30 } }).audience).toEqual({ kind: 'active', days: 30 });
    expect(parseGiftRequest({ ...ok, coins: GIFT_MAX_COINS }).coins).toBe(GIFT_MAX_COINS);
  });
  it('refuses bad coins, audiences and messages; markup is dropped', () => {
    for (const coins of [0, -5, GIFT_MAX_COINS + 1, 1.5, '100', null]) expect(() => parseGiftRequest({ ...ok, coins })).toThrow(/Coins/);
    for (const audience of [undefined, 'all', { kind: 'active' }, { kind: 'active', days: 14 }, { kind: 'friends' }]) {
      expect(() => parseGiftRequest({ ...ok, audience })).toThrow(/active/);
    }
    for (const message of [undefined, '', '   ', 'x'.repeat(GIFT_MESSAGE_MAX + 1), '<b></b>']) expect(() => parseGiftRequest({ ...ok, message })).toThrow();
    expect(parseGiftRequest({ ...ok, message: 'x'.repeat(GIFT_MESSAGE_MAX) }).message).toHaveLength(GIFT_MESSAGE_MAX);
    expect(parseGiftRequest({ ...ok, message: '<script>alert(1)</script>Hello' }).message).toBe('alert(1)Hello');
  });
});

describe.skipIf(!MONGO)('gift to everyone', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let adminToken = '';
  let n = 0;
  const cols = () => store.users['cols'];
  const giftCol = () => store.gifts['gifts'];

  const register = async () => {
    const username = `gift_${++n}_${Date.now() % 100000}`;
    const res = await request(server.app).post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName: `Gifty ${n}` });
    expect(res.status).toBe(201);
    return { id: new ObjectId(res.body.user.id as string), token: res.body.token as string };
  };
  const me = (token: string) => request(server.app).get('/api/me').set('Authorization', `Bearer ${token}`);
  const coinsOf = async (id: ObjectId) => (await cols().users.findOne({ _id: id }))!.coins;
  const send = (body: unknown, token = adminToken) => request(server.app).post('/api/admin/gifts').set('Authorization', `Bearer ${token}`).send(body as object);
  const seen = (id: ObjectId, daysAgo: number) => cols().users.updateOne({ _id: id }, { $set: { lastSeenAt: new Date(Date.now() - daysAgo * DAY_MS) } });
  const newest = async () => (await giftCol().find({}).sort({ sentAt: -1 }).limit(1).toArray())[0];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    const res = await request(server.app).post('/api/auth/register').send({ username: 'gift_boss', password: 'secret-pass-1', displayName: 'Boss' });
    adminToken = res.body.token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'gift_boss' }).expect(200);
  });
  // every test starts with no live gifts
  afterEach(async () => {
    await giftCol().updateMany({ stoppedAt: { $exists: false } }, { $set: { stoppedAt: new Date() } });
    store.gifts['live'] = null;
  });
  afterAll(async () => {
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  it('is for admins only', async () => {
    const player = await register();
    const body = { coins: 10, audience: { kind: 'all' }, message: 'hi' };
    expect((await request(server.app).get('/api/admin/gifts')).status).toBe(401);
    expect((await request(server.app).get('/api/admin/gifts').set('Authorization', `Bearer ${player.token}`)).status).toBe(403);
    expect((await send(body, player.token)).status).toBe(403);
    expect((await request(server.app).post(`/api/admin/gifts/${new ObjectId().toHexString()}/stop`).set('Authorization', `Bearer ${player.token}`)).status).toBe(403);
    expect(await giftCol().countDocuments()).toBe(0);
    expect((await request(server.app).get('/api/admin/gifts').set('Authorization', `Bearer ${adminToken}`)).status).toBe(200);
  });

  it('checks the request (400) and writes nothing then', async () => {
    expect((await send({ coins: 0, audience: { kind: 'all' }, message: 'hi' })).status).toBe(400);
    expect((await send({ coins: 10, audience: { kind: 'active', days: 3 }, message: 'hi' })).status).toBe(400);
    expect((await send({ coins: 10, audience: { kind: 'all' }, message: ' ' })).status).toBe(400);
    expect(await giftCol().countDocuments()).toBe(0);
  });

  it("everyone: paid once on the next /api/me, even with two at once; the ledger says admin_gift; a later account gets nothing", async () => {
    const a = await register();
    const before = await coinsOf(a.id);
    coinLedger.clear();
    const sent = await send({ coins: 750, audience: { kind: 'all' }, message: 'Sorry for the downtime <3' });
    expect(sent.status).toBe(200);
    const list = sent.body as AdminGiftsResponse;
    expect(list.gifts[0]).toMatchObject({ coins: 750, audience: { kind: 'all' }, message: 'Sorry for the downtime <3', claimed: 0, status: 'live', by: 'Boss' });
    expect(list.gifts[0].eligible).toBeGreaterThanOrEqual(2);
    expect(new Date(list.gifts[0].expiresAt).getTime() - new Date(list.gifts[0].sentAt).getTime()).toBe(GIFT_CLAIM_DAYS * DAY_MS);
    // sending wrote one gift document and no account
    expect(await coinsOf(a.id)).toBe(before);
    expect((await newest()).ids).toBeUndefined();

    const [r1, r2] = await Promise.all([me(a.token), me(a.token)]);
    const got = [r1.body.gifts, r2.body.gifts].filter(Boolean) as GiftClaim[][];
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual([{ id: list.gifts[0].id, coins: 750, message: 'Sorry for the downtime <3' }]);
    expect(await coinsOf(a.id)).toBe(before + 750);
    expect((await me(a.token)).body.gifts).toBeUndefined();
    expect(await coinsOf(a.id)).toBe(before + 750);
    expect(coinLedger.unflushed().get(istDay())?.in.admin_gift).toBe(750);
    expect((await newest()).claimed).toBe(1);

    const later = await register();
    const laterCoins = await coinsOf(later.id);
    expect((await me(later.token)).body.gifts).toBeUndefined();
    expect(await coinsOf(later.id)).toBe(laterCoins);
  });

  it('active: only accounts seen in the window when it was sent, even if others come back later', async () => {
    const recent = await register();
    const old = await register();
    await seen(recent.id, 2);
    await seen(old.id, 10);
    const sent = await send({ coins: 100, audience: { kind: 'active', days: 7 }, message: 'For regulars' });
    expect(sent.status).toBe(200);
    expect((await newest()).ids?.map(String)).toContain(String(recent.id));
    // the old account comes back now: still not in the audience the gift was sent to
    await seen(old.id, 0);
    const oldBefore = await coinsOf(old.id);
    expect((await me(old.token)).body.gifts).toBeUndefined();
    expect(await coinsOf(old.id)).toBe(oldBefore);
    const recentBefore = await coinsOf(recent.id);
    expect((await me(recent.token)).body.gifts).toHaveLength(1);
    expect(await coinsOf(recent.id)).toBe(recentBefore + 100);

    // 30 days reaches an account last seen 10 days ago
    const month = await register();
    await seen(month.id, 10);
    await send({ coins: 40, audience: { kind: 'active', days: 30 }, message: 'Monthly' });
    const monthBefore = await coinsOf(month.id);
    expect((await me(month.token)).body.gifts).toEqual([expect.objectContaining({ coins: 40, message: 'Monthly' })]);
    expect(await coinsOf(month.id)).toBe(monthBefore + 40);
  });

  it('several gifts waiting are paid together; blocked accounts get nothing', async () => {
    const a = await register();
    const b = await register();
    await send({ coins: 10, audience: { kind: 'all' }, message: 'One' });
    await send({ coins: 20, audience: { kind: 'all' }, message: 'Two' });
    const before = await coinsOf(a.id);
    const res = await me(a.token);
    expect((res.body.gifts as GiftClaim[]).map((g) => g.coins).sort()).toEqual([10, 20]);
    expect(await coinsOf(a.id)).toBe(before + 30);
    // blocked (no login works then, so the service is asked directly)
    await cols().users.updateOne({ _id: b.id }, { $set: { blocked: true } });
    const bDoc = (await cols().users.findOne({ _id: b.id }))!;
    expect((await store.gifts.claim(bDoc)).paid).toEqual([]);
    expect(await coinsOf(b.id)).toBe(bDoc.coins);
  });

  it('stop ends a gift early, is audited, and only once', async () => {
    const a = await register();
    const sent = (await send({ coins: 300, audience: { kind: 'all' }, message: 'Oops' })).body as AdminGiftsResponse;
    const id = sent.gifts[0].id;
    const stop = (gid: string, token = adminToken) => request(server.app).post(`/api/admin/gifts/${gid}/stop`).set('Authorization', `Bearer ${token}`);
    const res = await stop(id);
    expect(res.status).toBe(200);
    expect((res.body as AdminGiftsResponse).gifts.find((g) => g.id === id)).toMatchObject({ status: 'stopped' });
    const before = await coinsOf(a.id);
    expect((await me(a.token)).body.gifts).toBeUndefined();
    expect(await coinsOf(a.id)).toBe(before);
    expect((await stop(id)).status).toBe(409);
    expect((await stop(new ObjectId().toHexString())).status).toBe(404);
    expect((await stop('nope')).status).toBe(404);
    const lines = (await cols().adminAudit.find({}).toArray()).flatMap((l) => l.changes);
    expect(lines.some((l) => l.startsWith('Gift sent: 🪙 300'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Gift stopped: 🪙 300'))).toBe(true);
    expect((await giftCol().findOne({ _id: new ObjectId(id) }))!.stoppedAt).toBeInstanceOf(Date);
  });

  it(`expires after ${GIFT_CLAIM_DAYS} days`, async () => {
    const a = await register();
    await send({ coins: 60, audience: { kind: 'all' }, message: 'Expiring' });
    const gift = (await newest()) as GiftDoc;
    const user = (await cols().users.findOne({ _id: a.id }))!;
    const late = new Date(gift.expiresAt.getTime() + 1000);
    expect((await store.gifts.claim(user, late)).paid).toEqual([]);
    const listed = await store.gifts.list(late);
    expect(listed.gifts.find((g) => g.id === gift._id.toHexString())?.status).toBe('expired');
    // still claimable a moment before it expires
    const early = new Date(gift.expiresAt.getTime() - 1000);
    store.gifts['live'] = null;
    expect((await store.gifts.claim(user, early)).paid).toHaveLength(1);
  });

  it(`at most ${MAX_LIVE_GIFTS} gifts run at once; an account keeps its last ${GIFT_KEEP_CLAIMED} claimed ids`, async () => {
    expect(MAX_LIVE_GIFTS).toBeLessThan(GIFT_KEEP_CLAIMED);
    for (let i = 0; i < MAX_LIVE_GIFTS; i++) expect((await send({ coins: 1, audience: { kind: 'all' }, message: `n${i}` })).status).toBe(200);
    expect((await send({ coins: 1, audience: { kind: 'all' }, message: 'one too many' })).status).toBe(409);
  });
});
