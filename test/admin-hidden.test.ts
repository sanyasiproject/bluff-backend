import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MemberAccount } from '../src/models.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { roomCodec } from '../src/persist/classes.js';
import { MAX_MEMBERS, Room, RoomManager } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { ADMIN_WATCH_TEXT, DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, SEAT_SLOW_TEXT, type AdminRoomsResponse, type Announcement, type FriendsResponse, type RoomKickedEvent, type RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_admin_hidden_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-hidden';
/** the admin's names: unlike anything else a room sends, so finding one anywhere is a leak */
const BOSS = { username: 'zq_hidden_boss', displayName: 'Zorawar Q' };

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
  /** every event this app received, as JSON text */
  seen: string[];
  notes: Announcement[];
  kicked: RoomKickedEvent[];
}
type Ack = { ok: boolean; code?: string; token?: string; error?: string; pending?: boolean; messages?: unknown[] };

describe.skipIf(!MONGO)('a hidden admin (admin:watch, admin:show)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let adminToken = '';
  let adminId = '';
  const clients: Client[] = [];

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    const boss = await register(BOSS.username, BOSS.displayName);
    adminToken = boss.body.token;
    adminId = boss.body.user.id;
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: BOSS.username }).expect(200);
  });

  afterEach(() => {
    for (const c of clients.splice(0)) c.socket.disconnect();
  });

  afterAll(async () => {
    server.close();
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
    const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: token ? { token } : {} }), state: null, seen: [], notes: [], kicked: [] };
    c.socket.onAny((event: string, ...args: unknown[]) => c.seen.push(JSON.stringify([event, args])));
    c.socket.on('state', (s: RoomView) => (c.state = s));
    c.socket.on('announce', (n: Announcement) => c.notes.push(n));
    c.socket.on('room:kicked', (k: RoomKickedEvent) => c.kicked.push(k));
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    clients.push(c);
    return c;
  }
  const send = (c: Client, event: string, payload: object = {}) => c.socket.timeout(3000).emitWithAck(event, payload) as Promise<Ack>;

  /** nothing of the admin in anything these apps were sent: not the member id, the account id, the name or the username */
  function expectNoTrace(others: Client[], bossMemberId: string) {
    for (const c of others) {
      const text = c.seen.join('\n');
      for (const bad of [bossMemberId, adminId, BOSS.displayName, BOSS.username]) expect(text.includes(bad), `"${bad}" reached another app`).toBe(false);
    }
  }
  /** what the others see of the room's people, to compare before and after */
  const people = (c: Client) => ({ players: c.state!.players.map((p) => p.id), watchers: c.state!.watchers.map((w) => w.id), mates: c.state!.mates, hostId: c.state!.hostId, coHostId: c.state!.coHostId });
  const list = async () => (await api().get('/api/admin/rooms').set(bearer(adminToken)).expect(200)).body as AdminRoomsResponse;

  let n = 0;
  /** a lobby: an account hosting (the admin's friend), a guest playing and a guest watching */
  async function lobby() {
    const id = ++n;
    const pal = await register(`hid_pal_${id}`, `Pal${id}`);
    await api().post('/api/friends/request').set(bearer(pal.body.token)).send({ username: BOSS.username }).expect(200);
    await api().post(`/api/friends/${pal.body.user.id}/accept`).set(bearer(adminToken)).expect(204);
    const host = await socketClient(pal.body.token);
    const guest = await socketClient();
    const watcher = await socketClient();
    const { code } = await send(host, 'room:create', {});
    expect((await send(guest, 'room:join', { code, name: 'Gita' })).ok).toBe(true);
    expect((await send(watcher, 'room:join', { code, name: 'Wali', watch: true })).ok).toBe(true);
    await until(() => [host, guest, watcher].every((c) => c.state?.players.length === 2 && c.state.watchers.length === 1));
    return { host, guest, watcher, others: [host, guest, watcher], code: code!, palToken: pal.body.token as string, room: server.rooms.get(code!) };
  }
  const friendBoss = async (token: string) => ((await api().get('/api/friends').set(bearer(token)).expect(200)).body as FriendsResponse).friends.find((f) => f.username === BOSS.username)!;

  /** the admin comes in from the Admin section */
  async function enter(code: string) {
    const boss = await socketClient(adminToken);
    const res = await send(boss, 'admin:watch', { code });
    expect(res).toMatchObject({ ok: true, code });
    await until(() => boss.state?.code === code);
    return { boss, token: res.token!, id: boss.state!.meId };
  }

  it('comes in unseen: no note, no list, no count, nothing in anything the others are sent, and friends see them in no room', async () => {
    const { host, others, code, palToken, room } = await lobby();
    const before = others.map(people);
    const sent = others.map((c) => c.seen.length);
    const { boss, id } = await enter(code);

    // the admin's own view: themselves among the watchers, marked hidden
    expect(boss.state!.adminWatch).toEqual({ shown: false });
    expect(boss.state!.watchers.map((w) => w.name)).toEqual(['Wali', BOSS.displayName]);
    expect(boss.state!.players.map((p) => p.name)).toEqual([host.state!.players[0].name, 'Gita']);
    expect(boss.state!.seatId).toBeNull();
    // nobody else was sent anything at all, and their rooms read as before
    await wait(80);
    expect(others.map((c) => c.seen.length)).toEqual(sent);
    expect(others.map(people)).toEqual(before);
    for (const c of others) expect(c.state!.adminWatch).toBeUndefined();
    // the server keeps them apart from the members: no limit, host line or "people here" rule counts them
    expect(room.members).toHaveLength(3);
    expect(room.unseen.map((m) => [m.id, m.hidden, m.adminSeat])).toEqual([[id, true, true]]);
    expect(server.rooms.roomOfUser(adminId)).toBeNull();

    // friends: not in a room, can't be joined, and an invite goes out as to anyone who is free
    expect(await friendBoss(palToken)).toMatchObject({ online: true, inRoom: null, roomPhase: null });
    expect((await send(host, 'friend:join', { userId: adminId })).error).toBe('Your friend is not in a room right now');
    const invites: unknown[] = [];
    boss.socket.on('invite', (i: unknown) => invites.push(i));
    expect(await send(host, 'friend:invite', { userId: adminId })).toEqual({ ok: true });
    await until(() => invites.length === 1);

    // the host can't touch them: every answer is the one for an id that isn't in the room
    const nobody = 'aaaaaaaaaaaa';
    for (const [event, payload] of [
      ['room:kick', { memberId: id }],
      ['room:watch', { memberId: id, watching: false }],
      ['room:host', { memberId: id }],
      ['room:cohost', { memberId: id }],
      ['chat:throw', { to: id, index: 0 }],
      ['room:voteRemove', { target: id }],
    ] as const) {
      const real = await send(host, event, payload);
      const ghost = await send(host, event, { ...payload, ...('memberId' in payload ? { memberId: nobody } : 'to' in payload ? { to: nobody } : { target: nobody }) });
      expect(real.ok, event).toBe(false);
      expect(real.error, event).toBe(ghost.error);
    }
    expectNoTrace(others, id);
    // admins do see them, on the admin Rooms page
    expect((await list()).rooms.find((r) => r.code === code)!.watcherList!.map((w) => w.name)).toEqual(['Wali', BOSS.displayName]);
  });

  it('refuses every action while hidden, and lets them read the chat list', async () => {
    const { host, guest, others, code } = await lobby();
    const { boss, id } = await enter(code);
    const first = { ok: false, error: ADMIN_WATCH_TEXT.first };
    const target = guest.state!.meId;
    for (const [event, payload] of [
      ['chat:send', { kind: 'emoji', index: 0 }],
      ['chat:send', { kind: 'message', index: 0 }],
      ['room:say', { text: 'hello' }],
      ['room:big', { text: 'hello', price: 999_999 }],
      ['room:sound', { index: 0, price: 999_999 }],
      ['chat:throw', { to: target, index: 0 }],
      ['chat:throwAll', { index: 0, price: 999_999 }],
      ['chat:throwBack', { price: 999_999 }],
      ['room:voteRemove', { target }],
      ['room:vote', { yes: true }],
      ['room:swap', { memberId: target }],
      ['room:watch', { watching: false }],
      ['room:ready', { ready: true }],
      ['voice:live', { on: true, mic: true }],
      ['rtc:signal', { to: target, sdp: { type: 'offer', sdp: 'x' } }],
      ['room:start', {}],
      ['room:config', { decks: 1, bluffRule: 'one' }],
      ['room:lobby', {}],
      ['room:kick', { memberId: target }],
      ['game:pass', {}],
      ['friend:invite', { userId: adminId }],
    ] as const) {
      expect(await send(boss, event, payload), event).toEqual(first);
    }
    // reading is fine
    expect(await send(host, 'room:say', { text: 'namaste' })).toMatchObject({ ok: true });
    const messages = (await send(boss, 'room:messages')).messages as { text: string }[];
    expect(messages.map((m) => m.text)).toEqual(['namaste']);
    expect(boss.seen.some((e) => e.includes('namaste'))).toBe(true);
    expectNoTrace(others, id);
  });

  it('stays unseen through a game, the way back to the lobby, a dropped connection, a rejoin and leaving; they see every hand', async () => {
    const { host, guest, watcher, others, code, room } = await lobby();
    const { boss, token, id } = await enter(code);
    const before = others.map(people);
    const said = others.map((c) => c.notes.length);

    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => [...others, boss].every((c) => c.state?.phase === 'playing'));
    // what a watcher sees: both hands
    expect(Object.keys(boss.state!.watch!.hands).sort()).toEqual([host.state!.meId, guest.state!.meId].sort());
    expect(boss.state!.hand).toEqual([]);
    expect(boss.state!.watchers.map((w) => w.name)).toEqual(['Wali', BOSS.displayName]);
    expect(watcher.state!.watchers.map((w) => w.name)).toEqual(['Wali']);
    // a move goes round: the admin gets the new table too
    const turn = [host, guest].find((c) => c.state!.turnId === c.state!.meId)!;
    const card = turn.state!.hand[0];
    expect(await send(turn, 'game:play', { cardIds: [card.id], rank: card.rank })).toEqual({ ok: true });
    await until(() => boss.state!.pileCount === 1);

    // the admin's app drops: nothing is sent to anyone, nothing changes
    const sent = others.map((c) => c.seen.length);
    boss.socket.disconnect();
    await until(() => room.unseen[0]?.socketId === null);
    await wait(80);
    expect(others.map((c) => c.seen.length)).toEqual(sent);
    // and comes back with its seat token: still hidden, still nothing for the others
    const back = await socketClient(adminToken);
    expect(await send(back, 'room:rejoin', { code, token })).toEqual({ ok: true, code });
    await until(() => back.state?.code === code);
    expect(back.state!.adminWatch).toEqual({ shown: false });
    expect(back.state!.meId).toBe(id);
    await wait(80);
    expect(others.map((c) => c.seen.length)).toEqual(sent);
    // somebody else's account can't open that seat, even with the token
    const plain = await socketClient((await register(`hid_plain_${n}`, 'Plain')).body.token);
    expect((await send(plain, 'room:rejoin', { code, token })).error).toBe('Your seat in this room is gone');

    // the host stops the game: back in the lobby, everyone as before
    expect(await send(host, 'room:lobby')).toEqual({ ok: true });
    await until(() => [...others, back].every((c) => c.state?.phase === 'lobby'));
    expect(others.map(people)).toEqual(before);
    expect(back.state!.watchers.map((w) => w.name)).toEqual(['Wali', BOSS.displayName]);

    // leaving: no note, no new view for anyone
    const quiet = others.map((c) => c.seen.length);
    expect(await send(back, 'room:leave')).toEqual({ ok: true });
    await wait(80);
    expect(others.map((c) => c.seen.length)).toEqual(quiet);
    expect(room.unseen).toEqual([]);
    expect((await send(back, 'room:messages')).error).toBe('Join a room first');
    expectNoTrace(others, id);
    // the only lines since the admin came in are the game's own
    for (const [i, c] of others.entries()) expect(c.notes.slice(said[i]).map((x) => x.text).join(' | ')).toMatch(/^Game started\. \S+ goes first \| \S+ played one \S+ \| Pal\d+ stopped the game\. No coins moved$/);
  });

  it('closes the room when only the hidden admin is left, and tells the admin like any closed room', async () => {
    const { host, guest, watcher, code } = await lobby();
    const { boss } = await enter(code);
    expect(await send(watcher, 'room:leave')).toEqual({ ok: true });
    expect(await send(guest, 'room:leave')).toEqual({ ok: true });
    expect(server.rooms.peek(code)).not.toBeNull();
    // the host is the last person: the room goes with them, a hidden admin doesn't keep it open or become its host
    expect(await send(host, 'room:leave')).toEqual({ ok: true });
    await until(() => boss.kicked.length === 1);
    expect(boss.kicked[0]).toEqual({ code, cup: 'This room closed: everyone left' });
    expect(server.rooms.peek(code)).toBeNull();
    expect((await send(boss, 'room:messages')).error).toBe('You were removed from this room');
    // free to go anywhere else
    expect((await send(boss, 'room:create', {})).ok).toBe(true);
  });

  it('never makes a hidden admin the host, and a room whose people are all offline is swept as if empty', async () => {
    const { host, guest, watcher, code, room } = await lobby();
    const { boss, id } = await enter(code);
    expect(await send(host, 'room:leave')).toEqual({ ok: true });
    await until(() => guest.state?.hostId === guest.state?.meId);
    expect(room.hostId).not.toBe(id);
    expect(room.hasPeople).toBe(true);
    // everyone else long offline: the idle sweep closes the room though the admin's app is still open
    guest.socket.disconnect();
    watcher.socket.disconnect();
    await until(() => room.members.every((m) => m.socketId === null));
    server.rooms.sweep(Date.now() + 31 * 60_000);
    await until(() => boss.kicked.length === 1);
    expect(boss.kicked[0].code).toBe(code);
    expect(server.rooms.peek(code)).toBeNull();
  });

  it('admin:show: on makes them a watcher everyone sees, off hides them again; a few toggles, no more', async () => {
    const { host, guest, others, code, room } = await lobby();
    const { boss, id } = await enter(code);
    // only a seat that came in through admin:watch has the switch
    expect(await send(host, 'admin:show', { on: true })).toEqual({ ok: false, error: 'Admins only' });
    expect((await send(boss, 'admin:show', {})).ok).toBe(false);
    // hiding while hidden changes nothing
    expect(await send(boss, 'admin:show', { on: false })).toEqual({ ok: true });
    expect(host.notes).toEqual(guest.notes);

    const notes = host.notes.length;
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: true });
    await until(() => others.every((c) => c.state!.watchers.length === 2) && boss.state!.adminWatch?.shown === true);
    expect(host.notes.slice(notes).map((x) => x.text)).toEqual([`${BOSS.displayName} is watching`]);
    expect(host.state!.watchers.map((w) => [w.id, w.name, w.username])).toEqual([[others[2].state!.meId, 'Wali', null], [id, BOSS.displayName, BOSS.username]]);
    expect(host.state!.adminWatch).toBeUndefined();
    expect(room.unseen).toEqual([]);
    expect(room.members.map((m) => m.id)).toContain(id);
    expect(server.rooms.roomOfUser(adminId)).toBe(room);
    // showing again changes nothing, and says nothing
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: true });
    await wait(50);
    expect(host.notes.length).toBe(notes + 1);
    // the limits are lifted: they chat, and the host can remove or move them like any watcher
    expect(await send(boss, 'room:say', { text: 'hello all' })).toMatchObject({ ok: true });
    expect(await send(boss, 'voice:live', { on: true, mic: true })).toMatchObject({ ok: true });
    await until(() => host.state!.watchers.find((w) => w.id === id)?.live === true);

    expect(await send(boss, 'admin:show', { on: false })).toEqual({ ok: true });
    await until(() => others.every((c) => c.state!.watchers.length === 1) && boss.state!.adminWatch?.shown === false);
    expect(host.notes.at(-1)!.text).toBe(`${BOSS.displayName} left`);
    expect(room.members.map((m) => m.id)).not.toContain(id);
    expect(room.isLive(id)).toBe(false);
    expect(boss.state!.watchers.map((w) => w.name)).toEqual(['Wali', BOSS.displayName]);
    expect(await send(boss, 'room:say', { text: 'psst' })).toEqual({ ok: false, error: ADMIN_WATCH_TEXT.first });
    expect(server.rooms.roomOfUser(adminId)).toBeNull();

    // four moves in ten seconds (on, off, on, off), then it waits: notes can't be spammed
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: true });
    expect(await send(boss, 'admin:show', { on: false })).toEqual({ ok: true });
    const said = host.notes.length;
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: false, error: SEAT_SLOW_TEXT });
    await wait(50);
    expect(host.notes.length).toBe(said);
    expect(room.unseen.map((m) => m.id)).toEqual([id]);
  });

  it('admin:show is refused with the usual text when the room has no room for one more', async () => {
    const { code, room } = await lobby();
    const { boss, id } = await enter(code);
    // a hidden admin took no place: the room still fills to its limit
    for (let i = room.members.length; i < MAX_MEMBERS; i++) expect((await send(await socketClient(), 'room:join', { code, name: `Extra${i}`, watch: true })).ok).toBe(true);
    expect(room.members).toHaveLength(MAX_MEMBERS);
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: false, error: `Room is full (max ${MAX_MEMBERS})` });
    expect(room.unseen.map((m) => m.id)).toEqual([id]);
    expect(boss.state!.adminWatch).toEqual({ shown: false });
  });

  it('an admin who sits down after showing, or joins the usual way, is a normal member', async () => {
    const { host, others, code, room } = await lobby();
    const { boss, id } = await enter(code);
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: true });
    expect(await send(boss, 'room:watch', { watching: false })).toEqual({ ok: true });
    await until(() => host.state!.players.length === 3);
    expect(boss.state!.adminWatch).toBeUndefined();
    expect(await send(boss, 'admin:show', { on: false })).toEqual({ ok: false, error: 'Admins only' });
    expect(room.members.find((m) => m.id === id)).toMatchObject({ adminSeat: false, hidden: false, watching: false });
    expect(await send(boss, 'room:leave')).toEqual({ ok: true });
    await until(() => others.every((c) => c.state!.players.length === 2));

    // room:join: listed, counted, told to the room, no hidden seat and no switch
    const notes = host.notes.length;
    const joined = await send(boss, 'room:join', { code });
    expect(joined.ok).toBe(true);
    await until(() => host.state!.players.length === 3);
    expect(host.notes.slice(notes).map((x) => x.text)).toEqual([`${BOSS.displayName} joined`]);
    expect(host.state!.players.map((p) => p.username)).toContain(BOSS.username);
    expect(boss.state!.adminWatch).toBeUndefined();
    expect(room.unseen).toEqual([]);
    const me = room.members.find((m) => m.userId === adminId)!;
    expect([me.adminSeat, me.hidden]).toEqual([undefined, undefined]);
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: false, error: 'Admins only' });
    expect(await send(boss, 'room:say', { text: 'hi' })).toMatchObject({ ok: true });
    // asking to watch the room they already sit in keeps that normal seat
    expect((await send(boss, 'admin:watch', { code })).token).toBe(joined.token);
    expect(room.unseen).toEqual([]);
    expect(boss.state!.adminWatch).toBeUndefined();
  });

  it('a hidden admin who joins the same room the usual way gives the hidden seat up first', async () => {
    const { host, code, room } = await lobby();
    const { boss } = await enter(code);
    expect((await send(boss, 'room:join', { code, watch: true })).ok).toBe(true);
    await until(() => host.state!.watchers.length === 2);
    expect(room.unseen).toEqual([]);
    expect(room.members.filter((m) => m.userId === adminId)).toHaveLength(1);
    expect(boss.state!.adminWatch).toBeUndefined();
  });

  it('sees every hand at a staked table, hidden or shown, where a normal watcher gets none', async () => {
    const id = ++n;
    const [ra, rb] = [await register(`hid_sa_${id}`, `Sa${id}`), await register(`hid_sb_${id}`, `Sb${id}`)];
    const [a, b, w] = [await socketClient(ra.body.token), await socketClient(rb.body.token), await socketClient()];
    const { code } = await send(a, 'room:create', {});
    expect((await send(b, 'room:join', { code })).ok).toBe(true);
    expect((await send(w, 'room:join', { code, name: 'Wali', watch: true })).ok).toBe(true);
    await until(() => a.state?.players.length === 2 && a.state.watchers.length === 1);
    expect(await send(a, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 })).toEqual({ ok: true });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b, w].every((c) => c.state?.phase === 'playing'));
    const { boss, id: bossId } = await enter(code!);

    expect(a.state!.strict).toBe(true);
    // a normal watcher at a staked table: nothing hidden is sent
    expect(w.state!.watch).toBeNull();
    // the hidden admin: both hands, exactly the cards each player holds
    const hands = boss.state!.watch!.hands;
    expect(hands[a.state!.meId].map((c) => c.id).sort()).toEqual(a.state!.hand.map((c) => c.id).sort());
    expect(hands[b.state!.meId].map((c) => c.id).sort()).toEqual(b.state!.hand.map((c) => c.id).sort());
    expect(hands[a.state!.meId].length).toBeGreaterThan(0);
    // shown: still every hand, for this seat only
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: true });
    await until(() => boss.state!.adminWatch?.shown === true && w.state!.watchers.length === 2);
    expect(Object.keys(boss.state!.watch!.hands).sort()).toEqual([a.state!.meId, b.state!.meId].sort());
    expect(w.state!.watch).toBeNull();
    // players never get anyone's cards but their own
    expect(a.state!.watch).toBeNull();
    expect(b.state!.watch).toBeNull();
    expect(await send(boss, 'admin:show', { on: false })).toEqual({ ok: true });
    await until(() => boss.state!.adminWatch?.shown === false);
    expect(boss.state!.watch).not.toBeNull();
    expectNoTrace([], bossId);
  });

  it('an admin page can remove a hidden admin; closing a room tells them too', async () => {
    const { others, code, room } = await lobby();
    const { boss, id } = await enter(code);
    const sent = others.map((c) => c.seen.length);
    await api().post(`/api/admin/rooms/${code}/remove`).set(bearer(adminToken)).send({ playerId: id }).expect(200);
    await until(() => boss.kicked.length === 1);
    expect(boss.kicked[0]).toEqual({ code, admin: 'removed' });
    expect(room.unseen).toEqual([]);
    await wait(60);
    expect(others.map((c) => c.seen.length)).toEqual(sent);
    // in again, then the room is closed by an admin
    expect((await send(boss, 'admin:watch', { code })).ok).toBe(true);
    await api().post(`/api/admin/rooms/${code}/close`).set(bearer(adminToken)).expect(200);
    await until(() => boss.kicked.length === 2);
    expect(boss.kicked[1]).toEqual({ code, admin: 'closed' });
  });
});

