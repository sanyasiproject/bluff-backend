import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, FibNimView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['fibnim'];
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
  expect(await send(all[0], 'room:config', { game: 'fibnim', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'fibnim'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'fibnim'));
  return all;
}

const fibOf = (c: Client) => (c.state!.plugged as { kind: 'fibnim'; fibnim: FibNimView }).fibnim;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'fibnim', move: m });

describe('Fibonacci Nim over sockets', () => {
  it('a person and a bot play a whole game', async () => {
    const [me] = await room(1, 1, { coins: 'small' });
    const meId = me.state!.meId;
    expect(fibOf(me).seats).toContain(meId);
    while (me.state!.phase === 'playing') {
      const v = fibOf(me);
      if (v.turnId === meId) {
        expect(await move(me, { type: 'take', count: v.maxTake })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || fibOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = fibOf(me);
    expect(v.coins).toBe(0);
    expect(v.places[v.winner!]).toBe(1);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 60_000);

  it('two people: turns, errors, the limit after a take', async () => {
    const [a, b] = await room(2, 0, {});
    const v0 = fibOf(a);
    const [first, second] = v0.turnId === a.state!.meId ? [a, b] : [b, a];
    const firstName = first === a ? 'P0' : 'P1';
    expect(v0.maxTake).toBe(v0.coins - 1);
    expect(await move(second, { type: 'take', count: 1 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(first, { type: 'take', count: v0.coins })).toEqual({ ok: false, error: `Take 1 to ${v0.coins - 1} coins` });
    expect(await move(first, { type: 'take', count: 2 })).toEqual({ ok: true });
    await until(() => fibOf(b).moves === 1 && fibOf(a).turnId === second.state!.meId);
    expect(fibOf(b)).toMatchObject({ coins: v0.coins - 2, maxTake: 4, lastTake: 2 });
    expect(await move(second, { type: 'take', count: 5 })).toEqual({ ok: false, error: 'Take 1 to 4 coins' });
    await until(() => a.notes.some((x) => x.text === `${firstName} took 2 coins, ${v0.coins - 2} left`));
  }, 60_000);
});
