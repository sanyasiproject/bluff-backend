import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { jhoomarFalls, type Announcement, type JhoomarView, type RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['jhoomar'] } }), state: null, notes: [] };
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

const jhoomarOf = (c: Client) => (c.state!.plugged as { kind: 'jhoomar'; jhoomar: JhoomarView }).jhoomar;
const snip = (thread: number) => ({ kind: 'jhoomar', move: { type: 'snip', thread } });

/** one person and some bots; the person checks a refusal, then snips the thread that drops the most rival beads */
async function playGame(bots: number, opts: object) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'jhoomar', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'jhoomar');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'jhoomar');
  const first = jhoomarOf(me);
  let turns = 0;
  while (me.state!.phase === 'playing') {
    const v = jhoomarOf(me);
    const id = me.state!.meId;
    const seat = v.seats.indexOf(id);
    if (v.turnId === id && v.legal.length > 0) {
      const away = v.threads.findIndex((t, k) => t.alive && !v.legal.includes(k));
      if (away >= 0) expect(await send(me, 'game:move', snip(away))).toMatchObject({ ok: false, error: 'Snip a thread touching one of your beads' });
      const haul = (k: number) => jhoomarFalls(v.beads, v.threads, k).reduce((s, i) => s + (v.beads[i].owner === seat ? -1 : v.beads[i].owner < 0 ? 2 : 1), 0);
      const k = v.legal.reduce((a, b) => (haul(b) > haul(a) ? b : a));
      const fell = jhoomarFalls(v.beads, v.threads, k);
      expect(await send(me, 'game:move', snip(k))).toEqual({ ok: true });
      const w = jhoomarOf(me);
      expect(w.last).toMatchObject({ seq: v.moves + 1, playerId: id, thread: k, fell });
      expect(w.threads[k].alive).toBe(false);
      for (const i of fell) expect(w.beads[i].alive).toBe(false);
      turns++;
      await until(() => me.state!.phase !== 'playing' || jhoomarOf(me).moves > v.moves);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: jhoomarOf(me), turns };
}

describe('Jhoomar over sockets', () => {
  it('a person and a bot play to the end; the announcer reads the snips and the result', async () => {
    const { me, first, v, turns } = await playGame(1, {});
    expect([first.cols, first.rows, first.beads.length, first.duel]).toEqual([6, 5, 30, 'score']);
    expect(first.snipsLeft).toEqual(Object.fromEntries(first.seats.map((id) => [id, 8])));
    expect(turns).toBeGreaterThan(0);
    expect(v.over).toBe(true);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.some((n) => n.kind === 'play' && / snipped a thread/.test(n.text))).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) \d+ points? 🎉$/.test(n.text))).toBe(true);
  }, 90_000);

  it('Last cut with a bot: the last cutter wins', async () => {
    const { me, v } = await playGame(1, { duel: 'lastcut' });
    expect(v.duel).toBe('lastcut');
    expect(v.snipsLeft).toBeNull();
    expect(v.winnerIds).toHaveLength(1);
    expect(me.notes.some((n) => n.kind === 'over' && /made the last cut and wins 🏆$/.test(n.text))).toBe(true);
  }, 90_000);

  it('a person and 4 bots: a 7 x 6 chandelier, places for all five', async () => {
    const { first, v } = await playGame(4, {});
    expect([first.cols, first.rows, first.beads.length]).toEqual([7, 6, 42]);
    expect(v.over).toBe(true);
    expect(Object.keys(v.places)).toHaveLength(5);
    expect(Object.values(v.places)).toContain(1);
  }, 120_000);
});
