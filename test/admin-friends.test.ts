import { MongoClient } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { AdminFriendsResponse, AuditEntry, FriendsResponse, PublicSettings } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_admin_friends_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-friends';

describe.skipIf(!MONGO)('admin friend controls (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const register = async (username: string) => {
    const body = (await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' })).body;
    return { token: body.token as string, id: body.user.id as string, username };
  };
  type Person = Awaited<ReturnType<typeof register>>;
  const ask = (from: Person, to: Person) => api().post('/api/friends/request').set(bearer(from.token)).send({ username: to.username });
  const befriend = async (a: Person, b: Person) => {
    expect((await ask(a, b)).status).toBe(200);
    expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
  };
  const friendsOf = async (p: Person) => (await api().get('/api/friends').set(bearer(p.token))).body as FriendsResponse;
  let boss: Person;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000 });
    boss = await register('af_boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'af_boss' });
  });

  afterAll(async () => {
    server.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
    await store.close();
  });

  it('lists an account’s friends and requests and removes a friend for both', async () => {
    const [asha, ravi, kiran] = [await register('af_asha'), await register('af_ravi'), await register('af_kiran')];
    await befriend(asha, ravi);
    expect((await ask(kiran, asha)).status).toBe(200);

    const list = (await api().get(`/api/admin/users/${asha.id}/friends`).set(bearer(boss.token))).body as AdminFriendsResponse;
    expect(list.friends.map((f) => f.username)).toEqual(['af_ravi']);
    expect(list.incoming.map((f) => f.username)).toEqual(['af_kiran']);
    expect(list).toMatchObject({ outgoing: [], blocked: [], friendBan: false });
    expect(list.friends[0].since).toBeTruthy();

    expect((await api().get(`/api/admin/users/${asha.id}/friends`).set(bearer(asha.token))).status).toBe(403);
    expect((await api().post(`/api/admin/users/${asha.id}/friends/${ravi.id}/remove`).set(bearer(boss.token))).status).toBe(204);
    expect((await friendsOf(asha)).friends).toEqual([]);
    expect((await friendsOf(ravi)).friends).toEqual([]);
    expect((await api().post(`/api/admin/users/${asha.id}/friends/${ravi.id}/remove`).set(bearer(boss.token))).status).toBe(404);

    // both accounts' admin history says so
    const history = (await api().get(`/api/admin/users/${ravi.id}/history`).set(bearer(boss.token))).body.history as AuditEntry[];
    expect(history[0]).toMatchObject({ action: 'friends', detail: 'Friend removed: @af_asha' });
  });

  it('turns off friend requests for an account, keeping the friends it has', async () => {
    const [mo, pia, raj, sam] = [await register('af_mo'), await register('af_pia'), await register('af_raj'), await register('af_sam')];
    await befriend(mo, pia);
    expect((await ask(raj, mo)).status).toBe(200);

    const after = (await api().post(`/api/admin/users/${mo.id}/friend-ban`).set(bearer(boss.token)).send({ on: true })).body as AdminFriendsResponse;
    expect(after.friendBan).toBe(true);
    expect(after.friends.map((f) => f.username)).toEqual(['af_pia']);
    // the open request was dropped
    expect(after.incoming).toEqual([]);

    const own = await ask(mo, sam);
    expect(own.status).toBe(403);
    expect(own.body.error).toBe("You can't add friends right now");
    expect((await ask(sam, mo)).body.error).toBe("This player can't add friends right now");

    await api().post(`/api/admin/users/${mo.id}/friend-ban`).set(bearer(boss.token)).send({ on: false });
    expect((await ask(mo, sam)).status).toBe(200);
    expect((await api().post(`/api/admin/users/${mo.id}/friend-ban`).set(bearer(boss.token)).send({ on: 'yes' })).status).toBe(400);
  });

  it('keeps two chosen people from ever being friends, both ways, until allowed again', async () => {
    const [ana, ben, cat] = [await register('af_ana'), await register('af_ben'), await register('af_cat')];
    await befriend(ana, ben);

    const blocked = (await api().post(`/api/admin/users/${ana.id}/friend-blocks`).set(bearer(boss.token)).send({ otherId: ben.id, block: true }))
      .body as AdminFriendsResponse;
    expect(blocked.friends).toEqual([]);
    expect(blocked.blocked.map((f) => f.username)).toEqual(['af_ben']);
    const fromBen = (await api().get(`/api/admin/users/${ben.id}/friends`).set(bearer(boss.token))).body as AdminFriendsResponse;
    expect(fromBen.blocked.map((f) => f.username)).toEqual(['af_ana']);

    expect((await ask(ana, ben)).body.error).toBe("You can't be friends with this player");
    expect((await ask(ben, ana)).status).toBe(403);
    // anyone else is fine
    expect((await ask(ana, cat)).status).toBe(200);

    await api().post(`/api/admin/users/${ana.id}/friend-blocks`).set(bearer(boss.token)).send({ otherId: ben.id, block: false });
    await befriend(ben, ana);
    expect((await friendsOf(ana)).friends.map((f) => f.username)).toEqual(['af_ben']);

    expect((await api().post(`/api/admin/users/${ana.id}/friend-blocks`).set(bearer(boss.token)).send({ otherId: ana.id, block: true })).status).toBe(400);
  });

  it('a request accepted from the other side is checked too', async () => {
    const [dev, eva] = [await register('af_dev'), await register('af_eva')];
    expect((await ask(dev, eva)).status).toBe(200);
    await api().post(`/api/admin/users/${eva.id}/friend-blocks`).set(bearer(boss.token)).send({ otherId: dev.id, block: true });
    // the block also dropped the request; a fresh ask is refused
    expect((await api().post(`/api/friends/${dev.id}/accept`).set(bearer(eva.token))).status).toBe(403);
  });

  it('shows the season to every app', async () => {
    const settings = (await api().get('/api/settings')).body as PublicSettings;
    expect(settings.season).toMatchObject({ number: 1, nextAt: null });
    expect(settings.season?.startedAt).toBeTruthy();
    await api().post('/api/admin/ranked/season').set(bearer(boss.token)).send({});
    expect(server.app).toBeTruthy();
    expect(store.settings.switches.publicView().season).toMatchObject({ number: 1 });
    expect(store.settings.switches.publicView().season?.nextAt).toBeTruthy();
  });
});
