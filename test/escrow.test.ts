import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GameRecord, GameRecordPlayer } from '../src/models.js';
import { createBluffServer } from '../src/server.js';
import { HELD_ORPHAN_MS, STAKED_GAME_TEXT } from '../src/services/escrow.js';
import { createStore, type Store } from '../src/services/store.js';
import type { GameConfig, RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import './no-rescue.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_escrow_${Date.now()}`;

const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
const seat = (memberId: string, userId: string, more: Partial<GameRecordPlayer> = {}): GameRecordPlayer => ({
  memberId,
  userId,
  name: memberId,
  place: null,
  loser: false,
  kicked: false,
  won: false,
  bot: false,
  stats: { ...zero },
  secret: null,
  ...more,
});
const STAKED: GameConfig = parseConfig({ decks: 1, bluffRule: 'all', stake: 100 });
/** a game too short to count for daily rewards, so only the stake moves coins */
const record = (roomCode: string, gameId: string, players: GameRecordPlayer[], held: Record<string, number>, status: GameRecord['status'] = 'finished'): GameRecord => ({
  roomCode,
  config: STAKED,
  status,
  startedAt: new Date(Date.now() - 5_000),
  endedAt: new Date(),
  players,
  awards: [],
  bets: [],
  catches: [],
  gameId,
  held,
});
const newId = () => new ObjectId().toHexString();

type Client = { socket: Socket; state: RoomView | null };
type Ack = { ok: boolean; code?: string; error?: string };

describe.skipIf(!MONGO)('stake escrow', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let mongo: MongoClient;
  const clients: Client[] = [];
  let n = 0;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    mongo = new MongoClient(MONGO!);
    await mongo.connect();
  });

  afterAll(async () => {
    for (const c of clients) c.socket.disconnect();
    server.close();
    await mongo.close();
    await store.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
  });

  const api = () => request(server.app);
  const users = () => mongo.db(DB).collection('users');
  /** a new account with 1,000 coins: its id and token */
  async function account(): Promise<{ id: string; token: string }> {
    n++;
    const res = await api().post('/api/auth/register').send({ username: `escrow_${n}`, password: 'secret-pass-1', displayName: `Escrow ${n}` }).expect(201);
    // exactly 1,000 to start (the first login bonus is already paid)
    await users().updateOne({ _id: new ObjectId(res.body.user.id as string) }, { $set: { coins: 1000 } });
    return { id: res.body.user.id, token: res.body.token };
  }
  const coinsOf = async (id: string) => ((await users().findOne({ _id: new ObjectId(id) })) as unknown as { coins: number }).coins;
  const heldOf = async (id: string) => ((await users().findOne({ _id: new ObjectId(id) })) as unknown as { held?: { room: string; game: string; amount: number } }).held;
  const hold = (room: string, gameId: string, ids: string[]) => store.escrow.hold({ room, gameId, userIds: ids, amount: 100 });

  it('holds the stake at the start, pays the winner the pot once and never settles a game twice', async () => {
    const [a, b] = [await account(), await account()];
    const gameId = newId();
    expect(await hold('ESC1', gameId, [a.id, b.id])).toEqual([]);
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([900, 900]);
    expect(await heldOf(a.id)).toMatchObject({ room: 'ESC1', game: gameId, amount: 100 });
    const rec = record('ESC1', gameId, [seat('pa', a.id, { won: true, place: 1 }), seat('pb', b.id, { loser: true, place: 2 })], { [a.id]: 100, [b.id]: 100 });
    const results = await store.games.save(rec);
    expect(results.map((r) => r.change)).toEqual([100, -100]);
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1100, 900]);
    expect([await heldOf(a.id), await heldOf(b.id)]).toEqual([undefined, undefined]);
    // the same game saved again (a deploy overlap): skipped
    expect(await store.games.save({ ...rec, endedAt: new Date() })).toEqual([]);
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1100, 900]);
    expect(await mongo.db(DB).collection('games').countDocuments({ _id: new ObjectId(gameId) })).toBe(1);
  });

  it('a stopped game gives every held stake back', async () => {
    const [a, b] = [await account(), await account()];
    const gameId = newId();
    await hold('ESC2', gameId, [a.id, b.id]);
    await store.games.save(record('ESC2', gameId, [seat('pa', a.id), seat('pb', b.id)], { [a.id]: 100, [b.id]: 100 }, 'ended_early'));
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1000, 1000]);
    expect(await heldOf(b.id)).toBeUndefined();
  });

  it('a staked game a player ended before anyone won: every held stake is lost, a removed player gets theirs back', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    const gameId = newId();
    await hold('ESC5', gameId, [a.id, b.id, c.id]);
    const players = [seat('pa', a.id), seat('pb', b.id), seat('pc', c.id, { kicked: true })];
    const rec: GameRecord = { ...record('ESC5', gameId, players, { [a.id]: 100, [b.id]: 100, [c.id]: 100 }, 'ended_early'), stakesLost: true };
    const results = await store.games.save(rec);
    expect(results.map((r) => r.change)).toEqual([-100, -100, 0]);
    expect([await coinsOf(a.id), await coinsOf(b.id), await coinsOf(c.id)]).toEqual([900, 900, 1000]);
    expect([await heldOf(a.id), await heldOf(b.id), await heldOf(c.id)]).toEqual([undefined, undefined, undefined]);
  });

  it('a player removed mid-game gets their stake back; the winner takes only what was paid in', async () => {
    const [a, b] = [await account(), await account()];
    const gameId = newId();
    await hold('ESC3', gameId, [a.id, b.id]);
    await store.games.save(record('ESC3', gameId, [seat('pa', a.id, { won: true, place: 1 }), seat('pb', b.id, { kicked: true })], { [a.id]: 100, [b.id]: 100 }));
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1000, 1000]);
  });

  it('a staked draw (Goti agreed, Sikka 2p full board) gives every held stake back', async () => {
    for (const game of ['goti', 'sikka'] as const) {
      const [a, b] = [await account(), await account()];
      const gameId = newId();
      await hold(`ESD${game}`, gameId, [a.id, b.id]);
      const rec = { ...record(`ESD${game}`, gameId, [seat('pa', a.id), seat('pb', b.id)], { [a.id]: 100, [b.id]: 100 }), config: { ...STAKED, game } };
      const results = await store.games.save(rec);
      expect(results.map((r) => r.change)).toEqual([0, 0]);
      expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1000, 1000]);
      expect([await heldOf(a.id), await heldOf(b.id)]).toEqual([undefined, undefined]);
    }
  });

  it('no winner because only bots were left: whoever walked out or was knocked out still pays; their stake just goes', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    const gameId = newId();
    await hold('ESL1', gameId, [a.id, b.id, c.id]);
    const bot = (id: string) => seat(id, '', { userId: null, bot: true });
    // a walked out (a loser), b was knocked out earlier and left (3rd), c is a person still in a draw spot (no place): only a and b pay
    const rec = record('ESL1', gameId, [seat('pa', a.id, { loser: true }), seat('pb', b.id, { place: 3 }), seat('pc', c.id), bot('b1'), bot('b2')], { [a.id]: 100, [b.id]: 100, [c.id]: 100 });
    const results = await store.games.save(rec);
    expect(results.filter((r) => r.playerId !== 'b1' && r.playerId !== 'b2').map((r) => r.change)).toEqual([-100, -100, 0]);
    expect([await coinsOf(a.id), await coinsOf(b.id), await coinsOf(c.id)]).toEqual([900, 900, 1000]);
    expect([await heldOf(a.id), await heldOf(b.id), await heldOf(c.id)]).toEqual([undefined, undefined, undefined]);
  });

  it("anyone who can't pay: the holds already taken go back", async () => {
    const [a, b] = [await account(), await account()];
    await users().updateOne({ _id: new ObjectId(b.id) }, { $set: { coins: 50 } });
    expect(await hold('ESC4', newId(), [a.id, b.id])).toEqual([b.id]);
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1000, 50]);
    expect(await heldOf(a.id)).toBeUndefined();
  });

  it('a hold left from the same room’s earlier game goes back before the next one is held', async () => {
    const a = await account();
    await hold('ESC5', newId(), [a.id]);
    const next = newId();
    expect(await hold('ESC5', next, [a.id])).toEqual([]);
    expect(await coinsOf(a.id)).toBe(900);
    expect(await heldOf(a.id)).toMatchObject({ game: next });
  });

  it('held stakes older than 6 hours with no live game go back; a live one stays', async () => {
    const [a, b] = [await account(), await account()];
    const [ga, gb] = [newId(), newId()];
    await hold('ORPA', ga, [a.id]);
    await hold('ORPB', gb, [b.id]);
    const old = new Date(Date.now() - HELD_ORPHAN_MS - 60_000);
    await users().updateMany({ _id: { $in: [new ObjectId(a.id), new ObjectId(b.id)] } }, { $set: { 'held.at': old } });
    // ORPB is still playing gb here
    const n = await store.escrow.refundOrphans((code) => (code === 'ORPB' ? gb : null));
    expect(n).toBe(1);
    expect([await coinsOf(a.id), await coinsOf(b.id)]).toEqual([1000, 900]);
    // GET /api/me gives it back once the game is gone from this server
    const me = await api().get('/api/me').set({ Authorization: `Bearer ${b.token}` }).expect(200);
    expect(me.body.user.coins).toBeGreaterThanOrEqual(1000);
    expect(await heldOf(b.id)).toBeUndefined();
  });

  async function socketClient(token: string): Promise<Client> {
    const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { token } }), state: null };
    c.socket.on('state', (s: RoomView) => (c.state = s));
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    clients.push(c);
    return c;
  }
  const send = (c: Client, event: string, payload: object = {}) => c.socket.timeout(3000).emitWithAck(event, payload) as Promise<Ack>;
  async function until(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('a staked start takes the stake; shop buys and friend gifts wait until the game ends', async () => {
    const [a, b] = [await account(), await account()];
    // the day's login bonus first, so the balance below moves only with the stake
    await api().get('/api/me').set({ Authorization: `Bearer ${a.token}` }).expect(200);
    await api().get('/api/me').set({ Authorization: `Bearer ${b.token}` }).expect(200);
    const before = await coinsOf(a.id);
    const [ha, hb] = [await socketClient(a.token), await socketClient(b.token)];
    const { code } = await send(ha, 'room:create', {});
    expect((await send(hb, 'room:join', { code })).ok).toBe(true);
    await until(() => ha.state?.players.length === 2);
    expect(await send(ha, 'room:config', { decks: 1, bluffRule: 'all', stake: 100 })).toEqual({ ok: true });
    expect(await send(ha, 'room:start')).toEqual({ ok: true });
    await until(() => ha.state?.phase === 'playing');
    expect(await coinsOf(a.id)).toBe(before - 100);
    expect(await heldOf(a.id)).toMatchObject({ room: code, amount: 100 });
    const buy = await api().post('/api/me/shop/buy').set({ Authorization: `Bearer ${a.token}` }).send({ id: 'xp-d15' });
    expect(buy.status).toBe(400);
    expect(buy.body.error).toBe(STAKED_GAME_TEXT);
    expect(await send(ha, 'friend:gift', { userId: b.id, amount: 10 })).toEqual({ ok: false, error: STAKED_GAME_TEXT });
  });
});
