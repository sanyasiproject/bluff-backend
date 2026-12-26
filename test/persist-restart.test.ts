import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restoreRooms } from '../src/persist/index.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { Card, RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_persist_${Date.now()}`;

type Client = { socket: Socket; state: RoomView | null };
type Res = { ok: boolean; error?: string; code?: string; token?: string };
type Server = ReturnType<typeof createBluffServer>;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(10);
  }
}

describe.skipIf(!MONGO)('a restart mid-game (MongoDB)', () => {
  let store: Store;
  const servers: Server[] = [];
  const clients: Client[] = [];

  beforeAll(async () => {
    store = await createStore(MONGO!, { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' }, { defaultCoins: 1000, sessionTtlDays: 30 });
  });

  afterAll(async () => {
    clients.forEach((c) => c.socket.disconnect());
    servers.forEach((s) => s.close());
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
    await store.close();
  });

  async function boot(): Promise<{ server: Server; url: string }> {
    const server = createBluffServer({ store, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.004, persistRooms: { debounceMs: 20, playMs: 20 } });
    servers.push(server);
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    return { server, url: `http://localhost:${(server.httpServer.address() as AddressInfo).port}` };
  }

  async function client(url: string): Promise<Client> {
    const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, reconnection: false }), state: null };
    c.socket.on('state', (s: RoomView) => (c.state = s));
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    clients.push(c);
    return c;
  }

  const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(3000).emitWithAck(event, payload);

  /** a plain honest person: real cards of the round's rank, else pass, else one card */
  const playMyTurn = (c: Client) => {
    const v = c.state!;
    const rank = v.roundRank;
    const real = rank ? v.hand.filter((x) => x.rank === rank) : [];
    if (rank && real.length === 0 && v.lastPlay) return send(c, 'game:pass');
    const cards: Card[] = rank ? (real.length > 0 ? real : [v.hand[0]]) : v.hand.filter((x) => x.rank === v.hand[0].rank);
    return send(c, 'game:play', { cardIds: cards.map((x) => x.id), rank: rank ? undefined : cards[0].rank });
  };

  /** people move on their turn until the game is over (bots move by themselves) */
  async function finish(people: Client[], ms = 20_000) {
    const end = Date.now() + ms;
    while (people[0].state?.phase !== 'over') {
      if (Date.now() > end) throw new Error('game did not finish');
      const me = people.find((c) => c.state && c.state.turnId === c.state.meId && c.state.phase === 'playing');
      if (me) await playMyTurn(me);
      else await wait(15);
    }
  }

  it('players rejoin after the server restarts and finish the game, with bots', async () => {
    const one = await boot();
    const [a, b] = [await client(one.url), await client(one.url)];
    const made = await send(a, 'room:create', { name: 'Asha' });
    const code = made.code!;
    const joined = await send(b, 'room:join', { code, name: 'Ravi' });
    expect((await send(a, 'room:addBot')).ok).toBe(true);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing');
    // a few moves before the restart
    for (let i = 0; i < 6; i++) {
      const me = [a, b].find((c) => c.state!.turnId === c.state!.meId);
      if (me) await playMyTurn(me);
      await wait(40);
    }
    await until(() => a.state!.turnId !== null);
    const handBefore = b.state!.hand.map((x) => x.id).sort();
    const pileBefore = a.state!.pileCount;

    // the old server saves everything on its way out
    await one.server.persist!.snapshotAll();
    a.socket.disconnect();
    b.socket.disconnect();
    one.server.close();
    one.server.httpServer.close();

    const two = await boot();
    expect(await restoreRooms()).toBe(1);
    const [a2, b2] = [await client(two.url), await client(two.url)];
    expect(await send(a2, 'room:rejoin', { code, token: made.token })).toEqual({ ok: true, code });
    expect(await send(b2, 'room:rejoin', { code, token: joined.token })).toEqual({ ok: true, code });
    await until(() => b2.state?.phase === 'playing');
    expect(b2.state!.hand.map((x) => x.id).sort()).toEqual(handBefore);
    expect(a2.state!.pileCount).toBe(pileBefore);
    expect(b2.state!.players.find((p) => p.bot)?.name).toBeTruthy();
    await finish([a2, b2]);
    expect(a2.state!.phase).toBe('over');
  }, 40_000);

  it('a registry game (Ludo) with a bot carries on after a restart, with the turn timer playing for the person', async () => {
    const one = await boot();
    const a = await client(one.url);
    const auth = { games: ['ludo'] };
    a.socket.disconnect();
    a.socket = connect(one.url, { transports: ['websocket'], forceNew: true, reconnection: false, auth });
    a.socket.on('state', (s: RoomView) => (a.state = s));
    await new Promise<void>((resolve) => a.socket.once('connect', () => resolve()));
    const made = await send(a, 'room:create', { name: 'Asha', game: 'ludo' });
    await until(() => a.state !== null);
    expect((await send(a, 'room:config', { ...a.state!.config, game: 'ludo', turnTimer: true, turnSec: 15 })).ok).toBe(true);
    expect((await send(a, 'room:addBot')).ok).toBe(true);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing');
    await wait(300);
    await one.server.persist!.snapshotAll();
    a.socket.disconnect();
    one.server.close();
    one.server.httpServer.close();

    const two = await boot();
    expect(await two.server.persist!.restore()).toBeGreaterThanOrEqual(1);
    const a2: Client = { socket: connect(two.url, { transports: ['websocket'], forceNew: true, reconnection: false, auth }), state: null };
    a2.socket.on('state', (s: RoomView) => (a2.state = s));
    clients.push(a2);
    await new Promise<void>((resolve) => a2.socket.once('connect', () => resolve()));
    expect((await send(a2, 'room:rejoin', { code: made.code, token: made.token })).ok).toBe(true);
    await until(() => a2.state?.phase === 'over', 30_000);
  }, 40_000);

  it('deploy overlap: the new server loads the old one\'s final save on rejoin, and a stale save never wins', async () => {
    const old = await boot();
    const [a, b] = [await client(old.url), await client(old.url)];
    const made = await send(a, 'room:create', { name: 'Asha' });
    const joined = await send(b, 'room:join', { code: made.code, name: 'Ravi' });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing');
    await wait(100);
    // the new server is up (health check passed) while the old one keeps serving
    const fresh = await boot();
    expect(await fresh.server.persist!.restore()).toBeGreaterThanOrEqual(1);
    expect(() => fresh.server.rooms.get(made.code!)).toThrow('not found');
    for (let i = 0; i < 4; i++) {
      const me = [a, b].find((c) => c.state!.turnId === c.state!.meId);
      if (me) await playMyTurn(me);
      await wait(40);
    }
    const pile = a.state!.pileCount;
    const hand = b.state!.hand.map((x) => x.id).sort();
    // SIGTERM on the old server: its final save
    await old.server.persist!.snapshotAll();
    a.socket.disconnect();
    b.socket.disconnect();
    old.server.close();
    old.server.httpServer.close();
    const b2 = await client(fresh.url);
    expect(await send(b2, 'room:rejoin', { code: made.code, token: joined.token })).toEqual({ ok: true, code: made.code });
    await until(() => b2.state?.phase === 'playing');
    expect(b2.state!.pileCount).toBe(pile);
    expect(b2.state!.hand.map((x) => x.id).sort()).toEqual(hand);
    await wait(100);
    await fresh.server.persist!.snapshotAll();
    // an older copy can't overwrite the newer save (the guarded upsert refuses it)
    const col = store.liveRooms;
    const latest = (await col.findOne({ _id: made.code! }))!;
    const older = { ...latest, savedAt: new Date(latest.savedAt.getTime() - 60_000), state: '{}' };
    await expect(col.replaceOne({ _id: made.code!, savedAt: { $lte: older.savedAt } }, older, { upsert: true })).rejects.toMatchObject({ code: 11000 });
    expect((await col.findOne({ _id: made.code! }))!.state).toBe(latest.state);
  }, 20_000);

  it("a rejoin to a room the server doesn't have says it is gone", async () => {
    const { url } = await boot();
    const c = await client(url);
    expect(await send(c, 'room:rejoin', { code: 'ZZZZ', token: 'a'.repeat(32) })).toEqual({ ok: false, error: 'Room ZZZZ not found' });
  });
});
