import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import { LoginGuard } from '../src/loginGuard.js';
import { createBluffServer } from '../src/server.js';
import { SYSTEM_ID } from '../src/services/messages.js';
import { createStore, type Store } from '../src/services/store.js';
import {
  LOGIN_ALERT_TEXT,
  LOGIN_GUARD,
  LOGIN_GUARD_TEXT,
  PASSWORD_CHANGE_TEXT,
  SUPPORT_ID,
  type AuthResponse,
  type DirectMessage,
  type DmHistoryResponse,
  type DmUnreadResponse,
  type PublicUser,
  type SupportChatsResponse,
} from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_login_guard_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-login-guard';
const MIN = 60_000;

describe('login guard: wrong tries per username, in memory', () => {
  const t0 = Date.parse('2026-12-25T06:00:00Z');

  it(`lets ${LOGIN_GUARD.tries} tries through in ${LOGIN_GUARD.windowMin} minutes, then says how long to wait`, () => {
    const g = new LoginGuard();
    for (let i = 0; i < LOGIN_GUARD.tries; i++) expect(g.take('asha', t0 + i * 1000)).toBe(0);
    expect(g.take('asha', t0 + 10_000)).toBe(LOGIN_GUARD.windowMin);
    expect(g.take('asha', t0 + 5 * MIN)).toBe(LOGIN_GUARD.windowMin - 5);
    expect(g.take('asha', t0 + LOGIN_GUARD.windowMin * MIN - 1)).toBe(1);
    // another username is its own count
    expect(g.take('ravi', t0 + 10_000)).toBe(0);
    // the window is over: a fresh count
    expect(g.take('asha', t0 + LOGIN_GUARD.windowMin * MIN)).toBe(0);
  });

  it('a login clears the count; a try that was not a wrong password is given back', () => {
    const g = new LoginGuard();
    for (let i = 0; i < LOGIN_GUARD.tries - 1; i++) expect(g.take('asha', t0)).toBe(0);
    g.clear('asha');
    for (let i = 0; i < LOGIN_GUARD.tries; i++) expect(g.take('asha', t0)).toBe(0);
    expect(g.take('asha', t0)).toBeGreaterThan(0);
    g.undo('asha');
    expect(g.take('asha', t0)).toBe(0);
  });

  it(`asks for the alert once a day, at ${LOGIN_GUARD.alertAt} tries that did not log in`, () => {
    const g = new LoginGuard();
    const asked: number[] = [];
    for (let i = 1; i <= LOGIN_GUARD.alertAt + 20; i++) if (g.missed('asha', t0 + i)) asked.push(i);
    expect(asked).toEqual([LOGIN_GUARD.alertAt]);
    // it could not be sent: the next one asks again
    g.retry('asha');
    expect(g.missed('asha', t0 + 100)).toBe(true);
    expect(g.missed('asha', t0 + 101)).toBe(false);
    // the next IST day counts from zero
    const tomorrow = t0 + 24 * 60 * MIN;
    for (let i = 1; i < LOGIN_GUARD.alertAt; i++) expect(g.missed('asha', tomorrow + i)).toBe(false);
    expect(g.missed('asha', tomorrow + 50)).toBe(true);
  });

  it('made-up usernames cannot fill memory, and a locked name outlives them', () => {
    const g = new LoginGuard(100);
    for (let i = 0; i <= LOGIN_GUARD.tries; i++) g.take('target', t0);
    for (let i = 0; i < 5000; i++) g.take(`made_up_${i}`, t0 + 1);
    expect(g.size).toBeLessThanOrEqual(100);
    expect(g.take('target', t0 + 2)).toBeGreaterThan(0);
    // a very long name is one short key
    g.take('x'.repeat(5000), t0);
    expect(g.take(`${'x'.repeat(64)}yyy`, t0)).toBe(0);
    for (let i = 0; i < LOGIN_GUARD.tries; i++) g.take('x'.repeat(64), t0);
    expect(g.take('x'.repeat(9000), t0)).toBeGreaterThan(0);
  });
});

