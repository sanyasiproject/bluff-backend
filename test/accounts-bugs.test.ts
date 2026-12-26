import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { GIFT_KEEP_CLAIMED, MAX_LIVE_GIFTS } from '../src/services/gifts.js';
import { PUSH_MAX_FAILS, PUSH_MAX_PHONES } from '../src/services/push.js';
import { createStore, type Store } from '../src/services/store.js';
import type { FriendsResponse, ProfileOverview } from '../src/types.js';
import { parseName } from '../src/validate.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_accbugs_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-accbugs';
const KEYS = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('display names', () => {
  it('drops zero-width, right-to-left and other format characters', () => {
    expect(parseName('Ra​vi')).toBe('Ravi');
    expect(parseName('‮nimda')).toBe('nimda');
    expect(parseName('A⁠sha﻿')).toBe('Asha');
    expect(parseName('Raj')).toBe('Raj');
    expect(parseName('राहुल')).toBe('राहुल');
    expect(parseName('Ravi 😀')).toBe('Ravi 😀');
  });
  it('needs at least one letter or number', () => {
    expect(() => parseName('​')).toThrow('Name must be 1 to 16 characters');
    expect(() => parseName('​​ ')).toThrow('Name must be 1 to 16 characters');
    expect(() => parseName('...')).toThrow('Use at least one letter or number');
    expect(() => parseName('😀😀')).toThrow('Use at least one letter or number');
    expect(parseName('007')).toBe('007');
  });
});

