import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { Handoffs } from '../src/handoffs.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { HANDOFF_GONE, HANDOFF_KEY, HANDOFF_SECONDS, type AuthResponse, type HandoffResponse, type HandoffSeat, type PublicUser, type RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_handoff_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-handoff';

/** as both apps make it (src/handoff/link.ts) */
const newKey = () => randomBytes(32).toString('base64url');

describe('the one-time keys', () => {
  const seat: HandoffSeat = { code: 'ABCD', token: 'a'.repeat(32), name: 'Priya' };

  it('work once', () => {
    const h = new Handoffs();
    const key = newKey();
    expect(key).toMatch(HANDOFF_KEY);
    expect(h.put(key, { login: 'login-1', seat })).toBe(true);
    expect(h.take(newKey())).toBeNull();
    expect(h.take(key)).toEqual({ login: 'login-1', seat });
    expect(h.take(key)).toBeNull();
    expect(h.size).toBe(0);
  });

  it('end after two minutes and are cleared out', () => {
    const h = new Handoffs();
    const [a, b] = [newKey(), newKey()];
    const now = Date.now();
    h.put(a, { login: 'a', seat: null }, now);
    h.put(b, { login: 'b', seat: null }, now);
    expect(h.take(a, now + HANDOFF_SECONDS * 1000 - 1)?.login).toBe('a');
    expect(h.take(b, now + HANDOFF_SECONDS * 1000)).toBeNull();
    h.put(a, { login: 'a', seat: null }, now);
    h.put(b, { login: 'b', seat: null }, now + HANDOFF_SECONDS * 1000);
    expect(h.size).toBe(1);
  });

  it('are kept only as hashes', () => {
    const h = new Handoffs();
    const key = newKey();
    h.put(key, { login: 'login-1', seat });
    const kept = inspect(h, { depth: 6, showHidden: true });
    expect(kept).toContain('login-1');
    expect(kept).not.toContain(key);
    expect(h.take(hashToken(key))).toBeNull();
    expect(h.take(key)?.login).toBe('login-1');
  });

  it('are never replaced by someone else, and a flood only drops the oldest', () => {
    const h = new Handoffs();
    const key = newKey();
    const now = Date.now();
    expect(h.put(key, { login: 'mine', seat: null }, now)).toBe(true);
    expect(h.put(key, { login: 'theirs', seat: null }, now)).toBe(false);
    for (let i = 0; i < 4_999; i++) h.put(newKey(), { login: 'x', seat: null }, now);
    expect(h.size).toBe(5_000);
    const last = newKey();
    h.put(last, { login: 'last', seat: null }, now);
    expect(h.size).toBe(5_000);
    expect(h.take(key, now)).toBeNull();
    expect(h.take(last, now)?.login).toBe('last');
  });
});

