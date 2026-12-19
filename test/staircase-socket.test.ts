import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, StaircaseView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['staircase'];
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
  expect(await send(all[0], 'room:config', { game: 'staircase', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'staircase'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'staircase'));
  return all;
}

const stOf = (c: Client) => (c.state!.plugged as { kind: 'staircase'; staircase: StaircaseView }).staircase;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'staircase', move: m });

describe('Staircase Nim over sockets', () => {
  it('a person and a bot play a whole game', async () => {
    const [me] = await room(1, 1, { steps: 4 });
    const meId = me.state!.meId;
    expect(stOf(me).seats).toContain(meId);
    expect(stOf(me).steps).toHaveLength(4);
    const total = stOf(me).steps.reduce((a, b) => a + b, 0);
    while (me.state!.phase === 'playing') {
      const v = stOf(me);
      if (v.turnId === meId) {
        const i = v.steps.findIndex((n) => n > 0);
        expect(await move(me, { type: 'move', step: i + 1, count: v.steps[i] })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || stOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = stOf(me);
    expect(v.steps.every((n) => n === 0)).toBe(true);
    expect(v.ground).toBe(total);
    expect(v.places[v.winner!]).toBe(1);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 60_000);

  it('two people: turns, errors, a move down that is announced', async () => {
    const [a, b] = await room(2, 0, { steps: 5, coins: 'more' });
    const v0 = stOf(a);
    const [first, second] = v0.turnId === a.state!.meId ? [a, b] : [b, a];
    const firstName = first === a ? 'P0' : 'P1';
    expect(await move(second, { type: 'move', step: 3, count: 1 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(first, { type: 'move', step: 6, count: 1 })).toEqual({ ok: false, error: 'Pick a step with coins' });
    expect(await move(first, { type: 'move', step: 3, count: v0.steps[2] + 1 })).toEqual({ ok: false, error: `Move 1 to ${v0.steps[2]} coins` });
    expect(await move(first, { type: 'move', step: 3, count: 2 })).toEqual({ ok: true });
    await until(() => stOf(b).moves === 1 && stOf(a).turnId === second.state!.meId);
    expect(stOf(b).steps.slice(1, 3)).toEqual([v0.steps[1] + 2, v0.steps[2] - 2]);
    await until(() => a.notes.some((x) => x.text === `${firstName} moved 2 coins from step 3 to 2`));
  }, 60_000);
});
