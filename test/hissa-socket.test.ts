import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { HISSA_ROUNDS, HISSA_TILES, type Announcement, type HissaView, type RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['hissa'] } }), state: null, notes: [] };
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

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const hissaOf = (c: Client) => (c.state!.plugged as { kind: 'hissa'; hissa: HissaView }).hissa;
const move = (m: object) => ({ kind: 'hissa', move: m });

/** one person and some bots; the person checks a few refusals, cuts evenly and takes the piece with the most baskets */
async function playGame(bots: number, split: 'strip' | 'free') {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'hissa', decks: 1, bluffRule: 'one', stake: 0, opts: { split } })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'hissa');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'hissa');
  const first = hissaOf(me);
  let cuts = 0;
  let takes = 0;
  while (me.state!.phase === 'playing') {
    const v = hissaOf(me);
    const id = me.state!.meId;
    if (v.turnId === id && v.phase === 'cut') {
      const n = v.seats.length;
      const T = v.tiles.length;
      if (split === 'strip') {
        expect(await send(me, 'game:move', move({ type: 'take', piece: 0 }))).toMatchObject({ ok: false, error: 'Wait for the cut' });
        expect(await send(me, 'game:move', move({ type: 'cut', knives: [] }))).toMatchObject({ ok: false });
        const knives = Array.from({ length: n - 1 }, (_, j) => Math.round(((j + 1) * T) / n) - 1);
        expect(await send(me, 'game:move', move({ type: 'cut', knives }))).toEqual({ ok: true });
      } else {
        expect(await send(me, 'game:move', move({ type: 'split', pieces: [[0]] }))).toMatchObject({ ok: false, error: `Make exactly ${n} piles` });
        const piles: number[][] = Array.from({ length: n }, () => []);
        for (let t = 0; t < T; t++) piles[t % n].push(t);
        expect(await send(me, 'game:move', move({ type: 'split', pieces: piles }))).toEqual({ ok: true });
      }
      cuts++;
      await until(() => me.state!.phase !== 'playing' || hissaOf(me).moves > v.moves);
    } else if (v.turnId === id && v.phase === 'choose') {
      const taken = v.taken.findIndex((t) => t !== null);
      if (taken >= 0) expect(await send(me, 'game:move', move({ type: 'take', piece: taken }))).toMatchObject({ ok: false, error: 'That piece is taken' });
      const score = (p: number[]) => p.reduce((s, t) => s + (v.tiles[t].good >= 0 ? v.tiles[t].baskets : -2), 0);
      let best = -1;
      v.pieces!.forEach((p, i) => {
        if (v.taken[i] === null && (best < 0 || score(p) > score(v.pieces![best]))) best = i;
      });
      expect(await send(me, 'game:move', move({ type: 'take', piece: best }))).toEqual({ ok: true });
      takes++;
      const w = hissaOf(me);
      // my piece is mine (the cutter's keep may have followed at once)
      expect(w.taken[best]).toBe(id);
      expect(w.last).toMatchObject({ type: 'take' });
      await until(() => me.state!.phase !== 'playing' || hissaOf(me).moves > w.moves || hissaOf(me).round > w.round);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: hissaOf(me), cuts, takes };
}

describe('Hissa over sockets', () => {
  it('a person and a bot play the knife game; the announcer reads cuts, takes and the result', async () => {
    const { me, first, v, cuts, takes } = await playGame(1, 'strip');
    expect([first.tiles.length, first.rounds, first.split]).toEqual([HISSA_TILES[2], HISSA_ROUNDS[2], 'strip']);
    expect(cuts).toBe(3);
    expect(takes).toBe(3);
    expect([v.over, v.phase, v.round]).toEqual([true, 'over', 6]);
    // 6 cuts and 12 pieces shared out
    expect(v.moves).toBe(18);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.filter((n) => n.kind === 'play' && / cut the strip into 2 pieces$/.test(n.text)).length).toBe(6);
    expect(me.notes.some((n) => n.kind === 'play' && / keeps the last piece: /.test(n.text))).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^.+ (wins|share) the market with -?\d+ points 🎉$/.test(n.text))).toBe(true);
  }, 90_000);

  it('a person and 3 bots play free split: one cut each, everyone gets a pile every round', async () => {
    const { v, cuts, takes } = await playGame(3, 'free');
    expect(cuts).toBe(1);
    expect(takes).toBe(3);
    expect([v.over, v.round, v.moves]).toEqual([true, 4, 20]);
    expect(Object.keys(v.places)).toHaveLength(4);
  }, 120_000);
});
