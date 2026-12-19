import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { rastaDist, type Announcement, type RastaView, type RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['rasta'] } }), state: null, notes: [] };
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

const rastaOf = (c: Client) => (c.state!.plugged as { kind: 'rasta'; rasta: RastaView }).rasta;

async function room(bots: number) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'rasta', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'rasta');
  return me;
}

/** one person and some bots; the person steps along their shortest path */
async function playGame(bots: number) {
  const me = await room(bots);
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'rasta');
  const first = rastaOf(me);
  let walled = false;
  while (me.state!.phase === 'playing') {
    const v = rastaOf(me);
    const seat = v.seats.indexOf(me.state!.meId!);
    if (v.turnId === me.state!.meId && v.steps.length > 0) {
      // a cell that isn't a step target is refused
      expect(await send(me, 'game:move', { kind: 'rasta', move: { type: 'step', to: v.pawns[seat] } })).toMatchObject({ ok: false, error: "You can't step there" });
      if (!walled) {
        // one wall of our own: off the board is refused, then a fitting one far from everyone
        expect(await send(me, 'game:move', { kind: 'rasta', move: { type: 'wall', r: 8, c: 0, o: 'h' } })).toMatchObject({ ok: false, error: "That wall doesn't fit there" });
        walled = true;
        const res = await send(me, 'game:move', { kind: 'rasta', move: { type: 'wall', r: 7, c: 0, o: 'v' } });
        if (res.ok) {
          await until(() => me.state!.phase !== 'playing' || rastaOf(me).moves > v.moves);
          continue;
        }
      }
      const to = [...v.steps].sort((a, b) => rastaDist(v.walls, a, v.sides[seat]) - rastaDist(v.walls, b, v.sides[seat]))[0];
      expect(await send(me, 'game:move', { kind: 'rasta', move: { type: 'step', to } })).toEqual({ ok: true });
      await until(() => me.state!.phase !== 'playing' || rastaOf(me).moves > v.moves);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: rastaOf(me) };
}

describe('Rasta Rok over sockets', () => {
  it('a person and 2 bots: bottom, top and left, walls 7 / 7 / 6, the left seat never starts', async () => {
    const { me, first, v } = await playGame(2);
    expect(first.sides).toEqual([0, 2, 1]);
    expect(Object.values(first.wallsLeft)).toEqual([7, 7, 6]);
    expect(first.starter).not.toBe(first.seats[2]);
    expect(v.winner).not.toBeNull();
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);

  it('a person and a bot race to the far side', async () => {
    const { me, first, v } = await playGame(1);
    expect(first.sides).toEqual([0, 2]);
    expect(Object.values(first.wallsLeft)).toEqual([10, 10]);
    expect(v.winner).not.toBeNull();
    expect(['goal', 'limit']).toContain(v.end);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 90_000);

  it('a person and 3 bots, one on each side', async () => {
    const { me, first, v } = await playGame(3);
    expect(first.sides).toEqual([0, 1, 2, 3]);
    expect(Object.values(first.wallsLeft)).toEqual([5, 5, 5, 5]);
    expect(v.winner).not.toBeNull();
    expect(Object.keys(v.places)).toHaveLength(4);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);
});
