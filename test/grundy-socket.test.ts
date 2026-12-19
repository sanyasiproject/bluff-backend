import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, GrundyView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['grundy'];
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
  expect(await send(all[0], 'room:config', { game: 'grundy', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'grundy'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'grundy'));
  return all;
}

const grOf = (c: Client) => (c.state!.plugged as { kind: 'grundy'; grundy: GrundyView }).grundy;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'grundy', move: m });

describe('Grundy Split over sockets', () => {
  it('a person and a bot play a whole game', async () => {
    const [me] = await room(1, 1, { start: 'few', size: 'small' });
    const meId = me.state!.meId;
    expect(grOf(me).seats).toContain(meId);
    while (me.state!.phase === 'playing') {
      const v = grOf(me);
      if (v.turnId === meId) {
        const pile = v.piles.findIndex((n) => n >= 3);
        expect(await move(me, { type: 'split', pile, take: 1 })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || grOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = grOf(me);
    expect(v.piles.every((n) => n <= 2)).toBe(true);
    expect(v.places[v.winner!]).toBe(1);
    expect(me.notes.some((n) => n.kind === 'over' && n.text.includes('has no split left'))).toBe(true);
  }, 60_000);

  it('two people: turns, errors, a split that is announced', async () => {
    const [a, b] = await room(2, 0, { size: 'big' });
    const v0 = grOf(a);
    const [first, second] = v0.turnId === a.state!.meId ? [a, b] : [b, a];
    const firstName = first === a ? 'P0' : 'P1';
    const n = v0.piles[0];
    expect(v0.piles).toHaveLength(1);
    expect(await move(second, { type: 'split', pile: 0, take: 1 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(first, { type: 'split', pile: 1, take: 1 })).toEqual({ ok: false, error: 'Pick a pile of 3 or more coins' });
    expect(await move(first, { type: 'split', pile: 0, take: n })).toEqual({ ok: false, error: 'Split it into two unequal piles' });
    expect(await move(first, { type: 'split', pile: 0, take: 1 })).toEqual({ ok: true });
    await until(() => grOf(b).moves === 1 && grOf(a).turnId === second.state!.meId);
    expect(grOf(b).piles).toEqual([1, n - 1]);
    await until(() => a.notes.some((x) => x.text === `${firstName} split ${n} into 1 and ${n - 1}`));
  }, 60_000);
});
