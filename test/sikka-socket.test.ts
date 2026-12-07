import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, RoomView, SikkaView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['sikka'] } }), state: null, notes: [] };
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

const sikkaOf = (c: Client) => (c.state!.plugged as { kind: 'sikka'; sikka: SikkaView }).sikka;

/** one person and some bots; the person drops in the free column nearest the middle */
async function playGame(bots: number, config: object) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'sikka', decks: 1, bluffRule: 'one', stake: 0, ...config })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'sikka');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'sikka');
  const first = sikkaOf(me);
  while (me.state!.phase === 'playing') {
    const v = sikkaOf(me);
    if (v.turnId === me.state!.meId) {
      // a column off the board is refused
      expect(await send(me, 'game:move', { kind: 'sikka', move: { type: 'drop', col: v.cols } })).toMatchObject({ ok: false, error: 'Pick a column on the board' });
      const cols = Array.from({ length: v.cols }, (_, c) => c).filter((c) => v.cells[c] === -1);
      const mid = (v.cols - 1) / 2;
      const col = cols.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
      expect(await send(me, 'game:move', { kind: 'sikka', move: { type: 'drop', col } })).toEqual({ ok: true });
      await until(() => me.state!.phase !== 'playing' || sikkaOf(me).moves > v.moves);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: sikkaOf(me) };
}

describe('Sikka Line over sockets', () => {
  it('a person and a bot play to a line or a full board', async () => {
    const { me, first, v } = await playGame(1, { opts: { line: 4, board: 'auto' } });
    expect([first.cols, first.rows, first.line]).toEqual([7, 6, 4]);
    expect(v.win !== null || v.draw).toBe(true);
    if (v.win) expect(v.win.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 60_000);

  it('Jodi: a person and 3 bots play in teams with shared colours', async () => {
    const { me, first, v } = await playGame(3, { teams: true, opts: { line: 4 } });
    expect([first.cols, first.rows]).toEqual([7, 6]);
    expect(first.teams).not.toBeNull();
    expect(first.colors).toEqual([0, 1, 0, 1]);
    expect(first.teams!.flat().sort()).toEqual([...first.seats].sort());
    if (v.win) {
      expect(v.winners).toHaveLength(2);
      expect(first.teams!.some((t) => t.every((id) => v.winners.includes(id)))).toBe(true);
    } else expect(v.draw).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 90_000);
});
