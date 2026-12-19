import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, ChompView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['chomp'];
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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: GAMES } }), state: null, notes: [] };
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

async function room(people: number, bots: number, opts: object) {
  const all = await Promise.all(Array.from({ length: people }, () => client()));
  const created = await send(all[0], 'room:create', { name: 'P0' });
  for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: (created as { code?: string }).code, name: `P${i + 1}` })).toMatchObject({ ok: true });
  expect(await send(all[0], 'room:config', { game: 'chomp', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'chomp'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'chomp'));
  return all;
}

const viewOf = (c: Client) => (c.state!.plugged as { kind: 'chomp'; chomp: ChompView }).chomp;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'chomp', move: m });

describe('Chomp over sockets', () => {
  it('a person and two bots play a whole game; the poison goes by itself', async () => {
    const [me] = await room(1, 2, { board: '4x5' });
    const meId = me.state!.meId;
    expect(viewOf(me)).toMatchObject({ rows: 4, cols: 5, widths: [5, 5, 5, 5] });
    while (me.state!.phase === 'playing') {
      const v = viewOf(me);
      const only = v.widths[0] === 1 && v.widths.slice(1).every((w) => w === 0);
      if (v.turnId === meId && !only) {
        // the last square of the lowest row with any left (never the poison: more than it is left)
        let row = v.widths.length - 1;
        while (v.widths[row] === 0) row--;
        expect(await move(me, { type: 'eat', row, col: v.widths[row] - 1 })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || viewOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = viewOf(me);
    expect(v.over).toBe(true);
    expect(v.loser).not.toBeNull();
    expect(v.places[v.loser!]).toBe(3);
    expect(me.notes.some((n) => n.kind === 'over' && n.text.includes('eats the poison'))).toBe(true);
  }, 60_000);

  it('two people: errors, then the forced poison bite', async () => {
    const [a, b] = await room(2, 0, {});
    const [first, second] = viewOf(a).turnId === a.state!.meId ? [a, b] : [b, a];
    expect(await move(second, { type: 'eat', row: 1, col: 1 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(first, { type: 'eat', row: 0, col: 0 })).toEqual({ ok: false, error: 'The poison goes last' });
    expect(await move(first, { type: 'eat', row: 9, col: 0 })).toEqual({ ok: false, error: 'Pick a square that is still there' });
    expect(await move(first, { type: 'eat', row: 1, col: 0 })).toEqual({ ok: true });
    await until(() => viewOf(second).turnId === second.state!.meId);
    expect(viewOf(second).widths).toEqual([6, 0, 0, 0, 0]);
    expect(await move(second, { type: 'eat', row: 0, col: 1 })).toEqual({ ok: true });
    await until(() => a.state!.phase !== 'playing' && b.state!.phase !== 'playing');
    expect(viewOf(a)).toMatchObject({ loser: first.state!.meId, over: true, last: { row: 0, col: 0, auto: true } });
    expect(viewOf(a).places).toEqual({ [second.state!.meId]: 1, [first.state!.meId]: 2 });
  }, 30_000);
});
