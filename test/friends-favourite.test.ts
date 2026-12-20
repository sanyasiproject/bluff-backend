import { MongoClient } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { FriendsResponse, PublicUser } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_fav_test_${Date.now()}`;

describe.skipIf(!MONGO)('favourite friends (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let raw: MongoClient;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, authAttempts: 1000 });
    raw = new MongoClient(MONGO!);
    await raw.connect();
  });

  afterAll(async () => {
    server?.close();
    await raw?.db(DB).dropDatabase();
    await raw?.close();
    await store?.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  let made = 0;
  async function account(name: string) {
    const username = `fav_${name}${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    const user = res.body.user as PublicUser;
    return { id: user.id, token: res.body.token as string, username, name: user.displayName };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  async function befriend(a: Account, b: Account, accept = true) {
    expect((await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username })).body.result).toBe('sent');
    if (accept) expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
  }
  const star = (me: Account, other: Account, on: unknown) => api().post(`/api/friends/${other.id}/favourite`).set(bearer(me.token)).send({ on });
  const list = async (me: Account) => (await api().get('/api/friends').set(bearer(me.token))).body as FriendsResponse;

  it('any number of friends can be favourites; they come first, each part by name', async () => {
    const me = await account('me');
    // names sort a… e…; star the last three so they jump ahead of the first two
    const friends = [await account('a'), await account('b'), await account('c'), await account('d'), await account('e')];
    for (const f of friends) await befriend(me, f);
    for (const f of friends.slice(2)) expect((await star(me, f, true)).status).toBe(204);
    const got = await list(me);
    const order = got.friends.map((f) => f.id);
    const favs = friends.slice(2).map((f) => f.id);
    expect(new Set(order.slice(0, 3))).toEqual(new Set(favs));
    expect(got.friends.slice(0, 3).every((f) => f.favourite === true)).toBe(true);
    expect(got.friends.slice(3).every((f) => f.favourite === false)).toBe(true);
    // within each part, by name
    const names = got.friends.map((f) => f.displayName);
    expect(names.slice(0, 3)).toEqual([...names.slice(0, 3)].sort((x, y) => x.localeCompare(y)));
    expect(names.slice(3)).toEqual([...names.slice(3)].sort((x, y) => x.localeCompare(y)));
    // starring again changes nothing; unstarring moves one back
    expect((await star(me, friends[2], true)).status).toBe(204);
    expect((await star(me, friends[2], false)).status).toBe(204);
    const after = await list(me);
    expect(after.friends.filter((f) => f.favourite).map((f) => f.id).sort()).toEqual(friends.slice(3).map((f) => f.id).sort());
  });

  it('a star is mine alone: the friend never sees it, and their own stars are separate', async () => {
    const [me, pal] = [await account('me'), await account('pal')];
    await befriend(me, pal);
    expect((await star(me, pal, true)).status).toBe(204);
    expect((await list(me)).friends.find((f) => f.id === pal.id)?.favourite).toBe(true);
    expect((await list(pal)).friends.find((f) => f.id === me.id)?.favourite).toBe(false);
    expect((await star(pal, me, true)).status).toBe(204);
    expect((await star(me, pal, false)).status).toBe(204);
    expect((await list(me)).friends.find((f) => f.id === pal.id)?.favourite).toBe(false);
    expect((await list(pal)).friends.find((f) => f.id === me.id)?.favourite).toBe(true);
  });

  it('only friends can be starred, the flag must be true or false, and unfriending drops the star', async () => {
    const [me, asked, stranger] = [await account('me'), await account('asked'), await account('str')];
    await befriend(me, asked, false);
    expect((await star(me, asked, true)).status).toBe(404);
    expect((await star(me, stranger, true)).status).toBe(404);
    await api().post(`/api/friends/${me.id}/accept`).set(bearer(asked.token));
    expect((await star(me, asked, 'yes')).status).toBe(400);
    expect((await star(me, asked, true)).status).toBe(204);
    expect((await api().post(`/api/friends/${asked.id}/favourite`).send({ on: true })).status).toBe(401);
    // unfriend and add again: no star left over
    expect((await api().post(`/api/friends/${asked.id}/remove`).set(bearer(me.token))).status).toBe(204);
    await befriend(me, asked);
    expect((await list(me)).friends.find((f) => f.id === asked.id)?.favourite).toBe(false);
    // requests never carry a favourite flag
    const other = await account('req');
    await befriend(other, me, false);
    expect((await list(me)).incoming.find((f) => f.id === other.id)?.favourite).toBeUndefined();
  });
});
