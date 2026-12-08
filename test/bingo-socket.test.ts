import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, BingoView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['bingo'];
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
  expect(await send(all[0], 'room:config', { game: 'bingo', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'bingo'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'bingo'));
  return all;
}

const bingoOf = (c: Client) => (c.state!.plugged as { kind: 'bingo'; bingo: BingoView }).bingo;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'bingo', move: m });

/** people call the lowest uncalled number on their turn until the game ends */
async function playOut(people: Client[]) {
  const me = people[0];
  while (me.state!.phase === 'playing' && bingoOf(me).phase !== 'over') {
    for (const p of people) {
      const v = bingoOf(p);
      if (v.phase === 'play' && v.turnId === p.state!.meId) {
        const num = Array.from({ length: 25 }, (_, i) => i + 1).find((n) => !v.called.includes(n))!;
        const res = await move(p, { type: 'call', num });
        if (res.ok) await until(() => bingoOf(p).called.length > v.called.length || bingoOf(p).phase === 'over');
      }
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  await until(() => people.every((p) => bingoOf(p).phase === 'over'));
}

describe('Bingo over sockets', () => {
  it('a person arranges, gets ready and plays a bot to BINGO', async () => {
    const [me] = await room(1, 1, { setup: 30 });
    const v0 = bingoOf(me);
    expect(v0).toMatchObject({ phase: 'setup', setupSec: 30, callSec: 20, grids: {} });
    expect(v0.mine).toEqual(Array(25).fill(0));
    expect(await move(me, { type: 'call', num: 1 })).toMatchObject({ ok: false, error: 'Arrange your grid first' });
    expect(await move(me, { type: 'grid', grid: [3, 3, ...Array(23).fill(0)] })).toMatchObject({ ok: false, error: 'Put each number 1 to 25 once' });
    expect(await move(me, { type: 'grid', grid: [1, 2, 3, ...Array(22).fill(0)] })).toEqual({ ok: true });
    await until(() => bingoOf(me).mine![2] === 3);
    expect(await move(me, { type: 'auto' })).toEqual({ ok: true });
    await until(() => !bingoOf(me).mine!.includes(0));
    expect(bingoOf(me).mine!.slice(0, 3)).toEqual([1, 2, 3]);
    expect(await move(me, { type: 'ready' })).toEqual({ ok: true });
    expect(await move(me, { type: 'grid', grid: Array(25).fill(0) })).toMatchObject({ ok: false });
    await until(() => bingoOf(me).phase === 'play', 8000);
    expect(me.notes.some((n) => n.kind === 'round' && n.text.includes('calls first 🔢'))).toBe(true);
    expect(bingoOf(me).grids).toEqual({});
    await playOut([me]);
    const v = bingoOf(me);
    expect(v.winner).not.toBeNull();
    expect(v.lines[v.winner!]).toBeGreaterThanOrEqual(5);
    expect(Object.keys(v.grids)).toHaveLength(2);
    expect(Object.keys(v.places)).toHaveLength(2);
    await until(() => me.notes.some((n) => n.kind === 'over'));
    expect(me.notes.find((n) => n.kind === 'over')!.text).toMatch(/^BINGO! .+ wins 🎉$/);
    expect(me.notes.some((n) => n.kind === 'play' && / calls \d+$/.test(n.text))).toBe(true);
  }, 60_000);

  it('two people and a bot: grids stay hidden from each other until the end', async () => {
    const people = await room(2, 1, {});
    const [a, b] = people;
    expect(await move(a, { type: 'grid', grid: [25, ...Array(24).fill(0)] })).toEqual({ ok: true });
    await until(() => bingoOf(a).mine![0] === 25);
    expect(bingoOf(b).mine![0]).toBe(0);
    expect(bingoOf(b).grids).toEqual({});
    expect(await move(b, { type: 'call', num: 1 })).toMatchObject({ ok: false, error: 'Arrange your grid first' });
    for (const p of people) expect(await move(p, { type: 'ready' })).toEqual({ ok: true });
    await until(() => people.every((p) => bingoOf(p).phase === 'play'), 8000);
    const turn = bingoOf(a).turnId!;
    const other = people.find((p) => p.state!.meId !== turn && bingoOf(p).seats.includes(p.state!.meId));
    if (other) expect(await move(other, { type: 'call', num: 1 })).toMatchObject({ ok: false, error: 'Not your turn' });
    expect(bingoOf(a).grids).toEqual({});
    expect(JSON.stringify(bingoOf(b).mine)).not.toBe(JSON.stringify(bingoOf(a).mine));
    await playOut(people);
    const v = bingoOf(b);
    expect(Object.keys(v.grids)).toHaveLength(3);
    expect(v.grids[a.state!.meId][0]).toBe(25);
    expect(Object.values(v.places).sort()).toEqual([1, 2, 3]);
  }, 60_000);
});
