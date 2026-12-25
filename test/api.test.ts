import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { istDay, istWeek } from '../src/days.js';
import { emptyHabits, mergeHabits } from '../src/habits.js';
import type { GameRecord } from '../src/models.js';
import { createStore, type Store } from '../src/services/store.js';
import { RANK_KICK_WAIT_MS, VOTE_ERROR_TEXT } from '../src/types.js';
import type {
  AuditEntry,
  FriendOnlineEvent,
  FriendsResponse,
  GameSummary,
  GiftEvent,
  GiftReceived,
  InviteEvent,
  PlayerSearchResult,
  PublicUser,
  RoomView,
  ServerInfo,
} from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import './no-rescue.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-123';

type Client = { socket: Socket; state: RoomView | null };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(10);
  }
}

describe('guest-only server', () => {
  it('answers 503 on account routes when no database is configured', async () => {
    const server = createBluffServer();
    const res = await request(server.app).post('/api/auth/login').send({ username: 'a', password: 'b' });
    expect(res.status).toBe(503);
    expect((await request(server.app).get('/health')).body).toEqual({ ok: true, accounts: 'off', guests: true });
    server.close();
  });
});

describe.skipIf(!MONGO)('accounts API (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
    await store.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const register = (username: string, password = 'secret-pass-1', displayName?: string) =>
    api().post('/api/auth/register').send({ username, password, displayName });

  /** today's and this week's missions already finished, so a test that checks exact coin sums isn't paid a random mission */
  async function noMissionPay(...usernames: string[]) {
    const done = (ids: string[]) => ids.map((id) => ({ id, progress: 99, done: true }));
    const missions = {
      rev: 1,
      day: istDay(),
      daily: done(['d-games3', 'd-win1', 'd-friend1']),
      week: istWeek(),
      weekly: done(['w-games15', 'w-wins5', 'w-friend5']),
    };
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).collection('users').updateMany({ username: { $in: usernames } }, { $set: { missions } });
    await client.close();
  }

  async function socketClient(token?: string): Promise<Client> {
    const c: Client = {
      socket: connect(url, { transports: ['websocket'], forceNew: true, auth: token ? { token } : {} }),
      state: null,
    };
    c.socket.on('state', (s: RoomView) => (c.state = s));
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    return c;
  }
  const send = (c: Client, event: string, payload: object = {}) =>
    c.socket.timeout(3000).emitWithAck(event, payload) as Promise<{ ok: boolean; code?: string; error?: string }>;

  it('registers with default coins and rejects bad or duplicate input', async () => {
    const res = await register('ravi_01', 'secret-pass-1', 'Ravi');
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^[\w-]{40,}$/);
    expect(res.body.user).toMatchObject({ username: 'ravi_01', displayName: 'Ravi', role: 'user', coins: 1200 });
    expect(res.body.bonus).toBe(200);
    expect(res.body.user.passwordHash).toBeUndefined();
    expect((await register('RAVI_01')).status).toBe(409);
    expect((await register('x')).body.error).toMatch(/Username/);
    expect((await register('shortpw', '123')).body.error).toMatch(/Password/);
  });

  it('logs in, reads the profile with the bearer token, and logs out', async () => {
    await register('meena');
    expect((await api().post('/api/auth/login').send({ username: 'meena', password: 'wrong-pass-1' })).status).toBe(401);
    const unknown = await api().post('/api/auth/login').send({ username: 'nobody', password: 'wrong-pass-1' });
    expect(unknown.body.error).toBe('Wrong username or password');

    const login = await api().post('/api/auth/login').send({ username: 'MEENA', password: 'secret-pass-1' });
    expect(login.status).toBe(200);
    expect((await api().get('/api/me').set(bearer(login.body.token))).body.user.username).toBe('meena');
    expect((await api().get('/api/me')).status).toBe(401);
    expect((await api().post('/api/auth/logout').set(bearer(login.body.token))).status).toBe(204);
    expect((await api().get('/api/me').set(bearer(login.body.token))).status).toBe(401);
  });

  it('lets only admins (or the admin key) manage users and coins, and audits every change', async () => {
    const boss = await register('boss');
    const kid = await register('kiran');
    const bossAuth = bearer(boss.body.token);
    const kidId = kid.body.user.id as string;

    expect((await api().get('/api/admin/users').set(bossAuth)).status).toBe(403);
    expect((await api().post('/api/admin/make-admin').set('X-Admin-Key', 'nope').send({ username: 'boss' })).status).toBe(403);
    const promoted = await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'boss' });
    expect(promoted.body.user.role).toBe('admin');

    const list = await api().get('/api/admin/users?search=kir').set(bossAuth);
    expect(list.body.users.map((u: PublicUser) => u.username)).toEqual(['kiran']);
    expect(list.body.users[0].passwordHash).toBeUndefined();

    const give = await api().post(`/api/admin/users/${kidId}/coins`).set(bossAuth).send({ amount: 500, reason: 'Diwali bonus' });
    expect(give.body.user.coins).toBe(1700);
    const tooMuch = await api().post(`/api/admin/users/${kidId}/coins`).set(bossAuth).send({ amount: -5000 });
    expect(tooMuch.status).toBe(400);
    const take = await api().post(`/api/admin/users/${kidId}/coins`).set(bossAuth).send({ amount: -200 });
    expect(take.body.user.coins).toBe(1500);
    expect((await api().post('/api/admin/users/abc/coins').set(bossAuth).send({ amount: 5 })).status).toBe(404);
    expect((await api().post('/api/admin/make-admin').set(bossAuth).send({ username: 'kiran' })).body.user.role).toBe('admin');

    const client = new MongoClient(MONGO!);
    await client.connect();
    const audit = await client.db(DB).collection('audit_log').find().sort({ createdAt: 1 }).toArray();
    await client.close();
    expect(audit.map((a) => [a.action, a.via, a.amount ?? null])).toEqual([
      ['make_admin', 'api_key', null],
      ['coins', 'admin', 500],
      ['coins', 'admin', -200],
      ['make_admin', 'admin', null],
    ]);
  });

  it('lets a player change their own name once, then again only after 2 months; admins any time', async () => {
    const ana = await register('name_ana', 'secret-pass-1', 'Anna');
    const anaAuth = bearer(ana.body.token);
    const anaId = ana.body.user.id as string;
    expect(ana.body.user.nameChangeAt).toBe(null);
    // the first change is free
    const first = await api().post('/api/me/name').set(anaAuth).send({ displayName: '  Ana  ' });
    expect(first.status).toBe(200);
    expect(first.body.user.displayName).toBe('Ana');
    const next = new Date(first.body.user.nameChangeAt as string).getTime();
    expect(Math.round((next - Date.now()) / 86_400_000)).toBe(60);
    // then locked, with the date in the message; nothing changed
    const again = await api().post('/api/me/name').set(anaAuth).send({ displayName: 'Ana K' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/^You can change your name again on /);
    expect((await api().get('/api/me').set(anaAuth)).body.user.displayName).toBe('Ana');
    // same rules as everywhere else
    expect((await api().post('/api/me/name').set(anaAuth).send({ displayName: '' })).status).toBe(400);
    // 2 months on, it opens again
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).collection('users').updateOne({ _id: new ObjectId(anaId) }, { $set: { nameChangedAt: new Date(Date.now() - 61 * 86_400_000) } });
    await client.close();
    expect((await api().get('/api/me').set(anaAuth)).body.user.nameChangeAt).toBe(null);
    expect((await api().post('/api/me/name').set(anaAuth).send({ displayName: 'Ana K' })).body.user.displayName).toBe('Ana K');
    // admins are never made to wait
    const boss = await register('name_boss');
    const bossAuth = bearer(boss.body.token);
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'name_boss' });
    expect((await api().post('/api/me/name').set(bossAuth).send({ displayName: 'Boss One' })).status).toBe(200);
    const twice = await api().post('/api/me/name').set(bossAuth).send({ displayName: 'Boss Two' });
    expect(twice.status).toBe(200);
    expect(twice.body.user).toMatchObject({ displayName: 'Boss Two', nameChangeAt: null });
  });

  it('lets an admin change a username: logged, unique, and the player logs in and is found by the new one', async () => {
    const boss = await register('uname_boss');
    const kavi = await register('kavi_old', 'secret-pass-1', 'Kavi');
    await register('taken_one');
    const bossAuth = bearer(boss.body.token);
    const kaviId = kavi.body.user.id as string;
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'uname_boss' });
    // same rules as sign-up, and never one that's taken
    expect((await api().post(`/api/admin/users/${kaviId}`).set(bossAuth).send({ username: 'no' })).status).toBe(400);
    const taken = await api().post(`/api/admin/users/${kaviId}`).set(bossAuth).send({ username: 'Taken_One' });
    expect([taken.status, taken.body.error]).toEqual([409, 'That username is taken']);
    // name and username together; stored lowercase
    const done = await api().post(`/api/admin/users/${kaviId}`).set(bossAuth).send({ username: '  Kavi_New ', displayName: 'Kavi R' });
    expect(done.status).toBe(200);
    expect(done.body.user).toMatchObject({ username: 'kavi_new', displayName: 'Kavi R' });
    const history = (await api().get(`/api/admin/users/${kaviId}/history`).set(bossAuth)).body.history as AuditEntry[];
    expect(history[0].detail).toBe('Name: Kavi → Kavi R · Username: @kavi_old → @kavi_new');
    // still logged in; logs in and is found by the new username only
    expect((await api().get('/api/me').set(bearer(kavi.body.token))).body.user.username).toBe('kavi_new');
    expect((await api().post('/api/auth/login').send({ username: 'kavi_new', password: 'secret-pass-1' })).status).toBe(200);
    expect((await api().post('/api/auth/login').send({ username: 'kavi_old', password: 'secret-pass-1' })).status).toBe(401);
    expect((await api().get('/api/players/kavi_new').set(bossAuth)).body.profile.displayName).toBe('Kavi R');
    expect((await api().get('/api/players/kavi_old').set(bossAuth)).status).toBe(404);
  });

  it('gives admins a full user page and lets them rename, block and reset passwords', async () => {
    const chief = await register('chief_1');
    const meena = await register('meena_1', 'secret-pass-1', 'Meena');
    const chiefAuth = bearer(chief.body.token);
    const [chiefId, meenaId] = [chief.body.user.id as string, meena.body.user.id as string];
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'chief_1' });
    expect((await api().get(`/api/admin/users/${chiefId}`).set(bearer(meena.body.token))).status).toBe(403);

    await api().post(`/api/admin/users/${meenaId}/coins`).set(chiefAuth).send({ amount: 300, reason: 'Won the bet' });
    const renamed = await api().post(`/api/admin/users/${meenaId}`).set(chiefAuth).send({ displayName: 'Meena K', role: 'admin' });
    expect(renamed.body.user).toMatchObject({ displayName: 'Meena K', role: 'admin', blocked: false });
    expect((await api().post(`/api/admin/users/${meenaId}`).set(chiefAuth).send({})).status).toBe(400);
    expect((await api().post(`/api/admin/users/${meenaId}`).set(chiefAuth).send({ role: 'king' })).status).toBe(400);
    expect((await api().post(`/api/admin/users/${chiefId}`).set(chiefAuth).send({ blocked: true })).status).toBe(400);
    expect((await api().post(`/api/admin/users/${chiefId}`).set(chiefAuth).send({ displayName: 'Chief' })).body.user.displayName).toBe('Chief');

    // blocking logs them out everywhere and stops new logins
    expect((await api().post(`/api/admin/users/${meenaId}`).set(chiefAuth).send({ blocked: true })).body.user.blocked).toBe(true);
    expect((await api().get('/api/me').set(bearer(meena.body.token))).status).toBe(401);
    expect((await api().post('/api/auth/login').send({ username: 'meena_1', password: 'secret-pass-1' })).status).toBe(403);
    await api().post(`/api/admin/users/${meenaId}`).set(chiefAuth).send({ blocked: false });

    // a reset password works at once and the old one stops working
    expect((await api().post(`/api/admin/users/${meenaId}/password`).set(chiefAuth).send({ password: 'short' })).status).toBe(400);
    expect((await api().post(`/api/admin/users/${meenaId}/password`).set(chiefAuth).send({ password: 'fresh-pass-22' })).status).toBe(204);
    expect((await api().post('/api/auth/login').send({ username: 'meena_1', password: 'secret-pass-1' })).status).toBe(401);
    expect((await api().post('/api/auth/login').send({ username: 'meena_1', password: 'fresh-pass-22' })).status).toBe(200);

    const page = await api().get(`/api/admin/users/${meenaId}`).set(chiefAuth);
    expect(page.body.user).toMatchObject({ username: 'meena_1', displayName: 'Meena K', coins: 1500, blocked: false });
    expect(page.body.user.passwordHash).toBeUndefined();
    expect(page.body.user.lastLoginAt).toEqual(expect.any(String));
    expect(page.body).toMatchObject({ activeSessions: 1, friends: 0, games: [] });
    expect(page.body.history.map((h: AuditEntry) => [h.action, h.by, h.amount ?? h.detail])).toEqual([
      ['password', 'Chief', 'Password reset, logged out everywhere'],
      ['update', 'Chief', 'Unblocked'],
      ['update', 'Chief', 'Blocked'],
      ['update', 'Chief', 'Name: Meena → Meena K · Role: player → admin'],
      ['coins', 'Chief', 300],
    ]);
    expect((await api().get('/api/admin/users/nope').set(chiefAuth)).status).toBe(404);

    // 12 changes after these: the page shows the newest 10, page 2 has the oldest 2
    for (let i = 1; i <= 7; i++) await api().post(`/api/admin/users/${meenaId}/coins`).set(chiefAuth).send({ amount: i });
    const first = (await api().get(`/api/admin/users/${meenaId}`).set(chiefAuth)).body;
    expect(first.history).toHaveLength(10);
    expect(first.historyTotal).toBe(12);
    expect(first.history.slice(0, 2).map((h: AuditEntry) => h.amount)).toEqual([7, 6]);
    const second = (await api().get(`/api/admin/users/${meenaId}/history?page=2`).set(chiefAuth)).body;
    expect(second.total).toBe(12);
    expect(second.history.map((h: AuditEntry) => h.amount ?? h.detail)).toEqual(['Name: Meena → Meena K · Role: player → admin', 300]);
    expect((await api().get(`/api/admin/users/${meenaId}/history?page=3`).set(chiefAuth)).body.history).toEqual([]);
    expect((await api().get(`/api/admin/users/${meenaId}/history`).set(bearer(meena.body.token))).status).toBe(401);
  });

  it('shows admins whether a player is online now and when they were last seen', async () => {
    const boss = await register('boss_seen');
    const kiran = await register('kiran_seen', 'secret-pass-1', 'Kiran');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'boss_seen' });
    const bossAuth = bearer(boss.body.token);
    const kiranId = kiran.body.user.id as string;
    const userOf = async () => (await api().get(`/api/admin/users/${kiranId}`).set(bossAuth)).body.user;
    const rowOf = async () => (await api().get('/api/admin/users?search=kiran_seen').set(bossAuth)).body.users.find((u: { id: string }) => u.id === kiranId);
    // app closed: not online, last seen falls back to the sign-in
    expect(await userOf()).toMatchObject({ online: false, lastSeen: expect.any(String) });
    // app open: online now, no last-seen time, in the list and on the page
    const phone = await socketClient(kiran.body.token);
    let now = await userOf();
    for (let i = 0; i < 50 && !now.online; i++) {
      await new Promise((r) => setTimeout(r, 20));
      now = await userOf();
    }
    expect(now).toMatchObject({ online: true, lastSeen: null });
    expect(await rowOf()).toMatchObject({ online: true, lastSeen: null });
    // app closed again: offline, and last seen is the moment it closed
    const before = Date.now() - 2000;
    phone.socket.disconnect();
    let after = await userOf();
    for (let i = 0; i < 50 && after.online; i++) {
      await new Promise((r) => setTimeout(r, 20));
      after = await userOf();
    }
    expect(after.online).toBe(false);
    expect(Date.parse(after.lastSeen)).toBeGreaterThan(before);
  });

  it('lists users for admins online first, then the most recently seen', async () => {
    const boss = await register('boss_order');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'boss_order' });
    const bossAuth = bearer(boss.body.token);
    await register('ord_aman');
    await new Promise((r) => setTimeout(r, 15));
    await register('ord_bela');
    await new Promise((r) => setTimeout(r, 15));
    const chandu = await register('ord_chandu');
    const order = async () => (await api().get('/api/admin/users?search=ord_').set(bossAuth)).body.users.map((u: { username: string }) => u.username);
    // nobody online: the latest sign-in first
    expect(await order()).toEqual(['ord_chandu', 'ord_bela', 'ord_aman']);
    // Aman signs in again: now the most recent
    await new Promise((r) => setTimeout(r, 15));
    expect((await api().post('/api/auth/login').send({ username: 'ord_aman', password: 'secret-pass-1' })).status).toBe(200);
    expect(await order()).toEqual(['ord_aman', 'ord_chandu', 'ord_bela']);
    // Bela opens the app: online players come first
    const bela = await api().post('/api/auth/login').send({ username: 'ord_bela', password: 'secret-pass-1' });
    const phone = await socketClient(bela.body.token);
    let rows = await order();
    for (let i = 0; i < 50 && rows[0] !== 'ord_bela'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      rows = await order();
    }
    expect(rows).toEqual(['ord_bela', 'ord_aman', 'ord_chandu']);
    phone.socket.disconnect();
    expect(chandu.status).toBe(201);
  });

  it('shows coin rank, friends and today\'s rewards on the profile', async () => {
    const raja = await register('rank_raja');
    const auth = bearer(raja.body.token);
    const before = await api().get('/api/me/overview').set(auth);
    expect(before.body).toMatchObject({ friends: 0, loginBonusToday: true, gamesToday: 0 });
    expect(before.body.coinRank).toBeGreaterThan(1);
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'rank_raja' });
    await api().post(`/api/admin/users/${raja.body.user.id}/coins`).set(auth).send({ amount: 1_000_000 });
    const after = await api().get('/api/me/overview').set(auth);
    expect(after.body).toMatchObject({ coinRank: 1, players: before.body.players });
    expect((await api().get('/api/me/overview')).status).toBe(401);
  });

  it('saves a finished game and adds it to the logged-in player stats', async () => {
    const account = await register('asha', 'secret-pass-1', 'Asha');
    const player = await socketClient(account.body.token);
    const guest = await socketClient();
    const { code } = await send(player, 'room:create', { name: 'ignored' });
    await send(guest, 'room:join', { code, name: 'Guesty' });
    await until(() => player.state?.players.length === 2);
    expect(player.state!.players.map((p) => p.name)).toEqual(['Asha', 'Guesty']);
    // logged-in players show a username (for friend requests) and a level; guests show neither
    expect(player.state!.players.map((p) => [p.username, p.level])).toEqual([['asha', 1], [null, null]]);

    await send(player, 'room:start');
    await until(() => player.state?.phase === 'playing' && guest.state?.phase === 'playing');
    // the starter plays their whole hand at once and the other passes, which ends the game
    const [mover, other] = player.state!.turnId === player.state!.meId ? [player, guest] : [guest, player];
    await send(mover, 'game:play', { cardIds: mover.state!.hand.map((c) => c.id), rank: 'A' });
    await until(() => other.state?.turnId === other.state?.meId);
    await send(other, 'game:pass');
    await until(() => player.state?.phase === 'over');

    let games: GameSummary[] = [];
    for (let i = 0; i < 60 && games.length === 0; i++) {
      games = (await api().get('/api/me/games').set(bearer(account.body.token))).body.games;
      if (games.length === 0) await wait(50);
    }
    const ashaWon = mover === player;
    expect(games).toHaveLength(1);
    expect(games[0]).toMatchObject({ roomCode: code, status: 'finished', won: ashaWon, lost: !ashaWon });
    expect(games[0].players.map((p) => p.guest)).toEqual([false, true]);

    const me = (await api().get('/api/me').set(bearer(account.body.token))).body.user as PublicUser;
    expect(me.stats).toMatchObject({ gamesPlayed: 1, wins: ashaWon ? 1 : 0, losses: ashaWon ? 0 : 1 });
    player.socket.disconnect();
    guest.socket.disconnect();
  });

  /** two logged-in players in a lobby; returns them host first */
  async function stakedRoom(a: string, b: string) {
    const ra = await register(a, 'secret-pass-1', a.slice(0, 16));
    const rb = await register(b, 'secret-pass-1', b.slice(0, 16));
    await noMissionPay(a, b);
    const host = await socketClient(ra.body.token);
    const other = await socketClient(rb.body.token);
    const { code } = await send(host, 'room:create', {});
    await send(other, 'room:join', { code });
    await until(() => host.state?.players.length === 2);
    return { host, other, code: code!, tokens: [ra.body.token as string, rb.body.token as string] };
  }

  /** whoever starts plays their whole hand, the other passes: the starter wins; a long game counts for daily rewards */
  async function playToEnd(x: Client, y: Client, code: string, longGame = true) {
    await until(() => x.state?.phase === 'playing' && y.state?.phase === 'playing');
    if (longGame) server.rooms.get(code).startedAt = new Date(Date.now() - 2 * 60_000);
    const [mover, other] = x.state!.turnId === x.state!.meId ? [x, y] : [y, x];
    await send(mover, 'game:play', { cardIds: mover.state!.hand.map((c) => c.id), rank: 'A' });
    await until(() => other.state?.turnId === other.state?.meId);
    await send(other, 'game:pass');
    await until(() => x.state?.phase === 'over' && y.state?.phase === 'over');
    return { winner: mover, loser: other };
  }

  const coinsOf = async (token: string) => (await api().get('/api/me').set(bearer(token))).body.user.coins as number;

  it('lets a player pick an avatar (locked ones need the level) and shows it in rooms, friends and profiles', async () => {
    const pia = await register('ava_pia');
    const sam = await register('ava_sam');
    const piaAuth = bearer(pia.body.token);
    expect(pia.body.user.avatar).toBe(null);
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: 'nope.sunset' })).body.error).toBe('Pick one of the avatars');
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: 'dragon.sunset' })).body.error).toBe('Reach level 12 for that avatar');
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: 'fox.galaxy' })).body.error).toBe('Reach level 20 for that avatar');
    // characters (girls and boys) work the same way
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: 'veer.sunset' })).body.error).toBe('Reach level 12 for that avatar');
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: 'priya.ocean' })).body.user.avatar).toBe('priya.ocean');

    // in a room, the seat changes as soon as she picks
    const host = await socketClient(pia.body.token);
    const { code } = await send(host, 'room:create', {});
    const guest = await socketClient();
    await send(guest, 'room:join', { code, name: 'Watcher' });
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: 'fox.sunset' })).body.user.avatar).toBe('fox.sunset');
    await until(() => guest.state?.players.find((p) => p.name === pia.body.user.displayName)?.avatar === 'fox.sunset');
    expect(guest.state!.players.find((p) => p.name === 'Watcher')!.avatar).toBe(null);

    // friends, search and profiles show it
    await api().post('/api/friends/request').set(bearer(sam.body.token)).send({ username: 'ava_pia' });
    expect((await api().get('/api/friends').set(bearer(sam.body.token))).body.outgoing[0].avatar).toBe('fox.sunset');
    expect((await api().get('/api/friends/search?q=ava_p').set(bearer(sam.body.token))).body.players[0].avatar).toBe('fox.sunset');
    expect((await api().get('/api/players/ava_pia').set(bearer(sam.body.token))).body.profile.avatar).toBe('fox.sunset');
    // and the letter comes back with null
    expect((await api().post('/api/me/avatar').set(piaAuth).send({ avatar: null })).body.user.avatar).toBe(null);
    await until(() => guest.state?.players.find((p) => p.name === pia.body.user.displayName)?.avatar === null);
    host.socket.disconnect();
    guest.socket.disconnect();
  });

  it('lets a player pick a card back and a table (locked ones need the level) that everyone at the table sees', async () => {
    const kia = await register('back_kia');
    const kiaAuth = bearer(kia.body.token);
    expect(kia.body.user.cardBack).toBe(null);
    expect(kia.body.user.tableTheme).toBe(null);
    expect((await api().post('/api/me/table').set(kiaAuth).send({ table: 'felt' })).body.error).toBe('Pick one of the tables');
    expect((await api().post('/api/me/table').set(kiaAuth).send({ table: 'royal' })).body.error).toBe('Reach level 2 for that table');
    expect((await api().post('/api/me/back').set(kiaAuth).send({ back: 'nope' })).body.error).toBe('Pick one of the card backs');
    expect((await api().post('/api/me/back').set(kiaAuth).send({ back: 42 })).body.error).toBe('Pick one of the card backs');
    expect((await api().post('/api/me/back').set(kiaAuth).send({ back: 'ocean' })).body.error).toBe('Reach level 2 for that card back');
    expect((await api().post('/api/me/back').set(kiaAuth).send({ back: 'classic' })).body.user.cardBack).toBe('classic');

    // a guest at her table sees her back on her seat, and the change arrives at once
    const host = await socketClient(kia.body.token);
    const { code } = await send(host, 'room:create', {});
    const guest = await socketClient();
    await send(guest, 'room:join', { code, name: 'Guest' });
    await until(() => guest.state?.players.length === 2);
    expect(guest.state!.players.map((p) => p.back)).toEqual(['classic', 'classic']);
    expect(guest.state!.players.map((p) => p.table)).toEqual(['classic', 'classic']);
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).collection('users').updateOne({ username: 'back_kia' }, { $set: { 'stats.gamesPlayed': 2000 } });
    await client.close();
    expect((await api().post('/api/me/back').set(kiaAuth).send({ back: 'gold' })).body.user.cardBack).toBe('gold');
    await until(() => guest.state?.players.find((p) => p.name === kia.body.user.displayName)?.back === 'gold');
    expect(guest.state!.players.find((p) => p.name === 'Guest')!.back).toBe('classic');
    expect((await api().get('/api/me').set(kiaAuth)).body.user.cardBack).toBe('gold');
    // her table shows on her seat box for everyone
    expect((await api().post('/api/me/table').set(kiaAuth).send({ table: 'emerald' })).body.user.tableTheme).toBe('emerald');
    await until(() => guest.state?.players.find((p) => p.name === kia.body.user.displayName)?.table === 'emerald');
    expect(guest.state!.players.find((p) => p.name === 'Guest')!.table).toBe('classic');
    expect((await api().post('/api/me/table').set(kiaAuth).send({ table: null })).body.user.tableTheme).toBe(null);
    // null goes back to the classic one
    expect((await api().post('/api/me/back').set(kiaAuth).send({ back: null })).body.user.cardBack).toBe(null);
    await until(() => guest.state?.players.find((p) => p.name === kia.body.user.displayName)?.back === 'classic');
    host.socket.disconnect();
    guest.socket.disconnect();
  });

  it('remembers which practice tutorials an account has done, on every phone', async () => {
    const reg = await register('tutor_ial');
    const auth = bearer(reg.body.token);
    expect(reg.body.user.tutorials).toEqual([]);
    expect((await api().post('/api/me/tutorial').send({ game: 'bluff' })).status).toBe(401);
    expect((await api().post('/api/me/tutorial').set(auth).send({ game: 'poker' })).status).toBe(400);
    expect((await api().post('/api/me/tutorial').set(auth).send({ game: 'crazy7' })).body.user.tutorials).toEqual(['crazy7']);
    await api().post('/api/me/tutorial').set(auth).send({ game: 'crazy7' });
    await api().post('/api/me/tutorial').set(auth).send({ game: 'bluff' });
    expect((await api().get('/api/me').set(auth)).body.user.tutorials).toEqual(['crazy7', 'bluff']);
  });

  it('keeps favourite games on the account: any number, starred and unstarred, on every phone', async () => {
    const reg = await register('fav_games');
    const auth = bearer(reg.body.token);
    expect(reg.body.user.favGames).toEqual([]);
    const star = (game: unknown, on: unknown) => api().post('/api/me/favourite-game').set(auth).send({ game, on });
    expect((await api().post('/api/me/favourite-game').send({ game: 'ludo', on: true })).status).toBe(401);
    expect((await star('poker', true)).status).toBe(400);
    expect((await star('ludo', 'yes')).status).toBe(400);
    for (const g of ['ludo', 'chess', 'barsaat', 'hissa']) expect((await star(g, true)).status).toBe(200);
    expect((await star('ludo', true)).body.user.favGames).toEqual(['ludo', 'chess', 'barsaat', 'hissa']);
    expect((await star('chess', false)).body.user.favGames).toEqual(['ludo', 'barsaat', 'hissa']);
    expect((await api().get('/api/me').set(auth)).body.user.favGames).toEqual(['ludo', 'barsaat', 'hissa']);
    // only this account's list
    const other = await register('fav_other');
    expect(other.body.user.favGames).toEqual([]);
  });

  it('pays the daily login bonus once per day', async () => {
    const reg = await register('daily_d');
    expect(reg.body.user.coins).toBe(1200);
    const again = await api().get('/api/me').set(bearer(reg.body.token));
    expect(again.body).toMatchObject({ bonus: 0, user: { coins: 1200 } });

    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).collection('users').updateOne({ username: 'daily_d' }, { $set: { lastLoginBonusDay: '2000-01-01' } });
    await client.close();
    const nextDay = await api().get('/api/me').set(bearer(reg.body.token));
    expect(nextDay.body).toMatchObject({ bonus: 200, user: { coins: 1400 } });
    expect((await api().get('/api/me').set(bearer(reg.body.token))).body.bonus).toBe(0);
  });

  it('checks balances at start, moves the stake only when the game finishes, and pays the daily game ladder', async () => {
    const { host, other, tokens, code } = await stakedRoom('stake_a', 'stake_b');
    expect(await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 5000 })).toEqual({ ok: true });
    // 1,200 coins each: the stake comes down to what they can play for
    await until(() => other.state?.config.stake === 500);
    expect(await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 7 })).toEqual({ ok: false, error: 'Invalid settings' });

    // on a staked table, stopping before anyone is 1st ends the game for everyone: both stakes are lost (too short to count for the ladder)
    await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 });
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => other.state?.phase === 'playing');
    expect(other.state!.strict).toBe(true);
    expect(other.state!.stopEndsAll).toBe(true);
    expect(await send(host, 'room:lobby')).toEqual({ ok: true });
    await until(() => other.state?.phase === 'lobby');
    // the stopped game is saved in the background: wait for its coins
    for (let i = 0; i < 200 && (await coinsOf(tokens[1])) !== 1100; i++) await wait(10);
    expect([await coinsOf(tokens[0]), await coinsOf(tokens[1])]).toEqual([1100, 1100]);
    // balances back to even for the rest of the test
    const reset = new MongoClient(MONGO!);
    await reset.connect();
    await reset.db(DB).collection('users').updateMany({ username: { $in: ['stake_a', 'stake_b'] } }, { $set: { coins: 1200 } });
    await reset.close();

    // first game of the day: stake moves and both get the 1-game reward (+100)
    // (the stopped game left the room in the lobby, so this one is a plain Start)
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    const { winner, loser } = await playToEnd(host, other, code);
    await until(() => winner.state?.coinResults != null);
    const results = new Map(winner.state!.coinResults!.map((r) => [r.playerId, r]));
    expect(results.get(winner.state!.meId)).toMatchObject({ change: 100, bonus: 100, coins: 1400, gamesToday: 1, counted: true });
    expect(results.get(loser.state!.meId)).toMatchObject({ change: -100, bonus: 100, coins: 1200, gamesToday: 1, counted: true });
    expect(winner.state!.players.find((p) => p.id === winner.state!.meId)?.coins).toBe(1400);

    // second game the same day: stake moves again, 2 games is not a reward step
    await send(host, 'room:rematch');
    const second = await playToEnd(host, other, code);
    await until(() => second.winner.state?.coinResults != null);
    expect(second.winner.state!.coinResults!.map((r) => [r.bonus, r.gamesToday])).toEqual([
      [0, 2],
      [0, 2],
    ]);

    const games = (await api().get('/api/me/games').set(bearer(tokens[0]))).body.games as GameSummary[];
    expect(games.map((g) => g.status)).toEqual(['finished', 'finished', 'ended_early']);
    expect(games[1]).toMatchObject({ stake: 100, bonus: 100, coinChange: winner === host ? 100 : -100 });
    expect(games[1].my).toEqual(expect.objectContaining({ bluffs: expect.any(Number), pickedUp: 0 }));
    host.socket.disconnect();
    other.socket.disconnect();
  });

  it('pays the daily game ladder at 1, 3, 5… games, skips games under 15 seconds, and restarts each day', async () => {
    const reg = await register('ladder_l');
    await noMissionPay('ladder_l');
    const userId = reg.body.user.id as string;
    const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
    const game = (seconds: number): GameRecord => ({
      roomCode: 'LADR',
      config: parseConfig({ decks: 1, bluffRule: 'one', stake: 0 }),
      status: 'finished',
      startedAt: new Date(Date.now() - seconds * 1000),
      endedAt: new Date(),
      players: [
        { memberId: 'm1', userId, name: 'ladder_l', place: 1, loser: false, kicked: false, won: true, bot: false, stats: zero, secret: null },
        { memberId: 'm2', userId: null, name: 'Guest', place: null, loser: true, kicked: false, won: false, bot: false, stats: zero, secret: null },
      ],
      awards: [],
      bets: [],
      catches: [],
    });
    const save = async (seconds: number) => new Map((await store.games.save(game(seconds))).map((r) => [r.playerId, r]));

    // winning a game with no bluffs or calls: +20 for playing, +50 for winning
    expect((await save(90)).get('m1')).toMatchObject({ bonus: 100, gamesToday: 1, counted: true, coins: 1300, xp: 70 });
    expect((await save(10)).get('m1')).toMatchObject({ bonus: 0, gamesToday: 1, counted: false, coins: 1300 });
    expect((await save(90)).get('m1')).toMatchObject({ bonus: 0, gamesToday: 2, counted: true });
    const third = await save(90);
    expect(third.get('m1')).toMatchObject({ bonus: 300, gamesToday: 3, coins: 1600, level: expect.any(Number) });
    expect(third.get('m2')).toMatchObject({ bonus: 0, gamesToday: null, counted: false, coins: null, level: null, xp: 0 });
    expect((await api().get('/api/me/overview').set(bearer(reg.body.token))).body.gamesToday).toBe(3);

    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).collection('users').updateOne({ username: 'ladder_l' }, { $set: { gamesTodayDay: '2000-01-01' } });
    await client.close();
    expect((await save(90)).get('m1')).toMatchObject({ bonus: 100, gamesToday: 1, coins: 1700 });
  });

  it('plays a staked 2v2 with a bet: the team splits the pot and the bet is paid', async () => {
    const regs = [];
    for (const u of ['team_a1', 'team_b1', 'team_a2', 'team_b2']) regs.push(await register(u, 'secret-pass-1', u));
    const people: Client[] = [];
    for (const r of regs) people.push(await socketClient(r.body.token));
    const { code } = await send(people[0], 'room:create', {});
    for (const p of people.slice(1)) await send(p, 'room:join', { code });
    await until(() => people.every((p) => p.state?.players.length === 4));
    expect(await send(people[0], 'room:config', { decks: 1, bluffRule: 'all', stake: 100, bets: true, teams: true })).toEqual({ ok: true });
    expect(await send(people[0], 'room:start')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'));

    // the mover lies; an opponent (not their partner) calls with a bet
    const byId = new Map(people.map((p) => [p.state!.meId, p]));
    const mover = byId.get(people[0].state!.turnId!)!;
    const teams = mover.state!.teams!;
    const moverTeam = teams.find((t) => t.includes(mover.state!.meId))!;
    const caller = byId.get(teams.find((t) => t !== moverTeam)![0])!;
    const lie = mover.state!.hand[0];
    await send(mover, 'game:play', { cardIds: [lie.id], rank: lie.rank === 'K' ? 'Q' : 'K' });
    await until(() => caller.state?.lastPlay?.count === 1);
    expect(caller.state!.betLimit).toBe(100);
    const playId = caller.state!.lastPlay!.id;
    expect((await send(caller, 'game:bluff', { playId, bet: 7 })).error).toBe('Invalid bet');
    expect((await send(caller, 'game:bluff', { playId, bet: 250 })).error).toBe('You can bet up to the stake (100)');
    expect(await send(caller, 'game:bluff', { playId, bet: 100 })).toEqual({ ok: true });
    await until(() => caller.state?.reveal?.bet === 100);

    // the caller finishes 1st and the host ends the game: the caller's team wins
    server.rooms.get(code!).game!.places.push(caller.state!.meId);
    expect(await send(people[0], 'room:end')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coinResults != null));
    const results = new Map(caller.state!.coinResults!.map((r) => [r.playerId, r]));
    const callerId = caller.state!.meId;
    const callerPartner = teams.find((t) => t.includes(callerId))!.find((id) => id !== callerId)!;
    const moverPartner = moverTeam.find((id) => id !== mover.state!.meId)!;
    // pot of 400 split by the winning team: +100 each after paying 100; the bet moves 100 from mover to caller
    expect(results.get(callerId)).toMatchObject({ change: 100, bets: 100, coins: 1400 });
    expect(results.get(callerPartner)).toMatchObject({ change: 100, bets: 0, coins: 1300 });
    expect(results.get(mover.state!.meId)).toMatchObject({ change: -100, bets: -100, coins: 1000 });
    expect(results.get(moverPartner)).toMatchObject({ change: -100, bets: 0, coins: 1100 });
    expect([...caller.state!.winnerIds].sort()).toEqual([callerId, callerPartner].sort());
    people.forEach((p) => p.socket.disconnect());
  });

  it('keeps guests out of staked games', async () => {
    const acc = await register('host_g');
    const host = await socketClient(acc.body.token);
    const guest = await socketClient();
    const { code } = await send(host, 'room:create', {});
    await send(guest, 'room:join', { code, name: 'Guesty' });
    await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 50 });
    expect((await send(host, 'room:start')).error).toMatch(/Guesty: guests can only play Free games/);
    host.socket.disconnect();
    guest.socket.disconnect();
  });

  it('lets only the host remove people, and stops a game that is left with one player', async () => {
    const { host, other, tokens } = await stakedRoom('kick_a', 'kick_b');
    const otherId = other.state!.meId;
    expect((await send(other, 'room:kick', { memberId: host.state!.meId })).error).toBe('Only the host can do that');

    let kicked = false;
    other.socket.on('room:kicked', () => (kicked = true));
    // no stake, but it counts for rank: the host can remove a player mid-game only when they hold it up (test/ranked.test.ts)
    await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 0 });
    await send(host, 'room:start');
    await until(() => other.state?.phase === 'playing');
    expect(await send(host, 'room:kick', { memberId: otherId })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.rankedKick });
    const room = server.rooms.get(host.state!.code);
    room.movedAt = new Date(Date.now() - RANK_KICK_WAIT_MS);
    room.game!.turnId = otherId;
    expect(await send(host, 'room:kick', { memberId: otherId })).toEqual({ ok: true });
    await until(() => kicked && host.state?.phase === 'over');
    expect(host.state!.players.map((p) => p.id)).not.toContain(otherId);
    expect((await send(other, 'game:pass')).error).toBe('You were removed from this room');
    await wait(200);
    expect([await coinsOf(tokens[0]), await coinsOf(tokens[1])]).toEqual([1200, 1200]);
    host.socket.disconnect();
    other.socket.disconnect();
  });

  it('handles friend requests, shows who is online, and delivers room invites', async () => {
    const a = await register('friend_a', 'secret-pass-1', 'Fa');
    const b = await register('friend_b', 'secret-pass-1', 'Fb');
    const authA = bearer(a.body.token);
    const authB = bearer(b.body.token);

    expect((await api().post('/api/friends/request').set(authA).send({ username: 'friend_a' })).status).toBe(400);
    expect((await api().post('/api/friends/request').set(authA).send({ username: 'nobody_here' })).status).toBe(404);
    expect((await api().post('/api/friends/request').set(authA).send({ username: 'friend_b' })).body.result).toBe('sent');
    expect((await api().post('/api/friends/request').set(authA).send({ username: 'friend_b' })).status).toBe(409);

    const bList = (await api().get('/api/friends').set(authB)).body as FriendsResponse;
    expect(bList.incoming.map((f) => f.username)).toEqual(['friend_a']);
    expect((await api().post(`/api/friends/${a.body.user.id}/accept`).set(authB)).status).toBe(204);

    const bSocket = await socketClient(b.body.token);
    const aList = (await api().get('/api/friends').set(authA)).body as FriendsResponse;
    expect(aList.friends).toEqual([expect.objectContaining({ username: 'friend_b', online: true })]);

    const invites: InviteEvent[] = [];
    bSocket.socket.on('invite', (i: InviteEvent) => invites.push(i));
    const aSocket = await socketClient(a.body.token);
    const { code } = await send(aSocket, 'room:create', {});
    expect(await send(aSocket, 'friend:invite', { userId: b.body.user.id })).toEqual({ ok: true });
    await until(() => invites.length === 1);
    expect(invites[0]).toEqual({ fromId: a.body.user.id, fromName: 'Fa', code, game: 'bluff' });
    const friendB = async () => ((await api().get('/api/friends').set(authA)).body as FriendsResponse).friends[0];
    expect((await friendB()).inRoom).toBeNull();

    // nobody already in a room can be invited: this room...
    await send(bSocket, 'room:join', { code });
    expect((await friendB()).inRoom).toBe('here');
    expect((await send(aSocket, 'friend:invite', { userId: b.body.user.id })).error).toBe('Your friend is already in this room');

    // ...or another one
    await send(bSocket, 'room:leave');
    await send(bSocket, 'room:create', {});
    expect((await friendB()).inRoom).toBe('other');
    expect((await send(aSocket, 'friend:invite', { userId: b.body.user.id })).error).toBe('Your friend is already in another room');
    await send(bSocket, 'room:leave');
    expect((await friendB()).inRoom).toBeNull();
    expect(invites).toHaveLength(1);

    expect((await api().post(`/api/friends/${b.body.user.id}/remove`).set(authA)).status).toBe(204);
    expect((await send(aSocket, 'friend:invite', { userId: b.body.user.id })).error).toBe('You can only invite friends');
    aSocket.socket.disconnect();
    bSocket.socket.disconnect();
  });

  it('finds players by name, counts friend requests, and tells the other player straight away', async () => {
    const sam = await register('sam_find', 'secret-pass-1', 'Sam');
    const tia = await register('tia_find', 'secret-pass-1', 'Tia Sharma');
    const [samAuth, tiaAuth] = [bearer(sam.body.token), bearer(tia.body.token)];
    const search = async (q: string, auth = samAuth) =>
      (await api().get(`/api/friends/search?q=${encodeURIComponent(q)}`).set(auth)).body.players as PlayerSearchResult[];

    expect(await search('t')).toEqual([]);
    expect((await search('tia_f')).map((p) => [p.username, p.displayName, p.status, p.level])).toEqual([
      ['tia_find', 'Tia Sharma', 'none', 1],
    ]);
    expect((await search('SHARMA')).map((p) => p.username)).toEqual(['tia_find']);
    expect(await search('sam_find')).toEqual([]);
    expect(await search('nobody_here_zz')).toEqual([]);
    expect(await search('.*')).toEqual([]);
    expect((await api().get('/api/friends/search?q=tia')).status).toBe(401);

    const tiaApp = await socketClient(tia.body.token);
    let changed = 0;
    tiaApp.socket.on('friends:changed', () => changed++);
    await api().post('/api/friends/request').set(samAuth).send({ username: 'tia_find' });
    await until(() => changed === 1);
    expect((await api().get('/api/me').set(tiaAuth)).body.friendRequests).toBe(1);
    expect((await search('tia_f'))[0].status).toBe('sent');
    expect((await search('sam_f', tiaAuth))[0].status).toBe('incoming');

    await api().post(`/api/friends/${sam.body.user.id}/accept`).set(tiaAuth);
    expect((await api().get('/api/me').set(tiaAuth)).body.friendRequests).toBe(0);
    expect((await search('tia_f'))[0].status).toBe('friend');
    tiaApp.socket.disconnect();
  });

  it('shows a basic public profile of any player, with nothing private', async () => {
    const pia = await register('pia_pub', 'secret-pass-1', 'Pia');
    const raj = await register('raj_pub', 'secret-pass-1', 'Raj');
    const [piaAuth, rajAuth] = [bearer(pia.body.token), bearer(raj.body.token)];
    const card = async (username: string, auth = piaAuth) => (await api().get(`/api/players/${username}`).set(auth)).body.profile;

    expect((await api().get('/api/players/raj_pub')).status).toBe(401);
    const raju = await card('raj_pub');
    // not a friend, so whether they're online stays hidden
    expect(raju).toMatchObject({ username: 'raj_pub', displayName: 'Raj', level: 1, online: null, status: 'none' });
    expect(raju.stats).toMatchObject({ gamesPlayed: 0, wins: 0 });
    // no coins, role, login times or password hash
    expect(Object.keys(raju).sort()).toEqual(['aura', 'avatar', 'displayName', 'featuredCups', 'id', 'joinedAt', 'lastSeen', 'level', 'online', 'rank', 'seasons', 'stats', 'status', 'trophies', 'username']);
    // cups won are public (the profile's trophy shelf)
    expect(raju.trophies).toEqual([]);
    expect(raju.featuredCups).toEqual([]);
    expect(raju.lastSeen).toBeNull();
    expect((await card('pia_pub')).status).toBe('me');

    await api().post('/api/friends/request').set(piaAuth).send({ username: 'raj_pub' });
    expect((await card('raj_pub')).status).toBe('sent');
    expect((await card('pia_pub', rajAuth)).status).toBe('incoming');
    expect((await api().get('/api/players/nobody_xyz').set(piaAuth)).status).toBe(404);

    // blocked accounts are hidden
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'pia_pub' });
    await api().post(`/api/admin/users/${raj.body.user.id}`).set(piaAuth).send({ blocked: true });
    expect((await api().get('/api/players/raj_pub').set(piaAuth)).status).toBe(404);
  });

  it('keeps an account in one room at a time', async () => {
    const reg = await register('one_room');
    const first = await socketClient(reg.body.token);
    const { code: firstRoom } = await send(first, 'room:create', {});
    const second = await socketClient(reg.body.token);
    expect((await send(second, 'room:create', {})).error).toBe(`You're already in room ${firstRoom} on another device or tab. Leave it there first`);

    // the first tab is gone: its lobby seat is given up and the old room closes
    first.socket.disconnect();
    await wait(100);
    expect(await send(second, 'room:create', {})).toMatchObject({ ok: true });
    expect(() => server.rooms.get(firstRoom!)).toThrow('not found');

    // a game you're still playing must be finished or left first
    const friend = await socketClient();
    const { code: gameRoom } = await send(second, 'room:create', {});
    await send(friend, 'room:join', { code: gameRoom, name: 'Pal' });
    await send(second, 'room:start');
    await until(() => friend.state?.phase === 'playing');
    second.socket.disconnect();
    await wait(100);
    const third = await socketClient(reg.body.token);
    expect((await send(third, 'room:create', {})).error).toBe(`You're in a game in room ${gameRoom}. Finish it or leave it first`);
    third.socket.disconnect();
    friend.socket.disconnect();
  });

  it('lets friends gift coins, up to 100 a day in total, and shows it in the room', async () => {
    const { host, other, tokens } = await stakedRoom('gift_a', 'gift_b');
    const stranger = await register('gift_c');
    const got: GiftReceived[] = [];
    const flew: GiftEvent[] = [];
    other.socket.on('gift:received', (g: GiftReceived) => got.push(g));
    host.socket.on('gift', (g: GiftEvent) => flew.push(g));
    const otherMember = host.state!.players.find((p) => p.id !== host.state!.meId)!.id;
    // friends only
    expect(await send(host, 'friend:gift', { memberId: otherMember, amount: 50 })).toEqual({ ok: false, error: 'You can only send coins to friends' });
    await api().post('/api/friends/request').set(bearer(tokens[0])).send({ username: 'gift_b' });
    const ids = [(await api().get('/api/me').set(bearer(tokens[0]))).body.user.id, (await api().get('/api/me').set(bearer(tokens[1]))).body.user.id];
    await api().post(`/api/friends/${ids[0]}/accept`).set(bearer(tokens[1]));
    expect(await send(host, 'friend:gift', { memberId: otherMember, amount: 7 })).toEqual({ ok: false, error: 'Pick one of the gift amounts' });
    // in the room by member id: everyone sees the coins fly
    expect(await send(host, 'friend:gift', { memberId: otherMember, amount: 50 })).toEqual({ ok: true, coins: 1150, giftLeft: 50 });
    await until(() => flew.length === 1 && got.length === 1);
    expect(flew[0]).toEqual({ from: host.state!.meId, to: otherMember, amount: 50 });
    expect(got[0]).toEqual({ fromName: 'gift_a', amount: 50 });
    await until(() => host.state!.players.find((p) => p.id === otherMember)?.coins === 1250);
    // from the friends list by user id; the 100 a day is a total across friends
    expect(await send(host, 'friend:gift', { userId: ids[1], amount: 50 })).toEqual({ ok: true, coins: 1100, giftLeft: 0 });
    expect(await send(host, 'friend:gift', { userId: ids[1], amount: 10 })).toEqual({
      ok: false,
      error: 'You can give 100 coins a day. 0 left today',
    });
    expect(await send(host, 'friend:gift', { userId: stranger.body.user.id, amount: 10 })).toEqual({
      ok: false,
      error: 'You can only send coins to friends',
    });
    expect([await coinsOf(tokens[0]), await coinsOf(tokens[1])]).toEqual([1100, 1300]);
    expect((await api().get('/api/me').set(bearer(tokens[0]))).body.user.giftLeft).toBe(0);
    expect((await api().get('/api/me').set(bearer(tokens[1]))).body.user.giftLeft).toBe(100);
    host.socket.disconnect();
    other.socket.disconnect();
  });

  it('lets an admin turn guest play off and on; guests then must log in to create or join', async () => {
    const boss = await register('switch_boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'switch_boss' });
    const player = await register('switch_player');
    const bossAuth = bearer(boss.body.token);
    // players can't see or change it
    expect((await api().get('/api/admin/settings').set(bearer(player.body.token))).status).toBe(403);
    expect((await api().post('/api/admin/settings').set(bearer(player.body.token)).send({ guestsAllowed: false })).status).toBe(403);
    expect((await api().get('/api/admin/settings').set(bossAuth)).body.settings).toMatchObject({ guestsAllowed: true });

    const guest = await socketClient();
    const changes: { guestsAllowed: boolean }[] = [];
    guest.socket.on('settings:changed', (s: { guestsAllowed: boolean }) => changes.push(s));
    const host = await socketClient(player.body.token);
    const { code } = await send(host, 'room:create', {});

    const off = await api().post('/api/admin/settings').set(bossAuth).send({ guestsAllowed: false });
    expect(off.body.settings).toMatchObject({ guestsAllowed: false, updatedBy: 'switch_boss' });
    await until(() => changes.length === 1);
    expect(changes[0]).toEqual({ guestsAllowed: false, pushInvites: false, rankedSeason: 1, nextSeasonAt: null });
    const health = await api().get('/health');
    expect(health.body).toMatchObject({ guests: false });
    expect(health.headers['cache-control']).toBe('no-store');
    // a refused guest is told again, so an app that missed the switch shows the log-in card
    const infos: ServerInfo[] = [];
    guest.socket.on('server:info', (i: ServerInfo) => infos.push(i));
    const refused = { ok: false, error: 'Guest play is off right now. Log in to play' };
    expect(await send(guest, 'room:create', { name: 'Guesty' })).toEqual(refused);
    await until(() => infos.length > 0);
    expect(infos[0]).toEqual({ accounts: true, guestsAllowed: false, pushInvites: false });
    // and every new connection hears it straight away
    const late = connect(url, { transports: ['websocket'], forceNew: true });
    const first = await new Promise<ServerInfo>((resolve) => late.once('server:info', resolve));
    expect(first).toEqual({ accounts: true, guestsAllowed: false, pushInvites: false });
    late.disconnect();
    expect(await send(guest, 'room:join', { code, name: 'Guesty' })).toEqual(refused);
    // logged-in players are not affected
    const member = await socketClient((await register('switch_member')).body.token);
    expect((await send(member, 'room:join', { code })).ok).toBe(true);
    // the change is saved: a fresh start of the server still has guest play off
    const again = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    expect(again.settings.guestsAllowed).toBe(false);
    await again.close();
    // and it shows in the admin's history
    const history = (await api().get(`/api/admin/users/${boss.body.user.id}/history`).set(bossAuth)).body.history as AuditEntry[];
    expect(history[0]).toMatchObject({ action: 'settings', detail: 'Guest play turned off', by: 'switch_boss' });

    expect((await api().post('/api/admin/settings').set(bossAuth).send({ guestsAllowed: true })).body.settings.guestsAllowed).toBe(true);
    expect((await send(guest, 'room:create', { name: 'Guesty' })).ok).toBe(true);
    [guest, host, member].forEach((c) => c.socket.disconnect());
  });

  it('sends a friend invite to an offline friend\'s phone, and an admin can switch it off', async () => {
    const sent: { endpoint: string; payload: string; ttl: number }[] = [];
    let failWith: number | null = null;
    const pushStore = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      {
        defaultCoins: 1000,
        sessionTtlDays: 30,
        push: {
          publicKey: 'test-public-key',
          privateKey: 'test-private-key',
          subject: 'https://example.com',
          send: async (target, payload, opts) => {
            if (failWith) throw Object.assign(new Error('gone'), { statusCode: failWith });
            sent.push({ endpoint: target.endpoint, payload, ttl: opts.TTL });
          },
        },
      },
    );
    const pushServer = createBluffServer({ store: pushStore, adminApiKey: ADMIN_KEY, authAttempts: 1000 });
    await new Promise<void>((resolve) => pushServer.httpServer.listen(0, resolve));
    const pushUrl = `http://localhost:${(pushServer.httpServer.address() as AddressInfo).port}`;
    const papi = () => request(pushServer.app);
    const reg = async (u: string) => (await papi().post('/api/auth/register').send({ username: u, password: 'secret-pass-1' })).body;
    const [host, away, third] = [await reg('push_host'), await reg('push_away'), await reg('push_third')];
    type Account = { token: string; user: { id: string; username: string } };
    const befriend = async (a: Account, b: Account) => {
      await papi().post('/api/friends/request').set(bearer(a.token)).send({ username: b.user.username });
      await papi().post(`/api/friends/${a.user.id}/accept`).set(bearer(b.token));
    };
    await befriend(host, away);
    await befriend(third, away);

    expect((await papi().get('/api/push/key')).body).toEqual({ publicKey: 'test-public-key', enabled: true });
    const phone = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } };
    expect((await papi().post('/api/push/subscribe').set(bearer(away.token)).send({ ...phone, endpoint: 'https://evil.example.com/x' })).status).toBe(400);
    expect((await papi().post('/api/push/subscribe').send(phone)).status).toBe(401);
    expect((await papi().post('/api/push/subscribe').set(bearer(away.token)).send(phone)).status).toBe(204);

    const hostSocket = connect(pushUrl, { transports: ['websocket'], forceNew: true, auth: { token: host.token } });
    const ask = (event: string, payload: object = {}) => hostSocket.timeout(3000).emitWithAck(event, payload) as Promise<{ ok: boolean; code?: string; error?: string; pushed?: boolean }>;
    await new Promise<void>((resolve) => hostSocket.once('connect', () => resolve()));
    const { code } = await ask('room:create', {});
    expect(await ask('friend:invite', { userId: away.user.id })).toEqual({ ok: true, pushed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ endpoint: phone.endpoint, ttl: 600 });
    expect(JSON.parse(sent[0].payload)).toEqual({
      kind: 'invite',
      title: `${host.user.displayName} invited you to play Bluff`,
      body: `Tap to join room ${code}`,
      url: `/?room=${code}`,
      tag: `invite-${host.user.id}`,
    });
    expect((await ask('friend:invite', { userId: away.user.id })).error).toBe('You just invited them. Try again in a few seconds');

    // an admin switches it off: no key for new phones, and offline friends only get the WhatsApp hint
    await papi().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'push_third' });
    const off = await papi().post('/api/admin/settings').set(bearer(third.token)).send({ pushInvites: false });
    expect(off.body.settings).toMatchObject({ pushInvites: false, guestsAllowed: true });
    expect((await papi().get('/api/push/key')).body).toEqual({ publicKey: 'test-public-key', enabled: false });
    expect((await papi().post('/api/push/subscribe').set(bearer(away.token)).send(phone)).status).toBe(503);
    const thirdSocket = connect(pushUrl, { transports: ['websocket'], forceNew: true, auth: { token: third.token } });
    await new Promise<void>((resolve) => thirdSocket.once('connect', () => resolve()));
    const ask3 = (event: string, payload: object = {}) => thirdSocket.timeout(3000).emitWithAck(event, payload) as Promise<{ ok: boolean; error?: string }>;
    await ask3('room:create', {});
    expect((await ask3('friend:invite', { userId: away.user.id })).error).toBe('Your friend is offline. Send the WhatsApp link instead');
    expect(sent).toHaveLength(1);

    // back on; a phone the push service no longer knows is forgotten
    await papi().post('/api/admin/settings').set(bearer(third.token)).send({ pushInvites: true });
    failWith = 410;
    expect((await ask3('friend:invite', { userId: away.user.id })).error).toBe("Your friend is offline and hasn't turned on notifications. Send the WhatsApp link instead");
    expect(await pushStore.push['cols'].push.countDocuments({ endpoint: phone.endpoint })).toBe(0);
    expect((await papi().post('/api/push/unsubscribe').set(bearer(away.token)).send({ endpoint: phone.endpoint })).status).toBe(204);

    hostSocket.disconnect();
    thirdSocket.disconnect();
    pushServer.close();
    await pushStore.close();
  });

  it('makes a player who leaves a staked game lose and still pay', async () => {
    const { host, other, tokens } = await stakedRoom('quit_a', 'quit_b');
    await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 });
    await send(host, 'room:start');
    await until(() => other.state?.phase === 'playing');
    expect(await send(other, 'room:leave')).toEqual({ ok: true });
    await until(() => host.state?.coinResults != null);
    expect(host.state!.coinResults!.find((r) => r.playerId === host.state!.meId)).toMatchObject({ change: 100 });
    expect([await coinsOf(tokens[0]), await coinsOf(tokens[1])]).toEqual([1300, 1100]);
    host.socket.disconnect();
    other.socket.disconnect();
  });

  it('limits search, profiles and friend requests to 20 a minute per user, and shows online status only to friends', async () => {
    const spy = await register('spy_user');
    const target = await register('seen_user');
    const auth = bearer(spy.body.token);
    const targetApp = await socketClient(target.body.token);
    // not friends: no online status in search or on the profile
    expect((await api().get('/api/friends/search?q=seen_u').set(auth)).body.players[0].online).toBeNull();
    expect((await api().get('/api/players/seen_user').set(auth)).body.profile.online).toBeNull();
    await api().post('/api/friends/request').set(auth).send({ username: 'seen_user' });
    await api().post(`/api/friends/${spy.body.user.id}/accept`).set(bearer(target.body.token));
    expect((await api().get('/api/players/seen_user').set(auth)).body.profile.online).toBe(true);
    // 4 calls so far; the 21st in the minute is refused
    for (let i = 0; i < 16; i++) expect((await api().get('/api/friends/search?q=zz').set(auth)).status).toBe(200);
    const refused = await api().get('/api/friends/search?q=zz').set(auth);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe('Too many requests, try again in a minute');
    // the friends list itself keeps working
    expect((await api().get('/api/friends').set(auth)).status).toBe(200);
    targetApp.socket.disconnect();
  });

  it('shows friends when they were last online, and nobody else', async () => {
    const me = await register('seen_me');
    const pal = await register('seen_pal');
    const stranger = await register('seen_stranger');
    const auth = bearer(me.body.token);
    await api().post('/api/friends/request').set(auth).send({ username: 'seen_pal' });
    await api().post(`/api/friends/${me.body.user.id}/accept`).set(bearer(pal.body.token));
    const friend = async () => ((await api().get('/api/friends').set(auth)).body as FriendsResponse).friends[0];

    // online: no time shown
    const palApp = await socketClient(pal.body.token);
    expect(await friend()).toMatchObject({ username: 'seen_pal', online: true, lastSeen: null });
    expect((await api().get('/api/players/seen_pal').set(auth)).body.profile).toMatchObject({ online: true, lastSeen: null });

    // the app closes: friends see when
    const left = Date.now();
    palApp.socket.disconnect();
    let seen: string | null = null;
    for (let i = 0; i < 100 && !seen; i++) {
      const f = await friend();
      if (!f.online && f.lastSeen && Date.parse(f.lastSeen) >= left - 1000) seen = f.lastSeen;
      else await wait(20);
    }
    expect(seen).not.toBeNull();
    expect(Date.parse(seen!)).toBeLessThanOrEqual(Date.now());
    expect((await api().get('/api/players/seen_pal').set(auth)).body.profile).toMatchObject({ online: false, lastSeen: seen });
    expect((await api().get('/api/friends/search?q=seen_p').set(auth)).body.players[0]).toMatchObject({ online: false, lastSeen: seen });

    // someone who isn't a friend never sees it
    const strangerAuth = bearer(stranger.body.token);
    expect((await api().get('/api/players/seen_pal').set(strangerAuth)).body.profile).toMatchObject({ online: null, lastSeen: null });
    expect((await api().get('/api/friends/search?q=seen_p').set(strangerAuth)).body.players[0]).toMatchObject({ online: null, lastSeen: null });
  });

  it('settles stakes and bets against bots: a winner takes every seat\'s stake, coins lost to a bot are gone', async () => {
    const reg = await register('bot_fan');
    await noMissionPay('bot_fan');
    const userId = reg.body.user.id as string;
    const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
    const game = (won: boolean, bets: GameRecord['bets'] = []): GameRecord => ({
      roomCode: 'BOTS',
      config: parseConfig({ decks: 1, bluffRule: 'one', stake: 100, peeks: 0, bets: true, teams: false }),
      status: 'finished',
      startedAt: new Date(Date.now() - 90_000),
      endedAt: new Date(),
      players: [
        { memberId: 'me', userId, name: 'bot_fan', place: won ? 1 : null, loser: !won, kicked: false, won, bot: false, stats: zero, secret: null },
        ...['b1', 'b2', 'b3'].map((id, i) => ({
          memberId: id, userId: null, name: `Bot${i}`, place: !won && i === 0 ? 1 : null, loser: false, kicked: false, won: !won && i === 0, bot: true, stats: zero, secret: null,
        })),
      ],
      awards: [],
      bets,
      catches: [],
    });
    const mine = async (record: GameRecord) => (await store.games.save(record)).find((r) => r.playerId === 'me')!;
    // 1 person + 3 bots at 100: a win pays 100 in and takes 400
    expect(await mine(game(true))).toMatchObject({ change: 300, bonus: 100, coins: 1600 });
    // a bot wins: the person's 100 is simply gone
    expect(await mine(game(false))).toMatchObject({ change: -100, coins: 1500 });
    // bets against bots: a lost bet is gone, a won bet is new coins (3rd game today also pays 300)
    expect(await mine(game(false, [{ from: 'me', to: 'b1', amount: 50 }]))).toMatchObject({ change: -100, bets: -50, coins: 1650 });
    expect(await mine(game(false, [{ from: 'b2', to: 'me', amount: 100 }]))).toMatchObject({ change: -100, bets: 100, coins: 1650 });
    const games = (await api().get('/api/me/games').set(bearer(reg.body.token))).body.games as GameSummary[];
    expect(games[0].players.filter((p) => p.bot && !p.guest)).toHaveLength(3);
  });

  it('never lets anyone straight in from the Friends list: the friend they tapped says yes or no', async () => {
    const a = await register('join_a', 'secret-pass-1', 'Ja');
    const b = await register('join_b', 'secret-pass-1', 'Jb');
    const c = await register('join_c', 'secret-pass-1', 'Jc');
    const e = await register('join_e', 'secret-pass-1', 'Je');
    const befriend = async (x: typeof a, y: typeof a, yName: string) => {
      await api().post('/api/friends/request').set(bearer(x.body.token)).send({ username: yName });
      await api().post(`/api/friends/${x.body.user.id}/accept`).set(bearer(y.body.token));
    };
    await befriend(a, b, 'join_b');
    await befriend(e, b, 'join_b');
    const [aS, bS, cS, eS] = [await socketClient(a.body.token), await socketClient(b.body.token), await socketClient(c.body.token), await socketClient(e.body.token)];
    const { code } = await send(aS, 'room:create', {});
    const friendOfB = async () => ((await api().get('/api/friends').set(bearer(b.body.token))).body as FriendsResponse).friends.find((f) => f.username === 'join_a');
    expect(await friendOfB()).toMatchObject({ inRoom: 'other', roomPhase: 'lobby' });

    expect(await send(cS, 'friend:join', { userId: a.body.user.id })).toEqual({ ok: false, error: 'You can only join friends' });
    // even in the lobby it's a request: Ja (the friend) gets it, Jb isn't in yet
    expect(await send(bS, 'friend:join', { userId: a.body.user.id, watch: true })).toEqual({ ok: true, code, pending: true, askedOf: 'Ja' });
    await until(() => aS.state!.watchRequests.length === 1);
    expect(aS.state!.watchRequests[0]).toMatchObject({ name: 'Jb', watch: true, viaFriend: true });
    expect(aS.state!.watchers.some((w) => w.name === 'Jb')).toBe(false);
    // a yes lets them in the way they asked: watching
    expect(await send(aS, 'room:admit', { requestId: aS.state!.watchRequests[0].id, accept: true })).toEqual({ ok: true });
    await until(() => aS.state!.watchers.some((w) => w.name === 'Jb' && w.byChoice));
    const jbId = aS.state!.watchers.find((w) => w.name === 'Jb')!.id;
    expect(await send(aS, 'room:kick', { memberId: jbId })).toMatchObject({ ok: true });
    await until(() => !aS.state!.watchers.some((w) => w.name === 'Jb'));

    // the friend they tapped answers, not the host: Je came in with the room code
    expect((await send(eS, 'room:join', { code })).ok).toBe(true);
    expect(await send(bS, 'friend:join', { userId: e.body.user.id })).toEqual({ ok: true, code, pending: true, askedOf: 'Je' });
    await until(() => eS.state?.watchRequests.length === 1);
    expect(aS.state!.watchRequests).toEqual([]);
    const reqId = eS.state!.watchRequests[0].id;
    expect(await send(aS, 'room:admit', { requestId: reqId, accept: true })).toEqual({ ok: false, error: 'Only the friend they asked can answer' });
    // after a no, a short wait before asking again
    expect(await send(eS, 'room:admit', { requestId: reqId, accept: false })).toEqual({ ok: true });
    expect(await send(bS, 'friend:join', { userId: e.body.user.id })).toMatchObject({ ok: false, error: expect.stringMatching(/^Wait \d+ s before asking again$/) });
    [aS, bS, cS, eS].forEach((x) => x.socket.disconnect());
  });

  it('allows API calls only from allowed sites', async () => {
    const ok = await api().options('/api/me').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['access-control-allow-headers']).toContain('Authorization');
    const evil = await api().options('/api/me').set('Origin', 'https://evil.example');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
  it("keeps each account's real play habits for the bots, and never shows them to anyone", async () => {
    const reg = await register('habit_hal');
    const userId = reg.body.user.id as string;
    const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
    const habits = { ...emptyHabits(), followPlays: 5, followLies: 3, lies: 4, lieCards: 6, slotLast: 2, fakeLast: 2, overPlays: 2, overLies: 1, botCalls: 3, heldKept: 1 };
    const record = (status: GameRecord['status'], game: 'bluff' | 'crazy7' = 'bluff'): GameRecord => ({
      roomCode: 'HABT',
      config: parseConfig({ game, decks: 1, bluffRule: 'one', stake: 0, peeks: 0, bets: false, teams: false, handSize: 7, maxPicks: 1, stack7: true, botLevel: 'expert' }),
      status,
      startedAt: new Date(Date.now() - 90_000),
      endedAt: new Date(),
      players: [{ memberId: 'me', userId, name: 'habit_hal', place: null, loser: false, kicked: false, won: false, bot: false, stats: { ...zero, habits }, secret: null }],
      awards: [],
      bets: [],
      catches: [],
    });
    // a stopped game's plays count too; Crazy 7 says nothing about Bluff habits
    await store.games.save(record('ended_early'));
    await store.games.save(record('finished'));
    await store.games.save(record('finished', 'crazy7'));
    // two Bluff games: the first one faded a little, then the second added
    expect((await store.users.getAccounts([userId])).get(userId)!.habits).toEqual(mergeHabits(mergeHabits(null, habits), habits));
    expect((await store.users.getAccounts([userId])).get(userId)!.habits).toMatchObject({ followPlays: 9.8, followLies: 5.88, botCalls: 5.88 });
    // players, friends and admins never see it
    const auth = bearer(reg.body.token);
    for (const res of [await api().get('/api/me').set(auth), await api().get('/api/players/habit_hal').set(auth), await api().get('/api/me/games').set(auth)]) {
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/habits|followLies|lieCards|overLies|botCalls|heldKept/);
    }
    // an account with no Bluff games yet has none
    const fresh = await register('habit_new');
    expect((await store.users.getAccounts([fresh.body.user.id])).get(fresh.body.user.id)!.habits).toBeNull();
  });

  it('tells online friends when someone comes back after a while, several at once too, and stays quiet on quick reconnects', async () => {
    const start = async (onlineAlerts: { awayMs: number; quietMs: number }) => {
      const srv = createBluffServer({ store, authAttempts: 1000, onlineAlerts });
      await new Promise<void>((resolve) => srv.httpServer.listen(0, resolve));
      const at = `http://localhost:${(srv.httpServer.address() as AddressInfo).port}`;
      const open = async (token: string) => {
        const s = connect(at, { transports: ['websocket'], forceNew: true, auth: { token } });
        await new Promise<void>((resolve) => s.once('connect', () => resolve()));
        return s;
      };
      return { srv, open };
    };
    const [me, p1, p2, stranger] = [await register('on_me'), await register('on_p1', 'secret-pass-1', 'Pinky'), await register('on_p2', 'secret-pass-1', 'Bunty'), await register('on_x')];
    for (const pal of [p1, p2]) {
      await api().post('/api/friends/request').set(bearer(me.body.token)).send({ username: pal.body.user.username });
      await api().post(`/api/friends/${me.body.user.id}/accept`).set(bearer(pal.body.token));
    }

    // away long enough (here: any time at all), and not just after a restart
    const live = await start({ awayMs: 0, quietMs: 0 });
    const mine = await live.open(me.body.token);
    const heard: FriendOnlineEvent[] = [];
    mine.on('friend:online', (e: FriendOnlineEvent) => heard.push(e));
    const [a, b, x] = [await live.open(p1.body.token), await live.open(p2.body.token), await live.open(stranger.body.token)];
    await until(() => heard.length >= 2);
    expect(heard.map((e) => e.username).sort()).toEqual(['on_p1', 'on_p2']);
    expect(heard.find((e) => e.username === 'on_p1')).toEqual({ id: p1.body.user.id, name: 'Pinky', username: 'on_p1', avatar: null });
    // a second tab of someone already online, and strangers, say nothing
    const a2 = await live.open(p1.body.token);
    await wait(200);
    expect(heard).toHaveLength(2);
    for (const s of [a, a2, b, x, mine]) s.disconnect();
    live.srv.close();

    // a quick reconnect is not news
    const strict = await start({ awayMs: 60_000, quietMs: 0 });
    const mine2 = await strict.open(me.body.token);
    const heard2: FriendOnlineEvent[] = [];
    mine2.on('friend:online', (e: FriendOnlineEvent) => heard2.push(e));
    const back = await strict.open(p1.body.token);
    back.disconnect();
    const again = await strict.open(p1.body.token);
    await wait(250);
    expect(heard2).toHaveLength(0);
    for (const s of [again, mine2]) s.disconnect();
    strict.srv.close();

    // right after a restart everyone comes back at once: quiet
    const restarted = await start({ awayMs: 0, quietMs: 60_000 });
    const mine3 = await restarted.open(me.body.token);
    const heard3: FriendOnlineEvent[] = [];
    mine3.on('friend:online', (e: FriendOnlineEvent) => heard3.push(e));
    const late = await restarted.open(p2.body.token);
    await wait(250);
    expect(heard3).toHaveLength(0);
    for (const s of [late, mine3]) s.disconnect();
    restarted.srv.close();

    // a friend at the same table coming back says nothing; one elsewhere still does
    const table = await start({ awayMs: 0, quietMs: 0 });
    const mine4 = await table.open(me.body.token);
    const heard4: FriendOnlineEvent[] = [];
    mine4.on('friend:online', (e: FriendOnlineEvent) => heard4.push(e));
    const seat = await table.open(p1.body.token);
    await until(() => heard4.length === 1);
    const { code } = (await mine4.timeout(3000).emitWithAck('room:create', {})) as { code: string };
    await seat.timeout(3000).emitWithAck('room:join', { code });
    seat.disconnect();
    const seatBack = await table.open(p1.body.token);
    await wait(250);
    expect(heard4).toHaveLength(1);
    const elsewhere = await table.open(p2.body.token);
    await until(() => heard4.length === 2);
    expect(heard4[1].username).toBe('on_p2');
    for (const s of [seatBack, elsewhere, mine4]) s.disconnect();
    table.srv.close();
  });

  it("tells both people's open apps when a request is sent, accepted or removed, so no screen needs to keep asking", async () => {
    const a = await register('push_pal_a');
    const b = await register('push_pal_b');
    const [appA, appB] = [await socketClient(a.body.token), await socketClient(b.body.token)];
    const heard = { a: 0, b: 0 };
    appA.socket.on('friends:changed', () => heard.a++);
    appB.socket.on('friends:changed', () => heard.b++);
    await api().post('/api/friends/request').set(bearer(a.body.token)).send({ username: 'push_pal_b' });
    await until(() => heard.a === 1 && heard.b === 1);
    await api().post(`/api/friends/${a.body.user.id}/accept`).set(bearer(b.body.token));
    await until(() => heard.a === 2 && heard.b === 2);
    await api().post(`/api/friends/${a.body.user.id}/remove`).set(bearer(b.body.token));
    await until(() => heard.a === 3 && heard.b === 3);
    appA.socket.disconnect();
    appB.socket.disconnect();
  });
});
