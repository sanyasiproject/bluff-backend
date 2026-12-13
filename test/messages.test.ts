import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MessageDoc } from '../src/db/documents.js';
import { connectMongo } from '../src/db/mongo.js';
import { createBluffServer } from '../src/server.js';
import { DM_KEEP } from '../src/services/messages.js';
import { createStore, type Store } from '../src/services/store.js';
import {
  DM_KEEP_DAYS,
  DM_MAX_LENGTH,
  DM_PAGE_SIZE,
  type DirectMessage,
  type DmClearedEvent,
  type DmDeletedEvent,
  type DmHistoryResponse,
  type DmReadEvent,
  type DmUnreadResponse,
  type PublicUser,
} from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_messages_test_${Date.now()}`;

describe.skipIf(!MONGO)('private messages (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let raw: MongoClient;
  let url = '';
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, authAttempts: 1000 });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const addr = server.httpServer.address();
    url = `http://localhost:${typeof addr === 'object' && addr ? addr.port : 0}`;
    raw = new MongoClient(MONGO!);
    await raw.connect();
  });

  afterAll(async () => {
    for (const s of sockets) s.disconnect();
    server?.close();
    await raw?.db(DB).dropDatabase();
    await raw?.close();
    await store?.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  let made = 0;
  async function account() {
    const username = `dm_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    const user = res.body.user as PublicUser;
    return { id: user.id, token: res.body.token as string, username };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  async function befriend(a: Account, b: Account, accept = true) {
    expect((await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username })).body.result).toBe('sent');
    if (accept) expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
  }
  const send = (from: Account, to: Account, text: unknown) => api().post(`/api/friends/${to.id}/messages`).set(bearer(from.token)).send({ text });
  const history = async (me: Account, other: Account, before?: string) =>
    (await api().get(`/api/friends/${other.id}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`).set(bearer(me.token))).body as DmHistoryResponse;
  const unread = async (me: Account) => (await api().get('/api/friends/unread').set(bearer(me.token))).body as DmUnreadResponse;
  /** a connected socket for this account */
  async function phone(a: Account): Promise<Socket> {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: a.token } });
    sockets.push(s);
    await new Promise<void>((resolve) => s.once('server:info', () => resolve()));
    return s;
  }
  const next = <T>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));

  it('only accepted friends can message each other', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    await befriend(a, b, false);
    expect((await send(a, b, 'hi')).status).toBe(403);
    expect((await send(a, c, 'hi')).status).toBe(403);
    expect((await api().get(`/api/friends/${c.id}/messages`).set(bearer(a.token))).status).toBe(403);
    expect((await send(a, a, 'me')).status).toBe(400);
    expect((await api().post(`/api/friends/${b.id}/messages`).send({ text: 'x' })).status).toBe(401);
    await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token));
    const res = await send(a, b, '  hello there  ');
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ from: a.id, to: b.id, text: 'hello there', read: false });
    // unfriended: no more messages either way
    await api().post(`/api/friends/${a.id}/remove`).set(bearer(b.token));
    expect((await send(b, a, 'still there?')).status).toBe(403);
  });

  it('checks the length after trimming', async () => {
    const [a, b] = [await account(), await account()];
    await befriend(a, b);
    expect((await send(a, b, '   ')).status).toBe(400);
    expect((await send(a, b, 42)).status).toBe(400);
    expect((await send(a, b, 'x'.repeat(DM_MAX_LENGTH + 1))).status).toBe(400);
    expect((await send(a, b, ` ${'x'.repeat(DM_MAX_LENGTH)} `)).status).toBe(201);
  });

  it('blocked accounts cannot send, and nobody can message a blocked account', async () => {
    const [a, b] = [await account(), await account()];
    await befriend(a, b);
    await raw.db(DB).collection('users').updateOne({ _id: new ObjectId(b.id) }, { $set: { blocked: true } });
    expect((await send(a, b, 'hi')).status).toBe(404);
    expect((await send(b, a, 'hi')).status).toBe(401);
  });

  it('limits each sender to 20 a minute with a friendly message', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    await befriend(a, b);
    await befriend(c, b);
    for (let i = 0; i < 20; i++) expect((await send(a, b, `m${i}`)).status).toBe(201);
    const res = await send(a, b, 'one more');
    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/too fast/);
    // someone else still can
    expect((await send(c, b, 'hi')).status).toBe(201);
  });

  it('returns history oldest first, in pages, and keeps the newest per pair', async () => {
    const [a, b] = [await account(), await account()];
    await befriend(a, b);
    const pair = [a.id, b.id].sort().join('_');
    const base = Date.now() - 1_000_000;
    const docs: MessageDoc[] = Array.from({ length: DM_KEEP + 5 }, (_, i) => ({
      _id: new ObjectId(),
      pair,
      from: new ObjectId(i % 2 ? a.id : b.id),
      to: new ObjectId(i % 2 ? b.id : a.id),
      text: `n${i}`,
      at: new Date(base + i * 1000),
      read: true,
    }));
    await raw.db(DB).collection<MessageDoc>('messages').insertMany(docs);
    const page = await history(a, b);
    expect(page.messages).toHaveLength(DM_PAGE_SIZE);
    expect(page.more).toBe(true);
    expect(page.messages.at(-1)!.text).toBe(`n${DM_KEEP + 4}`);
    expect(page.messages.map((m) => m.at)).toEqual([...page.messages.map((m) => m.at)].sort());
    const older = await history(a, b, page.messages[0].at);
    expect(older.messages.at(-1)!.text).toBe(`n${DM_KEEP + 4 - DM_PAGE_SIZE}`);
    // a new message trims the thread to the newest DM_KEEP
    expect((await send(b, a, 'newest')).status).toBe(201);
    const left = await raw.db(DB).collection<MessageDoc>('messages').find({ pair }).sort({ at: 1 }).toArray();
    expect(left).toHaveLength(DM_KEEP);
    expect(left[0].text).toBe('n6');
    expect(left.at(-1)!.text).toBe('newest');
    expect((await api().get(`/api/friends/${b.id}/messages?before=nope`).set(bearer(a.token))).status).toBe(400);
  });

  it('counts unread per friend and marks a thread read', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    await befriend(b, a);
    await befriend(c, a);
    await send(b, a, 'one');
    await send(b, a, 'two');
    await send(c, a, 'three');
    await send(a, b, 'mine');
    expect(await unread(a)).toEqual({ total: 3, byFriend: { [b.id]: 2, [c.id]: 1 }, bySupport: {} });
    expect(await unread(b)).toEqual({ total: 1, byFriend: { [a.id]: 1 }, bySupport: {} });
    expect((await api().post(`/api/friends/${b.id}/messages/read`).set(bearer(a.token))).status).toBe(204);
    expect(await unread(a)).toEqual({ total: 1, byFriend: { [c.id]: 1 }, bySupport: {} });
    expect((await history(b, a)).messages.filter((m) => m.from === b.id).every((m) => m.read)).toBe(true);
    // an ex-friend's unread messages stop counting
    await api().post(`/api/friends/${a.id}/remove`).set(bearer(c.token));
    expect(await unread(a)).toEqual({ total: 0, byFriend: {}, bySupport: {} });
  });

  it('delivers live to the receiver and the sender’s other phones, and tells both about reads', async () => {
    const [a, b] = [await account(), await account()];
    await befriend(a, b);
    const [a1, a2, b1] = [await phone(a), await phone(a), await phone(b)];
    const got = [next<DirectMessage>(a1, 'dm'), next<DirectMessage>(a2, 'dm'), next<DirectMessage>(b1, 'dm')];
    const res = await send(a, b, 'live!');
    const sent = res.body.message as DirectMessage;
    for (const m of await Promise.all(got)) expect(m).toEqual(sent);
    const reads = [next<DmReadEvent>(a1, 'dm:read'), next<DmReadEvent>(b1, 'dm:read')];
    await api().post(`/api/friends/${a.id}/messages/read`).set(bearer(b.token));
    for (const e of await Promise.all(reads)) expect(e).toEqual({ reader: b.id, other: a.id });
  });

  const unsend = (me: Account | null, other: Account, id: string) => {
    const req = api().post(`/api/friends/${other.id}/messages/${id}/delete`);
    return me ? req.set(bearer(me.token)) : req;
  };

  it('only the sender can delete a message, and it goes for both', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    await befriend(a, b);
    await befriend(c, b);
    const oops = (await send(a, b, 'oops')).body.message as DirectMessage;
    const keep = (await send(a, b, 'keep me')).body.message as DirectMessage;
    const theirs = await unsend(b, a, oops.id);
    expect(theirs.status).toBe(403);
    expect(theirs.body.error).toBe('You can only delete your own messages');
    // someone else's chat, or a chat with someone who isn't a friend: nothing there to delete
    expect((await unsend(c, b, oops.id)).status).toBe(404);
    expect((await unsend(a, c, oops.id)).status).toBe(404);
    expect((await unsend(a, b, 'nope')).status).toBe(400);
    expect((await unsend(null, b, oops.id)).status).toBe(401);
    expect((await unsend(a, b, oops.id)).status).toBe(204);
    expect((await history(a, b)).messages.map((m) => m.id)).toEqual([keep.id]);
    expect((await history(b, a)).messages.map((m) => m.id)).toEqual([keep.id]);
    const again = await unsend(a, b, oops.id);
    expect(again.status).toBe(404);
    expect(again.body.error).toBe('That message was already deleted');
  });

  it('a deleted message goes live from both sides and stops counting as unread', async () => {
    const [a, b] = [await account(), await account()];
    await befriend(a, b);
    const [a1, b1] = [await phone(a), await phone(b)];
    const sent = (await send(a, b, 'take it back')).body.message as DirectMessage;
    expect((await unread(b)).total).toBe(1);
    const gone = [next<DmDeletedEvent>(a1, 'dm:deleted'), next<DmDeletedEvent>(b1, 'dm:deleted')];
    expect((await unsend(a, b, sent.id)).status).toBe(204);
    for (const e of await Promise.all(gone)) expect(e).toEqual({ id: sent.id, from: a.id, to: b.id });
    expect(await unread(b)).toEqual({ total: 0, byFriend: {}, bySupport: {} });
    expect((await history(b, a)).messages).toEqual([]);
  });

  it('unfriending deletes the whole chat both ways and tells both apps', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    await befriend(a, b);
    await befriend(c, a);
    await send(a, b, 'to b');
    await send(b, a, 'to a');
    await send(c, a, 'from c');
    const [a1, b1] = [await phone(a), await phone(b)];
    const cleared = [next<DmClearedEvent>(a1, 'dm:cleared'), next<DmClearedEvent>(b1, 'dm:cleared')];
    expect((await api().post(`/api/friends/${a.id}/remove`).set(bearer(b.token))).status).toBe(204);
    for (const e of await Promise.all(cleared)) expect(e).toEqual({ by: b.id, other: a.id });
    const messages = raw.db(DB).collection<MessageDoc>('messages');
    expect(await messages.countDocuments({ pair: [a.id, b.id].sort().join('_') })).toBe(0);
    expect(await messages.countDocuments({ pair: [a.id, c.id].sort().join('_') })).toBe(1);
    // friends again: a fresh, empty chat
    await befriend(b, a);
    expect((await history(a, b)).messages).toEqual([]);
  });

  it('MongoDB expires messages after DM_KEEP_DAYS', async () => {
    const indexes = await raw.db(DB).collection('messages').indexes();
    const ttl = indexes.filter((i) => JSON.stringify(i.key) === JSON.stringify({ at: 1 }));
    expect(ttl).toHaveLength(1);
    expect(ttl[0].expireAfterSeconds).toBe(DM_KEEP_DAYS * 86_400);
  });

  it('an older expiry on the at index is changed at start, not a failed start', async () => {
    // an index from an earlier keep time, and a plain one with no expiry
    for (const [i, expiry] of [60, undefined].entries()) {
      const db = `${DB}_ttl${i}`;
      await raw.db(db).collection('messages').createIndex({ at: 1 }, expiry === undefined ? {} : { expireAfterSeconds: expiry });
      const conn = await connectMongo(MONGO!, { db, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' });
      try {
        const at = (await raw.db(db).collection('messages').indexes()).find((x) => x.name === 'at_1');
        expect(at?.expireAfterSeconds).toBe(DM_KEEP_DAYS * 86_400);
      } finally {
        await conn.client.close();
        await raw.db(db).dropDatabase();
      }
    }
  }, 30_000);
});
