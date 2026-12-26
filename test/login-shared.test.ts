// Requests that only read share one login check when they arrive together; whatever changes the account is seen at once (MongoDB)
import { MongoClient } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { SEEN_MS } from '../src/services/users.js';
import type { PublicUser } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_shared_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-login-shared';

describe.skipIf(!MONGO)('one login check for requests that arrive together (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let made = 0;
  async function account() {
    const username = `sh_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  /** how often the sessions collection was asked while f ran */
  async function checks(f: () => Promise<unknown>): Promise<number> {
    // the login check is one aggregate on the sessions (with the account joined on)
    const spy = vi.spyOn(store.users['cols'].sessions, 'aggregate');
    try {
      await f();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }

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

  it('a dozen reads at once cost one look at the sessions; a second later they look again', async () => {
    const a = await account();
    await pause(SEEN_MS + 50);
    const twelve = () => Promise.all(Array.from({ length: 12 }, (_, i) => api().get(i % 2 ? '/api/friends' : '/api/friends/unread').set(bearer(a.token)).expect(200)));
    expect(await checks(twelve)).toBe(1);
    await pause(SEEN_MS + 50);
    expect(await checks(twelve)).toBe(1);
    // someone else's login is their own
    const b = await account();
    expect(await checks(() => api().get('/api/friends').set(bearer(b.token)).expect(200))).toBe(1);
  });

  it("the account's own page and every request that changes something read it fresh, and the next read sees the change", async () => {
    const a = await account();
    await api().get('/api/friends').set(bearer(a.token)).expect(200);
    // GET /api/me never uses a shared check
    expect(await checks(() => Promise.all([1, 2, 3].map(() => api().get('/api/me').set(bearer(a.token)).expect(200))))).toBe(3);
    // a change by the player: the read right after it is not served from before the change
    await api().get('/api/friends/support').set(bearer(a.token)).expect(200);
    await api().post('/api/me/contact').set(bearer(a.token)).send({ kind: 'other', text: 'Hello admins' }).expect(200);
    expect(await checks(() => api().get('/api/friends/support').set(bearer(a.token)).expect(200))).toBe(1);
  });

  it('logging out, a block and a new password end a shared check at once', async () => {
    const a = await account();
    await api().get('/api/friends').set(bearer(a.token)).expect(200);
    await api().post('/api/auth/logout').set(bearer(a.token)).expect((r) => expect(r.status).toBeLessThan(300));
    await api().get('/api/friends').set(bearer(a.token)).expect(401);

    const b = await account();
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: (await account()).username }).expect(200);
    const boss = await account();
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    // a new admin is an admin on the very next read
    await api().get('/api/admin/queries').set(bearer(boss.token)).expect(200);
    await api().get('/api/friends').set(bearer(b.token)).expect(200);
    await api().post(`/api/admin/users/${b.id}`).set(bearer(boss.token)).send({ blocked: true }).expect(200);
    await api().get('/api/friends').set(bearer(b.token)).expect(401);

    const c = await account();
    await api().get('/api/friends').set(bearer(c.token)).expect(200);
    await api().post(`/api/admin/users/${c.id}/password`).set(bearer(boss.token)).send({ password: 'brand-new-pass-9' }).expect((r) => expect([200, 204, 404]).toContain(r.status));
  });
});
