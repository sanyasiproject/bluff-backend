import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/khazana/brain.js';
import { dist } from '../src/games/khazana/map.js';
import { createBluffServer } from '../src/server.js';
import { KHAZANA_REACH, type Announcement, type KhazanaView, type RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  // bots and pauses at 1/20 of human pace
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.05 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['khazana'] } }), state: null, notes: [] };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  c.socket.on('announce', (n: Announcement) => c.notes.push(n));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

/** the per-player rate limit can refuse a machine-fast move: wait and send again */
async function send(c: Client, event: string, payload: object = {}): Promise<Res> {
  for (let i = 0; ; i++) {
    const res: Res = await c.socket.timeout(2000).emitWithAck(event, payload);
    if (res.error !== 'Too fast, slow down' || i >= 15) return res;
    await new Promise((r) => setTimeout(r, 300 + 100 * i));
  }
}

async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const kzOf = (c: Client) => (c.state!.plugged as { kind: 'khazana'; khazana: KhazanaView }).khazana;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'khazana', move: m });

/** one person and some bots; the person plays the Hard brain's move from their own view, after checking a few refusals */
async function playGame(bots: number, config: object) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'khazana', decks: 1, bluffRule: 'one', stake: 0, ...config })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'khazana');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'khazana');
  const meId = me.state!.meId;
  const first = kzOf(me);
  let turns = 0;
  let leaks = 0;
  while (me.state!.phase === 'playing') {
    const v = kzOf(me);
    // never another player's tip while playing (a leaver's would be public, but nobody leaves here)
    expect(v.tips).toBeNull();
    expect(v.myTip).not.toBeNull();
    // a stuck jeep only finishes its leak; it never gets an act step
    if (v.turnId && v.step === 'act') expect(v.stuck).not.toContain(v.turnId);
    if (v.turnId === meId && !v.over) {
      const before = v.moves;
      if (v.step === 'act') {
        const rival = v.seats.find((id) => id !== meId)!;
        const far = v.terrain.findIndex((_, c) => dist(c, v.jeeps[meId]) > KHAZANA_REACH + 2);
        expect(await move(me, { type: 'leak', cell: 0 })).toMatchObject({ ok: false, error: 'You place a no cube only after a "no"' });
        expect(await move(me, { type: 'ask', cell: far, of: rival })).toMatchObject({ ok: false, error: `Pick a cell within ${KHAZANA_REACH} steps of your jeep` });
        expect(await move(me, { type: 'ask', cell: v.jeeps[meId], of: meId })).toMatchObject({ ok: false, error: 'Ask one of your rivals' });
        turns++;
      } else {
        expect(await move(me, { type: 'dig', cell: v.jeeps[meId] })).toMatchObject({ ok: false, error: 'Place your no cube first' });
        leaks++;
      }
      expect(await move(me, decide(v, meId, 'hard', Math.random))).toEqual({ ok: true });
      await until(() => me.state!.phase !== 'playing' || kzOf(me).moves > before);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  // the game-over line can land just after the last state
  await until(() => me.notes.some((n) => n.kind === 'over'));
  return { me, meId, first, v: kzOf(me), turns, leaks };
}

describe('Khazana Khoj over sockets', () => {
  it('a person and a bot hunt until someone digs up the khazana', async () => {
    const { me, first, v, turns } = await playGame(1, { opts: { helper: true } });
    expect(first.terrain).toHaveLength(80);
    expect(first.tipPool.length).toBeGreaterThan(5);
    expect(first.possible).not.toBeNull();
    expect(Object.keys(first.jeeps)).toHaveLength(2);
    expect(turns).toBeGreaterThan(0);
    expect(v.over).toBe(true);
    // the end shows the treasure and every tip
    expect(Object.keys(v.tips ?? {})).toHaveLength(2);
    if (v.winner) {
      expect(v.treasure).not.toBeNull();
      expect(Object.values(v.places).sort()).toEqual([1, 2]);
      expect(me.notes.some((n) => n.kind === 'over' && /dug and found the khazana! 💰$/.test(n.text))).toBe(true);
    }
    expect(me.notes.some((n) => / asked .+ about .+: (yes|no)$/.test(n.text))).toBe(true);
  }, 90_000);

  it('a person and 3 bots on hard tips with the helper off', async () => {
    const { me, first, v } = await playGame(3, { opts: { helper: false, tips: 'hard' } });
    expect(first.possible).toBeNull();
    expect(first.tipPool.some((t) => /^(Not|More than) /.test(t.text))).toBe(true);
    expect(Object.keys(first.jeeps)).toHaveLength(4);
    expect(v.over).toBe(true);
    expect(Object.keys(v.tips ?? {})).toHaveLength(4);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);

  it('a casual table of 8: a person and 7 bots', async () => {
    const { me, first, v } = await playGame(7, { opts: { helper: true } });
    expect(Object.keys(first.jeeps)).toHaveLength(8);
    expect(first.seats).toHaveLength(8);
    expect(v.over).toBe(true);
    expect(Object.keys(v.tips ?? {})).toHaveLength(8);
    if (v.winner) expect(Object.values(v.places).filter((p) => p === 1)).toHaveLength(1);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);
});
