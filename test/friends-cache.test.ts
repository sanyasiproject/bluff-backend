// The friends list the apps ask for every 20 s is answered from a copy in memory; whatever changes it is seen on the very next ask (MongoDB)
import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { FriendsResponse, PublicUser } from '../src/types.js';
import { dbCalls } from './db-calls.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_fcache_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-friends-cache';

describe.skipIf(!MONGO)('the friends list from a copy in memory (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  let made = 0;
  async function account(name: string) {
    const username = `fc_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName: name });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  type Acc = Awaited<ReturnType<typeof account>>;
  const list = async (a: Acc) => (await api().get('/api/friends').set(bearer(a.token)).expect(200)).body as FriendsResponse;
  const befriend = async (a: Acc, b: Acc) => {
    await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username }).expect((r) => expect(r.status).toBeLessThan(300));
    await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token)).expect((r) => expect(r.status).toBeLessThan(300));
  };
  const calls = (f: () => Promise<unknown>) => dbCalls(MONGO!, DB, f, 100);

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000 });
  });
  afterAll(async () => {
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  it('asking again and again costs the database nothing until something changes', async () => {
    const [a, b] = [await account('Asha'), await account('Bina')];
    await befriend(a, b);
    expect((await list(a)).friends.map((f) => f.displayName)).toEqual(['Bina']);
    // the poll: three more asks, also after the 1-second login check has run out
    const polls = await calls(async () => {
      await list(a);
      await new Promise((r) => setTimeout(r, 1100));
      await list(a);
      await list(a);
    });
    expect(polls).toEqual([]);
  });

  it('a new request, an accept, a star and an unfriend all show on the very next ask, for both people', async () => {
    const [a, b] = [await account('Asha'), await account('Bina')];
    expect([(await list(a)).friends.length, (await list(b)).incoming.length]).toEqual([0, 0]);
    await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username }).expect((r) => expect(r.status).toBeLessThan(300));
    expect([(await list(a)).outgoing.length, (await list(b)).incoming.length]).toEqual([1, 1]);
    await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token)).expect((r) => expect(r.status).toBeLessThan(300));
    expect([(await list(a)).friends.length, (await list(b)).friends.length, (await list(b)).incoming.length]).toEqual([1, 1, 0]);
    await api().post(`/api/friends/${b.id}/favourite`).set(bearer(a.token)).send({ on: true }).expect((r) => expect(r.status).toBeLessThan(300));
    expect((await list(a)).friends[0].favourite).toBe(true);
    expect((await list(b)).friends[0].favourite).toBe(false);
    await api().post(`/api/friends/${b.id}/remove`).set(bearer(a.token)).expect((r) => expect(r.status).toBeLessThan(300));
    expect([(await list(a)).friends.length, (await list(b)).friends.length]).toEqual([0, 0]);
  });

  it("a friend's new name, their last seen time and a deleted friend show on the very next ask", async () => {
    const [a, b, c] = [await account('Asha'), await account('Bina'), await account('Chetan')];
    await befriend(a, b);
    await befriend(a, c);
    expect((await list(a)).friends.map((f) => f.displayName)).toEqual(['Bina', 'Chetan']);
    await api().post('/api/me/name').set(bearer(b.token)).send({ displayName: 'Bindu' }).expect(200);
    expect((await list(a)).friends.map((f) => f.displayName)).toEqual(['Bindu', 'Chetan']);
    const before = (await list(a)).friends.find((f) => f.id === c.id)!.lastSeen;
    await new Promise((r) => setTimeout(r, 20));
    await store.users.markSeen(c.id);
    const after = (await list(a)).friends.find((f) => f.id === c.id)!.lastSeen;
    expect(after).not.toBe(before);
    expect(Date.parse(after!)).toBeGreaterThan(Date.now() - 5000);
    // an admin deletes Chetan
    const boss = await account('Boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    await api().post(`/api/admin/users/${c.id}/delete`).set(bearer(boss.token)).send({ confirm: c.username }).expect((r) => expect(r.status).toBeLessThan(300));
    expect((await list(a)).friends.map((f) => f.displayName)).toEqual(['Bindu']);
  });

  it('a blocked or logged-out account is refused on the very next ask, however fresh its last check', async () => {
    const [a, b] = [await account('Asha'), await account('Bina')];
    const boss = await account('Boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    await list(a);
    await api().post(`/api/admin/users/${a.id}`).set(bearer(boss.token)).send({ blocked: true }).expect(200);
    await api().get('/api/friends').set(bearer(a.token)).expect(401);
    await list(b);
    await api().post('/api/auth/logout').set(bearer(b.token)).expect((r) => expect(r.status).toBeLessThan(300));
    await api().get('/api/friends').set(bearer(b.token)).expect(401);
  });

  it('a server that starts again has no copies and answers the same from the database', async () => {
    const [a, b] = [await account('Asha'), await account('Bina')];
    await befriend(a, b);
    const was = await list(a);
    // a second server on the same database, as after a sleep or a restart
    const store2 = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    const server2 = createBluffServer({ store: store2, adminApiKey: ADMIN_KEY, authAttempts: 10_000 });
    try {
      const again = (await request(server2.app).get('/api/friends').set(bearer(a.token)).expect(200)).body as FriendsResponse;
      expect(again).toEqual(was);
      expect(new ObjectId(again.friends[0].id).toHexString()).toBe(b.id);
    } finally {
      server2.close();
      await store2.close();
    }
  });
});
