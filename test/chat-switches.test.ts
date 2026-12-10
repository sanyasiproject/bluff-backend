import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { SettingsService } from '../src/services/settings.js';
import { createStore, type Store } from '../src/services/store.js';
import { parseSettingsPatch, Switches } from '../src/switches.js';
import { SETTINGS_EVENT, type AdminSettingsResponse, type DmHistoryResponse, type DmUnreadResponse, type PublicSettings, type PublicUser, type RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_chat_switches_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-chat-switches';
const ALL_ON = { room: true, quick: true, dm: true, voice: true, cupVoice: true };

type Res = { ok: boolean; error?: string; code?: string };

describe('chat switches: parsing and defaults', () => {
  it('refuses bad chat patches and keeps valid ones', () => {
    for (const b of [{ chat: 1 }, { chat: { room: 'off' } }, { chat: { video: false } }, { chat: {} }]) expect(() => parseSettingsPatch(b), JSON.stringify(b)).toThrow();
    expect(parseSettingsPatch({ chat: { room: false, dm: true } })).toEqual({ chat: { room: false, dm: true } });
  });

  it('all on by default; a change is one line per switch; nothing changed: no lines', () => {
    const sw = new Switches();
    expect(sw.chat()).toEqual(ALL_ON);
    expect(sw.publicView().chat).toEqual(ALL_ON);
    const { next, changes } = sw.preview({ chat: { quick: false, dm: true } });
    expect(changes).toEqual(['chat.quick: true → false']);
    sw.set(next);
    expect(sw.chat()).toEqual({ room: true, quick: false, dm: true, voice: true, cupVoice: true });
    expect(sw.preview({ chat: { quick: false } }).changes).toEqual([]);
    // an older state without chat
    sw.set({ games: {} });
    expect(sw.chat()).toEqual(ALL_ON);
  });
});

describe.skipIf(!MONGO)('chat switches over the API, sockets and private messages', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let admin = '';
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    admin = (await account('chat_boss')).token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'chat_boss' }).expect(200);
  });

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    server.close();
    // close the store before dropping its database
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  let made = 0;
  async function account(username = `chat_${++made}`) {
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  async function befriend(a: Account, b: Account) {
    expect((await api().post('/api/friends/request').set(bearer(a.token)).send({ username: b.username })).body.result).toBe('sent');
    expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
  }
  const put = (chat: object, token = admin) => api().put('/api/admin/settings').set(bearer(token)).send({ chat });
  const dm = (from: Account, to: Account, text: string) => api().post(`/api/friends/${to.id}/messages`).set(bearer(from.token)).send({ text });

  async function client(settings: PublicSettings[] = []): Promise<Socket> {
    const s = connect(url, { transports: ['websocket'], forceNew: true });
    s.on(SETTINGS_EVENT, (v: PublicSettings) => settings.push(v));
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    sockets.push(s);
    return s;
  }
  const send = (s: Socket, event: string, payload: object = {}): Promise<Res> => s.timeout(3000).emitWithAck(event, payload);
  async function until(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  /** two people in one room */
  async function room(): Promise<[Socket, Socket]> {
    const [a, b] = [await client(), await client()];
    const made = await send(a, 'room:create', { name: 'Asha' });
    expect((await send(b, 'room:join', { code: made.code, name: 'Ravi' })).ok).toBe(true);
    return [a, b];
  }
  // chat sends share a 0.7 s per-person speed limit
  const gap = () => new Promise((r) => setTimeout(r, 750));

  it('everything is on by default, for apps and admins', async () => {
    expect(((await api().get('/api/settings').expect(200)).body as PublicSettings).chat).toEqual(ALL_ON);
    expect(((await api().get('/api/admin/settings').set(bearer(admin)).expect(200)).body as AdminSettingsResponse).settings.chat).toEqual(ALL_ON);
  });

  it('only admins switch chat; each switch goes off and on, audited and pushed to open apps', async () => {
    const player = await account();
    expect((await api().put('/api/admin/settings').send({ chat: { room: false } })).status).toBe(401);
    expect((await put({ room: false }, player.token)).status).toBe(403);
    expect((await put({ room: 'no' })).status).toBe(400);
    const heard: PublicSettings[] = [];
    await client(heard);
    await until(() => heard.length === 1);
    for (const f of ['room', 'quick', 'dm', 'voice', 'cupVoice'] as const) {
      const off = (await put({ [f]: false }).expect(200)).body as AdminSettingsResponse;
      expect(off.settings.chat).toEqual({ ...ALL_ON, [f]: false });
      expect(off.audit[0].changes).toEqual([`chat.${f}: true → false`]);
      await until(() => heard.at(-1)?.chat?.[f] === false);
      const on = (await put({ [f]: true }).expect(200)).body as AdminSettingsResponse;
      expect(on.settings.chat).toEqual(ALL_ON);
      expect(on.audit[0].changes).toEqual([`chat.${f}: false → true`]);
      await until(() => heard.at(-1)?.chat?.[f] === true);
    }
    expect(((await api().get('/api/settings').expect(200)).body as PublicSettings).chat).toEqual(ALL_ON);
  });

  it('room chat off: typed lines are refused, quick chat still works', async () => {
    const [a, b] = await room();
    await put({ room: false }).expect(200);
    expect(await send(a, 'room:say', { text: 'hello' })).toEqual({ ok: false, error: 'Chat is turned off for now' });
    expect(await send(b, 'chat:send', { kind: 'message', index: 0 })).toEqual({ ok: true });
    // the list can still be read
    expect((await send(a, 'room:messages')).ok).toBe(true);
    await put({ room: true }).expect(200);
    expect(await send(a, 'room:say', { text: 'hello' })).toEqual({ ok: true });
  });

  it('quick chat off: emoji and quick lines are refused, typed lines and thrown emoji still work', async () => {
    const [a, b] = await room();
    await put({ quick: false }).expect(200);
    expect(await send(a, 'chat:send', { kind: 'message', index: 0 })).toEqual({ ok: false, error: 'Quick chat is turned off for now' });
    expect(await send(a, 'chat:send', { kind: 'reaction', index: 0 })).toEqual({ ok: false, error: 'Quick chat is turned off for now' });
    expect(await send(a, 'room:say', { text: 'still here' })).toEqual({ ok: true });
    const others = (await send(b, 'room:messages')) as Res & { messages?: { text: string }[] };
    expect(others.messages?.map((m) => m.text)).toEqual(['still here']);
    await gap();
    expect((await send(a, 'chat:throw', { to: 'nobody', index: 0 })).error).not.toContain('turned off');
    await put({ quick: true }).expect(200);
    expect(await send(a, 'chat:send', { kind: 'reaction', index: 0 })).toEqual({ ok: true });
  });

  it('private messages off: sending is refused with 403, reading, unread counts and deleting still work', async () => {
    const [a, b] = [await account(), await account()];
    await befriend(a, b);
    const first = await dm(a, b, 'before the switch');
    expect(first.status).toBe(201);
    await put({ dm: false }).expect(200);
    const refused = await dm(a, b, 'after the switch');
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('Private messages are turned off for now');
    expect((await dm(b, a, 'reply')).status).toBe(403);
    const history = (await api().get(`/api/friends/${a.id}/messages`).set(bearer(b.token)).expect(200)).body as DmHistoryResponse;
    expect(history.messages.map((m) => m.text)).toEqual(['before the switch']);
    expect(((await api().get('/api/friends/unread').set(bearer(b.token)).expect(200)).body as DmUnreadResponse).total).toBe(1);
    expect((await api().post(`/api/friends/${a.id}/messages/read`).set(bearer(b.token))).status).toBe(204);
    expect((await api().post(`/api/friends/${b.id}/messages/${first.body.message.id}/delete`).set(bearer(a.token))).status).toBe(204);
    expect(((await api().get(`/api/friends/${b.id}/messages`).set(bearer(a.token)).expect(200)).body as DmHistoryResponse).messages).toEqual([]);
    await put({ dm: true }).expect(200);
    expect((await dm(a, b, 'back on')).status).toBe(201);
  });

  it('voice off: live voice is refused, everyone in it drops at once, and it comes back when on', async () => {
    const login = async () => {
      const { token } = await account();
      const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token } });
      await new Promise<void>((resolve) => s.once('connect', () => resolve()));
      sockets.push(s);
      return s;
    };
    const [a, b] = [await login(), await login()];
    let seen: RoomView | null = null;
    b.on('state', (v: RoomView) => (seen = v));
    const made = await send(a, 'room:create', {});
    expect((await send(b, 'room:join', { code: made.code })).ok).toBe(true);
    expect((await send(a, 'voice:live', { on: true })).ok).toBe(true);
    await until(() => !!seen?.players.some((p) => p.live));
    const off = (await put({ voice: false }).expect(200)).body as AdminSettingsResponse;
    expect(off.settings.chat.voice).toBe(false);
    expect(off.audit[0].changes).toEqual(['chat.voice: true → false']);
    // dropped for everyone without anyone asking
    await until(() => !!seen && !seen.players.some((p) => p.live));
    expect(await send(a, 'voice:live', { on: true })).toMatchObject({ ok: false, error: 'Voice is turned off for now' });
    expect(await send(b, 'rtc:signal', { to: seen!.players[0].id, sdp: { type: 'offer', sdp: 'x' } })).toMatchObject({ ok: false, error: 'Voice is turned off for now' });
    // leaving voice is always fine
    expect((await send(a, 'voice:live', { on: false })).ok).toBe(true);
    await put({ voice: true, cupVoice: true }).expect(200);
    expect((await send(a, 'voice:live', { on: true })).ok).toBe(true);
  });

  it('an older settings document without chat (or with only some switches) means all on, or the rest on', async () => {
    const cols = store.users['cols'];
    await cols.settings.updateOne({ _id: 'app' }, { $unset: { chat: '' } });
    const older = new SettingsService(cols);
    await older.load();
    expect(older.switches.chat()).toEqual(ALL_ON);
    expect((await older.view()).chat).toEqual(ALL_ON);
    await cols.settings.updateOne({ _id: 'app' }, { $set: { chat: { quick: false } } });
    const partial = new SettingsService(cols);
    await partial.load();
    expect(partial.switches.chat()).toEqual({ room: true, quick: false, dm: true, voice: true, cupVoice: true });
    expect(partial.switches.publicView().chat).toEqual({ room: true, quick: false, dm: true, voice: true, cupVoice: true });
  });
});
