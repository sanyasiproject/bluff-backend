import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { SettingsService } from '../src/services/settings.js';
import { createStore, type Store } from '../src/services/store.js';
import { parseSettingsPatch, Switches } from '../src/switches.js';
import { GAME_CATALOG, SETTINGS_EVENT, type AdminSettingsResponse, type PublicSettings, type RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_switches_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-switches';
const GAMES = GAME_CATALOG.map((g) => g.kind);

type Client = { socket: Socket; state: RoomView | null; settings: PublicSettings[] };
type Res = { ok: boolean; error?: string; code?: string; token?: string };

describe('remote switches: parsing and the public view', () => {
  it('refuses unknown games, fields, bad option defaults, bad banners and empty patches', () => {
    const bad = [
      {},
      { foo: 1 },
      { games: { nope: { enabled: false } } },
      { games: { ludo: { enabled: 'no' } } },
      { games: { ludo: { colour: true } } },
      { games: { ludo: { defaults: { mode: 'turbo' } } } },
      { games: { ludo: { defaults: { size: 1 } } } },
      { games: { snakes: { defaults: { mode: 'quick' } } } },
      { banner: { text: '', kind: 'info' } },
      { banner: { text: 'hi', kind: 'loud' } },
      { banner: { text: 'hi', kind: 'info', until: Date.now() - 1 } },
      { banner: { text: 'x'.repeat(201), kind: 'info' } },
      { maintenance: { on: 'yes' } },
    ];
    for (const b of bad) expect(() => parseSettingsPatch(b), JSON.stringify(b)).toThrow();
  });

  it('keeps valid parts, strips markup, and null clears defaults and the banner', () => {
    expect(parseSettingsPatch({ games: { ludo: { enabled: false, isNew: null, defaults: { mode: 'quick', time: 5 } } } })).toEqual({
      games: { ludo: { enabled: false, isNew: null, defaults: { mode: 'quick', time: 5 } } },
    });
    expect(parseSettingsPatch({ banner: { text: ' <b>Hi</b>  all ', textHi: 'नमस्ते', kind: 'warn' } }).banner).toEqual({ text: 'Hi all', textHi: 'नमस्ते', kind: 'warn' });
    expect(parseSettingsPatch({ banner: null })).toEqual({ banner: null });
    expect(parseSettingsPatch({ games: { ludo: { defaults: null } } }).games?.ludo?.defaults).toEqual({});
  });

  it('every game is on by default; NEW follows the catalog unless overridden; an expired banner is left out', () => {
    const sw = new Switches();
    const v = sw.publicView();
    expect(Object.keys(v.games).sort()).toEqual([...GAMES].sort());
    expect(Object.values(v.games).every((g) => g.enabled && !g.hidden)).toBe(true);
    expect(v.games.ludo.isNew).toBe(!!GAME_CATALOG.find((g) => g.kind === 'ludo')!.isNew);
    const { next, changes } = sw.preview({ games: { ludo: { isNew: false } }, banner: { text: 'Soon', kind: 'info', until: 2_000 } });
    expect(changes).toEqual(['games.ludo.isNew: – → false', 'banner: – → {"text":"Soon","kind":"info","until":2000}']);
    sw.set(next);
    expect(sw.publicView(1_000).games.ludo.isNew).toBe(false);
    expect(sw.publicView(1_000).banner?.text).toBe('Soon');
    expect(sw.publicView(3_000).banner).toBeNull();
    expect(sw.preview({ games: { ludo: { isNew: false } } }).changes).toEqual([]);
  });

  it('GET /api/settings works on a guest-only server too', async () => {
    const server = createBluffServer({});
    const res = await request(server.app).get('/api/settings').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect((res.body as PublicSettings).maintenance.on).toBe(false);
    server.close();
  });
});

describe.skipIf(!MONGO)('remote switches over the API and sockets', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let admin = '';
  let player = '';
  const opened: Client[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    const reg = (username: string, displayName: string) => request(server.app).post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName });
    admin = (await reg('switch_boss', 'Boss')).body.token;
    player = (await reg('switch_player', 'Pia')).body.token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'switch_boss' }).expect(200);
  });

  afterAll(async () => {
    opened.forEach((c) => c.socket.disconnect());
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  async function client(): Promise<Client> {
    const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: GAMES } }), state: null, settings: [] };
    c.socket.on('state', (s: RoomView) => (c.state = s));
    c.socket.on(SETTINGS_EVENT, (s: PublicSettings) => c.settings.push(s));
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    opened.push(c);
    return c;
  }
  const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(3000).emitWithAck(event, payload);
  async function until(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  const put = (body: object, token = admin) => request(server.app).put('/api/admin/settings').set('Authorization', `Bearer ${token}`).send(body);

  it('needs an admin; refuses bad bodies with 400', async () => {
    expect((await request(server.app).put('/api/admin/settings').send({ maintenance: { on: true } })).status).toBe(401);
    expect((await put({ maintenance: { on: true } }, player)).status).toBe(403);
    const res = await put({ games: { ludo: { defaults: { mode: 'turbo' } } } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('mode');
  });

  it('saves, audits who changed what, and pushes settings:update to every socket', async () => {
    const watcher = await client();
    await until(() => watcher.settings.length === 1);
    const res = await put({ games: { ludo: { enabled: false }, snakes: { hidden: true, isNew: false } }, banner: { text: '<i>Diwali</i> bonus', textHi: 'दिवाली', kind: 'info' } }).expect(200);
    const body = res.body as AdminSettingsResponse;
    expect(body.settings.games.ludo.enabled).toBe(false);
    expect(body.settings.games.snakes).toMatchObject({ enabled: true, hidden: true, isNew: false });
    expect(body.settings.banner).toEqual({ text: 'Diwali bonus', textHi: 'दिवाली', kind: 'info' });
    expect(body.settings.updatedBy).toBe('Boss');
    expect(body.audit[0]).toMatchObject({ by: 'Boss', action: 'settings' });
    expect(body.audit[0].changes).toEqual(expect.arrayContaining(['games.ludo.enabled: true → false', 'games.snakes.hidden: false → true']));
    await until(() => watcher.settings.length === 2);
    expect(watcher.settings[1].games.ludo.enabled).toBe(false);
    expect(watcher.settings[1].games.snakes).toMatchObject({ hidden: true, isNew: false });
    // nothing changed: no audit line, no push
    expect((await put({ games: { ludo: { enabled: false } } }).expect(200)).body.audit).toHaveLength(1);
    const pub = (await request(server.app).get('/api/settings').expect(200)).body as PublicSettings;
    expect(pub.games.ludo.enabled).toBe(false);
    expect(pub.banner?.text).toBe('Diwali bonus');
    const audit = await store.users['cols'].adminAudit.find({}).toArray();
    expect(audit).toHaveLength(1);
    expect(audit[0].byName).toBe('Boss');
    // loaded again at boot
    const again = new SettingsService(store.users['cols']);
    await again.load();
    expect(again.switches.gameOf('snakes').hidden).toBe(true);
    expect(again.switches.enabled('ludo')).toBe(false);
  });

  it('a disabled game: no new rooms and no switching to it; a hidden game is still joinable by code', async () => {
    const host = await client();
    const made = await send(host, 'room:create', { name: 'Host', game: 'ludo' });
    expect(made.ok).toBe(false);
    expect(made.error).toContain('Ludo is switched off');
    const hidden = await send(host, 'room:create', { name: 'Host', game: 'snakes' });
    expect(hidden.ok).toBe(true);
    const friend = await client();
    expect(await send(friend, 'room:join', { code: hidden.code, name: 'Friend' })).toMatchObject({ ok: true });
    const sw = await send(host, 'room:config', { game: 'ludo', decks: 1, bluffRule: 'one', stake: 0 });
    expect(sw.error).toContain('switched off');
    expect(await send(host, 'room:config', { game: 'dots', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
  });

  it('a game switched off mid-game finishes, but no new one starts', async () => {
    const host = await client();
    const made = await send(host, 'room:create', { name: 'Host' });
    const other = await client();
    await send(other, 'room:join', { code: made.code, name: 'Other' });
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => host.state?.phase === 'playing');
    await put({ games: { bluff: { enabled: false } } }).expect(200);
    expect(host.state?.phase).toBe('playing');
    expect(await send(host, 'room:lobby')).toEqual({ ok: true });
    await until(() => host.state?.phase === 'lobby');
    const again = await send(host, 'room:start');
    expect(again.error).toContain('Bluff is switched off');
    await put({ games: { bluff: { enabled: true } } }).expect(200);
    expect(await send(host, 'room:start')).toEqual({ ok: true });
  });

  it('maintenance: no new rooms or joins, rejoins still work', async () => {
    const host = await client();
    const made = await send(host, 'room:create', { name: 'Host' });
    await put({ maintenance: { on: true, text: 'Back at 6' } }).expect(200);
    const late = await client();
    expect((await send(late, 'room:create', { name: 'Late' })).error).toContain('maintenance');
    expect((await send(late, 'room:join', { code: made.code, name: 'Late' })).error).toContain('maintenance');
    host.socket.disconnect();
    const back = await client();
    expect(await send(back, 'room:rejoin', { code: made.code, token: made.token })).toMatchObject({ ok: true });
    expect(back.settings.at(-1)?.maintenance).toEqual({ on: true, text: 'Back at 6' });
    await put({ maintenance: { on: false } }).expect(200);
    expect((await send(late, 'room:create', { name: 'Late' })).ok).toBe(true);
  });

  it("a game's option defaults go into new rooms", async () => {
    await put({ games: { ludo: { enabled: true, defaults: { mode: 'quick' } } } }).expect(200);
    const host = await client();
    expect((await send(host, 'room:create', { name: 'Host', game: 'ludo' })).ok).toBe(true);
    await until(() => host.state?.config.game === 'ludo');
    expect(host.state?.config.opts).toMatchObject({ mode: 'quick' });
    const pub = (await request(server.app).get('/api/settings').expect(200)).body as PublicSettings;
    expect(pub.games.ludo.defaults).toEqual({ mode: 'quick' });
    await put({ games: { ludo: { defaults: null } } }).expect(200);
    expect(((await request(server.app).get('/api/settings')).body as PublicSettings).games.ludo.defaults).toBeUndefined();
  });

  it('GET /api/admin/settings returns the settings with the audit log', async () => {
    const res = await request(server.app).get('/api/admin/settings').set('Authorization', `Bearer ${admin}`).expect(200);
    const body = res.body as AdminSettingsResponse;
    expect(body.settings.guestsAllowed).toBe(true);
    expect(body.audit.length).toBeGreaterThan(3);
    expect(body.audit[0].changes[0]).toContain('games.ludo.defaults');
  });
});