describe.skipIf(!MONGO)('accounts, push and social fixes (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sent: { endpoint: string; payload: string }[] = [];
  let failWith: number | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  let n = 0;

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, {
      defaultCoins: 1000,
      sessionTtlDays: 30,
      push: {
        publicKey: 'test-public-key',
        privateKey: 'test-private-key',
        subject: 'https://example.com',
        send: async (target, payload) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await wait(5);
          inFlight--;
          if (failWith) throw Object.assign(new Error('down'), { statusCode: failWith });
          sent.push({ endpoint: target.endpoint, payload });
        },
      },
    });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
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
  type Account = { token: string; user: { id: string; username: string; displayName: string } };
  const register = async (prefix: string): Promise<Account> => {
    const res = await api().post('/api/auth/register').send({ username: `${prefix}_${++n}`, password: 'secret-pass-1', displayName: `${prefix} ${n}` });
    expect(res.status).toBe(201);
    return res.body as Account;
  };
  const befriend = async (a: Account, b: Account) => {
    await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.user.username });
    expect((await api().post(`/api/friends/${a.user.id}/accept`).set(bearer(b.token))).status).toBe(204);
  };
  const phone = (i: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/phone-${n}-${i}`, keys: KEYS });

  it('answers a DELETE preflight from the app (presets can be deleted)', async () => {
    const res = await api()
      .options('/api/me/presets/abc')
      .set('Origin', 'http://localhost:5180')
      .set('Access-Control-Request-Method', 'DELETE')
      .set('Access-Control-Request-Headers', 'authorization');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5180');
    expect(res.headers['access-control-allow-methods']).toContain('DELETE');
  });

  it(`keeps the newest ${PUSH_MAX_PHONES} phones per account`, async () => {
    const a = await register('cap');
    for (let i = 0; i < PUSH_MAX_PHONES + 3; i++) {
      expect((await api().post('/api/push/subscribe').set(bearer(a.token)).send(phone(i))).status).toBe(204);
      await wait(2);
    }
    const left = await cols().push.find({ userId: new ObjectId(a.user.id) }).toArray();
    expect(left).toHaveLength(PUSH_MAX_PHONES);
    expect(left.map((p) => p.endpoint).sort()).toEqual([3, 4, 5, 6, 7].map((i) => phone(i).endpoint).sort());
  });

  it(`sends a few at a time and forgets a phone after ${PUSH_MAX_FAILS} failures in a row`, async () => {
    const a = await register('fail');
    for (let i = 0; i < PUSH_MAX_PHONES; i++) await api().post('/api/push/subscribe').set(bearer(a.token)).send(phone(i));
    maxInFlight = 0;
    const invite = { fromId: new ObjectId().toHexString(), fromName: 'Ravi', code: 'ABCD' };
    expect(await store.push.sendInvite(a.user.id, invite)).toBe(PUSH_MAX_PHONES);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1);
    failWith = 500;
    const mine = () => cols().push.countDocuments({ userId: new ObjectId(a.user.id) });
    for (let i = 1; i < PUSH_MAX_FAILS; i++) {
      expect(await store.push.sendInvite(a.user.id, invite)).toBe(0);
      expect(await mine()).toBe(PUSH_MAX_PHONES);
    }
    expect(await store.push.sendInvite(a.user.id, invite)).toBe(0);
    expect(await mine()).toBe(0);
    failWith = null;
  });

  it('a success resets the failure count', async () => {
    const a = await register('reset');
    await api().post('/api/push/subscribe').set(bearer(a.token)).send(phone(0));
    const invite = { fromId: new ObjectId().toHexString(), fromName: 'Ravi', code: 'ABCD' };
    failWith = 503;
    for (let i = 1; i < PUSH_MAX_FAILS; i++) await store.push.sendInvite(a.user.id, invite);
    failWith = null;
    expect(await store.push.sendInvite(a.user.id, invite)).toBe(1);
    failWith = 503;
    await store.push.sendInvite(a.user.id, invite);
    expect(await cols().push.countDocuments({ userId: new ObjectId(a.user.id) })).toBe(1);
    failWith = null;
  });

  it("a push invite names the room's game", async () => {
    const host = await register('inv');
    const away = await register('away');
    await befriend(host, away);
    await api().post('/api/push/subscribe').set(bearer(away.token)).send(phone(0));
    const socket: Socket = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: host.token } });
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const ask = (event: string, payload: object = {}) => socket.timeout(3000).emitWithAck(event, payload) as Promise<{ ok: boolean; error?: string; pushed?: boolean }>;
    await ask('room:create', {});
    expect(await ask('room:config', { game: 'ludo', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
    sent.length = 0;
    expect(await ask('friend:invite', { userId: away.user.id })).toEqual({ ok: true, pushed: true });
    expect(JSON.parse(sent[0].payload).title).toBe(`${host.user.displayName} invited you to play Ludo`);
    socket.disconnect();
  });

  it('limits look and shop-wear changes to 20 a minute per user', async () => {
    const a = await register('look');
    const b = await register('look');
    for (let i = 0; i < 10; i++) expect((await api().post('/api/me/avatar').set(bearer(a.token)).send({ avatar: null })).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await api().post('/api/me/back').set(bearer(a.token)).send({ back: null })).status).toBe(200);
    expect((await api().post('/api/me/table').set(bearer(a.token)).send({ table: null })).status).toBe(429);
    expect((await api().post('/api/me/shop/wear').set(bearer(a.token)).send({ kind: 'aura', id: null })).status).toBe(429);
    // other players and other routes are not slowed
    expect((await api().post('/api/me/table').set(bearer(b.token)).send({ table: null })).status).toBe(200);
    expect((await api().get('/api/me').set(bearer(a.token))).status).toBe(200);
  });

  it('marks the tutorial of any game in the catalogue', async () => {
    const a = await register('tut');
    const auth = bearer(a.token);
    expect((await api().post('/api/me/tutorial').set(auth).send({ game: 'poker' })).status).toBe(400);
    expect((await api().post('/api/me/tutorial').set(auth).send({ game: 'toString' })).status).toBe(400);
    expect((await api().post('/api/me/tutorial').set(auth).send({ game: 'ludo' })).body.user.tutorials).toEqual(['ludo']);
    expect((await api().post('/api/me/tutorial').set(auth).send({ game: 'chess' })).body.user.tutorials).toEqual(['ludo', 'chess']);
  });

  it('hides blocked accounts from friends lists and friend counts', async () => {
    const me = await register('fr');
    const good = await register('fr');
    const bad = await register('fr');
    await befriend(me, good);
    await befriend(me, bad);
    const list = async () => ((await api().get('/api/friends').set(bearer(me.token))).body as FriendsResponse).friends.map((f) => f.id).sort();
    const count = async () => ((await api().get('/api/me/overview').set(bearer(me.token))).body as ProfileOverview).friends;
    expect(await list()).toEqual([good.user.id, bad.user.id].sort());
    expect(await count()).toBe(2);
    await cols().users.updateOne({ _id: new ObjectId(bad.user.id) }, { $set: { blocked: true } });
    // written straight into the database, past the server: its copies are told (a real block goes through users.update, which does this)
    store.users.forgetUser(bad.user.id);
    expect(await list()).toEqual([good.user.id]);
    expect(await count()).toBe(1);
  });

  it(`a live gift is never paid twice, even after ${GIFT_KEEP_CLAIMED}+ newer gifts are claimed`, async () => {
    const a = await register('gift');
    const id = new ObjectId(a.user.id);
    const by = { userId: null, via: 'api_key' as const };
    const start = Date.now() + 1000;
    const at = (i: number) => new Date(start + i * 1000);
    const user = async () => (await cols().users.findOne({ _id: id }))!;
    await store.gifts.send({ coins: 7, audience: { kind: 'all' }, message: 'first' }, by, at(0));
    expect((await store.gifts.claim(await user(), at(1))).paid.map((g) => g.coins)).toEqual([7]);
    // many short gifts: each sent, claimed and stopped while the first one runs on
    for (let i = 0; i < GIFT_KEEP_CLAIMED + 5; i++) {
      await store.gifts.send({ coins: 1, audience: { kind: 'all' }, message: `short ${i}` }, by, at(2 + i * 3));
      expect((await store.gifts.claim(await user(), at(3 + i * 3))).paid).toHaveLength(1);
      const live = (await store.gifts.list(at(4 + i * 3))).gifts.find((g) => g.message === `short ${i}`)!;
      await store.gifts.stop(live.id, by, at(4 + i * 3));
    }
    const coins = (await user()).coins;
    expect((await store.gifts.claim(await user(), at(200))).paid).toEqual([]);
    expect((await user()).coins).toBe(coins);
    // only gifts still running stay on the account's list
    expect((await user()).giftsClaimed!.length).toBeLessThanOrEqual(MAX_LIVE_GIFTS);
  });
});
