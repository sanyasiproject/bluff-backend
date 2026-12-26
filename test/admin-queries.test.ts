import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay, nextIstDay } from '../src/days.js';
import type { MessageDoc } from '../src/db/documents.js';
import { createBluffServer } from '../src/server.js';
import { QUERY_OWN_TEXT } from '../src/services/queries.js';
import { createStore, type Store } from '../src/services/store.js';
import {
  ADMIN_QUERIES_EVENT,
  ADMIN_QUERIES_PAGE,
  CONTACT_LIMIT_TEXT,
  CONTACT_PER_DAY,
  CONTACT_START,
  DM_PAGE_SIZE,
  levelOf,
  PASSWORD_FORGOT_TEXT,
  PASSWORD_REQUEST_TEXT,
  SUPPORT_ID,
  type AdminQueriesResponse,
  type AdminQuery,
  type AdminQueryMessage,
  type AdminQueryThreadResponse,
  type ContactResponse,
  type DirectMessage,
  type DmHistoryResponse,
  type DmUnreadResponse,
  type PublicUser,
  type SupportChatsResponse,
} from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_admin_queries_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-admin-queries';
const DAY = 86_400_000;

describe.skipIf(!MONGO)('five messages a day to the admins, and Admin → Queries, the one inbox all admins share (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sockets: Socket[] = [];
  type Account = { id: string; token: string; username: string; name: string };
  let boss: Account;
  let helper: Account;

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const users = () => store.users['cols'].users;
  const messages = () => store.users['cols'].messages;
  let made = 0;
  async function account(prefix = 'aq'): Promise<Account> {
    const username = `${prefix}_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username, name: username };
  }
  /** an admin with a username and a display name no other text here could hold by chance */
  async function admin(name: string): Promise<Account> {
    const a = await account('zadmin');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: a.username }).expect(200);
    await api().post(`/api/admin/users/${a.id}`).set(bearer(a.token)).send({ displayName: name }).expect(200);
    return { ...a, name };
  }
  const contact = (a: Account, kind: unknown, text?: unknown) => api().post('/api/me/contact').set(bearer(a.token)).send({ kind, text });
  const oldAsk = (a: Account) => api().post('/api/me/password-request').set(bearer(a.token)).send();
  const askOut = (username: string) => api().post('/api/auth/password-request').send({ username });
  /** the old message route: the player's Support reply box, or an admin's chat with a player */
  const send = (from: Account, to: Account | string, text = 'hi') =>
    api().post(`/api/friends/${typeof to === 'string' ? to : to.id}/messages`).set(bearer(from.token)).send({ text });
  const me = async (a: Account) => (await api().get('/api/me').set(bearer(a.token)).expect(200)).body.user as PublicUser;
  const q = (before?: string) => (before ? `?before=${encodeURIComponent(before)}` : '');
  const listRaw = (a: Account, before?: string) => api().get(`/api/admin/queries${q(before)}`).set(bearer(a.token));
  const threadRaw = (a: Account, of: Account | string, before?: string) => api().get(`/api/admin/queries/${typeof of === 'string' ? of : of.id}${q(before)}`).set(bearer(a.token));
  const reply = (a: Account, to: Account | string, text: unknown = 'An answer') =>
    api().post(`/api/admin/queries/${typeof to === 'string' ? to : to.id}/reply`).set(bearer(a.token)).send({ text });
  const list = async (a: Account, before?: string) => (await listRaw(a, before).expect(200)).body as AdminQueriesResponse;
  const thread = async (a: Account, of: Account, before?: string) => (await threadRaw(a, of, before).expect(200)).body as AdminQueryThreadResponse;
  /** one player's entry in an admin's Queries, and how many entries they have there */
  const entryOf = async (a: Account, of: Account): Promise<AdminQuery | undefined> => {
    const mine = (await list(a)).queries.filter((e) => e.user.id === of.id);
    expect(mine.length).toBeLessThanOrEqual(1);
    return mine[0];
  };
  /** what one account received from another, oldest first */
  const got = (to: Account, from: Account) => messages().find({ to: new ObjectId(to.id), from: new ObjectId(from.id) }).sort({ at: 1, _id: 1 }).toArray();
  const supportThread = async (p: Account) => (await api().get(`/api/friends/${SUPPORT_ID}/messages`).set(bearer(p.token)).expect(200)).body as DmHistoryResponse;
  /** an open app of this account, and every Queries or dm event it hears */
  async function phone(a: Account): Promise<{ heard: unknown[][] }> {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: a.token } });
    sockets.push(s);
    const heard: unknown[][] = [];
    s.onAny((event: string, ...args: unknown[]) => {
      if (event === ADMIN_QUERIES_EVENT || event.startsWith('dm')) heard.push([event, ...args]);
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
    for (const a of admins) for (const secret of [a.id, a.username, a.name]) expect(json).not.toContain(secret);
  }

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000, passwordAsks: 10_000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    boss = await admin('Zed Bossman');
    helper = await admin('Yara Helpwell');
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

  it(`${CONTACT_PER_DAY} messages an IST day across the three ways, then 429; left and contactLeft count down; a new day opens them again`, async () => {
    const p = await account();
    expect((await me(p)).contactLeft).toBe(CONTACT_PER_DAY);
    const before = Date.now();
    const first = (await contact(p, 'report', 'Someone is cheating in my room').expect(200)).body as ContactResponse;
    expect(first).toMatchObject({ ok: true, left: CONTACT_PER_DAY - 1, message: { from: p.id, to: SUPPORT_ID, text: `${CONTACT_START.report}Someone is cheating in my room` } });
    // some are left: the next one may go now
    expect(new Date(first.nextAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(new Date(first.nextAt).getTime()).toBeLessThanOrEqual(Date.now());
    // the reply box stays open while some are left
    const chatsOf = async () => ((await api().get('/api/friends/support').set(bearer(p.token)).expect(200)).body as SupportChatsResponse).chats;
    expect((await chatsOf())[0]).toMatchObject({ id: SUPPORT_ID, open: true });
    // the old ask and the Support reply box count with it
    const old = await oldAsk(p).expect(200);
    expect(old.body).toEqual({ ok: true, nextAt: expect.any(String) as string });
    expect((await send(p, SUPPORT_ID, 'From the reply box')).status).toBe(201);
    expect((await me(p)).contactLeft).toBe(CONTACT_PER_DAY - 3);
    expect(((await contact(p, 'password').expect(200)).body as ContactResponse).left).toBe(1);
    const last = (await contact(p, 'other', 'The fifth one').expect(200)).body as ContactResponse;
    // none left: the next one waits for the next IST day
    expect([last.left, last.nextAt]).toEqual([0, nextIstDay().toISOString()]);
    expect((await me(p)).contactLeft).toBe(0);
    const login = await api().post('/api/auth/login').send({ username: p.username, password: 'secret-pass-1' }).expect(200);
    expect((login.body.user as PublicUser).contactLeft).toBe(0);
    expect((await chatsOf())[0]).toMatchObject({ id: SUPPORT_ID, open: false });
    // past the limit through every door
    for (const res of [await contact(p, 'other', 'One more thing'), await contact(p, 'password'), await oldAsk(p), await send(p, SUPPORT_ID, 'And another')]) {
      expect([res.status, res.body]).toEqual([429, { error: CONTACT_LIMIT_TEXT }]);
    }
    expect((await got(boss, p)).map((d) => d.text)).toEqual([
      '🚩 Report: Someone is cheating in my room',
      PASSWORD_REQUEST_TEXT,
      '💬 Message: From the reply box',
      PASSWORD_REQUEST_TEXT,
      '💬 Message: The fifth one',
    ]);
    // each one moved the time the apps and the 🔑 tag read
    const doc = await users().findOne({ _id: new ObjectId(p.id) });
    expect([doc?.contactDay, doc?.contactCount, doc?.contactKind]).toEqual([istDay(), CONTACT_PER_DAY, 'other']);
    expect(doc!.passwordRequestAt!.getTime()).toBeGreaterThanOrEqual(before);
    // the day turns: five again
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { contactDay: istDay(new Date(Date.now() - DAY)) } });
    expect((await me(p)).contactLeft).toBe(CONTACT_PER_DAY);
    expect(((await contact(p, 'other', 'A new day').expect(200)).body as ContactResponse).left).toBe(CONTACT_PER_DAY - 1);
    expect((await users().findOne({ _id: new ObjectId(p.id) }))?.contactCount).toBe(1);
    // and by the clock: used up today, open tomorrow
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { contactCount: CONTACT_PER_DAY } });
    await expect(store.support.contact(new ObjectId(p.id), 'other', 'Too many')).rejects.toMatchObject({ status: 429, message: CONTACT_LIMIT_TEXT });
    const tomorrow = new Date(Date.now() + DAY);
    expect(await store.support.contact(new ObjectId(p.id), 'other', 'Tomorrow', tomorrow)).toMatchObject({ left: CONTACT_PER_DAY - 1, nextAt: tomorrow.toISOString() });
    // nothing dated tomorrow stays on top of the other tests' lists
    await messages().deleteMany({ at: { $gt: new Date() } });
    // no account, no message
    expect((await api().post('/api/me/contact').send({ kind: 'other', text: 'hello' })).status).toBe(401);
  });

  it('two sent at once at the limit pass once; a burst from a fresh account passes exactly the five', async () => {
    const p = await account();
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { contactDay: istDay(), contactCount: CONTACT_PER_DAY - 1 } });
    const two = await Promise.all([contact(p, 'other', 'The last one'), send(p, SUPPORT_ID, 'The last one too')]);
    expect(two.filter((r) => r.status === 200 || r.status === 201)).toHaveLength(1);
    expect(two.filter((r) => r.status === 429 && r.body.error === CONTACT_LIMIT_TEXT)).toHaveLength(1);
    expect(await got(boss, p)).toHaveLength(1);
    expect((await users().findOne({ _id: new ObjectId(p.id) }))?.contactCount).toBe(CONTACT_PER_DAY);
    const fresh = await account();
    const burst = await Promise.all(Array.from({ length: CONTACT_PER_DAY + 3 }, (_, i) => contact(fresh, 'other', `Burst ${i}`)));
    expect(burst.filter((r) => r.status === 200)).toHaveLength(CONTACT_PER_DAY);
    expect(burst.filter((r) => r.status === 429 && r.body.error === CONTACT_LIMIT_TEXT)).toHaveLength(3);
    expect(burst.filter((r) => r.status === 200).map((r) => (r.body as ContactResponse).left).sort()).toEqual([0, 1, 2, 3, 4]);
    expect(await got(helper, fresh)).toHaveLength(CONTACT_PER_DAY);
    expect((await me(fresh)).contactLeft).toBe(0);
  });

  it('the logged-out "forgot password" ask keeps its own mark and never uses up the five', async () => {
    const p = await account();
    expect((await askOut(p.username)).body).toEqual({ ok: true });
    await until(async () => (await got(boss, p)).length === 1);
    const doc = await users().findOne({ _id: new ObjectId(p.id) });
    expect([doc?.contactDay, doc?.contactCount, doc?.passwordRequestAt]).toEqual([undefined, undefined, undefined]);
    expect((await me(p)).contactLeft).toBe(CONTACT_PER_DAY);
    for (let i = 0; i < CONTACT_PER_DAY; i++) expect((await contact(p, 'other', `Message ${i}`)).status).toBe(200);
    expect((await contact(p, 'other', 'One too many')).status).toBe(429);
    // still once in 24 hours, whatever the owner sent
    expect((await askOut(p.username)).body).toEqual({ ok: true });
    await pause();
    expect((await got(boss, p)).filter((d) => d.text === PASSWORD_FORGOT_TEXT)).toHaveLength(1);
  });

  it('the list: one entry per player with their details, newest first, each message once; waiting follows the last word; kind; the waiting total', async () => {
    const base = (await list(boss)).waiting;
    const p1 = await account();
    const p2 = await account();
    const sent = ((await contact(p1, 'report', 'He left every game').expect(200)).body as ContactResponse).message!;
    const mine = await me(p1);
    // both admins read the same entry: stored once per admin, shown once, under the id the player has
    for (const a of [boss, helper]) {
      const all = await list(a);
      expect(all.waiting).toBe(base + 1);
      expect(all.queries[0]).toEqual({
        user: { id: p1.id, username: p1.username, displayName: p1.name, avatar: null, level: levelOf(mine.stats), coins: mine.coins, createdAt: mine.createdAt, blocked: false, resetCode: false },
        last: { id: sent.id, from: 'player', adminName: null, text: '🚩 Report: He left every game', at: sent.at },
        waiting: true,
        kind: 'report',
      });
      expect(all.queries.filter((e) => e.user.id === p1.id)).toHaveLength(1);
    }
    await pause(5);
    // a password ask without a text
    await oldAsk(p2).expect(200);
    const top = async () => (await list(helper)).queries.filter((e) => [p1.id, p2.id].includes(e.user.id)).map((e) => [e.user.id, e.last.from, e.waiting, e.kind]);
    expect(await top()).toEqual([[p2.id, 'player', true, 'password'], [p1.id, 'player', true, 'report']]);
    expect((await list(boss)).waiting).toBe(base + 2);
    // one admin answers from Queries: nobody's waiting list holds it any more, and it moves to the top
    await pause(5);
    const answer = (await reply(boss, p1, 'We are looking into it').expect(201)).body.message as AdminQueryMessage;
    expect(answer).toEqual({ id: expect.any(String) as string, from: 'admin', adminName: boss.name, text: 'We are looking into it', at: expect.any(String) as string });
    expect(await top()).toEqual([[p1.id, 'admin', false, 'report'], [p2.id, 'player', true, 'password']]);
    expect((await entryOf(helper, p1))?.last).toEqual(answer);
    expect((await list(helper)).waiting).toBe(base + 1);
    // the player writes back in the Support chat: waiting again, about something else now
    await pause(5);
    expect((await send(p1, SUPPORT_ID, 'Thank you, one more thing')).status).toBe(201);
    expect(await entryOf(boss, p1)).toMatchObject({ waiting: true, kind: 'other', last: { from: 'player', text: '💬 Message: Thank you, one more thing' } });
    expect((await list(boss)).waiting).toBe(base + 2);
    // an answer through the older per-admin chat counts as one too
    await pause(5);
    expect((await send(helper, p1, 'Go on')).status).toBe(201);
    expect(await entryOf(boss, p1)).toMatchObject({ waiting: false, kind: 'other', last: { from: 'admin', adminName: helper.name, text: 'Go on' } });
    // the game's own notices neither answer a thread nor make one wait
    await pause(5);
    await store.support.notice(new ObjectId(p1.id), 'A notice for the answered one');
    await store.support.notice(new ObjectId(p2.id), 'A notice for the waiting one');
    expect(await entryOf(helper, p1)).toMatchObject({ waiting: false, kind: 'other', last: { from: 'game', adminName: null, text: 'A notice for the answered one' } });
    expect(await entryOf(helper, p2)).toMatchObject({ waiting: true, kind: 'password', last: { from: 'game', adminName: null, text: 'A notice for the waiting one' } });
    expect((await list(helper)).waiting).toBe(base + 1);
    // a notice alone is a thread nobody waits in
    const quiet = await account();
    await store.support.notice(new ObjectId(quiet.id), 'Only a notice');
    // a thread with only the game's own notice is no query: it isn't listed
    expect(await entryOf(boss, quiet)).toBeUndefined();
    expect((await list(boss)).waiting).toBe(base + 1);
  });

  it('kind for every way of writing; a reset code and a block show on the card; a deleted account is left out', async () => {
    const kinds: [string, (p: Account) => Promise<unknown>, AdminQuery['kind']][] = [
      ['password with a text', (p) => contact(p, 'password', 'I lost my phone').expect(200), 'password'],
      ['password without one', (p) => contact(p, 'password').expect(200), 'password'],
      ['report', (p) => contact(p, 'report', 'A bad name').expect(200), 'report'],
      ['other', (p) => contact(p, 'other', 'Just hello').expect(200), 'other'],
      ['the old ask', (p) => oldAsk(p).expect(200), 'password'],
      ['the reply box', (p) => send(p, SUPPORT_ID, 'A reply').expect(201), 'other'],
      ['logged out', (p) => askOut(p.username).expect(200), 'password'],
    ];
    for (const [name, write, kind] of kinds) {
      const p = await account();
      await write(p);
      await until(async () => !!(await entryOf(boss, p)));
      expect(await entryOf(boss, p), name).toMatchObject({ waiting: true, kind });
    }
    // a plain message from before the starts: it can't be told
    const old = await account();
    const at = new Date(Date.now() - 3_600_000);
    const copy = (a: Account): MessageDoc => ({
      _id: new ObjectId(), pair: [old.id, a.id].sort().join('_'), from: new ObjectId(old.id), to: new ObjectId(a.id), text: 'An old plain reply', at, read: false, sup: new ObjectId(old.id),
    });
    await messages().insertMany([copy(boss), copy(helper)]);
    expect(await entryOf(helper, old)).toMatchObject({ waiting: true, kind: null, last: { from: 'player', text: 'An old plain reply' } });
    // older copies share only their time and text: still once in the thread
    expect((await thread(helper, old)).messages.map((m) => [m.from, m.text])).toEqual([['player', 'An old plain reply']]);
    // the card follows the account
    const base = (await list(boss)).waiting;
    await api().post(`/api/admin/users/${old.id}/reset-code`).set(bearer(boss.token)).send({ on: true }).expect(200);
    await api().post(`/api/admin/users/${old.id}`).set(bearer(boss.token)).send({ blocked: true }).expect(200);
    expect((await entryOf(helper, old))?.user).toMatchObject({ id: old.id, blocked: true, resetCode: true });
    // a blocked player can still be answered
    expect((await reply(helper, old, 'You were blocked because of your name')).status).toBe(201);
    expect(await entryOf(boss, old)).toMatchObject({ waiting: false, last: { from: 'admin', adminName: helper.name } });
    expect((await list(boss)).waiting).toBe(base - 1);
    // deleted: no entry, no thread, no answer, and it waits for nobody
    const gone = await account();
    await contact(gone, 'other', 'Please delete me').expect(200);
    expect((await list(boss)).waiting).toBe(base);
    const lost = (o: Account): MessageDoc => ({ ...copy(boss), _id: new ObjectId(), pair: [o.id, boss.id].sort().join('_'), from: new ObjectId(o.id), sup: new ObjectId(o.id), text: 'Left behind' });
    await api().post(`/api/admin/users/${gone.id}/delete`).set(bearer(boss.token)).send({ confirm: gone.username }).expect(200);
    // even with a message still stored under it
    await messages().insertOne(lost(gone));
    expect(await entryOf(boss, gone)).toBeUndefined();
    expect((await list(boss)).waiting).toBe(base - 1);
    expect([(await threadRaw(boss, gone)).status, (await reply(boss, gone)).status]).toEqual([404, 404]);
    expect(await messages().countDocuments({ sup: new ObjectId(gone.id) })).toBe(1);
  });

  it("the thread: the player's details, each message once, both admins' answers by name; a second admin sees the first one's answer; paging", async () => {
    const p = await account();
    expect(await thread(boss, p)).toEqual({ user: expect.objectContaining({ id: p.id, username: p.username }) as unknown, messages: [], more: false });
    const sent = ((await contact(p, 'other', 'Hello admins').expect(200)).body as ContactResponse).message!;
    await pause(5);
    const fromBoss = (await reply(boss, p, 'Boss here').expect(201)).body.message as AdminQueryMessage;
    await pause(5);
    const fromHelper = (await reply(helper, p, 'Helper here').expect(201)).body.message as AdminQueryMessage;
    await pause(5);
    const notice = await store.support.notice(new ObjectId(p.id), 'A notice from the game');
    const mine = await me(p);
    const whole: AdminQueryThreadResponse = {
      user: { id: p.id, username: p.username, displayName: p.name, avatar: null, level: levelOf(mine.stats), coins: mine.coins, createdAt: mine.createdAt, blocked: false, resetCode: false },
      messages: [
        { id: sent.id, from: 'player', adminName: null, text: '💬 Message: Hello admins', at: sent.at },
        { id: fromBoss.id, from: 'admin', adminName: boss.name, text: 'Boss here', at: fromBoss.at },
        { id: fromHelper.id, from: 'admin', adminName: helper.name, text: 'Helper here', at: fromHelper.at },
        { id: notice.body.id, from: 'game', adminName: null, text: 'A notice from the game', at: notice.body.at },
      ],
      more: false,
    };
    // the same thread for every admin
    expect(await thread(boss, p)).toEqual(whole);
    expect(await thread(helper, p)).toEqual(whole);
    // stored as a message from that admin to the player in the player's thread
    const doc = await messages().findOne({ _id: new ObjectId(fromBoss.id) });
    expect([doc?.from.toHexString(), doc?.to.toHexString(), doc?.sup?.toHexString(), doc?.fan]).toEqual([boss.id, p.id, p.id, undefined]);
    // the older per-admin chat still works and shows that admin's own side
    const old = (await api().get(`/api/friends/${p.id}/messages`).set(bearer(boss.token)).expect(200)).body as DmHistoryResponse;
    expect(old.messages.map((m) => [m.from, m.to, m.text])).toEqual([[p.id, boss.id, '💬 Message: Hello admins'], [boss.id, p.id, 'Boss here']]);
    // what an answer needs
    expect((await reply(boss, p, '   ')).body).toEqual({ error: 'Type a message first' });
    expect((await reply(boss, p, 7)).status).toBe(400);
    expect((await reply(boss, boss, 'To myself')).body).toEqual({ error: QUERY_OWN_TEXT });
    expect((await reply(boss, new ObjectId().toHexString(), 'To nobody')).status).toBe(404);
    expect([(await reply(boss, 'not-an-id')).status, (await threadRaw(boss, 'not-an-id')).status, (await threadRaw(boss, new ObjectId().toHexString())).status]).toEqual([404, 404, 404]);
    expect((await listRaw(boss, 'not-a-time')).status).toBe(400);
    // blocked words go out as ***
    await api().put('/api/admin/settings').set(bearer(boss.token)).send({ blockedWords: ['gaali'] }).expect(200);
    try {
      expect(((await reply(helper, p, 'Nobody may say gaali here').expect(201)).body.message as AdminQueryMessage).text).toBe('Nobody may say *** here');
    } finally {
      await api().put('/api/admin/settings').set(bearer(boss.token)).send({ blockedWords: [] }).expect(200);
    }
    // paging: DM_PAGE_SIZE a page, oldest first, a passed-on message never twice
    const long = await account();
    const id = new ObjectId(long.id);
    const start = Date.now() - 500_000;
    const total = DM_PAGE_SIZE + 7;
    const textOf = (i: number) => (i % 2 === 0 ? `asked ${i}` : `answered ${i}`);
    const pairWith = (a: Account) => [long.id, a.id].sort().join('_');
    const docs: MessageDoc[] = [];
    for (let i = 0; i < total; i++) {
      const at = new Date(start + i * 1000);
      if (i % 2 === 1) {
        docs.push({ _id: new ObjectId(), pair: pairWith(boss), from: new ObjectId(boss.id), to: id, text: textOf(i), at, read: false, sup: id });
        continue;
      }
      const fan = new ObjectId();
      for (const a of [boss, helper]) docs.push({ _id: new ObjectId(), pair: pairWith(a), from: id, to: new ObjectId(a.id), text: textOf(i), at, read: false, sup: id, fan });
    }
    await messages().insertMany(docs);
    const first = await thread(helper, long);
    expect(first.more).toBe(true);
    expect(first.messages.map((m) => m.text)).toEqual(Array.from({ length: DM_PAGE_SIZE }, (_, k) => textOf(total - DM_PAGE_SIZE + k)));
    const second = await thread(helper, long, first.messages[0].at);
    expect(second.more).toBe(false);
    expect(second.messages.map((m) => m.text)).toEqual(Array.from({ length: total - DM_PAGE_SIZE }, (_, k) => textOf(k)));
    expect(new Set([...first.messages, ...second.messages].map((m) => m.id)).size).toBe(total);
    // the last word in it is the player's
    expect(await entryOf(boss, long)).toMatchObject({ waiting: true, kind: null, last: { from: 'player', text: textOf(total - 1) } });
  });

  it("the player sees every answer from 'support' only: no admin's id, username or name in anything they are given, live too", async () => {
    const p = await account();
    const app = await phone(p);
    const sent = (await contact(p, 'report', 'Somebody is rude').expect(200)).body as ContactResponse;
    const fromBoss = (await reply(boss, p, 'Thanks, we will look').expect(201)).body.message as AdminQueryMessage;
    const fromHelper = (await reply(helper, p, 'It is handled now').expect(201)).body.message as AdminQueryMessage;
    await until(() => app.heard.length >= 3);
    await pause();
    expect(app.heard).toEqual([
      ['dm', sent.message],
      ['dm', { id: fromBoss.id, from: SUPPORT_ID, to: p.id, text: 'Thanks, we will look', at: fromBoss.at, read: false }],
      ['dm', { id: fromHelper.id, from: SUPPORT_ID, to: p.id, text: 'It is handled now', at: fromHelper.at, read: false }],
    ]);
    const t = await supportThread(p);
    expect(t.messages.map((m) => [m.from, m.to, m.text])).toEqual([
      [p.id, SUPPORT_ID, '🚩 Report: Somebody is rude'],
      [SUPPORT_ID, p.id, 'Thanks, we will look'],
      [SUPPORT_ID, p.id, 'It is handled now'],
    ]);
    const chats = (await api().get('/api/friends/support').set(bearer(p.token)).expect(200)).body as SupportChatsResponse;
    const unread = (await api().get('/api/friends/unread').set(bearer(p.token)).expect(200)).body as DmUnreadResponse;
    expect(unread).toEqual({ total: 2, byFriend: {}, bySupport: { [SUPPORT_ID]: 2 } });
    const again = (await contact(p, 'other', 'Thank you').expect(200)).body as unknown;
    const account2 = (await api().get('/api/me').set(bearer(p.token)).expect(200)).body as unknown;
    expectNoAdmin([app.heard, sent, t, chats, unread, again, account2]);
    // the admin who answered hears their own message under the real ids, as in their chat with the player
    const mine = (await api().get(`/api/friends/${p.id}/messages`).set(bearer(helper.token)).expect(200)).body as DmHistoryResponse;
    expect(mine.messages.find((m) => m.id === fromHelper.id)).toMatchObject({ from: helper.id, to: p.id });
  });

  it('admins only: 403 for a player and 401 logged out on all three routes', async () => {
    const p = await account();
    const other = await account();
    await contact(other, 'other', 'Not for players').expect(200);
    const tries = [await listRaw(p), await threadRaw(p, other), await threadRaw(p, p), await reply(p, other, 'Let me in'), await reply(p, p, 'Let me in')];
    for (const res of tries) expect([res.status, res.body]).toEqual([403, { error: 'Admins only' }]);
    const out = [await api().get('/api/admin/queries'), await api().get(`/api/admin/queries/${other.id}`), await api().post(`/api/admin/queries/${other.id}/reply`).send({ text: 'hello' })];
    expect(out.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(await messages().countDocuments({ to: new ObjectId(other.id) })).toBe(0);
  });

  it(`live: every online admin hears ${ADMIN_QUERIES_EVENT} (no data) when a player writes or an admin answers; no player does, nor someone who was an admin`, async () => {
    const p = await account();
    const bystander = await account();
    const former = await admin('Xan Formerly');
    const [bossApp, helperApp, formerApp, mine, theirs] = [await phone(boss), await phone(helper), await phone(former), await phone(p), await phone(bystander)];
    const rings = (app: { heard: unknown[][] }) => app.heard.filter((e) => e[0] === ADMIN_QUERIES_EVENT);
    const steps: (() => Promise<unknown>)[] = [
      () => contact(p, 'other', 'Is anyone there?').expect(200),
      () => oldAsk(p).expect(200),
      () => askOut(p.username).expect(200),
      () => send(p, SUPPORT_ID, 'From the reply box').expect(201),
      () => reply(boss, p, 'Yes, hello').expect(201),
      // the older per-admin chat is an answer too
      () => send(helper, p, 'Hello from me too').expect(201),
    ];
    for (const [i, step] of steps.entries()) {
      await step();
      await until(() => [bossApp, helperApp, formerApp].every((a) => rings(a).length === i + 1));
    }
    // nothing rides on it: the app fetches again
    expect(rings(bossApp)).toEqual(Array.from({ length: steps.length }, () => [ADMIN_QUERIES_EVENT]));
    // roles are read when it is sent: no longer an admin, no longer told
    await api().post(`/api/admin/users/${former.id}`).set(bearer(boss.token)).send({ role: 'user' }).expect(200);
    await contact(bystander, 'other', 'One from somebody else').expect(200);
    await until(() => rings(bossApp).length === steps.length + 1 && rings(helperApp).length === steps.length + 1);
    await pause();
    expect(rings(formerApp)).toHaveLength(steps.length);
    expect([rings(mine), rings(theirs)]).toEqual([[], []]);
    // an admin may write to the other admins too: it is a thread in Queries like a player's, and the admins hear it
    await contact(helper, 'other', 'Between admins').expect(200);
    await until(() => rings(bossApp).length === steps.length + 2);
    expect((await entryOf(boss, helper))).toMatchObject({ waiting: true, kind: 'other', last: { from: 'player', text: `${CONTACT_START.other}Between admins` } });
    // a refused message tells nobody
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { contactDay: istDay(), contactCount: CONTACT_PER_DAY } });
    await contact(p, 'other', 'One too many').expect(429);
    await pause();
    expect(rings(bossApp)).toHaveLength(steps.length + 2);
    expectNoAdmin([mine.heard, theirs.heard], [boss, helper, former]);
  });

  it(`the list in pages: ${ADMIN_QUERIES_PAGE} a page with before, newest first, and the waiting total over all pages`, async () => {
    const base = await users().findOne({ _id: new ObjectId((await account()).id) });
    const total = ADMIN_QUERIES_PAGE + 5;
    const before = (await list(boss)).waiting;
    // older than every other thread here: thread i was last written to i seconds before `start`
    const start = Date.now() - 3 * DAY;
    const people = Array.from({ length: total }, (_, i) => ({ ...base!, _id: new ObjectId(), username: `page_user_${i}`, displayName: `Page ${i}` }));
    await users().insertMany(people);
    const docs: MessageDoc[] = [];
    for (const [i, u] of people.entries()) {
      const at = new Date(start - i * 1000);
      const fan = new ObjectId();
      const ask = (a: Account): MessageDoc => ({
        _id: new ObjectId(), pair: [u._id.toHexString(), a.id].sort().join('_'), from: u._id, to: new ObjectId(a.id), text: `${CONTACT_START.other}Thread ${i}`, at, read: false, sup: u._id, fan,
      });
      docs.push(ask(boss), ask(helper));
      // every third one was answered half a second earlier: the player still has the last word
      if (i % 3 === 0) {
        docs.push({ _id: new ObjectId(), pair: ask(boss).pair, from: new ObjectId(boss.id), to: u._id, text: 'Earlier answer', at: new Date(at.getTime() - 500), read: false, sup: u._id });
      }
    }
    await messages().insertMany(docs);
    const all = await list(boss);
    expect(all.waiting).toBe(before + total);
    expect([all.queries.length <= ADMIN_QUERIES_PAGE, all.more]).toEqual([true, true]);
    const first = await list(helper, new Date(start + 1).toISOString());
    expect(first.more).toBe(true);
    expect(first.queries.map((e) => e.user.username)).toEqual(Array.from({ length: ADMIN_QUERIES_PAGE }, (_, i) => `page_user_${i}`));
    expect(first.queries.every((e) => e.waiting && e.kind === 'other' && e.last.from === 'player')).toBe(true);
    const second = await list(helper, first.queries[ADMIN_QUERIES_PAGE - 1].last.at);
    expect(second.more).toBe(false);
    expect(second.queries.map((e) => e.user.username)).toEqual(Array.from({ length: total - ADMIN_QUERIES_PAGE }, (_, i) => `page_user_${ADMIN_QUERIES_PAGE + i}`));
    // the total doesn't depend on the page
    expect([first.waiting, second.waiting]).toEqual([before + total, before + total]);
    // an answer on a later page takes one off the total
    await reply(boss, people[total - 1]._id.toHexString(), 'Answered from the last page').expect(201);
    expect((await list(helper, new Date(start + 1).toISOString())).waiting).toBe(before + total - 1);
  });
});
