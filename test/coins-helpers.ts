// Shared bits for the coin price tests (MongoDB): a server where games and messages cost coins, people with a set number of coins, and their sockets.
import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { expect } from 'vitest';
import type { CoinDailyDoc, HeldStake, UserDoc } from '../src/db/documents.js';
import { createBluffServer, type ServerDeps } from '../src/server.js';
import { coinLedger } from '../src/services/coinLedger.js';
import { createStore } from '../src/services/store.js';
import { SETTINGS_EVENT, type Announcement, type PublicSettings, type RoomView } from '../src/types.js';

export const MONGO = process.env.TEST_MONGODB_URI;
const ADMIN_KEY = 'test-admin-key-coins';

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(check: () => boolean | Promise<boolean>, what = 'condition', ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

export type Ack = { ok: boolean; error?: string; code?: string; token?: string; coins?: number };

export interface Person {
  name: string;
  /** '' for a guest */
  id: string;
  token: string;
  socket: Socket;
  state: RoomView | null;
  notes: Announcement[];
  settings: PublicSettings[];
  /** chat, room:msg and throw, in the order they came */
  heard: { event: string; data: unknown }[];
}

export const send = (p: Person, event: string, payload: object = {}) => p.socket.timeout(5000).emitWithAck(event, payload) as Promise<Ack>;
export const texts = (p: Person) => p.notes.map((n) => n.text);

/** an open connection that keeps what the server sends */
export async function open(url: string, name: string, account: { id: string; token: string } | null, app: object): Promise<Person> {
  const auth = { ...(account && { token: account.token }), games: ['gomoku'], ...app };
  const p: Person = { name, id: account?.id ?? '', token: account?.token ?? '', socket: connect(url, { transports: ['websocket'], forceNew: true, auth }), state: null, notes: [], settings: [], heard: [] };
  p.socket.on('state', (s: RoomView) => (p.state = s));
  p.socket.on('announce', (n: Announcement) => p.notes.push(n));
  p.socket.on(SETTINGS_EVENT, (s: PublicSettings) => p.settings.push(s));
  for (const event of ['chat', 'room:msg', 'throw']) p.socket.on(event, (data: unknown) => p.heard.push({ event, data }));
  await new Promise<void>((resolve) => p.socket.once('connect', () => resolve()));
  return p;
}

/** a store on a fresh database and a server on a random port; app: what a person's app says about itself (coins: true shows prices) */
export async function coinServer(name: string, deps: Partial<ServerDeps> = {}) {
  const db = `bluff_test_${name}_${Date.now()}`;
  const store = await createStore(
    MONGO!,
    { db, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
    { defaultCoins: 1000, sessionTtlDays: 30 },
  );
  const mongo = new MongoClient(MONGO!);
  await mongo.connect();
  const users = mongo.db(db).collection<UserDoc>('users');
  const people: Person[] = [];
  const servers: ReturnType<typeof createBluffServer>[] = [];

  /** another server over the same database (a restart) */
  const boot = async () => {
    const server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 }, botSpeed: 0.01, ...deps });
    servers.push(server);
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    return { server, url: `http://localhost:${(server.httpServer.address() as AddressInfo).port}` };
  };
  const first = await boot();
  const api = () => request(first.server.app);

  let n = 0;
  const register = async (displayName: string) => {
    const username = `coin_${++n}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName });
    expect(res.status).toBe(201);
    return { id: res.body.user.id as string, token: res.body.token as string, username };
  };
  const boss = await register('Boss');
  await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);

  return {
    store,
    server: first.server,
    url: first.url,
    db: mongo.db(db),
    users,
    boot,
    /** every server started here, oldest first */
    booted: servers,
    api,
    /** new settings, saved the way an admin does it */
    settings: async (body: object) => void (await api().put('/api/admin/settings').set('Authorization', `Bearer ${boss.token}`).send(body).expect(200)),
    admin: (method: 'post' | 'delete', path: string) => api()[method](`/api/admin${path}`).set('Authorization', `Bearer ${boss.token}`),
    /** someone with an account holding exactly these coins */
    person: async (displayName: string, coins = 1000, app: object = { coins: true }) => {
      const acct = await register(displayName);
      await users.updateOne({ _id: new ObjectId(acct.id) }, { $set: { coins } });
      const p = await open(first.url, displayName, acct, app);
      people.push(p);
      return p;
    },
    guest: async (guestName: string, app: object = { coins: true }) => {
      const p = await open(first.url, guestName, null, app);
      people.push(p);
      return p;
    },
    /** a room with these people in it (the first hosts); returns its code */
    room: async (inIt: Person[], config: object = {}, game = 'gomoku') => {
      const [host, ...rest] = inIt;
      const { code } = await send(host, 'room:create', { name: host.name, game });
      for (const p of rest) expect((await send(p, 'room:join', { code, name: p.name })).error).toBeUndefined();
      await until(() => host.state?.players.length === inIt.length, 'everyone in the room');
      if (Object.keys(config).length > 0) expect(await send(host, 'room:config', { ...host.state!.config, ...config })).toEqual({ ok: true });
      return code!;
    },
    coinsOf: async (p: Person) => (await users.findOne({ _id: new ObjectId(p.id) }))!.coins,
    feesOf: async (p: Person): Promise<HeldStake[]> => (await users.findOne({ _id: new ObjectId(p.id) }))!.gameFees ?? [],
    /** the coin ledger so far: what came in minus what went out, by reason */
    ledger: async () => {
      await coinLedger.flush();
      const net: Record<string, number> = {};
      for (const d of await mongo.db(db).collection<CoinDailyDoc>('coin_daily').find().toArray()) {
        for (const [r, c] of Object.entries(d.in ?? {})) net[r] = (net[r] ?? 0) + c;
        for (const [r, c] of Object.entries(d.out ?? {})) net[r] = (net[r] ?? 0) - c;
      }
      return net;
    },
    /** every coin in every account, held stakes and paid game prices left out */
    allCoins: async () => (await users.find().toArray()).reduce((sum, u) => sum + u.coins, 0),
    close: async () => {
      for (const p of people) p.socket.disconnect();
      for (const s of servers) s.close();
      await store.close();
      await mongo.db(db).dropDatabase();
      await mongo.close();
    },
  };
}
export type CoinServer = Awaited<ReturnType<typeof coinServer>>;

/** plays Five in a Row to the end between two people: whoever goes first wins. Resolves with the winner */
export async function playOut(a: Person, b: Person): Promise<Person> {
  await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing' && !!a.state.turnId, 'the deal');
  const winner = a.state!.turnId === a.state!.meId ? a : b;
  const other = winner === a ? b : a;
  const size = (winner.state!.plugged as { gomoku: { size: number } }).gomoku.size;
  const centre = Math.floor(size / 2) * size + Math.floor(size / 2);
  for (let i = 0; i < 5; i++) {
    expect(await send(winner, 'game:move', { kind: 'gomoku', move: { type: 'place', at: centre + i } })).toEqual({ ok: true });
    if (i < 4) expect(await send(other, 'game:move', { kind: 'gomoku', move: { type: 'place', at: i } })).toEqual({ ok: true });
  }
  await until(() => a.state?.phase === 'over' && b.state?.phase === 'over', 'the end of the game');
  return winner;
}
