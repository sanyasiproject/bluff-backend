// How many database calls each request of an opening app makes (MongoDB's own profiler counts them), so the number can't creep back
import { io as connect } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import { SEEN_MS } from '../src/services/users.js';
import type { FriendsResponse, PublicUser, ShopResponse, SupportChatsResponse } from '../src/types.js';
import { ADMIN_KEY, befriend, dropDb, MONGO, player, register, startServer, wait, type Player } from './cups-socket-helpers.js';
import { dbCalls, tally } from './db-calls.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const DB = `bluff_test_request_calls_${Date.now()}`;

/** the most calls each request may make by itself: its login check (one call) and its own work */
const MOST: Record<string, number> = {
  // the login check alone: it also counts the friend requests, and nothing is due on a second visit
  '/api/me': 1,
  // the links with their accounts joined on
  '/api/friends': 2,
  // the counts by sender, with "is a friend" joined on
  '/api/friends/unread': 2,
  // the thread's newest message and its unread count
  '/api/friends/support': 2,
  // my cups, then my trophies and today's prizes (read fresh: a cup ends without a request)
  '/api/me/cups': 3,
  // answered from the account the login check read
  '/api/me/shop': 1,
  // their services still read the account themselves (the other half of this work)
  '/api/me/missions': 3,
  '/api/me/pass': 2,
  '/api/me/league': 3,
};