const account = (name: string): MemberAccount => ({
  userId: `u-${name.toLowerCase()}`,
  username: name.toLowerCase(),
  coins: 1000,
  level: 1,
  stats: null,
  avatar: null,
  back: DEFAULT_CARD_BACK,
  table: DEFAULT_TABLE_THEME,
  habits: null,
});

describe('a hidden admin in the room itself', () => {
  /** two accounts playing at a staked table, a normal watcher and a hidden admin */
  function staked(game: 'bluff' | 'crazy7' | 'rang' | 'khazana') {
    const r = new Room('HIDE');
    const [a, b] = ['Asha', 'Ravi'].map((x) => r.addMember(x, account(x)));
    const watcher = r.addMember('Wali', null, true);
    for (const m of r.members) {
      m.socketId = `s-${m.id}`;
      m.hasRang = true;
      m.games = [game];
    }
    r.setConfig(a.id, parseConfig({ decks: 1, bluffRule: 'one', game, stake: 100 }));
    const boss = r.addUnseen('Boss', account('Boss'));
    r.start(a.id);
    return { r, a, b, watcher, boss };
  }

  it('Bluff, Crazy 7 and Rang: every hand at a staked table for the admin, none for a normal watcher', () => {
    for (const game of ['bluff', 'crazy7'] as const) {
      const { r, a, b, watcher, boss } = staked(game);
      expect(r.strict).toBe(true);
      expect(r.view(watcher.id).watch).toBeNull();
      const hands = r.view(boss.id).watch!.hands;
      expect(Object.keys(hands).sort()).toEqual([a.id, b.id].sort());
      expect(hands[a.id]).toEqual(r.table!.hand(a.id));
      expect(r.view(a.id).watch).toBeNull();
    }
    const { r, a, b, watcher, boss } = staked('rang');
    expect(r.view(watcher.id).rang!.watch).toBeNull();
    const hands = r.view(boss.id).rang!.watch!;
    expect(Object.keys(hands).sort()).toEqual([a.id, b.id].sort());
    expect(hands[b.id]).toEqual(r.rang!.hand(b.id));
    expect(r.view(a.id).rang!.watch).toBeNull();
    // shown, they still see them; seated people's views are untouched
    r.showAdmin(boss.id);
    expect(r.view(boss.id).rang!.watch).not.toBeNull();
    expect(r.view(boss.id).adminWatch).toEqual({ shown: true });
  });

  it('other games keep their own watcher view: at a staked Khazana Khoj table the admin gets what a watcher gets', () => {
    const { r, watcher, boss } = staked('khazana');
    expect(r.view(boss.id).plugged).toEqual(r.view(watcher.id).plugged);
  });

  it('counts for nothing: not a member, a person here, a seat, a voter, the host or a name that is taken', () => {
    const r = new Room('NONE');
    const boss = r.addUnseen('Asha', account('Boss'));
    expect([r.members.length, r.hasPeople, r.hostId, r.players().length]).toEqual([0, false, '', 0]);
    // the same name and a full room are no problem either way
    const host = r.addMember('Asha');
    expect(r.hostId).toBe(host.id);
    for (let i = 1; i < MAX_MEMBERS; i++) r.addMember(`P${i}`, null, true);
    expect(() => r.addMember('Late')).toThrow(`Room is full (max ${MAX_MEMBERS})`);
    expect(() => r.showAdmin(boss.id)).toThrow(`Room is full (max ${MAX_MEMBERS})`);
    r.removeMember(r.members.at(-1)!.id);
    // shown beside someone with their name: a number is added, as in a cup's room
    expect(r.showAdmin(boss.id)).toBe(true);
    expect(boss.name).toBe('Asha 2');
    expect(r.view(host.id).watchers.at(-1)).toMatchObject({ id: boss.id, name: 'Asha 2' });
    // the host leaving never hands the room to a hidden admin
    expect(r.hideAdmin(boss.id)).toEqual([]);
    for (const m of [...r.members]) r.removeMember(m.id);
    expect([r.hostId, r.hasPeople, r.unseen.length]).toEqual(['', false, 1]);
  });

  it('is saved and restored with the room, offline until the admin comes back; older saves have none', () => {
    const { r, boss } = staked('bluff');
    boss.socketId = 's-boss';
    const back = roomFromDoc(roomDoc(r, Date.now())!);
    expect(back.unseen).toHaveLength(1);
    expect(back.unseen[0]).toMatchObject({ id: boss.id, token: boss.token, hidden: true, adminSeat: true, socketId: null });
    expect(back.members.map((m) => m.id)).toEqual(r.members.map((m) => m.id));
    expect(back.view(boss.id).adminWatch).toEqual({ shown: false });
    expect(back.view(boss.id).watch).not.toBeNull();
    // the saved room's own count of people leaves them out
    expect(roomDoc(r, Date.now())!.people).toBe(3);
    // a save from before hidden admins
    const old = roomCodec.encode(r) as { $f: Record<string, unknown> };
    delete old.$f.unseen;
    delete old.$f.cheapTaps;
    const doc = { ...roomDoc(r, Date.now())!, state: JSON.stringify(old) };
    const restored = roomFromDoc(doc);
    expect(restored.unseen).toEqual([]);
    expect(restored.cheapOk(restored.members[0].id, 'ready')).toBe(true);
  });

  it('a hidden admin whose app has been gone two minutes is dropped by the sweep; a room is found again by their seat token until then', () => {
    const rooms = new RoomManager();
    const { room, member } = rooms.create('Asha');
    member.socketId = 's-a';
    const boss = room.addUnseen('Boss', account('Boss'));
    const gone: string[] = [];
    rooms.gone = (r) => gone.push(r.code);
    expect(rooms.rejoin(room.code, boss.token).member).toBe(boss);
    expect(rooms.roomOfUser('u-boss')).toBeNull();
    const now = Date.now();
    expect(rooms.sweep(now + 60_000)).toEqual([]);
    expect(room.unseen).toHaveLength(1);
    expect(rooms.sweep(now + 121_000)).toEqual([]);
    expect(room.unseen).toEqual([]);
    expect(() => rooms.rejoin(room.code, boss.token)).toThrow('Your seat in this room is gone');
    // a connected one stays, and hears when the room goes
    const again = room.addUnseen('Boss', account('Boss'));
    again.socketId = 's-boss';
    rooms.sweep(now + 10 * 60_000);
    expect(room.unseen).toEqual([again]);
    room.removeMember(member.id);
    rooms.dropIfEmpty(room);
    expect(gone).toEqual([room.code]);
    expect(rooms.peek(room.code)).toBeNull();
  });
});
