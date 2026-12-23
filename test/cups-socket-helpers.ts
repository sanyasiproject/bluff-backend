// Shared bits for the cups server tests (MongoDB): a server with short cup timings, players with sockets, and cup settings.
import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { expect } from 'vitest';
import { defaultCupSettings } from '../src/cups/engine/index.js';
import type { CupTimes } from '../src/cups/model.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { CupInviteEvent, CupMineEvent, CupReadyEvent, CupSettings, CupView, GameKind, RoomKickedEvent, RoomView } from '../src/types.js';

export const MONGO = process.env.TEST_MONGODB_URI;
export const ADMIN_KEY = 'test-admin-key-cups';

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(check: () => boolean, ms = 4000, what = 'condition') {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

/** short timings so a whole cup runs in a few seconds */
export const FAST: Partial<CupTimes> = { autoStartMs: 40, nextGameMs: 120, liveGraceMs: 400, checkMs: 80, minuteMs: 150, startSoonMs: 150, startLateMs: 4_000, openWaitMs: 250, openAwayMs: 250, openOverMs: 700 };

export type Ack = { ok: boolean; error?: string; cup?: CupView; code?: string; token?: string; count?: number; pushed?: boolean };

export interface Player {
  name: string;
  username: string;
  id: string;
  token: string;
  socket: Socket;
  /** the room view while seated */
  state: RoomView | null;
  /** the newest cup:update */
  cup: CupView | null;
  updates: CupView[];
  readies: CupReadyEvent[];
  invites: CupInviteEvent[];
  mine: CupMineEvent[];
  kicked: RoomKickedEvent[];
}

export const STORE_NAMES = (db: string) => ({ db, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' });

/** a store on a fresh database, and a server on a random port */
export async function startServer(db: string, times: Partial<CupTimes> = FAST, store?: Store) {
  const s = store ?? (await createStore(MONGO!, STORE_NAMES(db), { defaultCoins: 1000, sessionTtlDays: 30 }));
  const server = createBluffServer({ store: s, adminApiKey: ADMIN_KEY, authAttempts: 10_000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 }, cupTimes: times });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  const url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  return { store: s, server, url };
}

export async function dropDb(db: string) {
  const client = new MongoClient(MONGO!);
  await client.connect();
  await client.db(db).dropDatabase();
  await client.close();
}

/** registers an account over HTTP */
export async function register(app: Parameters<typeof request>[0], username: string, displayName = username) {
  const res = await request(app).post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName });
  expect(res.status).toBe(201);
  return { token: res.body.token as string, id: res.body.user.id as string };
}

const GAMES: GameKind[] = ['gomoku', 'uttt', 'chess', 'ludo', 'dots', 'fruit'];

/** a logged-in player's socket that keeps what the server sends (more: extra app flags, e.g. pairs) */
export async function player(url: string, app: Parameters<typeof request>[0], username: string, displayName = username, games: GameKind[] = GAMES, more: object = {}): Promise<Player> {
  const acct = await register(app, username, displayName);
  const socket = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: acct.token, ready: true, rang: true, games, ...more } });
  const p: Player = { name: displayName, username, id: acct.id, token: acct.token, socket, state: null, cup: null, updates: [], readies: [], invites: [], mine: [], kicked: [] };
  socket.on('state', (s: RoomView) => (p.state = s));
  socket.on('cup:update', (c: CupView) => {
    p.cup = c;
    p.updates.push(c);
  });
  socket.on('cup:ready', (e: CupReadyEvent) => p.readies.push(e));
  socket.on('cup:invited', (e: CupInviteEvent) => p.invites.push(e));
  socket.on('cup:mine', (e: CupMineEvent) => p.mine.push(e));
  socket.on('room:kicked', (e: RoomKickedEvent) => p.kicked.push(e));
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  return p;
}

export const send = (p: Player | Socket, event: string, payload: object = {}) =>
  ('socket' in p ? p.socket : p).timeout(4000).emitWithAck(event, payload) as Promise<Ack>;

/** cup settings for tests: a knockout of uttt, no time limit unless asked */
export const cupRules = (over: Partial<CupSettings> = {}): CupSettings => ({
  ...defaultCupSettings('Test'),
  games: { mode: 'one', list: [{ game: 'uttt' }] },
  maxSides: 8,
  turnUpMin: 0,
  ...over,
});

/** a cup made by the host with these players joined (in this order) */
export async function lobby(host: Player, others: Player[], settings: CupSettings): Promise<CupView> {
  const made = await send(host, 'cup:create', { settings });
  expect(made.error).toBeUndefined();
  const code = made.cup!.code;
  for (const p of others) {
    const res = await send(p, 'cup:join', { code });
    expect(res.error).toBeUndefined();
  }
  return (await send(host, 'cup:open', { code })).cup!;
}

/** the match these players are in */
export const matchOf = (cup: CupView, ...ids: string[]) => cup.matches.find((m) => ids.every((id) => m.tables.some((t) => t.players.includes(id))) || ids.every((id) => m.slots.some((s) => s.side === id)))!;

/** the cup as the server holds it now */
export const fresh = async (p: Player, code: string) => (await send(p, 'cup:open', { code })).cup!;

/** two accounts become friends */
export async function befriend(app: Parameters<typeof request>[0], a: Player, b: Player) {
  await request(app).post('/api/friends/request').set('Authorization', `Bearer ${a.token}`).send({ username: b.username }).expect(200);
  await request(app).post(`/api/friends/${a.id}/accept`).set('Authorization', `Bearer ${b.token}`).expect(204);
}

/** an admin account (for switches and maintenance) */
export async function admin(app: Parameters<typeof request>[0], username: string) {
  const acct = await register(app, username);
  await request(app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username }).expect(200);
  return (body: object) => request(app).put('/api/admin/settings').set('Authorization', `Bearer ${acct.token}`).send(body);
}