describe.skipIf(!MONGO)('login limit per username, the alert and change password (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sockets: Socket[] = [];
  type Account = { id: string; token: string; username: string };

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const cols = () => store.users['cols'];
  let made = 0;
  async function account(prefix = 'lg'): Promise<Account> {
    const username = `${prefix}_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  const login = (username: string, password = 'not-the-password') => api().post('/api/auth/login').send({ username, password });
  /** status, body and the wait header of one try */
  const tryOnce = async (username: string, password?: string) => {
    const res = await login(username, password);
    return { status: res.status, body: res.body as unknown, retry: res.headers['retry-after'] ?? null };
  };
  const notices = (a: Account) => cols().messages.find({ sup: new ObjectId(a.id), from: SYSTEM_ID }).toArray();
  async function phone(a: Account): Promise<Socket> {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: a.token } });
    sockets.push(s);
    await new Promise<void>((resolve) => s.once('server:info', () => resolve()));
    return s;
  }
  async function until(check: () => Promise<boolean>, ms = 3000) {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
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

  it('five wrong tries, then 429 without a look at the password: the same answers for a real and a made-up username', async () => {
    const real = await account();
    const answers: Record<string, unknown[]> = { real: [], madeUp: [] };
    for (let i = 0; i < LOGIN_GUARD.tries + 2; i++) {
      answers.real.push(await tryOnce(real.username));
      answers.madeUp.push(await tryOnce('nobody_here_at_all'));
    }
    expect(answers.real).toEqual(answers.madeUp);
    const wrong = { status: 401, body: { error: 'Wrong username or password' }, retry: null };
    const refused = { status: 429, body: { error: LOGIN_GUARD_TEXT(LOGIN_GUARD.windowMin) }, retry: String(LOGIN_GUARD.windowMin * 60) };
    expect(answers.real).toEqual([...Array<unknown>(LOGIN_GUARD.tries).fill(wrong), refused, refused]);
    expect(LOGIN_GUARD_TEXT(LOGIN_GUARD.windowMin)).toBe('Too many wrong tries for this account. Try again in 15 minutes');
    expect(LOGIN_GUARD_TEXT(1)).toBe('Too many wrong tries for this account. Try again in 1 minute');
    // the right password is refused too while it lasts, and typed in capitals it is the same username
    expect(await tryOnce(real.username, 'secret-pass-1')).toEqual(refused);
    expect(await tryOnce(` ${real.username.toUpperCase()} `, 'secret-pass-1')).toEqual(refused);
    // someone already logged in is not thrown out
    expect((await api().get('/api/me').set(bearer(real.token))).status).toBe(200);
  });

  it('a login clears the count; a blocked account with the right password is not a wrong try', async () => {
    const p = await account();
    for (let i = 0; i < LOGIN_GUARD.tries - 1; i++) expect((await login(p.username)).status).toBe(401);
    expect((await login(p.username, 'secret-pass-1')).status).toBe(200);
    for (let i = 0; i < LOGIN_GUARD.tries; i++) expect((await login(p.username)).status).toBe(401);
    expect((await login(p.username)).status).toBe(429);
    const b = await account();
    await cols().users.updateOne({ _id: new ObjectId(b.id) }, { $set: { blocked: true } });
    for (let i = 0; i < LOGIN_GUARD.tries + 2; i++) expect((await login(b.username, 'secret-pass-1')).status).toBe(403);
    // a body that is not a login is not counted either
    for (let i = 0; i < LOGIN_GUARD.tries + 2; i++) expect((await api().post('/api/auth/login').send({ username: 'lg_shape' })).status).toBe(400);
    expect((await login('lg_shape')).status).toBe(401);
  });

  it(`the alert: one notice in the account's Support thread at ${LOGIN_GUARD.alertAt} tries a day, never a second; nothing for a made-up username; no admin sees it`, async () => {
    const boss = await account('boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    const p = await account();
    const s = await phone(p);
    const live: DirectMessage[] = [];
    s.on('dm', (m: DirectMessage) => live.push(m));
    // wrong and refused tries both count
    for (let i = 1; i < LOGIN_GUARD.alertAt; i++) expect((await login(p.username)).status).toBe(i <= LOGIN_GUARD.tries ? 401 : 429);
    await pause(150);
    expect(await notices(p)).toEqual([]);
    expect((await login(p.username)).status).toBe(429);
    await until(async () => (await notices(p)).length > 0);
    for (let i = 0; i < 5; i++) await login(p.username);
    for (let i = 0; i < LOGIN_GUARD.alertAt + 5; i++) await login('lg_nobody_at_all');
    await pause(200);
    const sent = await notices(p);
    expect(sent.map((d) => [d.text, d.read, d.to.toHexString()])).toEqual([[LOGIN_ALERT_TEXT, false, p.id]]);
    expect((await cols().users.findOne({ _id: new ObjectId(p.id) }))?.loginAlertDay).toBe(istDay());
    expect(await cols().messages.countDocuments({ from: SYSTEM_ID })).toBe(1);
    // the player: unread, in the Support thread and live, all from 'support'
    const mine: DirectMessage = { id: sent[0]._id.toHexString(), from: SUPPORT_ID, to: p.id, text: LOGIN_ALERT_TEXT, at: sent[0].at.toISOString(), read: false };
    expect((await api().get('/api/friends/unread').set(bearer(p.token))).body as DmUnreadResponse).toEqual({ total: 1, byFriend: {}, bySupport: { [SUPPORT_ID]: 1 } });
    expect(((await api().get('/api/friends/support/messages').set(bearer(p.token))).body as DmHistoryResponse).messages).toEqual([mine]);
    expect(live).toEqual([mine]);
    // the admin: no chat, no unread, nothing to read
    expect(((await api().get('/api/friends/support').set(bearer(boss.token))).body as SupportChatsResponse).chats).toEqual([]);
    expect((await api().get('/api/friends/unread').set(bearer(boss.token))).body as DmUnreadResponse).toEqual({ total: 0, byFriend: {}, bySupport: {} });
    expect(((await api().get(`/api/friends/${p.id}/messages`).set(bearer(boss.token))).body as DmHistoryResponse).messages).toEqual([]);
    // the same day again (say after a restart, which forgets the counts): the mark on the account stops a second notice
    expect(await store.users.claimLoginAlert(p.username)).toBeNull();
    expect(await store.users.claimLoginAlert('lg_nobody_at_all')).toBeNull();
    // tomorrow it may go again
    expect((await store.users.claimLoginAlert(p.username, '2099-01-01'))?.toHexString()).toBe(p.id);
  });

  it('change password: needs the current one, a new one that differs; every other login ends and this device gets a new one', async () => {
    const p = await account();
    const other = (await login(p.username, 'secret-pass-1')).body as AuthResponse;
    const change = (token: string, body: unknown) => api().post('/api/me/password').set(bearer(token)).send(body as object);
    expect((await api().post('/api/me/password').send({ current: 'secret-pass-1', password: 'new-pass-22' })).status).toBe(401);
    const wrong = await change(p.token, { current: 'not-it-at-all', password: 'new-pass-22' });
    expect([wrong.status, wrong.body]).toEqual([400, { error: PASSWORD_CHANGE_TEXT.wrong }]);
    expect((await change(p.token, { password: 'new-pass-22' })).body).toEqual({ error: 'Your current password is wrong' });
    expect((await change(p.token, { current: 'secret-pass-1', password: 'short' })).body).toEqual({ error: 'Password must be 8 to 128 characters' });
    const same = await change(p.token, { current: 'secret-pass-1', password: 'secret-pass-1' });
    expect([same.status, same.body]).toEqual([400, { error: PASSWORD_CHANGE_TEXT.same }]);
    // nothing changed so far
    expect((await api().get('/api/me').set(bearer(other.token))).status).toBe(200);
    const [mine, theirs] = [await phone(p), await phone({ ...p, token: other.token })];
    const cut = [mine, theirs].map((s) => new Promise<void>((resolve) => s.once('disconnect', () => resolve())));
    const res = await change(p.token, { current: 'secret-pass-1', password: 'new-pass-22' });
    expect(res.status).toBe(200);
    const auth = res.body as AuthResponse;
    expect(auth.user.id).toBe(p.id);
    expect(auth.bonus).toBe(0);
    expect(auth.token).not.toBe(p.token);
    // every connection made with an old login is cut; this device connects again with the new one
    await Promise.all(cut);
    expect((await api().get('/api/me').set(bearer(other.token))).status).toBe(401);
    expect((await api().get('/api/me').set(bearer(p.token))).status).toBe(401);
    expect((await api().get('/api/me').set(bearer(auth.token))).status).toBe(200);
    await phone({ ...p, token: auth.token });
    expect((await login(p.username, 'secret-pass-1')).status).toBe(401);
    expect((await login(p.username, 'new-pass-22')).status).toBe(200);
    const audit = await cols().audit.find({ targetUserId: new ObjectId(p.id) }).sort({ createdAt: -1 }).limit(1).next();
    expect(audit).toMatchObject({ action: 'password', via: 'player', detail: PASSWORD_CHANGE_TEXT.audit });
    expect(audit?.byUserId?.toHexString()).toBe(p.id);
  });

  it('change password: five tries per 15 minutes per account; a reset code still on goes with the change', async () => {
    const p = await account();
    const boss = await account('boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    await api().post(`/api/admin/users/${p.id}/reset-code`).set(bearer(boss.token)).send({ on: true }).expect(200);
    for (let i = 0; i < 4; i++) expect((await api().post('/api/me/password').set(bearer(p.token)).send({ current: 'guess-number-1', password: 'new-pass-22' })).status).toBe(400);
    const ok = await api().post('/api/me/password').set(bearer(p.token)).send({ current: 'secret-pass-1', password: 'new-pass-22' });
    expect(ok.status).toBe(200);
    expect((ok.body as AuthResponse).user.resetCodeOn).toBe(false);
    expect((await cols().users.findOne({ _id: new ObjectId(p.id) }))?.resetCode).toBeUndefined();
    const sixth = await api().post('/api/me/password').set(bearer((ok.body as AuthResponse).token)).send({ current: 'new-pass-22', password: 'newer-pass-333' });
    expect([sixth.status, sixth.body]).toEqual([429, { error: PASSWORD_CHANGE_TEXT.slow }]);
    // another account is not held back by it
    const q = await account();
    expect((await api().post('/api/me/password').set(bearer(q.token)).send({ current: 'secret-pass-1', password: 'new-pass-22' })).status).toBe(200);
  });
});
