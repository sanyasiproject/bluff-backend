import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { istTimeText } from '../src/services/users.js';
import { RESET_CODE, RESET_TEXT, type AdminResetCodeResponse, type AdminUserDetail, type AuthResponse, type PublicUser } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_reset_code_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-reset-code';

describe('reset code: India time for history lines', () => {
  it('reads as "8 Dec, 9:30 pm"', () => {
    expect(istTimeText(new Date('2026-12-08T16:00:00Z'))).toBe('8 Dec, 9:30 pm');
    expect(istTimeText(new Date('2026-12-08T18:45:00Z'))).toBe('9 Dec, 12:15 am');
    expect(istTimeText(new Date('2026-01-01T06:30:00Z'))).toBe('1 Jan, 12:00 pm');
  });
});

describe.skipIf(!MONGO)('forgot password with an admin code', () => {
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
    admin = await account('reset_boss');
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'reset_boss' }).expect(200);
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
  async function account(username = `reset_${++made}`) {
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  const makeCode = (id: string, on = true) => api().post(`/api/admin/users/${id}/reset-code`).set(bearer(admin.token)).send({ on });
  const reset = (username: string, code: string, password = 'new-pass-22') => api().post('/api/auth/reset').send({ username, code, password });
  const otherCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  it('is off by default; only admins make codes; the code is shown once and only its hash is kept', async () => {
    const p = await account();
    const detail = (await api().get(`/api/admin/users/${p.id}`).set(bearer(admin.token)).expect(200)).body as AdminUserDetail;
    expect(detail.user.resetCodeUntil).toBeNull();
    expect((await api().post(`/api/admin/users/${p.id}/reset-code`).set(bearer(p.token)).send({ on: true })).status).toBe(403);
    expect((await api().post(`/api/admin/users/${p.id}/reset-code`).set(bearer(admin.token)).send({ on: 'yes' })).status).toBe(400);
    const before = Date.now();
    const body = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    expect(body.code).toMatch(/^\d{6}$/);
    const until = new Date(body.until!).getTime();
    expect(until - before).toBeGreaterThanOrEqual(RESET_CODE.hours * 3_600_000 - 1000);
    expect(until - before).toBeLessThanOrEqual(RESET_CODE.hours * 3_600_000 + 5000);
    const doc = await cols().users.findOne({ _id: new ObjectId(p.id) });
    expect(doc?.resetCode?.tries).toBe(0);
    expect(JSON.stringify(doc)).not.toContain(`"${body.code}"`);
    expect(doc?.resetCode?.hash).not.toContain(body.code!);
    const after = (await api().get(`/api/admin/users/${p.id}`).set(bearer(admin.token)).expect(200)).body as AdminUserDetail;
    expect(after.user.resetCodeUntil).toBe(body.until);
    expect(after.history[0]).toMatchObject({ action: 'password', detail: RESET_TEXT.made(istTimeText(new Date(body.until!))) });
    // turning it off deletes it
    expect((await makeCode(p.id, false).expect(200)).body).toEqual({ code: null, until: null });
    expect((await cols().users.findOne({ _id: new ObjectId(p.id) }))?.resetCode).toBeUndefined();
    expect((await reset(p.username, body.code!)).body.error).toBe(RESET_TEXT.wrong);
  });

  it('is refused for admin accounts and unknown ones', async () => {
    expect((await makeCode(admin.id)).body.error).toBe(RESET_TEXT.adminOnly);
    expect((await makeCode(new ObjectId().toHexString())).status).toBe(404);
  });

  it('the right code sets the new password, logs out every device and logs in here', async () => {
    const p = await account();
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: p.token } });
    sockets.push(s);
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    const { code } = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    const kicked = new Promise<void>((resolve) => s.once('disconnect', () => resolve()));
    const res = await reset(` ${p.username.toUpperCase()} `, code!);
    expect(res.status).toBe(200);
    const auth = res.body as AuthResponse;
    expect(auth.user.id).toBe(p.id);
    expect(auth.token).toBeTruthy();
    await kicked;
    // the old login is gone, the new one works
    expect((await api().get('/api/me').set(bearer(p.token))).status).toBe(401);
    expect((await api().get('/api/me').set(bearer(auth.token))).status).toBe(200);
    expect((await api().post('/api/auth/login').send({ username: p.username, password: 'secret-pass-1' })).status).toBe(401);
    expect((await api().post('/api/auth/login').send({ username: p.username, password: 'new-pass-22' })).status).toBe(200);
    // used once only
    expect((await reset(p.username, code!, 'another-pass-3')).body.error).toBe(RESET_TEXT.wrong);
    const history = (await api().get(`/api/admin/users/${p.id}/history`).set(bearer(admin.token)).expect(200)).body.history as { detail?: string }[];
    expect(history[0].detail).toBe(RESET_TEXT.audit);
  });

  it('wrong codes count per network; past the fifth that network is refused, the right code too, and the code stays', async () => {
    const p = await account();
    const { code } = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    for (let i = 1; i <= RESET_CODE.tries; i++) {
      expect((await reset(p.username, otherCode(code!))).body.error).toBe(RESET_TEXT.wrong);
      expect((await cols().users.findOne({ _id: new ObjectId(p.id) }))?.resetCode?.tries).toBe(i);
    }
    // refused from here on, without another count; the code itself is still on
    expect((await reset(p.username, otherCode(code!))).body.error).toBe(RESET_TEXT.wrong);
    expect((await reset(p.username, code!)).body.error).toBe(RESET_TEXT.wrong);
    expect((await cols().users.findOne({ _id: new ObjectId(p.id) }))?.resetCode?.tries).toBe(RESET_CODE.tries);
    expect((await api().post('/api/auth/login').send({ username: p.username, password: 'secret-pass-1' })).status).toBe(200);
  });

  it('guesses sent at once are each counted before the check; one network never gets past its limit', async () => {
    const p = await account();
    const { code } = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    const wrong = Array.from({ length: RESET_CODE.tries + 3 }, (_, i) => String((Number(code) + 1 + i) % 1_000_000).padStart(6, '0'));
    const out = await Promise.allSettled(wrong.map((c) => store.users.resetPassword(p.username, c, 'new-pass-22', new Date(), 'net-a')));
    expect(out.every((r) => r.status === 'rejected')).toBe(true);
    expect((await cols().users.findOne({ _id: new ObjectId(p.id) }))?.resetCode?.tries).toBe(RESET_CODE.tries);
    // that network is done with this code, even with the right one
    await expect(store.users.resetPassword(p.username, code!, 'new-pass-22', new Date(), 'net-a')).rejects.toThrow(RESET_TEXT.wrong);
  });

  it('an expired code fails', async () => {
    const p = await account();
    const { code } = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    await cols().users.updateOne({ _id: new ObjectId(p.id) }, { $set: { 'resetCode.until': new Date(Date.now() - 1000) } });
    expect((await reset(p.username, code!)).body.error).toBe(RESET_TEXT.wrong);
    const detail = (await api().get(`/api/admin/users/${p.id}`).set(bearer(admin.token)).expect(200)).body as AdminUserDetail;
    expect(detail.user.resetCodeUntil).toBeNull();
  });

  it('never tells whether a username exists or has a code', async () => {
    const p = await account();
    const unknown = await reset('nobody_here_at_all', '123456');
    const noCode = await reset(p.username, '123456');
    const badShape = await reset(p.username, '12ab');
    for (const r of [unknown, noCode, badShape]) {
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: RESET_TEXT.wrong });
    }
    // a blocked account with a code reads the same
    const { code } = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    await api().post(`/api/admin/users/${p.id}`).set(bearer(admin.token)).send({ blocked: true }).expect(200);
    expect((await reset(p.username, code!)).body).toEqual({ error: RESET_TEXT.wrong });
    // the new password's own rules still show
    expect((await reset(p.username, code!, 'x')).status).toBe(400);
    expect((await api().post('/api/auth/reset').send({ username: 5, code: '123456', password: 'new-pass-22' })).body.error).toBe(RESET_TEXT.wrong);
  });

  it('the player\'s app is told when the admin turns a code on or off (Profile shows Change password only then)', async () => {
    const p = await account();
    const on = async () => (await api().get('/api/me').set(bearer(p.token)).expect(200)).body.user.resetCodeOn as boolean;
    expect(await on()).toBe(false);
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: p.token } });
    sockets.push(s);
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    let told = new Promise<void>((resolve) => s.once('friends:changed', () => resolve()));
    const { code } = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    await told;
    expect(await on()).toBe(true);
    told = new Promise<void>((resolve) => s.once('friends:changed', () => resolve()));
    await makeCode(p.id, false).expect(200);
    await told;
    expect(await on()).toBe(false);
    // used from Profile: the same door as Forgot password, and the card goes away
    const again = (await makeCode(p.id).expect(200)).body as AdminResetCodeResponse;
    expect(again.code).not.toBe(null);
    const res = await reset(p.username, again.code!);
    expect(res.status).toBe(200);
    expect((res.body as AuthResponse).user.resetCodeOn).toBe(false);
    expect(code).toMatch(/^\d{6}$/);
  });
});
