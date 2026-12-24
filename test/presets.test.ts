import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { PIN_TEXT, PRESETS_PER_GAME, type InviteEvent, type PresetsResponse, type RoomPreset, type RoomView } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_presets_${Date.now()}`;

const LUDO = { game: 'ludo', decks: 1, bluffRule: 'one', stake: 0, turnTimer: true, turnSec: 15, botLevel: 'hard', opts: { mode: 'quick' } };

describe.skipIf(!MONGO)('presets and PIN invites (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const sockets: Socket[] = [];

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    server.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
    await store.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const register = async (username: string, displayName: string) => {
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName });
    expect(res.status).toBe(201);
    return { token: res.body.token as string, id: res.body.user.id as string };
  };

  it('saves, lists, replaces by name, limits and deletes presets per account and game', async () => {
    const me = await register('preset_a', 'Pa');
    const other = await register('preset_b', 'Pb');
    const auth = bearer(me.token);
    expect((await api().get('/api/me/presets')).status).toBe(401);
    expect((await api().get('/api/me/presets').set(auth)).body).toEqual({ presets: [] });

    const saved = await api().post('/api/me/presets').set(auth).send({ name: '  Quick  fun ', config: LUDO, bots: 2 });
    expect(saved.status).toBe(200);
    const preset = saved.body.preset as RoomPreset;
    expect(preset).toMatchObject({ name: 'Quick fun', game: 'ludo', bots: 2, config: { game: 'ludo', turnTimer: true, turnSec: 15, botLevel: 'hard', opts: { mode: 'quick' } } });
    expect((saved.body as PresetsResponse).presets).toHaveLength(1);

    // the same name (any case) replaces it
    const again = await api().post('/api/me/presets').set(auth).send({ name: 'QUICK FUN', config: { ...LUDO, opts: { mode: 'classic' } }, bots: 1 });
    expect(again.body.preset).toMatchObject({ id: preset.id, name: 'QUICK FUN', bots: 1, config: { opts: { mode: 'classic' } } });

    for (let i = 2; i <= PRESETS_PER_GAME; i++) expect((await api().post('/api/me/presets').set(auth).send({ name: `P${i}`, config: LUDO })).status).toBe(200);
    const full = await api().post('/api/me/presets').set(auth).send({ name: 'One more', config: LUDO });
    expect(full.status).toBe(409);
    expect(full.body.error).toMatch(/5 presets per game/);
    // another game has its own 5
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'Dots', config: { ...LUDO, game: 'dots', opts: { size: 5 } } })).status).toBe(200);
    expect((await api().get('/api/me/presets?game=ludo').set(auth)).body.presets).toHaveLength(PRESETS_PER_GAME);
    expect((await api().get('/api/me/presets').set(auth)).body.presets).toHaveLength(PRESETS_PER_GAME + 1);
    expect((await api().get('/api/me/presets?game=nope').set(auth)).status).toBe(400);

    // bad input
    expect((await api().post('/api/me/presets').set(auth).send({ name: '', config: LUDO })).status).toBe(400);
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'x'.repeat(25), config: LUDO })).status).toBe(400);
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'Bad', config: { ...LUDO, stake: 7 } })).status).toBe(400);
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'Bots', config: LUDO, bots: 4 })).status).toBe(400);

    // only the owner can delete it
    expect((await api().delete(`/api/me/presets/${preset.id}`).set(bearer(other.token))).status).toBe(404);
    expect((await api().get('/api/me/presets').set(bearer(other.token))).body.presets).toEqual([]);
    const del = await api().delete(`/api/me/presets/${preset.id}`).set(auth);
    expect(del.status).toBe(200);
    expect((del.body as PresetsResponse).presets).toHaveLength(PRESETS_PER_GAME - 1);
    expect((await api().delete('/api/me/presets/not-an-id').set(auth)).status).toBe(404);
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'One more', config: LUDO })).status).toBe(200);
  });

  it('preset bots follow the table: up to 7 at an 8-seat table, 4 with Pair up; the old Ranked switch is dropped', async () => {
    const me = await register('preset_c', 'Pc');
    const auth = bearer(me.token);
    const bluff = { game: 'bluff', decks: 1, bluffRule: 'one', stake: 0 };
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'Eight', config: bluff, bots: 7 })).status).toBe(200);
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'Nine', config: bluff, bots: 8 })).body.error).toBe('Bots must be 0 to 7');
    const old = await api().post('/api/me/presets').set(auth).send({ name: 'Ranked', config: { ...bluff, ranked: true }, bots: 5 });
    expect(old.status).toBe(200);
    expect(old.body.preset.config).not.toHaveProperty('ranked');
    const snakes = { ...bluff, game: 'snakes', pairs: true };
    expect((await api().post('/api/me/presets').set(auth).send({ name: 'Pairs', config: snakes, bots: 5 })).body.error).toBe('Bots must be 0 to 4');
  });

  it("the host's invite to a locked room carries the PIN, and the friend joins with it", async () => {
    const a = await register('pin_host', 'Host');
    const b = await register('pin_friend', 'Friend');
    expect((await api().post('/api/friends/request').set(bearer(a.token)).send({ username: 'pin_friend' })).body.result).toBe('sent');
    expect((await api().post(`/api/friends/${a.id}/accept`).set(bearer(b.token))).status).toBe(204);
    const open = async (token: string) => {
      const s = connect(url, { transports: ['websocket'], forceNew: true, auth: { token } });
      sockets.push(s);
      await new Promise<void>((resolve) => s.once('connect', () => resolve()));
      return s;
    };
    const send = (s: Socket, event: string, payload: object = {}) => s.timeout(3000).emitWithAck(event, payload) as Promise<{ ok: boolean; code?: string; error?: string }>;
    const hs = await open(a.token);
    const fs = await open(b.token);
    const invites: InviteEvent[] = [];
    fs.on('invite', (i: InviteEvent) => invites.push(i));
    let fView: RoomView | null = null;
    fs.on('state', (v: RoomView) => (fView = v));
    const { code } = await send(hs, 'room:create', {});
    expect(await send(hs, 'room:pin', { pin: '2468' })).toEqual({ ok: true });
    expect(await send(hs, 'friend:invite', { userId: b.id })).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(invites).toEqual([{ fromId: a.id, fromName: 'Host', code, game: 'bluff', pin: '2468' }]);
    expect(await send(fs, 'room:join', { code })).toEqual({ ok: false, error: PIN_TEXT.needed });
    expect(await send(fs, 'room:join', { code, pin: invites[0].pin })).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(fView!.locked).toBe(true);
    expect(fView!.pin).toBeNull();
  });
});
