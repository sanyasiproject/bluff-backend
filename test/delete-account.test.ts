import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { DELETE_TEXT, DELETED_NAME, type AdminUser, type AdminUserDetail, type PublicUser } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_delete_account_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-delete-account';

describe.skipIf(!MONGO)('admin deletes an account', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let admin = { id: '', token: '', username: '' };
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    admin = await account('del_boss');
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'del_boss' }).expect(200);
  });

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const cols = () => store.users['cols'];
  let made = 0;
  async function account(username = `del_${++made}`, displayName?: string) {
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1', ...(displayName ? { displayName } : {}) });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  const del = (id: string, confirm: unknown, token = admin.token) => api().post(`/api/admin/users/${id}/delete`).set(bearer(token)).send({ confirm });

  it('refuses yourself, other admins, a wrong confirm and players', async () => {
    const p = await account();
    expect((await del(admin.id, admin.username)).body.error).toBe(DELETE_TEXT.self);
    const other = await account('del_boss2');
    await api().post('/api/admin/make-admin').set(bearer(admin.token)).send({ username: 'del_boss2' }).expect(200);
    expect((await del(other.id, other.username)).body.error).toBe(DELETE_TEXT.admin);
    expect((await del(p.id, 'someone_else')).body.error).toBe(DELETE_TEXT.confirm);
    expect((await del(p.id, undefined)).body.error).toBe(DELETE_TEXT.confirm);
    expect((await del(p.id, p.username, p.token)).status).toBe(403);
    expect((await del(new ObjectId().toHexString(), 'x')).status).toBe(404);
    // nothing changed
    expect((await api().get('/api/me').set(bearer(p.token))).status).toBe(200);
  });

  it('erases personal data, friends, messages, phones and presets; keeps saved games without the name', async () => {
    const p = await account(undefined, 'Asha Rani');
    const friend = await account();
    const pid = new ObjectId(p.id);
    expect((await api().post('/api/friends/request').set(bearer(p.token)).send({ username: friend.username })).body.result).toBe('sent');
    expect((await api().post(`/api/friends/${p.id}/accept`).set(bearer(friend.token))).status).toBe(204);
    expect((await api().post(`/api/friends/${friend.id}/messages`).set(bearer(p.token)).send({ text: 'hi' })).status).toBe(201);
    expect((await api().post(`/api/friends/${p.id}/messages`).set(bearer(friend.token)).send({ text: 'hello' })).status).toBe(201);
    await cols().users.updateOne({ _id: pid }, { $set: { avatar: 'fox.sunset', habits: {} as never, tutorials: ['bluff'] } });
    await cols().push.insertOne({ _id: new ObjectId(), userId: pid, endpoint: `https://push.example/${p.id}`, p256dh: 'k', auth: 'a', createdAt: new Date(), updatedAt: new Date() });
    await cols().presets.insertOne({ _id: new ObjectId(), userId: pid, game: 'bluff', name: 'Mine', key: 'mine', config: {} as never, bots: 0, updatedAt: new Date() });
    const gameId = new ObjectId();
    await cols().games.insertOne({
      _id: gameId, roomCode: 'ABCD', config: {} as never, status: 'finished', startedAt: new Date(), endedAt: new Date(), durationSec: 90, stake: 10, pot: 20,
      players: [
        { userId: pid, name: 'Asha Rani', guest: false, place: 1, won: true, loser: false, kicked: false, coinChange: 10, bonus: 0, stats: {} as never },
        { userId: new ObjectId(friend.id), name: 'Ravi', guest: false, place: 2, won: false, loser: true, kicked: false, coinChange: -10, bonus: 0, stats: {} as never },
      ],
      winnerName: 'Asha Rani', loserName: 'Ravi', awards: [{ emoji: '🏆', title: 'Top', names: ['Asha Rani', 'Ravi'], detail: '' }],
      replay: {
        kind: 'bluff', players: [{ id: 'm1', name: 'Asha Rani', bot: false }, { id: 'm2', name: 'Ravi', bot: false }],
        steps: [{ lines: ['Asha Rani stopped the game', 'Ravi called Asha Rani’s bluff', 'Asha Ranita joined'], turnId: null, counts: [0, 0], pile: 0 }],
      } as never,
    });
    // another game where a guest has the same name: only the seat is changed, never the guest's lines
    const twinId = new ObjectId();
    await cols().games.insertOne({
      _id: twinId, roomCode: 'ABCE', config: {} as never, status: 'finished', startedAt: new Date(), endedAt: new Date(), durationSec: 90, stake: 0, pot: 0,
      players: [
        { userId: null, name: 'Asha Rani', guest: true, place: 1, won: true, loser: false, kicked: false, coinChange: 0, bonus: 0, stats: {} as never },
        { userId: pid, name: 'Asha Rani', guest: false, place: 2, won: false, loser: true, kicked: false, coinChange: 0, bonus: 0, stats: {} as never },
      ],
      winnerName: 'Asha Rani', loserName: 'Asha Rani', awards: [{ emoji: '🏆', title: 'Top', names: ['Asha Rani'], detail: '' }],
    });
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: p.token } });
    sockets.push(s);
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    const kicked = new Promise<void>((resolve) => s.once('disconnect', () => resolve()));

    const res = await del(p.id, p.username.toUpperCase());
    expect(res.status).toBe(200);
    const user = res.body.user as AdminUser;
    expect(user).toMatchObject({ displayName: DELETED_NAME, username: `deleted_${p.id.slice(-6)}`, blocked: true, deleted: true, avatar: null });
    await kicked;

    const doc = await cols().users.findOne({ _id: pid });
    expect(doc?.passwordHash).toBeUndefined();
    expect(doc?.habits).toBeUndefined();
    expect(doc?.tutorials).toBeUndefined();
    expect(doc?.nameWords).toEqual([]);
    expect(doc?.deletedAt).toBeInstanceOf(Date);
    expect(doc?.coins).toBeGreaterThan(0);
    expect(await cols().sessions.countDocuments({ userId: pid })).toBe(0);
    expect(await cols().friends.countDocuments({ $or: [{ requester: pid }, { recipient: pid }] })).toBe(0);
    expect(await cols().messages.countDocuments({ $or: [{ from: pid }, { to: pid }] })).toBe(0);
    expect(await cols().push.countDocuments({ userId: pid })).toBe(0);
    expect(await cols().presets.countDocuments({ userId: pid })).toBe(0);
    const game = await cols().games.findOne({ _id: gameId });
    expect(game?.players.map((x) => x.name)).toEqual([DELETED_NAME, 'Ravi']);
    expect(game?.players[0].coinChange).toBe(10);
    expect(game?.winnerName).toBe(DELETED_NAME);
    expect(game?.awards[0].names).toEqual([DELETED_NAME, 'Ravi']);
    expect(game?.replay?.players.map((x) => x.name)).toEqual([DELETED_NAME, 'Ravi']);
    expect(game?.replay?.steps[0].lines).toEqual([`${DELETED_NAME} stopped the game`, `Ravi called ${DELETED_NAME}’s bluff`, 'Asha Ranita joined']);
    const twin = await cols().games.findOne({ _id: twinId });
    expect(twin?.players.map((x) => x.name)).toEqual(['Asha Rani', DELETED_NAME]);
    expect([twin?.winnerName, twin?.loserName]).toEqual(['Asha Rani', DELETED_NAME]);
    expect(twin?.awards[0].names).toEqual(['Asha Rani']);

    // no login with the old or the new username
    for (const username of [p.username, user.username]) {
      expect((await api().post('/api/auth/login').send({ username, password: 'secret-pass-1' })).body.error).toBe('Wrong username or password');
    }
    expect((await api().get('/api/me').set(bearer(p.token))).status).toBe(401);
    const detail = (await api().get(`/api/admin/users/${p.id}`).set(bearer(admin.token)).expect(200)).body as AdminUserDetail;
    expect(detail.user.deleted).toBe(true);
    expect(detail.history[0]).toMatchObject({ action: 'delete', detail: DELETE_TEXT.audit });
    // the friend's list no longer has them
    expect((await api().get('/api/friends').set(bearer(friend.token)).expect(200)).body.friends).toEqual([]);
    // no reset code for a deleted account
    expect((await api().post(`/api/admin/users/${p.id}/reset-code`).set(bearer(admin.token)).send({ on: true })).status).toBe(404);
  });
});
