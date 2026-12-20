import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay, istWeek } from '../src/days.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { ADMIN_ROOM_TEXT, type AdminRoomsResponse, type RoomKickedEvent, type RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_admin_rooms_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-rooms';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(10);
  }
}

interface Client {
  socket: Socket;
  state: RoomView | null;
  kicked: RoomKickedEvent[];
}
type Ack = { ok: boolean; code?: string; token?: string; error?: string };

describe.skipIf(!MONGO)('admin live rooms', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let mongo: MongoClient;
  let adminToken = '';
  let adminId = '';
  let userToken = '';
  const clients: Client[] = [];

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    mongo = new MongoClient(MONGO!);
    await mongo.connect();
    const boss = await register('rooms_boss', 'Boss');
    adminToken = boss.body.token;
    adminId = boss.body.user.id;
    userToken = (await register('rooms_user', 'Plain')).body.token;
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'rooms_boss' }).expect(200);
  });

  afterAll(async () => {
    for (const c of clients) c.socket.disconnect();
    server.close();
    await mongo.close();
    // the store closes before its database is dropped
    await store.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  function register(username: string, displayName: string) {
    return api().post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName });
  }

  async function socketClient(token?: string): Promise<Client> {
    const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: token ? { token } : {} }), state: null, kicked: [] };
    c.socket.on('state', (s: RoomView) => (c.state = s));
    c.socket.on('room:kicked', (k: RoomKickedEvent) => c.kicked.push(k));
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    clients.push(c);
    return c;
  }
  const send = (c: Client, event: string, payload: object = {}) => c.socket.timeout(3000).emitWithAck(event, payload) as Promise<Ack>;

  /** today's and this week's missions already done, so exact coin sums aren't moved by a mission */
  async function noMissionPay(...usernames: string[]) {
    const done = (ids: string[]) => ids.map((id) => ({ id, progress: 99, done: true }));
    const missions = { rev: 1, day: istDay(), daily: done(['d-games3', 'd-win1', 'd-friend1']), week: istWeek(), weekly: done(['w-games15', 'w-wins5', 'w-friend5']) };
    await mongo.db(DB).collection('users').updateMany({ username: { $in: usernames } }, { $set: { missions } });
  }

  /** two logged-in players in a staked Bluff game that is running; host first */
  async function stakedGame(a: string, b: string) {
    const ra = await register(a, a);
    const rb = await register(b, b);
    await noMissionPay(a, b);
    const host = await socketClient(ra.body.token);
    const other = await socketClient(rb.body.token);
    const { code } = await send(host, 'room:create', {});
    expect((await send(other, 'room:join', { code })).ok).toBe(true);
    await until(() => host.state?.players.length === 2);
    expect(await send(host, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 })).toEqual({ ok: true });
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => host.state?.phase === 'playing' && other.state?.phase === 'playing');
    return { host, other, code: code!, tokens: [ra.body.token as string, rb.body.token as string] };
  }

  const coinsOf = async (token: string) => (await api().get('/api/me').set(bearer(token))).body.user.coins as number;
  const list = async () => (await api().get('/api/admin/rooms').set(bearer(adminToken)).expect(200)).body as AdminRoomsResponse;
  const auditLines = async () => (await mongo.db(DB).collection('admin_audit').find({ action: 'room' }).sort({ at: 1 }).toArray()) as unknown as { by: unknown; byName: string; changes: string[] }[];

  it('needs a login (401) and the admin role (403) for every rooms route', async () => {
    expect((await api().get('/api/admin/rooms')).status).toBe(401);
    expect((await api().get('/api/admin/rooms').set(bearer(userToken))).status).toBe(403);
    expect((await api().post('/api/admin/rooms/ABCD/close').set(bearer(userToken))).status).toBe(403);
    expect((await api().post('/api/admin/rooms/ABCD/remove').set(bearer(userToken)).send({ playerId: 'aaaaaaaaaaaa' })).status).toBe(403);
    expect((await api().get('/api/admin/rooms').set(bearer(adminToken))).status).toBe(200);
    // a room that isn't open, or a player who isn't in it
    expect((await api().post('/api/admin/rooms/QQQQ/close').set(bearer(adminToken))).status).toBe(404);
    expect((await api().post('/api/admin/rooms/QQQQ/remove').set(bearer(adminToken)).send({ playerId: 'aaaaaaaaaaaa' })).status).toBe(404);
  });

  it('lists every open room, playing first, with its seats and never a PIN, token or address', async () => {
    const guest = await socketClient();
    const lobby = await send(guest, 'room:create', { name: 'Gita' });
    expect(await send(guest, 'room:pin', { pin: '4321' })).toEqual({ ok: true });
    const { host, code } = await stakedGame('list_a', 'list_b');
    const body = await list();
    expect(Date.parse(body.at)).toBeGreaterThan(0);
    const codes = body.rooms.map((r) => r.code);
    expect(codes.indexOf(code)).toBeLessThan(codes.indexOf(lobby.code!));
    const phases = body.rooms.map((r) => (r.phase === 'playing' ? 0 : 1));
    expect(phases).toEqual([...phases].sort());

    const playing = body.rooms.find((r) => r.code === code)!;
    expect(Object.keys(playing).sort()).toEqual(['code', 'game', 'locked', 'openedAt', 'phase', 'ranked', 'seats', 'stake', 'startedAt', 'watcherList', 'watchers']);
    expect(playing).toMatchObject({ game: 'bluff', phase: 'playing', stake: 100, ranked: false, locked: false, watchers: 0 });
    expect(Date.parse(playing.startedAt!)).toBeGreaterThanOrEqual(Date.parse(playing.openedAt!));
    expect(playing.seats.map((s) => [s.name, s.bot, s.host, s.connected, s.away])).toEqual([
      ['list_a', false, true, true, false],
      ['list_b', false, false, true, false],
    ]);
    expect(playing.seats[0].id).toBe(host.state!.meId);
    expect(playing.seats[0].accountId).toMatch(/^[a-f0-9]{24}$/);

    const locked = body.rooms.find((r) => r.code === lobby.code)!;
    expect(locked).toMatchObject({ game: 'bluff', phase: 'lobby', stake: 0, locked: true, startedAt: null, watchers: 0 });
    expect(locked.seats).toEqual([expect.objectContaining({ name: 'Gita', accountId: null, bot: false, host: true, connected: true })]);
    for (const r of body.rooms) for (const s of r.seats) expect(Object.keys(s).sort()).toEqual(['accountId', 'away', 'bot', 'connected', 'host', 'id', 'name']);
    for (const r of body.rooms) for (const w of r.watcherList ?? []) expect(Object.keys(w).sort()).toEqual(['accountId', 'byChoice', 'connected', 'id', 'name']);

    const text = JSON.stringify(body);
    expect(text).not.toContain('4321');
    for (const c of [lobby.code!, code]) for (const m of server.rooms.get(c).members) expect(text).not.toContain(m.token);
    for (const bad of ['127.0.0.1', '::1', 'token', 'pin']) expect(text).not.toContain(bad);
  });

  it('lets an admin watch any room, PIN-locked and mid-game, as a watcher only; nobody else can', async () => {
    const { host, code } = await stakedGame('watch_a', 'watch_b');
    expect(await send(host, 'room:pin', { pin: '9876' })).toEqual({ ok: true });
    const plain = await socketClient(userToken);
    expect((await send(plain, 'admin:watch', { code })).error).toBe('Admins only');
    const guest = await socketClient();
    expect((await send(guest, 'admin:watch', { code })).error).toBe('Admins only');

    const boss = await socketClient(adminToken);
    const res = await send(boss, 'admin:watch', { code });
    expect(res).toMatchObject({ ok: true, code });
    expect(res.token).toMatch(/^[a-f0-9]{32}$/);
    await until(() => boss.state?.code === code);
    expect(boss.state!.phase).toBe('playing');
    expect(boss.state!.players.map((p) => p.id)).not.toContain(boss.state!.meId);
    expect(boss.state!.watchers.map((w) => w.name)).toEqual(['Boss']);
    expect((await list()).rooms.find((r) => r.code === code)!.watchers).toBe(1);
    // the seat token works with the usual rejoin, and asking again keeps the same seat
    expect(await send(boss, 'room:rejoin', { code, token: res.token })).toEqual({ ok: true, code });
    expect((await send(boss, 'admin:watch', { code })).token).toBe(res.token);
    // watching another room gives this one up
    const other = await send(guest, 'room:create', { name: 'Hari' });
    expect((await send(boss, 'admin:watch', { code: other.code })).ok).toBe(true);
    await until(() => boss.state?.code === other.code);
    expect(server.rooms.get(code).members.some((m) => m.userId === adminId)).toBe(false);
    expect(await send(boss, 'room:leave')).toEqual({ ok: true });
  });

  /** the saved games of a room, once its save has landed */
  async function savedGames(code: string) {
    const col = mongo.db(DB).collection('games');
    for (let i = 0; i < 100; i++) {
      const docs = await col.find({ roomCode: code }).toArray();
      if (docs.length > 0) return docs;
      await wait(30);
    }
    return [];
  }

  it('closes a staked running game for everyone: no coins or stats move, the game is saved as stopped, and it is audited', async () => {
    const { host, other, code, tokens } = await stakedGame('close_a', 'close_b');
    const before = await Promise.all(tokens.map(coinsOf));
    const boss = await socketClient(adminToken);
    expect((await send(boss, 'admin:watch', { code })).ok).toBe(true);

    await api().post(`/api/admin/rooms/${code}/close`).set(bearer(adminToken)).expect(200);
    await until(() => host.kicked.length === 1 && other.kicked.length === 1 && boss.kicked.length === 1);
    expect(host.kicked[0]).toEqual({ code, admin: 'closed' });
    expect(ADMIN_ROOM_TEXT.closed).toBe('This room was closed by an admin.');
    expect((await list()).rooms.map((r) => r.code)).not.toContain(code);
    expect(() => server.rooms.get(code)).toThrow();
    // a second close finds nothing
    expect((await api().post(`/api/admin/rooms/${code}/close`).set(bearer(adminToken))).status).toBe(404);

    const games = await savedGames(code);
    expect(games).toHaveLength(1);
    expect(games[0]).toMatchObject({ status: 'ended_early', stake: 100, pot: 0, winnerName: null });
    expect(games[0].players.map((p: { coinChange: number; won: boolean }) => [p.coinChange, p.won])).toEqual([
      [0, false],
      [0, false],
    ]);
    await wait(100);
    // the stake held at the start came back: nobody is down a coin
    expect(await Promise.all(tokens.map(coinsOf))).toEqual(before.map((c) => c + 100));
    for (const t of tokens) expect((await api().get('/api/me').set(bearer(t))).body.user.stats).toMatchObject({ gamesPlayed: 0, wins: 0, losses: 0 });

    // the old seat is gone: moves are refused and a new room opens straight away
    expect((await send(host, 'game:pass')).error).toBe('You were removed from this room');
    expect((await send(other, 'room:create', {})).ok).toBe(true);
    expect((await send(boss, 'room:create', {})).ok).toBe(true);

    const line = (await auditLines()).at(-1)!;
    expect(line.byName).toBe('Boss');
    expect(String(line.by)).toBe(adminId);
    expect(line.changes).toEqual([`Closed room ${code} (Bluff, playing, stake 100, 3 people)`]);
    // the Switches tab's audit list shows it too
    const settings = (await api().get('/api/admin/settings').set(bearer(adminToken)).expect(200)).body as { audit: { action: string; changes: string[] }[] };
    expect(settings.audit[0]).toMatchObject({ action: 'room', changes: line.changes });
  });

  it('removes one player like a host kick: they pay nothing, are told why, and it is audited', async () => {
    const { host, other, code, tokens } = await stakedGame('remove_a', 'remove_b');
    const before = await Promise.all(tokens.map(coinsOf));
    const otherId = other.state!.meId;
    const otherAccount = (await api().get('/api/me').set(bearer(tokens[1]))).body.user.id as string;
    expect((await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(adminToken)).send({})).status).toBe(400);
    expect((await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(userToken)).send({ playerId: otherId })).status).toBe(403);

    await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(adminToken)).send({ playerId: otherId }).expect(200);
    await until(() => other.kicked.length === 1 && host.state?.phase === 'over');
    expect(other.kicked[0]).toEqual({ code, admin: 'removed' });
    expect(host.kicked).toEqual([]);
    expect(host.state!.players.map((p) => p.id)).not.toContain(otherId);
    expect((await send(other, 'game:pass')).error).toBe('You were removed from this room');

    // the removed player is marked as removed in the saved game and pays no stake
    const games = await savedGames(code);
    const removed = games[0].players.find((p: { name: string }) => p.name === 'remove_b');
    expect(removed).toMatchObject({ kicked: true, coinChange: 0, won: false });
    await wait(100);
    // the stake held at the start came back: nobody is down a coin
    expect(await Promise.all(tokens.map(coinsOf))).toEqual(before.map((c) => c + 100));
    expect((await send(other, 'room:create', {})).ok).toBe(true);
    expect((await auditLines()).at(-1)!.changes).toEqual([`Removed remove_b (account ${otherAccount}) from room ${code}`]);

    // the host can be removed too; a room with no person left closes
    await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(adminToken)).send({ playerId: host.state!.meId }).expect(200);
    await until(() => host.kicked.length === 1);
    expect(host.kicked[0]).toEqual({ code, admin: 'removed' });
    expect((await list()).rooms.map((r) => r.code)).not.toContain(code);
  });

  it('lists who is watching and removes a watcher like a seat, audited as a watcher', async () => {
    const a = await socketClient();
    const b = await socketClient();
    const { code } = await send(a, 'room:create', { name: 'Uma' });
    expect((await send(b, 'room:join', { code, name: 'Wali', watch: true })).ok).toBe(true);
    await until(() => a.state?.watchers.length === 1);
    const row = (await list()).rooms.find((r) => r.code === code)!;
    expect(row.watchers).toBe(1);
    expect(row.seats.map((s) => s.name)).toEqual(['Uma']);
    expect(row.watcherList).toEqual([{ id: b.state!.meId, name: 'Wali', accountId: null, connected: true, byChoice: true }]);
    await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(adminToken)).send({ playerId: b.state!.meId }).expect(200);
    await until(() => b.kicked.length === 1 && a.state?.watchers.length === 0);
    expect(b.kicked[0]).toEqual({ code, admin: 'removed' });
    expect(a.kicked).toEqual([]);
    const after = (await list()).rooms.find((r) => r.code === code)!;
    expect(after).toMatchObject({ watchers: 0, watcherList: [] });
    expect(after.seats.map((s) => s.name)).toEqual(['Uma']);
    expect((await auditLines()).at(-1)!.changes).toEqual([`Removed watcher Wali (guest) from room ${code}`]);
  });

  it('removes a guest from a lobby and hands the host role on', async () => {
    const a = await socketClient();
    const b = await socketClient();
    const { code } = await send(a, 'room:create', { name: 'Uma' });
    expect((await send(b, 'room:join', { code, name: 'Vik' })).ok).toBe(true);
    await until(() => a.state?.players.length === 2);
    await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(adminToken)).send({ playerId: a.state!.meId }).expect(200);
    await until(() => a.kicked.length === 1 && b.state?.players.length === 1);
    expect(b.state!.hostId).toBe(b.state!.meId);
    expect((await auditLines()).at(-1)!.changes).toEqual([`Removed Uma (guest) from room ${code}`]);
  });
});
