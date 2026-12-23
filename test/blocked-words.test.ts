import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BLOCKED_ONE_LETTER, BlockedWords, normalizeForBlock } from '../src/blockedWords.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { parseSettingsPatch, Switches } from '../src/switches.js';
import { parseBig } from '../src/validate.js';
import {
  BIG_MAX,
  BLOCKED_MASK,
  BLOCKED_NAME_TEXT,
  BLOCKED_NAME_WARNING,
  type AdminSettingsResponse,
  type AdminUserChangeResponse,
  type DmHistoryResponse,
  type PublicSettings,
  type PublicUser,
  type RoomMessage,
  type RoomView,
} from '../src/types.js';

describe('blocked words: normalizing and masking', () => {
  it('sees through look-alikes, spacing and stretched letters', () => {
    expect(normalizeForBlock('B@d')).toBe('bad');
    expect(normalizeForBlock('b.a.d')).toBe('bad');
    expect(normalizeForBlock('baaad')).toBe('bad');
    expect(normalizeForBlock('B A D!!')).toBe('bad');
    expect(normalizeForBlock('5h1t')).toBe('shit');
    expect(normalizeForBlock('b​ad')).toBe('bad');
    // 8 is not a look-alike
    expect(normalizeForBlock('8ad')).toBe('8ad');
    // full-width, Cyrillic and Greek look-alikes
    expect(normalizeForBlock('ｂａｄ')).toBe('bad');
    expect(normalizeForBlock('bаd')).toBe('bad');
    expect(normalizeForBlock('ΒΑD')).toBe('bad');
  });

  it('look-alike letters from other scripts are still blocked and masked in place', () => {
    const w = new BlockedWords();
    w.set(['bad']);
    for (const t of ['ｂａｄ', 'bаd', 'Вad']) expect(w.hasBlocked(t), t).toBe(true);
    expect(w.mask('so ｂａｄ ok')).toBe(`so ${BLOCKED_MASK} ok`);
  });

  it('finds words however they are written, and leaves clean text alone', () => {
    const w = new BlockedWords();
    w.set(['bad', 'गंदा']);
    for (const t of ['B@d', 'b.a.d', 'baaad', 'so bad', 'xBADx', 'tum गंदा ho', 'गं दा']) expect(w.hasBlocked(t), t).toBe(true);
    for (const t of ['8ad', 'good', 'b a', 'गंद']) expect(w.hasBlocked(t), t).toBe(false);
    expect(new BlockedWords().hasBlocked('bad')).toBe(false);
  });

  it('sees through marks and blanks put on or between the letters, and leaves Indian vowel signs alone', () => {
    const w = new BlockedWords();
    w.set(['bad', '\u0917\u0902\u0926\u093e']);
    // struck through, unseen joiners and fillers between the letters, an accent
    for (const between of ['\u0336', '\u034f', '\ufe0f', '\u3164', '\uffa0', '\u115f', '\u20e3', '\u0301', '\u200b', '\u200d']) {
      const typed = [...'bad'].join(between) + between;
      expect(w.hasBlocked(typed), escape(between)).toBe(true);
      expect(w.mask(`so ${typed} ok`).startsWith(`so ${BLOCKED_MASK}`), escape(between)).toBe(true);
    }
    expect(w.hasBlocked('\u0917\u0902\u0336\u0926\u093e\u0336')).toBe(true);
    // another vowel sign is another word, and emoji stay as they are
    for (const t of ['\u0917\u0902\u0926\u0940', '\u2764\ufe0f 1\ufe0f\u20e3 ok', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}']) expect(w.mask(t), t).toBe(t);
  });

  it('a big message shows something, reads one way, and has no pile of marks', () => {
    expect(parseBig('  Well \n played ')).toBe('Well played');
    // the line can't be turned around or padded with nothing
    expect(parseBig('\u202edab')).toBe('dab');
    expect(parseBig('b\u034fa\u2066d')).toBe('bad');
    for (const nothing of ['\u200b', '\u3164', '\u2800', '\u202e \u2069', '\u200d', '\u0336\u0336']) expect(() => parseBig(nothing), escape(nothing)).toThrow('Type a message first');
    expect(parseBig(`a${'\u0336'.repeat(39)}`)).toBe(`a${'\u0336'.repeat(3)}`);
    // Hindi and emoji are as typed
    for (const t of ['\u0939\u092e\u093e\u0930\u0940 \u092c\u093e\u0930\u0940 \u0939\u0948, \u091c\u093c\u094b\u0902 \u0915\u094d\u200d\u0937', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467} 1\ufe0f\u20e3 \u2764\ufe0f', '\u{1f1ee}\u{1f1f3}!']) expect(parseBig(t), t).toBe(t);
    expect(parseBig('\u{1f389}'.repeat(BIG_MAX))).toHaveLength(BIG_MAX * 2);
    expect(() => parseBig('x'.repeat(BIG_MAX + 1))).toThrow(`up to ${BIG_MAX} characters`);
    for (const bad of [undefined, null, 5, {}, '']) expect(() => parseBig(bad)).toThrow('Type a message first');
  });

  it('masks only the matched span and keeps the rest as typed', () => {
    const w = new BlockedWords();
    w.set(['bad', 'gaali']);
    expect(w.mask('you are b.a.d, ok?')).toBe(`you are ${BLOCKED_MASK}, ok?`);
    expect(w.mask('Baaad day')).toBe(`${BLOCKED_MASK} day`);
    expect(w.mask('bad and gaali here')).toBe(`${BLOCKED_MASK} and ${BLOCKED_MASK} here`);
    expect(w.mask('8ad is fine')).toBe('8ad is fine');
    expect(w.mask('tum गंदा ho')).toBe('tum गंदा ho');
    w.set(['गंदा']);
    expect(w.mask('tum गंदा ho')).toBe(`tum ${BLOCKED_MASK} ho`);
  });

  it('a word with a double letter needs the double: "ass" never blocks Asha', () => {
    const w = new BlockedWords();
    w.set(['ass', 'gaali']);
    for (const t of ['Asha', 'Ashok', 'Vikas', 'Jasmine', 'was sad', 'as soon as possible', 'has some', 'gali']) {
      expect(w.hasBlocked(t), t).toBe(false);
      expect(w.mask(t), t).toBe(t);
    }
    for (const t of ['ass', 'ASSS', 'a55', 'a$$', 'a.s.s', 'a s s', 'aa sss', 'gaaali']) expect(w.hasBlocked(t), t).toBe(true);
    expect(w.mask('you a.s.s, ok')).toBe(`you ${BLOCKED_MASK}, ok`);
    expect(w.mask('asss hole')).toBe(`${BLOCKED_MASK} hole`);
    // both spellings can be on the list at once
    w.set(['ass', 'as']);
    expect(w.hasBlocked('Asha')).toBe(true);
  });

  it('the settings patch cleans the list and refuses bad ones', () => {
    expect(parseSettingsPatch({ blockedWords: [' Bad ', 'bad', '', 'Gaali'] })).toEqual({ blockedWords: ['bad', 'gaali'] });
    expect(parseSettingsPatch({ blockedWords: [] })).toEqual({ blockedWords: [] });
    expect(() => parseSettingsPatch({ blockedWords: ['a'] })).toThrow('Each blocked word is 2 to 30 characters');
    expect(() => parseSettingsPatch({ blockedWords: ['x'.repeat(31)] })).toThrow('Each blocked word is 2 to 30 characters');
    // one letter once folded would match almost every name and chat line
    for (const one of ['aa', '11', 'a.a', '4a']) expect(() => parseSettingsPatch({ blockedWords: [one] }), one).toThrow(BLOCKED_ONE_LETTER);
    expect(() => parseSettingsPatch({ blockedWords: Array.from({ length: 301 }, (_, i) => `w${i}`) })).toThrow('Up to 300 blocked words');
    expect(() => parseSettingsPatch({ blockedWords: 'bad' })).toThrow();
    expect(() => parseSettingsPatch({ blockedWords: [1] })).toThrow();
  });

  it('a change is one audit line with what was added and removed; players never see the list', () => {
    const sw = new Switches();
    const first = sw.preview({ blockedWords: ['bad', 'gaali'] });
    expect(first.changes).toEqual(['blockedWords: +2 (bad, gaali) −0 ()']);
    sw.set(first.next);
    expect(sw.words.hasBlocked('b.a.d')).toBe(true);
    expect(sw.preview({ blockedWords: ['gaali', 'bad'] }).changes).toEqual([]);
    expect(sw.preview({ blockedWords: ['gaali', 'ullu'] }).changes).toEqual(['blockedWords: +1 (ullu) −1 (bad)']);
    expect(JSON.stringify(sw.publicView())).not.toContain('gaali');
  });
});

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_blocked_words_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-blocked-words';

type Res = { ok: boolean; error?: string; code?: string };

describe.skipIf(!MONGO)('blocked words over the API and sockets, admin renames', () => {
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
    admin = (await account('words_boss')).token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'words_boss' }).expect(200);
    const saved = await api().put('/api/admin/settings').set(bearer(admin)).send({ blockedWords: ['Bad', 'gaali'] });
    expect(saved.status).toBe(200);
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
  let made = 0;
  async function account(username = `words_${++made}`, displayName?: string) {
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1', ...(displayName ? { displayName } : {}) });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  async function client(token?: string): Promise<{ s: Socket; view: () => RoomView | null }> {
    const s = connect(url, { transports: ['websocket'], forceNew: true, auth: token ? { token } : {} });
    let last: RoomView | null = null;
    s.on('state', (v: RoomView) => (last = v));
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    sockets.push(s);
    return { s, view: () => last };
  }
  const send = (s: Socket, event: string, payload: object = {}): Promise<Res> => s.timeout(3000).emitWithAck(event, payload);
  async function until(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('admins see the list and its audit line; players and the public settings never do', async () => {
    const body = (await api().get('/api/admin/settings').set(bearer(admin)).expect(200)).body as AdminSettingsResponse;
    expect(body.settings.blockedWords).toEqual(['bad', 'gaali']);
    expect(body.audit[0].changes).toEqual(['blockedWords: +2 (bad, gaali) −0 ()']);
    const pub = (await api().get('/api/settings').expect(200)).body as PublicSettings;
    expect(JSON.stringify(pub)).not.toContain('gaali');
    const player = await account();
    expect((await api().get('/api/admin/settings').set(bearer(player.token))).status).toBe(403);
    expect((await api().put('/api/admin/settings').set(bearer(admin)).send({ blockedWords: ['x'] })).body.error).toBe('Each blocked word is 2 to 30 characters');
  });

  it('sign-up and own renames with a blocked word are refused; usernames are not checked', async () => {
    const res = await api().post('/api/auth/register').send({ username: 'words_signup', password: 'secret-pass-1', displayName: 'B.a.d Boy' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(BLOCKED_NAME_TEXT);
    // the username alone is fine (the display name comes from it but is checked too)
    expect((await api().post('/api/auth/register').send({ username: 'gaali_fan', password: 'secret-pass-1', displayName: 'Fan' })).status).toBe(201);
    const p = await account();
    const own = await api().post('/api/me/name').set(bearer(p.token)).send({ displayName: 'Baaad Ravi' });
    expect(own.status).toBe(400);
    expect(own.body.error).toBe(BLOCKED_NAME_TEXT);
    expect((await api().post('/api/me/name').set(bearer(p.token)).send({ displayName: 'Good Ravi' })).status).toBe(200);
  });

  it('guests with a blocked name are refused at create and join', async () => {
    const a = await client();
    expect(await send(a.s, 'room:create', { name: 'G@@li' })).toMatchObject({ ok: false, error: BLOCKED_NAME_TEXT });
    const made = await send(a.s, 'room:create', { name: 'Asha' });
    expect(made.ok).toBe(true);
    const b = await client();
    expect(await send(b.s, 'room:join', { code: made.code, name: 'bad guy' })).toMatchObject({ ok: false, error: BLOCKED_NAME_TEXT });
    expect((await send(b.s, 'room:join', { code: made.code, name: 'Good guy' })).ok).toBe(true);
  });

  it('room chat and private messages are sent and kept masked', async () => {
    const a = await client();
    const made = await send(a.s, 'room:create', { name: 'Meena' });
    const heard: RoomMessage[] = [];
    a.s.on('room:msg', (m: RoomMessage) => heard.push(m));
    expect((await send(a.s, 'room:say', { text: 'you are b.a.d ok' })).ok).toBe(true);
    await until(() => heard.length === 1);
    expect(heard[0].text).toBe(`you are ${BLOCKED_MASK} ok`);
    const list = (await send(a.s, 'room:messages')) as Res & { messages: RoomMessage[] };
    expect(list.messages.map((m) => m.text)).toEqual([`you are ${BLOCKED_MASK} ok`]);
    expect(made.ok).toBe(true);

    const [x, y] = [await account(), await account()];
    expect((await api().post('/api/friends/request').set(bearer(x.token)).send({ username: y.username })).body.result).toBe('sent');
    expect((await api().post(`/api/friends/${x.id}/accept`).set(bearer(y.token))).status).toBe(204);
    const sent = await api().post(`/api/friends/${y.id}/messages`).set(bearer(x.token)).send({ text: 'GAALI here' });
    expect(sent.status).toBe(201);
    expect(sent.body.message.text).toBe(`${BLOCKED_MASK} here`);
    const thread = (await api().get(`/api/friends/${x.id}/messages`).set(bearer(y.token)).expect(200)).body as DmHistoryResponse;
    expect(thread.messages.map((m) => m.text)).toEqual([`${BLOCKED_MASK} here`]);
  });

  it('admin renames: allowed with a warning, nameWords kept for search, lock holds the name, seats show it live', async () => {
    const p = await account();
    const a = await client(p.token);
    const made = await send(a.s, 'room:create', {});
    expect(made.ok).toBe(true);
    await until(() => !!a.view());
    const rename = (body: object) => api().post(`/api/admin/users/${p.id}`).set(bearer(admin)).send(body);

    const warned = (await rename({ displayName: 'Bad Raja' }).expect(200)).body as AdminUserChangeResponse;
    expect(warned.user.displayName).toBe('Bad Raja');
    expect(warned.warning).toBe(BLOCKED_NAME_WARNING);
    await until(() => a.view()?.players[0]?.name === 'Bad Raja');

    const locked = (await rename({ displayName: 'Asha Rani', lockName: true }).expect(200)).body as AdminUserChangeResponse;
    expect(locked.warning).toBeUndefined();
    expect(locked.user.nameChangeAt).not.toBeNull();
    await until(() => a.view()?.players[0]?.name === 'Asha Rani');
    const doc = await store.users['cols'].users.findOne({ _id: new ObjectId(p.id) });
    expect(doc?.nameWords).toEqual(['asha rani', 'asha', 'rani']);
    const history = (await api().get(`/api/admin/users/${p.id}/history`).set(bearer(admin)).expect(200)).body.history as { detail?: string }[];
    expect(history[0].detail).toBe('Name: Bad Raja → Asha Rani (locked 60 days)');
    // the player has to wait now
    expect((await api().post('/api/me/name').set(bearer(p.token)).send({ displayName: 'Mine Again' })).status).toBe(409);
    expect((await rename({ displayName: 'x', lockName: 'yes' })).status).toBe(400);

    // their own rename reaches the room too
    const q = await account();
    const b = await client(q.token);
    expect((await send(b.s, 'room:join', { code: made.code })).ok).toBe(true);
    expect((await api().post('/api/me/name').set(bearer(q.token)).send({ displayName: 'New Ravi' })).status).toBe(200);
    await until(() => !!a.view()?.players.some((m) => m.name === 'New Ravi'));
  });
});
