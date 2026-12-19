import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, WythoffView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['wythoff'];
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
  expect(await send(all[0], 'room:config', { game: 'wythoff', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'wythoff'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'wythoff'));
  return all;
}

const wyOf = (c: Client) => (c.state!.plugged as { kind: 'wythoff'; wythoff: WythoffView }).wythoff;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'wythoff', move: m });

describe('Wythoff over sockets', () => {
  it('a person and a bot play a whole game', async () => {
    const [me] = await room(1, 1, { size: 'small' });
    const meId = me.state!.meId;
    expect(wyOf(me).seats).toContain(meId);
    while (me.state!.phase === 'playing') {
      const v = wyOf(me);
      if (v.turnId === meId) {
        const from = v.piles[0] > 0 ? 'a' : 'b';
        expect(await move(me, { type: 'take', from, count: 1 })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || wyOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = wyOf(me);
    expect(v.piles).toEqual([0, 0]);
    expect(v.places[v.winner!]).toBe(1);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 60_000);

  it('two people: turns, errors, a take from both that is announced', async () => {
    const [a, b] = await room(2, 0, {});
    const v0 = wyOf(a);
    const [first, second] = v0.turnId === a.state!.meId ? [a, b] : [b, a];
    const firstName = first === a ? 'P0' : 'P1';
    expect(await move(second, { type: 'take', from: 'a', count: 1 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(first, { type: 'take', from: 'c', count: 1 })).toEqual({ ok: false, error: 'Take from one pile or from both' });
    expect(await move(first, { type: 'take', from: 'a', count: v0.piles[0] + 1 })).toMatchObject({ ok: false });
    expect(await move(first, { type: 'take', from: 'both', count: 1 })).toEqual({ ok: true });
    await until(() => wyOf(b).moves === 1 && wyOf(a).turnId === second.state!.meId);
    expect(wyOf(b).piles).toEqual([v0.piles[0] - 1, v0.piles[1] - 1]);
    await until(() => a.notes.some((x) => x.text === `${firstName} took 1 from both piles`));
  }, 60_000);
});