describe.skipIf(!MONGO)('database calls per request when an app opens (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let me: Player;
  let pal: Player;
  /** an admin's login */
  let boss = '';
  const bearer = () => ({ Authorization: `Bearer ${me.token}` });
  const get = (path: string) => request(server.app).get(path).set(bearer()).expect(200);
  /** the calls of f by itself: no login check of an earlier request is still shared */
  const alone = async (f: () => Promise<unknown>) => {
    await wait(SEEN_MS + 100);
    return dbCalls(MONGO!, DB, f);
  };

  beforeAll(async () => {
    // the cups' usual timings: the runner's own checks stay out of the counts
    ({ store, server, url } = await startServer(DB, {}));
    me = await player(url, server.app, 'calls_me', 'Mira');
    pal = await player(url, server.app, 'calls_pal', 'Asha');
    await befriend(server.app, me, pal);
    // a third account asks to be my friend, so every list has someone
    const asker = await player(url, server.app, 'calls_asker', 'Kabir');
    await request(server.app).post('/api/friends/request').set({ Authorization: `Bearer ${asker.token}` }).send({ username: me.username }).expect(200);
    asker.socket.disconnect();
    // an unread message from my friend and a Support thread of my own (an admin is there to get it), so those two have work to do
    boss = (await register(server.app, 'calls_admin')).token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'calls_admin' }).expect(200);
    await request(server.app).post(`/api/friends/${me.id}/messages`).set({ Authorization: `Bearer ${pal.token}` }).send({ text: 'Hello Mira' }).expect(201);
    await request(server.app).post('/api/me/contact').set(bearer()).send({ kind: 'other', text: 'Hello admins' }).expect(200);
    // the day's reward, a first set of missions and the gifts in memory are a first visit's work, not every visit's
    for (const path of Object.keys(MOST)) await get(path);
    // the server's own work at start is over
    await wait(500);
  }, 60_000);

  afterAll(async () => {
    me?.socket.disconnect();
    pal?.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
  }, 60_000);

  it('each request by itself stays within its number of calls', async () => {
    const seen: Record<string, string[]> = {};
    for (const path of Object.keys(MOST)) seen[path] = await alone(() => get(path));
    console.log('[request-calls] by itself:', JSON.stringify(Object.fromEntries(Object.entries(seen).map(([p, c]) => [p, `${c.length}: ${c.join(' · ')}`])), null, 2));
    for (const [path, calls] of Object.entries(seen)) expect(calls.length, `${path} made ${JSON.stringify(tally(calls))}`).toBeLessThanOrEqual(MOST[path]);
    // the page still says what it said
    const page = (await get('/api/me')).body as { user: PublicUser; friendRequests: number };
    expect(page.user.id).toBe(me.id);
    expect(page.friendRequests).toBe(1);
    const friends = (await get('/api/friends')).body as FriendsResponse;
    expect(friends.friends.map((f) => f.id)).toEqual([pal.id]);
    expect(friends.incoming).toHaveLength(1);
    expect((await get('/api/friends/unread')).body).toMatchObject({ total: 1, byFriend: { [pal.id]: 1 } });
    expect(((await get('/api/friends/support')).body as SupportChatsResponse).chats).toHaveLength(1);
    expect((await get('/api/me/shop')).body).toMatchObject({ coins: page.user.coins });
  }, 60_000);

  it("the page's fresh check is shared by the reads of that second, and dropped the moment the account changes", async () => {
    /** login checks made while f ran */
    const checks = async (f: () => Promise<unknown>) => {
      const spy = vi.spyOn(store.users['cols'].sessions, 'aggregate');
      try {
        await f();
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const shopCoins = async () => ((await get('/api/me/shop')).body as ShopResponse).coins;
    await wait(SEEN_MS + 100);
    // one login check for the three
    expect(await checks(() => get('/api/me').then(() => get('/api/friends')).then(() => get('/api/me/shop')))).toBe(1);
    // an admin moves coins: the shop, answered from the login check, shows them on the very next read
    const before = await shopCoins();
    await request(server.app).post(`/api/admin/users/${me.id}/coins`).set({ Authorization: `Bearer ${boss}` }).send({ amount: 250, reason: 'test' }).expect(200);
    expect(await shopCoins()).toBe(before + 250);
    // a visit that pays something (the stake of a game long gone comes back) drops the check it shared
    await store.users['cols'].users.updateOne({ username: me.username }, { $inc: { coins: -100 }, $set: { held: { room: 'ZZZZ', game: 'gone', amount: 100, at: new Date(Date.now() - 86_400_000) } } });
    expect(
      await checks(async () => {
        expect(((await get('/api/me')).body as { user: PublicUser }).user.coins).toBe(before + 250);
        expect(await shopCoins()).toBe(before + 250);
      }),
    ).toBe(2);
    // logging out right after the page refuses the very next read
    const gone = await register(server.app, 'calls_gone');
    const auth = { Authorization: `Bearer ${gone.token}` };
    await request(server.app).get('/api/me').set(auth).expect(200);
    await request(server.app).post('/api/auth/logout').set(auth).expect((r) => expect(r.status).toBeLessThan(300));
    await request(server.app).get('/api/friends').set(auth).expect(401);
    // and so does a block right after the page
    const out = await register(server.app, 'calls_out');
    await request(server.app).get('/api/me').set({ Authorization: `Bearer ${out.token}` }).expect(200);
    await request(server.app).post(`/api/admin/users/${out.id}`).set({ Authorization: `Bearer ${boss}` }).send({ blocked: true }).expect(200);
    await request(server.app).get('/api/friends').set({ Authorization: `Bearer ${out.token}` }).expect(401);
    await request(server.app).get('/api/me').set({ Authorization: `Bearer ${out.token}` }).expect(401);
  }, 60_000);

  it('a game connection opening: one login read and one write of the last online time', async () => {
    me.socket.disconnect();
    await wait(300);
    const calls = await alone(
      () =>
        new Promise<void>((resolve) => {
          me.socket = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: me.token, ready: true } });
          me.socket.once('connect', () => resolve());
        }),
    );
    console.log('[request-calls] socket:', `${calls.length}: ${calls.join(' · ')}`);
    expect(calls.length, JSON.stringify(tally(calls))).toBeLessThanOrEqual(2);
  }, 30_000);

  it('an app opening sends them all at once: the reads share one login check', async () => {
    const calls = await alone(() => Promise.all(Object.keys(MOST).map((path) => get(path))));
    console.log('[request-calls] all at once:', calls.length, JSON.stringify(tally(calls)));
    // GET /api/me reads the login fresh; the other eight share one check
    const own = Object.entries(MOST).reduce((n, [path, most]) => n + most - (path === '/api/me' ? 0 : 1), 0);
    expect(calls.length, JSON.stringify(tally(calls))).toBeLessThanOrEqual(own + 1);
  }, 30_000);
});
