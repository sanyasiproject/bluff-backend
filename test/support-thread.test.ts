import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import type { MessageDoc } from '../src/db/documents.js';
import { createBluffServer } from '../src/server.js';
import { SYSTEM_ID } from '../src/services/messages.js';
import { createStore, type Store } from '../src/services/store.js';
import {
  CONTACT_LIMIT_TEXT,
  CONTACT_PER_DAY,
  CONTACT_START,
  CONTACT_TEXT,
  DM_MAX_LENGTH,
  DM_PAGE_SIZE,
  PASSWORD_REQUEST_TEXT,
  SUPPORT_ID,
  SUPPORT_NAME,
  type ContactResponse,
  type DirectMessage,
  type DmHistoryResponse,
  type DmUnreadResponse,
  type PublicUser,
  type SupportChat,
  type SupportChatsResponse,
} from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_support_thread_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-support-thread';
const DAY = 86_400_000;

describe.skipIf(!MONGO)('the one Support thread: a player writes to the admins and never learns who they are (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sockets: Socket[] = [];
  type Account = { id: string; token: string; username: string };
  let boss: Account;
  let helper: Account;

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const users = () => store.users['cols'].users;
  const messages = () => store.users['cols'].messages;
  let made = 0;
  async function account(prefix = 'st'): Promise<Account> {
    const username = `${prefix}_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  /** an admin with a name no other text here could hold by chance */
  async function admin(): Promise<Account> {
    const a = await account('zadmin');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: a.username }).expect(200);
    return a;
  }
  const contact = (a: Account, kind: unknown, text?: unknown) => api().post('/api/me/contact').set(bearer(a.token)).send({ kind, text });
  const oldAsk = (a: Account) => api().post('/api/me/password-request').set(bearer(a.token)).send();
  const send = (from: Account, to: Account | string, text = 'hi') =>
    api().post(`/api/friends/${typeof to === 'string' ? to : to.id}/messages`).set(bearer(from.token)).send({ text });
  const history = (me: Account, other: Account | string, before?: string) =>
    api().get(`/api/friends/${typeof other === 'string' ? other : other.id}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`).set(bearer(me.token));
  const thread = async (me: Account, before?: string) => (await history(me, SUPPORT_ID, before).expect(200)).body as DmHistoryResponse;
  const read = (me: Account, other: Account | string) => api().post(`/api/friends/${typeof other === 'string' ? other : other.id}/messages/read`).set(bearer(me.token));
  const del = (me: Account, other: Account | string, id: string) =>
    api().post(`/api/friends/${typeof other === 'string' ? other : other.id}/messages/${id}/delete`).set(bearer(me.token));
  const unread = async (me: Account) => (await api().get('/api/friends/unread').set(bearer(me.token)).expect(200)).body as DmUnreadResponse;
  const chats = async (me: Account) => ((await api().get('/api/friends/support').set(bearer(me.token)).expect(200)).body as SupportChatsResponse).chats;
  /** what one account received from another, oldest first */
  const got = (to: Account, from: Account) => messages().find({ to: new ObjectId(to.id), from: new ObjectId(from.id) }).sort({ at: 1, _id: 1 }).toArray();
  async function befriend(a: Account, b: Account) {
    expect((await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username })).body.result).toBe('sent');
    expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
  }
  /** sets how many of today's messages to the admins an account has left */
  const leftToday = (a: Account, left: number) => users().updateOne({ _id: new ObjectId(a.id) }, { $set: { contactDay: istDay(), contactCount: CONTACT_PER_DAY - left } });
  /** an open app of this account, and every dm event it hears */
  async function phone(a: Account): Promise<{ heard: [string, unknown][] }> {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: a.token } });
    sockets.push(s);
    const heard: [string, unknown][] = [];
    s.onAny((event: string, body: unknown) => {
      if (event.startsWith('dm')) heard.push([event, body]);
    });
    await new Promise<void>((resolve) => s.once('server:info', () => resolve()));
    return { heard };
  }
  async function until(check: () => boolean | Promise<boolean>, ms = 3000) {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));
  /** no admin's id, username or name anywhere in what a player was given */
  function expectNoAdmin(given: unknown, admins: Account[] = [boss, helper]) {
    const json = JSON.stringify(given);
    for (const a of admins) {
      expect(json).not.toContain(a.id);
      expect(json).not.toContain(a.username);
    }
  }

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000, passwordAsks: 10_000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    boss = await admin();
    helper = await admin();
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

  it('CONTACT_PER_DAY messages to the admins per account an IST day, whatever they are about; the old ask and the reply box count with them', async () => {
    const p = await account();
    const before = Date.now();
    const first = await contact(p, 'report', 'Someone is cheating in my room');
    expect(first.status).toBe(200);
    const body = first.body as ContactResponse;
    expect(body.ok).toBe(true);
    // some are left today: the next one may go now
    expect(new Date(body.nextAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(new Date(body.nextAt).getTime()).toBeLessThanOrEqual(Date.now());
    expect(body.left).toBe(CONTACT_PER_DAY - 1);
    expect(body.message).toMatchObject({ from: p.id, to: SUPPORT_ID, text: `${CONTACT_START.report}Someone is cheating in my room`, read: false });
    // every admin got it once, with a clear start
    for (const a of [boss, helper]) expect((await got(a, p)).map((d) => d.text)).toEqual(['🚩 Report: Someone is cheating in my room']);
    // the day's messages used up: refused for every kind and through every door
    await leftToday(p, 0);
    const wait = { error: CONTACT_LIMIT_TEXT };
    for (const res of [await contact(p, 'other', 'One more thing'), await contact(p, 'password'), await oldAsk(p), await send(p, SUPPORT_ID, 'And another')]) {
      expect([res.status, res.body]).toEqual([429, wait]);
    }
    expect(await got(boss, p)).toHaveLength(1);
    // with one left the old ask works, and it counts for the new route too
    await leftToday(p, 1);
    expect((await oldAsk(p)).body).toMatchObject({ ok: true });
    expect((await contact(p, 'other', 'One more thing')).status).toBe(429);
    // and the reply box of the Support thread
    await leftToday(p, 1);
    const reply = await send(p, SUPPORT_ID, 'From the reply box');
    expect(reply.status).toBe(201);
    expect(reply.body.message).toMatchObject({ from: p.id, to: SUPPORT_ID, text: '💬 Message: From the reply box' });
    expect((await contact(p, 'password')).status).toBe(429);
    expect((await got(helper, p)).map((d) => d.text)).toEqual(['🚩 Report: Someone is cheating in my room', PASSWORD_REQUEST_TEXT, '💬 Message: From the reply box']);
    // no account, no message
    expect((await api().post('/api/me/contact').send({ kind: 'other', text: 'hello' })).status).toBe(401);
  });

  it('checks the kind and the text; a password ask needs no text; blocked words go out as ***', async () => {
    const q = await account();
    for (const kind of [undefined, '', 'admin', 7, ['report']]) {
      const res = await contact(q, kind, 'A fine text');
      expect([res.status, res.body], String(kind)).toEqual([400, { error: CONTACT_TEXT.kind }]);
    }
    const p = await account();
    expect((await contact(p, 'report')).body).toEqual({ error: 'Type a message first' });
    expect((await contact(p, 'other', '  ')).body).toEqual({ error: 'Type a message first' });
    expect((await contact(p, 'other', 'ab')).body).toEqual({ error: CONTACT_TEXT.short });
    expect((await contact(p, 'password', 'ab')).body).toEqual({ error: CONTACT_TEXT.short });
    expect((await contact(p, 'report', 'x'.repeat(DM_MAX_LENGTH + 1))).status).toBe(400);
    expect((await send(p, SUPPORT_ID, 'ab')).body).toEqual({ error: CONTACT_TEXT.short });
    // none of those used up the day's message
    expect((await users().findOne({ _id: new ObjectId(p.id) }))?.passwordRequestAt).toBeUndefined();
    expect(((await contact(p, 'password').expect(200)).body as ContactResponse).message?.text).toBe(PASSWORD_REQUEST_TEXT);
    const r = await account();
    expect(((await contact(r, 'password', '  I lost my phone  ').expect(200)).body as ContactResponse).message?.text).toBe('🔑 Password help: I lost my phone');
    const longest = await account();
    expect((await contact(longest, 'other', 'x'.repeat(DM_MAX_LENGTH))).status).toBe(200);
    // an admin's list shows the 🔑 tag only for a password ask
    const tags = new Map((await chats(boss)).map((c) => [c.id, c.passwordRequestAt]));
    expect(tags.get(p.id)).not.toBeNull();
    expect(tags.get(r.id)).not.toBeNull();
    expect(tags.get(longest.id)).toBeNull();
    await api().put('/api/admin/settings').set(bearer(boss.token)).send({ blockedWords: ['gaali'] }).expect(200);
    try {
      const w = await account();
      const res = await contact(w, 'report', 'He called me a gaali twice');
      expect((res.body as ContactResponse).message?.text).toBe('🚩 Report: He called me a *** twice');
      expect((await got(boss, w)).map((d) => d.text)).toEqual(['🚩 Report: He called me a *** twice']);
    } finally {
      await api().put('/api/admin/settings').set(bearer(boss.token)).send({ blockedWords: [] }).expect(200);
    }
  });

  it("the player's side is one chat and one merged thread: own messages once, every admin's as 'support', no admin in any answer", async () => {
    const p = await account();
    expect(await chats(p)).toEqual([]);
    expect(await thread(p)).toEqual({ messages: [], more: false });
    const mine = ((await contact(p, 'other', 'Hello admins').expect(200)).body as ContactResponse).message!;
    await pause(5);
    const fromBoss = (await send(boss, p, 'Boss here').expect(201)).body.message as DirectMessage;
    await pause(5);
    const fromHelper = (await send(helper, p, 'Helper here').expect(201)).body.message as DirectMessage;
    // an admin's own answer keeps the real ids
    expect(fromBoss).toMatchObject({ from: boss.id, to: p.id });
    const t = await thread(p);
    expect(t).toEqual({
      more: false,
      messages: [
        { id: mine.id, from: p.id, to: SUPPORT_ID, text: '💬 Message: Hello admins', at: mine.at, read: false },
        { id: fromBoss.id, from: SUPPORT_ID, to: p.id, text: 'Boss here', at: fromBoss.at, read: false },
        { id: fromHelper.id, from: SUPPORT_ID, to: p.id, text: 'Helper here', at: fromHelper.at, read: false },
      ],
    });
    // storage: one copy per admin, none under the id the player sees
    expect(await messages().countDocuments({ fan: new ObjectId(mine.id) })).toBe(2);
    expect(await messages().countDocuments({ _id: new ObjectId(mine.id) })).toBe(0);
    const list = await chats(p);
    const chat: SupportChat = {
      id: SUPPORT_ID,
      username: SUPPORT_ID,
      displayName: SUPPORT_NAME,
      avatar: null,
      admin: true,
      last: { ...fromHelper, from: SUPPORT_ID },
      unread: 2,
      // not a password ask; some of the day's messages are left
      passwordRequestAt: null,
      open: true,
    };
    expect(list).toEqual([chat]);
    const u = await unread(p);
    expect(u).toEqual({ total: 2, byFriend: {}, bySupport: { [SUPPORT_ID]: 2 } });
    const me = (await api().get('/api/me').set(bearer(p.token)).expect(200)).body as unknown;
    expectNoAdmin([mine, t, list, u, me]);
    // one admin read it: read for the player
    expect((await read(helper, p)).status).toBe(204);
    expect((await thread(p)).messages[0].read).toBe(true);
    // the admins' side is as before: a chat per player under real ids
    const bossSide = (await history(boss, p).expect(200)).body as DmHistoryResponse;
    expect(bossSide.messages.map((m) => [m.from, m.to, m.text])).toEqual([
      [p.id, boss.id, '💬 Message: Hello admins'],
      [boss.id, p.id, 'Boss here'],
    ]);
    expect((await chats(boss)).find((c) => c.id === p.id)).toMatchObject({ username: p.username, admin: false, unread: 1, last: { from: boss.id, text: 'Boss here' } });
    expect((await unread(boss)).bySupport?.[p.id]).toBe(1);
    // the player reads the thread: both admins' messages
    expect((await read(p, SUPPORT_ID)).status).toBe(204);
    expect(await unread(p)).toEqual({ total: 0, byFriend: {}, bySupport: {} });
    expect(((await history(helper, p)).body as DmHistoryResponse).messages.map((m) => m.read)).toEqual([true, true]);
    // deleting: an admin's message isn't the player's; their own goes from every admin
    expect((await del(p, SUPPORT_ID, fromBoss.id)).body).toEqual({ error: 'You can only delete your own messages' });
    expect((await del(p, SUPPORT_ID, mine.id)).status).toBe(204);
    expect(await messages().countDocuments({ fan: new ObjectId(mine.id) })).toBe(0);
    expect((await del(p, SUPPORT_ID, mine.id)).body).toEqual({ error: 'That message was already deleted' });
    expect((await thread(p)).messages.map((m) => m.text)).toEqual(['Boss here', 'Helper here']);
    expect((await del(boss, p, fromBoss.id)).status).toBe(204);
    expect((await thread(p)).messages.map((m) => m.text)).toEqual(['Helper here']);
  });

  it("live: the player's apps hear 'support' in place of an admin's id, and their own message once; the admins' apps hear the real ids", async () => {
    const p = await account();
    const [mine, bossApp, helperApp] = [await phone(p), await phone(boss), await phone(helper)];
    const sent = ((await contact(p, 'other', 'Is anyone there?').expect(200)).body as ContactResponse).message!;
    const [bossCopy] = await got(boss, p);
    const [helperCopy] = await got(helper, p);
    const fromBoss = (await send(boss, p, 'Yes, hello').expect(201)).body.message as DirectMessage;
    await read(helper, p).expect(204);
    await read(p, SUPPORT_ID).expect(204);
    await del(boss, p, fromBoss.id).expect(204);
    await del(p, SUPPORT_ID, sent.id).expect(204);
    await until(() => mine.heard.length >= 6 && bossApp.heard.length >= 5 && helperApp.heard.length >= 3);
    await pause();
    expect(mine.heard).toEqual([
      ['dm', sent],
      ['dm', { ...fromBoss, from: SUPPORT_ID }],
      ['dm:read', { reader: SUPPORT_ID, other: p.id }],
      ['dm:read', { reader: p.id, other: SUPPORT_ID }],
      ['dm:deleted', { id: fromBoss.id, from: SUPPORT_ID, to: p.id }],
      ['dm:deleted', { id: sent.id, from: p.id, to: SUPPORT_ID }],
    ]);
    expectNoAdmin(mine.heard);
    expect(JSON.stringify(mine.heard)).not.toContain(bossCopy._id.toHexString());
    const copyFor = (a: Account, copy: MessageDoc): DirectMessage => ({ id: copy._id.toHexString(), from: p.id, to: a.id, text: sent.text, at: sent.at, read: false });
    expect(bossApp.heard).toEqual([
      ['dm', copyFor(boss, bossCopy)],
      ['dm', fromBoss],
      ['dm:read', { reader: p.id, other: boss.id }],
      ['dm:deleted', { id: fromBoss.id, from: boss.id, to: p.id }],
      ['dm:deleted', { id: bossCopy._id.toHexString(), from: p.id, to: boss.id }],
    ]);
    expect(helperApp.heard).toEqual([
      ['dm', copyFor(helper, helperCopy)],
      ['dm:read', { reader: helper.id, other: p.id }],
      ['dm:deleted', { id: helperCopy._id.toHexString(), from: p.id, to: helper.id }],
    ]);
  });

  it("an admin's id answers exactly like a stranger's for a player: send, history, read and delete, started chat or not", async () => {
    const p = await account();
    const stranger = await account();
    // an admin who never wrote to the player, one who did, and an id that is nobody's
    const quiet = await admin();
    await contact(p, 'other', 'Hello there').expect(200);
    const fromBoss = (await send(boss, p, 'A started chat').expect(201)).body.message as DirectMessage;
    const [copy] = await got(boss, p);
    const answers = async (id: string) => {
      const tries = [
        await send(p, id, 'hello'),
        await history(p, id),
        await read(p, id),
        await del(p, id, fromBoss.id),
        await del(p, id, copy._id.toHexString()),
        await del(p, id, new ObjectId().toHexString()),
      ];
      return tries.map((res) => [res.status, res.body as unknown]);
    };
    const friends = { error: 'You can only message friends' };
    const gone = { error: 'That message was already deleted' };
    const asStranger = await answers(stranger.id);
    expect(asStranger).toEqual([[403, friends], [403, friends], [204, {}], [404, gone], [404, gone], [404, gone]]);
    expect(await answers(boss.id)).toEqual(asStranger);
    expect(await answers(quiet.id)).toEqual(asStranger);
    expect(await answers(new ObjectId().toHexString())).toEqual(asStranger);
    // and trying touched nothing
    expect((await unread(p)).bySupport).toEqual({ [SUPPORT_ID]: 1 });
    expect(await got(boss, p)).toHaveLength(1);
    expect((await thread(p)).messages.map((m) => m.text)).toEqual(['💬 Message: Hello there', 'A started chat']);
    await users().updateOne({ _id: new ObjectId(quiet.id) }, { $set: { blocked: true } });
  });

  it("notices from the game: in the thread as 'support' and unread; no admin sees them; an admin's own Support chat holds only notices", async () => {
    const p = await account();
    const n = await store.support.notice(new ObjectId(p.id), 'A notice from the game');
    expect(n).toEqual({ to: p.id, body: { id: expect.any(String) as string, from: SUPPORT_ID, to: p.id, text: 'A notice from the game', at: expect.any(String) as string, read: false } });
    expect((await thread(p)).messages).toEqual([n.body]);
    expect(await unread(p)).toEqual({ total: 1, byFriend: {}, bySupport: { [SUPPORT_ID]: 1 } });
    // nothing sent yet today, so the player may write
    expect(await chats(p)).toMatchObject([{ id: SUPPORT_ID, unread: 1, open: true, passwordRequestAt: null, last: n.body }]);
    expect((await del(p, SUPPORT_ID, n.body.id)).status).toBe(403);
    // stored from the game itself: no admin is on either end, so none can list, count or read it
    const doc = await messages().findOne({ _id: new ObjectId(n.body.id) });
    expect([doc?.from.toHexString(), doc?.to.toHexString()]).toEqual([SYSTEM_ID.toHexString(), p.id]);
    for (const a of [boss, helper]) {
      expect((await chats(a)).some((c) => c.id === p.id || c.id === SUPPORT_ID)).toBe(false);
      expect(((await history(a, p).expect(200)).body as DmHistoryResponse).messages).toEqual([]);
      expect(JSON.stringify(await unread(a))).not.toContain(p.id);
      expect(JSON.stringify(await unread(a))).not.toContain(SUPPORT_ID);
    }
    expect((await read(p, SUPPORT_ID)).status).toBe(204);
    expect((await unread(p)).total).toBe(0);
    // an admin's account can get one too: their 'support' chat has only notices, and can't be written to
    const a = await admin();
    const an = await store.support.notice(new ObjectId(a.id), 'A notice for an admin');
    expect(await chats(a)).toEqual([{ id: SUPPORT_ID, username: SUPPORT_ID, displayName: SUPPORT_NAME, avatar: null, admin: true, last: an.body, unread: 1, passwordRequestAt: null, open: true }]);
    expect(await unread(a)).toEqual({ total: 1, byFriend: {}, bySupport: { [SUPPORT_ID]: 1 } });
    expect((await thread(a)).messages).toEqual([an.body]);
    // since 2026-12-26 an admin may write to the other admins like any player
    expect((await send(a, SUPPORT_ID, 'hello there')).status).toBe(201);
    await users().updateOne({ _id: new ObjectId(a.id) }, { $set: { blocked: true } });
  });

  it("an admin who is the player's friend stays just a friend; unfriending never clears the Support thread", async () => {
    const p = await account();
    const f = await admin();
    await befriend(p, f);
    const mine = ((await contact(p, 'report', 'A report for the admins').expect(200)).body as ContactResponse).message!;
    const texts = async (me: Account, other: Account | string) => ((await history(me, other).expect(200)).body as DmHistoryResponse).messages.map((m) => [m.from, m.text]);
    // the friend got a copy as an admin; the player's chat with that friend doesn't show it
    expect(await texts(f, p)).toEqual([[p.id, mine.text]]);
    expect(await texts(p, f)).toEqual([]);
    expect((await thread(p)).messages).toEqual([mine]);
    // friends talk as friends, under real ids, outside the Support thread
    expect((await send(f, p, 'Hi friend').expect(201)).body.message).toMatchObject({ from: f.id, to: p.id });
    expect((await send(p, f, 'Hi back')).status).toBe(201);
    expect(await texts(p, f)).toEqual([[f.id, 'Hi friend'], [p.id, 'Hi back']]);
    expect(await unread(p)).toEqual({ total: 1, byFriend: { [f.id]: 1 }, bySupport: {} });
    expect((await thread(p)).messages).toEqual([mine]);
    // the friend opens their chat: the passed-on copy is read too
    expect((await read(f, p)).status).toBe(204);
    expect((await thread(p)).messages).toEqual([{ ...mine, read: true }]);
    // unfriending clears the friends' messages only
    await api().post(`/api/friends/${f.id}/remove`).set(bearer(p.token)).expect(204);
    expect((await thread(p)).messages).toEqual([{ ...mine, read: true }]);
    expect((await history(p, f)).status).toBe(403);
    expect(await texts(f, p)).toEqual([[p.id, mine.text]]);
    await users().updateOne({ _id: new ObjectId(f.id) }, { $set: { blocked: true } });
  });

  it("an admin's earlier messages stay in the Support thread when the two become friends later", async () => {
    const p = await account();
    const a = await admin();
    const early = (await send(a, p, 'Support speaking').expect(201)).body.message as DirectMessage;
    await befriend(p, a);
    expect(((await history(p, a).expect(200)).body as DmHistoryResponse).messages).toEqual([]);
    expect((await thread(p)).messages).toEqual([{ ...early, from: SUPPORT_ID }]);
    expect(await unread(p)).toEqual({ total: 1, byFriend: {}, bySupport: { [SUPPORT_ID]: 1 } });
    // reading the friends' chat doesn't touch it
    expect((await read(p, a)).status).toBe(204);
    expect((await unread(p)).total).toBe(1);
    await users().updateOne({ _id: new ObjectId(a.id) }, { $set: { blocked: true } });
  });

  it('chats from before the Support thread show in it after the backfill; deleting an old passed-on message removes every copy', async () => {
    const p = await account();
    const f = await account();
    await befriend(boss, f);
    const at = new Date(Date.now() - 3 * DAY);
    const later = (ms: number) => new Date(at.getTime() + ms);
    const old = (from: Account, to: Account, text: string, when: Date): MessageDoc => ({
      _id: new ObjectId(), pair: [from.id, to.id].sort().join('_'), from: new ObjectId(from.id), to: new ObjectId(to.id), text, at: when, read: false,
    });
    const support = [
      // an old password ask: one message per admin with the same time and text
      old(p, boss, 'Old ask', at),
      old(p, helper, 'Old ask', at),
      old(boss, p, 'Old answer', later(1000)),
      old(p, boss, 'Old reply to one admin', later(2000)),
    ];
    // friends' and admins' own chats are nobody's Support thread
    const others = [old(f, boss, 'Friends talking', at), old(boss, f, 'Yes we are', later(1000)), old(boss, helper, 'Admins talking', at)];
    await messages().insertMany([...support, ...others]);
    // before it ran: nothing shows, and an admin's id is a stranger's all the same
    expect((await thread(p)).messages).toEqual([]);
    expect((await history(p, boss)).status).toBe(403);
    expect(await store.support.backfill()).toBe(support.length);
    expect(await store.support.backfill()).toBe(0);
    expect(await messages().countDocuments({ _id: { $in: others.map((d) => d._id) }, sup: { $exists: true } })).toBe(0);
    const t = await thread(p);
    expect(t.messages.map((m) => [m.from, m.to, m.text])).toEqual([
      [p.id, SUPPORT_ID, 'Old ask'],
      [SUPPORT_ID, p.id, 'Old answer'],
      [p.id, SUPPORT_ID, 'Old reply to one admin'],
    ]);
    expectNoAdmin(t);
    expect(await unread(p)).toEqual({ total: 1, byFriend: {}, bySupport: { [SUPPORT_ID]: 1 } });
    expect(((await history(f, boss).expect(200)).body as DmHistoryResponse).messages.map((m) => m.text)).toEqual(['Friends talking', 'Yes we are']);
    // the admin's side still has its chat with the player
    expect(((await history(boss, p).expect(200)).body as DmHistoryResponse).messages.map((m) => m.text)).toEqual(['Old ask', 'Old answer', 'Old reply to one admin']);
    // the old ask goes from both admins at once
    expect((await del(p, SUPPORT_ID, t.messages[0].id)).status).toBe(204);
    expect(await messages().countDocuments({ text: 'Old ask' })).toBe(0);
    expect((await thread(p)).messages.map((m) => m.text)).toEqual(['Old answer', 'Old reply to one admin']);
  });

  it(`paging with before: ${DM_PAGE_SIZE} a page, a passed-on message never twice, read once any admin read it`, async () => {
    const p = await account();
    const me = new ObjectId(p.id);
    const start = Date.now() - 500_000;
    const total = DM_PAGE_SIZE + 7;
    const textOf = (i: number) => (i % 2 === 0 ? `mine ${i}` : `theirs ${i}`);
    const pairWith = (a: Account) => [p.id, a.id].sort().join('_');
    const docs: MessageDoc[] = [];
    for (let i = 0; i < total; i++) {
      const at = new Date(start + i * 1000);
      if (i % 2 === 1) {
        docs.push({ _id: new ObjectId(), pair: pairWith(boss), from: new ObjectId(boss.id), to: me, text: textOf(i), at, read: false, sup: me });
        continue;
      }
      const fan = new ObjectId();
      // the oldest one was read by one admin only
      for (const a of [boss, helper]) docs.push({ _id: new ObjectId(), pair: pairWith(a), from: me, to: new ObjectId(a.id), text: textOf(i), at, read: i === 0 && a === boss, sup: me, fan });
    }
    await messages().insertMany(docs);
    const first = await thread(p);
    expect(first.more).toBe(true);
    expect(first.messages.map((m) => m.text)).toEqual(Array.from({ length: DM_PAGE_SIZE }, (_, k) => textOf(total - DM_PAGE_SIZE + k)));
    const second = await thread(p, first.messages[0].at);
    expect(second.more).toBe(false);
    expect(second.messages.map((m) => m.text)).toEqual(Array.from({ length: total - DM_PAGE_SIZE }, (_, k) => textOf(k)));
    expect(second.messages.map((m) => m.read)).toEqual([true, ...Array<boolean>(total - DM_PAGE_SIZE - 1).fill(false)]);
    expect(new Set([...first.messages, ...second.messages].map((m) => m.id)).size).toBe(total);
    expectNoAdmin([first, second]);
    // a page that ends exactly at the last message says there are no more
    expect((await thread(p, new Date(start + DM_PAGE_SIZE * 1000).toISOString())).more).toBe(false);
  });
});