describe.skipIf(!MONGO)('opening the other app with the same login and seat', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let admin = { id: '', token: '' };
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    admin = await account('handoff_boss');
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'handoff_boss' }).expect(200);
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
  const PASSWORD = 'secret-pass-1';
  let made = 0;
  async function account(username = `handoff_${++made}`) {
    const res = await api().post('/api/auth/register').send({ username, password: PASSWORD });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  const logins = (id: string) => cols().sessions.countDocuments({ userId: new ObjectId(id) });
  const works = async (token: string) => (await api().get('/api/me').set(bearer(token))).status === 200;

  /** the app being left */
  const put = (key: string, login: string | null, seat: HandoffSeat | null = null) =>
    api().post('/api/auth/handoff').set(login ? bearer(login) : {}).send({ key, seat });
  /** the app that opens */
  const use = (key: string, login: string | null = null) => api().post('/api/auth/handoff/use').set(login ? bearer(login) : {}).send({ key });
  async function handOver(from: string | null, seat: HandoffSeat | null = null, mine: string | null = null): Promise<HandoffResponse> {
    const key = newKey();
    await put(key, from, seat).expect(204);
    return (await use(key, mine).expect(200)).body as HandoffResponse;
  }

  async function open(token: string | null) {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: token ?? '', ready: true, games: ['ludo'], extras: true, coins: true } });
    sockets.push(s);
    const me = { s, view: null as RoomView | null, replaced: 0, ask: <T = object>(event: string, d: object = {}) => s.timeout(5000).emitWithAck(event, d) as Promise<{ ok: boolean; error?: string } & T> };
    s.on('state', (v: RoomView) => (me.view = v));
    s.on('session:replaced', () => me.replaced++);
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    return me;
  }
  type Player = Awaited<ReturnType<typeof open>>;
  async function until(what: () => boolean) {
    for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(what()).toBe(true);
  }
  const create = (p: Player, name: string) => p.ask<HandoffSeat>('room:create', { name });
  const join = (p: Player, code: string, name: string) => p.ask<HandoffSeat>('room:join', { code, name });
  const rejoin = (p: Player, seat: HandoffSeat) => p.ask('room:rejoin', { code: seat.code, token: seat.token });

  it('gives the other app a login of its own; the first app stays logged in', async () => {
    const p = await account();
    const key = newKey();
    await put(key, p.token).expect(204);
    const res = await use(key).expect(200);
    const body = res.body as HandoffResponse;
    expect(body.same).toBe(false);
    expect(body.seat).toBeNull();
    const login = body.login as AuthResponse;
    expect(login.user.id).toBe(p.id);
    expect(login.bonus).toBe(0);
    expect(login.token).not.toBe(p.token);
    expect(await works(login.token)).toBe(true);
    expect(await works(p.token)).toBe(true);
    expect(await logins(p.id)).toBe(2);
    // each app logs out on its own
    await api().post('/api/auth/logout').set(bearer(login.token)).expect(204);
    expect(await works(login.token)).toBe(false);
    expect(await works(p.token)).toBe(true);
  });

  it('works once, and only for the right key', async () => {
    const p = await account();
    const key = newKey();
    await put(key, p.token).expect(204);
    expect((await use(newKey())).status).toBe(404);
    await use(key).expect(200);
    const again = await use(key);
    expect(again.status).toBe(404);
    expect(again.body).toEqual({ error: HANDOFF_GONE });
    expect(await logins(p.id)).toBe(2);
    // two apps ask at the same moment: one gets it
    const both = newKey();
    await put(both, p.token).expect(204);
    const answers = await Promise.all([use(both), use(both)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 404]);
  });

  it('never takes a key that is open already, or one of the wrong shape', async () => {
    const [p, thief] = [await account(), await account()];
    const key = newKey();
    await put(key, p.token).expect(204);
    expect((await put(key, thief.token)).status).toBe(409);
    expect(((await use(key).expect(200)).body as HandoffResponse).login?.user.id).toBe(p.id);
    for (const bad of [undefined, null, 5, '', 'short', 'x'.repeat(42), 'x'.repeat(44), `${'x'.repeat(42)}!`, { $gt: '' }]) {
      expect((await api().post('/api/auth/handoff').set(bearer(p.token)).send({ key: bad })).status).toBe(400);
      expect((await api().post('/api/auth/handoff/use').send({ key: bad })).status).toBe(400);
    }
  });

  it('one network sends and swaps only so many keys; others go on', async () => {
    const p = await account();
    // one open server for all of them: supertest would start one per call
    const from = (net: string, path: string, login: string | null = null) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': net, ...(login ? bearer(login) : {}) },
        body: JSON.stringify({ key: newKey() }),
      });
    const many = async (n: number, one: () => Promise<{ status: number }>) => {
      const got: number[] = [];
      while (got.length < n) got.push(...(await Promise.all(Array.from({ length: Math.min(40, n - got.length) }, one))).map((r) => r.status));
      return got;
    };
    const sent = await many(121, () => from('203.0.113.7', '/api/auth/handoff', p.token));
    expect(sent.filter((s) => s === 204)).toHaveLength(120);
    expect(sent.filter((s) => s === 429)).toHaveLength(1);
    const used = await many(601, () => from('203.0.113.7', '/api/auth/handoff/use'));
    expect(used.filter((s) => s === 404)).toHaveLength(600);
    expect(used.filter((s) => s === 429)).toHaveLength(1);
    expect((await from('203.0.113.8', '/api/auth/handoff', p.token)).status).toBe(204);
  });

  it('needs a login or a seat', async () => {
    expect((await put(newKey(), null)).status).toBe(401);
    expect((await put(newKey(), 'f'.repeat(64))).status).toBe(401);
    // a dead login is never passed on, not even next to a good seat
    expect((await put(newKey(), 'f'.repeat(64), { code: 'ABCD', token: 'a'.repeat(32), name: 'X' })).status).toBe(401);
    for (const seat of [{ code: 'ABCD' }, { code: 'AB', token: 'a'.repeat(32) }, { code: 'ABCD', token: 'zz' }, 'ABCD', []]) {
      expect((await api().post('/api/auth/handoff').send({ key: newKey(), seat })).status).toBe(400);
    }
  });

  it('an app that has this account already keeps its login; another account gets the new one to choose', async () => {
    const [p, other] = [await account(), await account()];
    const second = ((await api().post('/api/auth/login').send({ username: p.username, password: PASSWORD }).expect(200)).body as AuthResponse).token;
    const same = await handOver(p.token, null, second);
    expect(same).toEqual({ login: null, same: true, here: { name: p.username, username: p.username, room: null }, seat: null });
    expect(await logins(p.id)).toBe(2);
    const diff = await handOver(p.token, null, other.token);
    expect(diff.same).toBe(false);
    expect(diff.here).toEqual({ name: other.username, username: other.username, room: null });
    expect(diff.login?.user.id).toBe(p.id);
    expect(await works(other.token)).toBe(true);
    // a login here that ended counts as none
    const dead = await handOver(p.token, null, 'f'.repeat(64));
    expect(dead.login?.user.id).toBe(p.id);
    expect(dead.here).toBeNull();
  });

  it('is worth nothing once the login that asked has ended', async () => {
    const p = await account();
    const out = newKey();
    await put(out, p.token).expect(204);
    await api().post('/api/auth/logout').set(bearer(p.token)).expect(204);
    expect((await use(out)).status).toBe(404);

    const q = await account();
    const reset = newKey();
    await put(reset, q.token).expect(204);
    await api().post(`/api/admin/users/${q.id}/password`).set(bearer(admin.token)).send({ password: 'another-pass-2' }).expect(204);
    expect((await use(reset)).status).toBe(404);

    const r = await account();
    const blocked = newKey();
    await put(blocked, r.token).expect(204);
    await api().post(`/api/admin/users/${r.id}`).set(bearer(admin.token)).send({ blocked: true }).expect(200);
    expect((await use(blocked)).status).toBe(404);
    expect(await logins(p.id) + await logins(q.id) + await logins(r.id)).toBe(0);
  });

  it('keeps keys and seats out of the database', async () => {
    const p = await account();
    const key = newKey();
    const token = randomBytes(16).toString('hex');
    await put(key, p.token, { code: 'ABCD', token, name: 'Priya' }).expect(204);
    const c = await new MongoClient(MONGO!).connect();
    const all: unknown[] = [];
    for (const { name } of await c.db(DB).listCollections().toArray()) all.push(...(await c.db(DB).collection(name).find().toArray()));
    await c.close();
    const text = JSON.stringify(all);
    expect(text).toContain(p.username);
    for (const secret of [key, hashToken(key), token, p.token]) expect(text).not.toContain(secret);
  });

  it('moves the seat in a lobby: the first app is told, and moving back works', async () => {
    const p = await account();
    const wide = await open(p.token);
    const seat = await create(wide, 'Priya');
    const got = await handOver(p.token, { code: seat.code, token: seat.token, name: 'Priya' });
    expect(got.seat).toEqual({ code: seat.code, token: seat.token, name: 'Priya' });
    const upright = await open(got.login!.token);
    expect((await rejoin(upright, got.seat!)).ok).toBe(true);
    await until(() => wide.replaced === 1 && !!upright.view);
    expect(upright.view!.players.map((x) => [x.name, x.connected])).toEqual([[p.username, true]]);
    // and back again
    const back = await handOver(got.login!.token, got.seat, p.token);
    expect(back).toEqual({ login: null, same: true, here: { name: p.username, username: p.username, room: got.seat!.code }, seat: got.seat });
    const wide2 = await open(p.token);
    expect((await rejoin(wide2, back.seat!)).ok).toBe(true);
    await until(() => upright.replaced === 1 && !!wide2.view);
    expect(wide2.view!.players).toHaveLength(1);
  });

  it('moves the seat in a running game, also when the first app has closed already', async () => {
    const [p, q] = [await account(), await account()];
    const [a, b] = [await open(p.token), await open(q.token)];
    const seat = await create(a, 'Priya');
    await join(b, seat.code, 'Rahul');
    await b.ask('room:ready', { ready: true });
    await until(() => a.view?.players.length === 2);
    const started = await a.ask('room:start');
    expect(started.error).toBeUndefined();
    await until(() => a.view?.phase === 'playing');
    const mine = a.view!.meId;
    const got = await handOver(p.token, { code: seat.code, token: seat.token, name: 'Priya' });
    a.s.disconnect();
    await until(() => b.view?.players.find((x) => x.id === mine)?.connected === false);
    const upright = await open(got.login!.token);
    expect((await rejoin(upright, got.seat!)).ok).toBe(true);
    await until(() => upright.view?.phase === 'playing' && b.view?.players.find((x) => x.id === mine)?.connected === true);
    expect(upright.view!.meId).toBe(mine);
  });

  it('a guest brings the seat only', async () => {
    const boss = await account();
    const [host, guest] = [await open(boss.token), await open(null)];
    const room = await create(host, 'Host');
    const seat = await join(guest, room.code, 'Mehmaan');
    expect(seat.ok).toBe(true);
    const got = await handOver(null, { code: seat.code, token: seat.token, name: 'Mehmaan' });
    expect(got).toEqual({ login: null, same: false, here: null, seat: { code: room.code, token: seat.token, name: 'Mehmaan' } });
    // someone logged in there is told, so the app can ask first
    const reader = await account();
    const here = { name: reader.username, username: reader.username, room: null };
    expect(await handOver(null, got.seat, reader.token)).toEqual({ login: null, same: false, here, seat: got.seat });
    // but nobody is taken away from the room they sit in, also while their app is closed
    const away = await open(reader.token);
    const theirs = await create(away, 'Away');
    const none = { login: null, same: false, here: { ...here, room: theirs.code }, seat: null };
    expect(await handOver(null, got.seat, reader.token)).toEqual(none);
    away.s.disconnect();
    expect(await handOver(null, got.seat, reader.token)).toEqual(none);
    const other = await open(null);
    expect((await rejoin(other, got.seat!)).ok).toBe(true);
    await until(() => guest.replaced === 1 && !!other.view);
    expect(other.view!.players.map((x) => x.name)).toEqual([boss.username, 'Mehmaan']);
  });

  it.each(['room:ready', 'room:start'])('a guest seat brought along mid-game is the account\'s from the next %s on', async (next) => {
    const [boss, reader] = [await account(), await account()];
    const [host, guest] = [await open(boss.token), await open(null)];
    const room = await create(host, 'Host');
    const seat = await join(guest, room.code, 'Mehmaan');
    await guest.ask('room:ready', { ready: true });
    await until(() => host.view?.players.length === 2);
    expect((await host.ask('room:start')).error).toBeUndefined();
    await until(() => guest.view?.phase === 'playing');
    const got = await handOver(null, { code: seat.code, token: seat.token, name: 'Mehmaan' }, reader.token);
    const other = await open(reader.token);
    expect((await rejoin(other, got.seat!)).ok).toBe(true);
    await until(() => other.view?.phase === 'playing');
    const names = () => host.view!.players.map((x) => x.name);
    expect(names()).toEqual([boss.username, 'Mehmaan']);
    expect((await host.ask('room:lobby')).ok).toBe(true);
    await until(() => other.view?.phase === 'lobby');
    // still ready from the last game, so the host can also start right away
    if (next === 'room:ready') {
      await other.ask('room:ready', { ready: true });
      await until(() => names()[1] === reader.username);
      expect(host.view!.players[1].ready).toBe(true);
    }
    expect((await host.ask('room:start')).error).toBeUndefined();
    await until(() => host.view?.phase === 'playing');
    expect(names()).toEqual([boss.username, reader.username]);
  });

  it('a long name is cut, and other fields are dropped', async () => {
    const seat = { code: 'abcd', token: 'a'.repeat(32), name: 'x'.repeat(40), admin: true } as HandoffSeat;
    expect((await handOver(null, seat)).seat).toEqual({ code: 'ABCD', token: 'a'.repeat(32), name: 'x'.repeat(16) });
  });
});
