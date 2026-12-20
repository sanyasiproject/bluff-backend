import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { dotsLineCount, gomokuCentre, tapuMoves, type Announcement, type GameKind, type PluggedMove, type PluggedView, type RoomView } from '../src/types.js';

// Sikka Line, Five in a Row, Dots and Boxes and Tapu in casual rooms of 6 and 8: one person, bots in every other seat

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['sikka', 'gomoku', 'dots', 'tapu'] } }), state: null, notes: [] };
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

/** a simple legal move for me on my turn, or null while it isn't */
function myMove(p: PluggedView, me: string): PluggedMove | null {
  if (p.kind === 'sikka') {
    const v = p.sikka;
    if (v.turnId !== me) return null;
    const mid = (v.cols - 1) / 2;
    const col = Array.from({ length: v.cols }, (_, c) => c).filter((c) => v.cells[c] === -1).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
    return { kind: 'sikka', move: { type: 'drop', col } };
  }
  if (p.kind === 'gomoku') {
    const v = p.gomoku;
    if (v.turnId !== me) return null;
    const c = gomokuCentre(v.size);
    return { kind: 'gomoku', move: { type: 'place', at: v.moves === 0 ? c : v.cells.findIndex((x, i) => x === -1 && i > c) } };
  }
  if (p.kind === 'dots') {
    const v = p.dots;
    if (v.turnId !== me) return null;
    return { kind: 'dots', move: { type: 'line', line: Array.from({ length: dotsLineCount(v.size) }, (_, l) => l).find((l) => v.lines[l] === undefined)! } };
  }
  if (p.kind === 'tapu') {
    const v = p.tapu;
    if (v.turnId !== me || v.step !== 'move') return null;
    const mine = v.seats.indexOf(me);
    const room = (to: number) => tapuMoves(v.tiles, v.pieces.map((x, i) => (i === mine ? to : x)), v.size, to).length;
    const to = [...v.steps].sort((a, b) => room(b) - room(a) || a - b)[0];
    // the tile just left can always be sunk
    return { kind: 'tapu', move: { type: 'turn', to, sink: v.pieces[mine] } };
  }
  return null;
}

/** progress on the table: changes with every move */
const stepOf = (p: PluggedView) => (p.kind === 'sikka' ? p.sikka.moves : p.kind === 'gomoku' ? p.gomoku.moves : p.kind === 'dots' ? (p.dots.last?.seq ?? 0) : p.kind === 'tapu' ? p.tapu.moves : 0);

/** one person and seats-1 bots in a casual room; the person plays simple moves to the end */
async function playGame(game: GameKind, seats: number, opts: object = {}) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  expect(await send(me, 'room:config', { game, decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  await until(() => me.state?.config.game === game);
  for (let i = 1; i < seats; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  // the table is full: a 9th seat is refused
  if (seats === 8) expect((await send(me, 'room:addBot')).ok).toBe(false);
  await until(() => me.state!.players.length === seats);
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === game);
  const first = me.state!.plugged!;
  let mine = 0;
  while (me.state!.phase === 'playing') {
    const p = me.state!.plugged!;
    const m = myMove(p, me.state!.meId);
    if (m) {
      const before = stepOf(p);
      expect(await send(me, 'game:move', m)).toEqual({ ok: true });
      mine++;
      await until(() => me.state!.phase !== 'playing' || stepOf(me.state!.plugged!) > before, 10_000);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, last: me.state!.plugged!, mine };
}

describe('6 and 8 seats over sockets', () => {
  it('Sikka Line: a person and 7 bots on the 12 × 10 stand', async () => {
    const { me, first, last, mine } = await playGame('sikka', 8, { line: 4 });
    if (first.kind !== 'sikka' || last.kind !== 'sikka') throw new Error('not Sikka Line');
    expect([first.sikka.cols, first.sikka.rows, first.sikka.seats.length]).toEqual([12, 10, 8]);
    expect(first.sikka.colors).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(mine).toBeGreaterThan(0);
    expect(last.sikka.win !== null || last.sikka.moves === 120).toBe(true);
    expect(Object.keys(last.sikka.places)).toHaveLength(8);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);

  it.each([6, 8])('Five in a Row: a person and bots, %i seats, four wins', async (seats) => {
    const { me, first, last } = await playGame('gomoku', seats);
    if (first.kind !== 'gomoku' || last.kind !== 'gomoku') throw new Error('not Five in a Row');
    expect([first.gomoku.size, first.gomoku.win, first.gomoku.seats.length]).toEqual([19, 4, seats]);
    if (last.gomoku.winner) expect(last.gomoku.line!.length).toBeGreaterThanOrEqual(4);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);

  it('Dots and Boxes: a person and 5 bots get 6 × 6 even with 4 × 4 picked', async () => {
    const { me, first, last } = await playGame('dots', 6, { size: 4 });
    if (first.kind !== 'dots' || last.kind !== 'dots') throw new Error('not Dots and Boxes');
    expect(first.dots.size).toBe(6);
    expect(Object.keys(first.dots.scores)).toHaveLength(6);
    expect(Object.keys(last.dots.boxes)).toHaveLength(36);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);

  it.each([6, 8])('Tapu: a person and bots, %i seats, on the 9 × 9 island', async (seats) => {
    const { me, first, last } = await playGame('tapu', seats, { size: 7 });
    if (first.kind !== 'tapu' || last.kind !== 'tapu') throw new Error('not Tapu');
    expect([first.tapu.size, first.tapu.pieces.length, new Set(first.tapu.pieces).size]).toEqual([9, seats, seats]);
    // the game ends with one left, or closes once I am out and only bots are left
    if (last.tapu.winner) expect(Object.keys(last.tapu.places)).toHaveLength(seats);
    else expect(last.tapu.out).toContain(me.state!.meId);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);
});
