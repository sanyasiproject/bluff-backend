import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { istTimeText } from '../src/services/users.js';
import { SWITCH_TEXT } from '../src/switches.js';
import {
  PASSWORD_FORGOT_TEXT,
  PASSWORD_REQUEST_EVERY_H,
  PASSWORD_REQUEST_TEXT,
  SUPPORT_OPEN_DAYS,
  type DirectMessage,
  type DmHistoryResponse,
  type DmUnreadResponse,
  type PublicUser,
  type SupportChat,
  type SupportChatsResponse,
} from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_password_request_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-password-request';
const DAY = 86_400_000;

describe.skipIf(!MONGO)('asking the admins for a password change, and support chats (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sockets: Socket[] = [];
  type Account = { id: string; token: string; username: string };
  let boss: Account;
  let helper: Account;
  let away: Account;

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const users = () => store.users['cols'].users;
  const messages = () => store.users['cols'].messages;
  let made = 0;
  async function account(prefix = 'pr'): Promise<Account> {
    const username = `${prefix}_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  async function admin(): Promise<Account> {
    const a = await account('boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: a.username }).expect(200);
    return a;
  }
  /** everything one account received from another */
  const got = (to: Account, from: Account) => messages().find({ to: new ObjectId(to.id), from: new ObjectId(from.id) }).toArray();
  const ask = (a: Account) => api().post('/api/me/password-request').set(bearer(a.token)).send();
  const askOut = (username: unknown, app = server.app) => request(app).post('/api/auth/password-request').send({ username });
  const send = (from: Account, to: Account, text = 'hi') => api().post(`/api/friends/${to.id}/messages`).set(bearer(from.token)).send({ text });
  const history = (me: Account, other: Account) => api().get(`/api/friends/${other.id}/messages`).set(bearer(me.token));
  const unread = async (me: Account) => (await api().get('/api/friends/unread').set(bearer(me.token)).expect(200)).body as DmUnreadResponse;
  const support = async (me: Account) => ((await api().get('/api/friends/support').set(bearer(me.token)).expect(200)).body as SupportChatsResponse).chats;
  const chatWith = async (me: Account, other: Account): Promise<SupportChat | undefined> => (await support(me)).find((c) => c.id === other.id);
  async function befriend(a: Account, b: Account) {
    expect((await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username })).body.result).toBe('sent');
    expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
  }
  /** moves an account's last ask (and anything an admin wrote to them) back in time */
  const ageAsk = (a: Account, days: number) => users().updateOne({ _id: new ObjectId(a.id) }, { $set: { passwordRequestAt: new Date(Date.now() - days * DAY) } });
  const ageMessages = (from: Account, to: Account, days: number) =>
    messages().updateMany({ from: new ObjectId(from.id), to: new ObjectId(to.id) }, { $set: { at: new Date(Date.now() - days * DAY) } });
  async function until(check: () => Promise<boolean>, ms = 3000) {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000, passwordAsks: 10_000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    boss = await admin();
    helper = await admin();
    // a blocked admin gets nothing
    away = await admin();
    await users().updateOne({ _id: new ObjectId(away.id) }, { $set: { blocked: true } });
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

  it('logged in: every admin gets one message from the player, live too; the next ask waits PASSWORD_REQUEST_EVERY_H hours', async () => {
    const p = await account();
    const phone = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: boss.token } });
    sockets.push(phone);
    await new Promise<void>((resolve) => phone.once('server:info', () => resolve()));
    const live = new Promise<DirectMessage>((resolve) => phone.on('dm', (m: DirectMessage) => m.from === p.id && resolve(m)));
    const before = Date.now();
    const res = await ask(p).expect(200);
    expect(res.body.ok).toBe(true);
    const nextAt = new Date(res.body.nextAt as string).getTime();
    expect(nextAt).toBeGreaterThanOrEqual(before + PASSWORD_REQUEST_EVERY_H * 3_600_000);
    expect(nextAt).toBeLessThan(Date.now() + PASSWORD_REQUEST_EVERY_H * 3_600_000 + 1000);
    for (const a of [boss, helper]) {
      const docs = await got(a, p);
      expect(docs.map((d) => [d.text, d.read])).toEqual([[PASSWORD_REQUEST_TEXT, false]]);
    }
    expect(await got(away, p)).toEqual([]);
    expect((await live).text).toBe(PASSWORD_REQUEST_TEXT);
    // the profile knows when
    const me = (await api().get('/api/me').set(bearer(p.token)).expect(200)).body.user as PublicUser;
    const at = new Date(me.passwordRequestAt!).getTime();
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    // too soon
    const again = await ask(p).expect(429);
    expect(again.body.error).toBe(`You asked already. Try again after ${istTimeText(new Date(at + PASSWORD_REQUEST_EVERY_H * 3_600_000))}`);
    expect(await got(boss, p)).toHaveLength(1);
    // a day later it works again
    await ageAsk(p, 1.01);
    await ask(p).expect(200);
    expect(await got(boss, p)).toHaveLength(2);
    // no account, no ask
    await api().post('/api/me/password-request').send().expect(401);
  });

  it('an admin asking never messages themselves', async () => {
    const a = await admin();
    await ask(a).expect(200);
    expect(await got(a, a)).toEqual([]);
    expect((await got(boss, a)).map((d) => d.text)).toEqual([PASSWORD_REQUEST_TEXT]);
  });

  it('logged out: the same answer for any username; only a real, usable account sends, once a day', async () => {
    const p = await account();
    const blocked = await account();
    await users().updateOne({ _id: new ObjectId(blocked.id) }, { $set: { blocked: true } });
    const gone = await account();
    await api().post(`/api/admin/users/${gone.id}/delete`).set(bearer(boss.token)).send({ confirm: gone.username }).expect(200);
    const answers = [];
    for (const name of [p.username, ` ${p.username.toUpperCase()} `, 'nobody_here_at_all', blocked.username, gone.username, `deleted_${gone.id.slice(-6)}`]) {
      const res = await askOut(name);
      answers.push({ status: res.status, body: res.body, type: res.headers['content-type'] });
    }
    // nothing tells a real account from a made-up one
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toMatchObject({ status: 200, body: { ok: true } });
    // the messages go out just after the answer
    await until(async () => (await got(boss, p)).length > 0);
    expect((await got(boss, p)).map((d) => d.text)).toEqual([PASSWORD_FORGOT_TEXT]);
    expect((await got(helper, p)).map((d) => d.text)).toEqual([PASSWORD_FORGOT_TEXT]);
    // the second (upper-case) ask was within the day: still one each
    await new Promise((r) => setTimeout(r, 100));
    expect(await got(boss, p)).toHaveLength(1);
    expect(await got(boss, blocked)).toEqual([]);
    expect(await got(boss, gone)).toEqual([]);
    // the same day limit as logged in
    expect((await ask(p)).status).toBe(429);
    // a username is needed
    for (const bad of [undefined, '', '   ', 7, 'x'.repeat(65)]) expect((await askOut(bad)).status, String(bad)).toBe(400);
  });

  it('logged out asks are limited per network', async () => {
    const tight = createBluffServer({ store, authAttempts: 10_000, passwordAsks: 2 });
    try {
      expect((await askOut('nobody_1', tight.app)).status).toBe(200);
      expect((await askOut('nobody_2', tight.app)).status).toBe(200);
      const third = await askOut('nobody_3', tight.app);
      expect(third.status).toBe(429);
      expect(third.body.error).toBe('Too many attempts, try again in a few minutes');
    } finally {
      tight.close();
    }
  });

  it('support chats: an admin writes to anyone any time; the player only while the chat is open', async () => {
    const q = await account();
    // not open yet: no ask and no admin message
    expect((await send(q, boss)).status).toBe(403);
    expect((await send(q, boss)).body.error).toBe('You can only message friends');
    // an admin starts one
    expect((await send(boss, q, 'Hi, this is the admin')).status).toBe(201);
    expect((await send(q, boss, 'Thanks!')).status).toBe(201);
    // SUPPORT_OPEN_DAYS later it's closed for the player, never for the admin
    await ageMessages(boss, q, SUPPORT_OPEN_DAYS + 0.1);
    const closed = await send(q, boss);
    expect(closed.status).toBe(403);
    expect(closed.body.error).toBe('This help chat has closed. Ask for help again from Settings');
    expect((await chatWith(q, boss))?.open).toBe(false);
    expect((await chatWith(boss, q))?.open).toBe(false);
    expect((await send(boss, q, 'Still there?')).status).toBe(201);
    expect((await send(q, boss, 'Yes')).status).toBe(201);
    // the player's ask opens a chat with every admin for SUPPORT_OPEN_DAYS
    const r = await account();
    await ask(r).expect(200);
    expect((await send(r, helper, 'It is me')).status).toBe(201);
    await ageAsk(r, SUPPORT_OPEN_DAYS + 0.1);
    expect((await send(r, helper)).status).toBe(403);
    // two players who aren't friends still can't
    expect((await send(q, r)).status).toBe(403);
    expect((await send(q, r)).body.error).toBe('You can only message friends');
  });

  it('reading: the player once there is a message, the admin any time; marking read and deleting work', async () => {
    const q = await account();
    const stranger = await account();
    // the same answer for an admin as for anyone else until they've written
    const toAdmin = await history(stranger, helper);
    const toPlayer = await history(stranger, q);
    expect([toAdmin.status, toAdmin.body]).toEqual([toPlayer.status, toPlayer.body]);
    expect(toAdmin.status).toBe(403);
    expect((await history(boss, stranger)).status).toBe(200);
    const sent = (await send(boss, q, 'Your code is ready')).body.message as DirectMessage;
    const h = (await history(q, boss).expect(200)).body as DmHistoryResponse;
    expect(h.messages.map((m) => m.text)).toEqual(['Your code is ready']);
    expect((await unread(q)).bySupport).toEqual({ [boss.id]: 1 });
    expect((await api().post(`/api/friends/${boss.id}/messages/read`).set(bearer(q.token))).status).toBe(204);
    expect((await unread(q)).bySupport).toEqual({});
    // only the sender deletes
    expect((await api().post(`/api/friends/${boss.id}/messages/${sent.id}/delete`).set(bearer(q.token))).status).toBe(403);
    expect((await api().post(`/api/friends/${q.id}/messages/${sent.id}/delete`).set(bearer(boss.token))).status).toBe(204);
  });

  it("unread: support chats in bySupport and the total; friends' chats stay in byFriend", async () => {
    const a = await admin();
    const p = await account();
    const f = await account();
    await befriend(a, f);
    await ask(p).expect(200);
    expect((await send(f, a, 'friend 1')).status).toBe(201);
    expect((await send(f, a, 'friend 2')).status).toBe(201);
    const u = await unread(a);
    expect(u.byFriend).toEqual({ [f.id]: 2 });
    expect(u.bySupport).toEqual({ [p.id]: 1 });
    expect(u.total).toBe(3);
    // the player sees the admins' replies the same way
    expect((await send(a, p, 'On it')).status).toBe(201);
    expect((await unread(p))).toEqual({ total: 1, byFriend: {}, bySupport: { [a.id]: 1 } });
    // two players who aren't friends: an old message from one never counts
    const x = await account();
    await messages().insertOne({ _id: new ObjectId(), pair: [x.id, p.id].sort().join('_'), from: new ObjectId(x.id), to: new ObjectId(p.id), text: 'old', at: new Date(), read: false });
    expect((await unread(p)).total).toBe(1);
  });

  it('the list: newest first, with the request and whether the player can write; friends and deleted accounts left out', async () => {
    const a = await admin();
    const p1 = await account();
    const p2 = await account();
    const f = await account();
    await befriend(a, f);
    await ask(p1).expect(200);
    await new Promise((r) => setTimeout(r, 10));
    expect((await send(a, p2, 'Hello from the admin')).status).toBe(201);
    expect((await send(f, a, 'just a friend')).status).toBe(201);
    const list = await support(a);
    const mine = list.filter((c) => [p1.id, p2.id, f.id].includes(c.id));
    expect(mine.map((c) => c.id)).toEqual([p2.id, p1.id]);
    const [c2, c1] = mine;
    expect(c1).toMatchObject({ id: p1.id, username: p1.username, admin: false, unread: 1, open: true, last: { from: p1.id, text: PASSWORD_REQUEST_TEXT } });
    expect(c1.passwordRequestAt).not.toBeNull();
    expect(c2).toMatchObject({ id: p2.id, admin: false, unread: 0, open: true, passwordRequestAt: null, last: { from: a.id, text: 'Hello from the admin' } });
    // the player's side: every admin, each marked as one
    const theirs = await support(p1);
    expect(theirs.map((c) => c.id).sort()).toEqual(expect.arrayContaining([a.id, boss.id, helper.id]));
    expect(theirs.every((c) => c.admin && c.open && c.passwordRequestAt === c1.passwordRequestAt && c.unread === 0)).toBe(true);
    expect(theirs.some((c) => c.id === away.id)).toBe(false);
    // an old request no longer shows as one
    await ageAsk(p1, SUPPORT_OPEN_DAYS + 1);
    expect(await chatWith(a, p1)).toMatchObject({ passwordRequestAt: null, open: false });
    // a deleted account's chats are gone
    await api().post(`/api/admin/users/${p2.id}/delete`).set(bearer(boss.token)).send({ confirm: p2.username }).expect(200);
    expect(await chatWith(a, p2)).toBeUndefined();
    // becoming friends makes it a friends' chat
    await befriend(a, p1);
    expect(await chatWith(a, p1)).toBeUndefined();
    expect((await unread(a)).byFriend[p1.id]).toBe(1);
  });

  it("friends' chats work as before, and private messages switched off stop support chats too", async () => {
    const f1 = await account();
    const f2 = await account();
    await befriend(f1, f2);
    expect((await send(f1, f2, 'yo')).status).toBe(201);
    expect(await support(f1)).toEqual([]);
    const p = await account();
    await api().put('/api/admin/settings').set(bearer(boss.token)).send({ chat: { dm: false } }).expect(200);
    try {
      const off = await send(boss, p);
      expect(off.status).toBe(403);
      expect(off.body.error).toBe(SWITCH_TEXT.dm);
      // reading still works
      expect((await history(boss, p)).status).toBe(200);
    } finally {
      await api().put('/api/admin/settings').set(bearer(boss.token)).send({ chat: { dm: true } }).expect(200);
    }
    expect((await send(boss, p)).status).toBe(201);
  });

  it('nobody can message a blocked account, admins included', async () => {
    const p = await account();
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { blocked: true } });
    expect((await send(boss, p)).status).toBe(404);
  });
});
