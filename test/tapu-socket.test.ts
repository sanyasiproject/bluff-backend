import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { tapuMoves, tapuSinkable, type Announcement, type RoomView, type TapuView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['tapu'] } }), state: null, notes: [] };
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

const tapuOf = (c: Client) => (c.state!.plugged as { kind: 'tapu'; tapu: TapuView }).tapu;

/** one person and some bots; the person steps to the cell with the most room and sinks the tile next to the next rival */
async function playGame(bots: number, config: object) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'tapu', decks: 1, bluffRule: 'one', stake: 0, ...config })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'tapu');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'tapu');
  const first = tapuOf(me);
  let turns = 0;
  while (me.state!.phase === 'playing') {
    const v = tapuOf(me);
    if (v.turnId === me.state!.meId && v.step === 'move') {
      const mine = v.seats.indexOf(v.turnId);
      // a sink before the step is refused, and so is a step too far
      expect(await send(me, 'game:move', { kind: 'tapu', move: { type: 'sink', at: 0 } })).toMatchObject({ ok: false, error: 'Step first' });
      expect(await send(me, 'game:move', { kind: 'tapu', move: { type: 'move', to: -1 } })).toMatchObject({ ok: false, error: "You can't step there" });
      const room = (to: number) => tapuMoves(v.tiles, v.pieces.map((p, i) => (i === mine ? to : p)), v.size, to).length;
      const to = [...v.steps].sort((a, b) => room(b) - room(a) || a - b)[0];
      expect(await send(me, 'game:move', { kind: 'tapu', move: { type: 'move', to } })).toEqual({ ok: true });
      await until(() => tapuOf(me).step === 'sink');
      expect(tapuOf(me).turnId).toBe(me.state!.meId);
      const w = tapuOf(me);
      const sinkable = tapuSinkable(w.tiles, w.pieces);
      const rival = w.pieces.find((p, i) => i !== mine && p >= 0)!;
      const near = sinkable.filter((x) => tapuMoves(w.tiles, w.pieces, w.size, rival).includes(x));
      expect(await send(me, 'game:move', { kind: 'tapu', move: { type: 'move', to: v.steps[0] } })).toMatchObject({ ok: false, error: 'Sink a tile first' });
      expect(await send(me, 'game:move', { kind: 'tapu', move: { type: 'sink', at: (near[0] ?? sinkable[0]) } })).toEqual({ ok: true });
      await until(() => me.state!.phase !== 'playing' || tapuOf(me).moves > v.moves);
      turns++;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: tapuOf(me), turns };
}

describe('Tapu over sockets', () => {
  it('a person and a bot play until one cannot move', async () => {
    const { me, first, v, turns } = await playGame(1, { opts: { size: 7 } });
    expect([first.size, first.tiles.length, first.pieces]).toEqual([7, 49, [3, 45]]);
    expect(turns).toBeGreaterThan(0);
    expect(v.winner).not.toBeNull();
    expect(v.out).toHaveLength(1);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.some((n) => n.kind === 'over' && /is the last one who can move and wins 🎉$/.test(n.text))).toBe(true);
  }, 90_000);

  it('a person and 3 bots on 8 × 8: players go out one by one', async () => {
    const { me, first, v } = await playGame(3, { opts: { size: 8 } });
    expect([first.size, first.pieces]).toEqual([8, [0, 7, 63, 56]]);
    expect(me.notes.filter((n) => /is stuck and out 🌊$/.test(n.text)).length).toBeGreaterThanOrEqual(1);
    if (v.winner) {
      expect(v.out).toHaveLength(3);
      expect(Object.values(v.places).sort()).toEqual([1, 2, 3, 4]);
    } else {
      // once I am out only bots are left playing: the room closes the game
      expect(v.out).toContain(me.state!.meId);
      expect(me.notes.some((n) => n.text === 'Game over. Only bots are left playing')).toBe(true);
    }
  }, 120_000);
});
