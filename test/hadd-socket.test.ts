import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/hadd/brain.js';
import { createBluffServer } from '../src/server.js';
import type { Announcement, HaddView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string; code?: string };

let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  // bots and lock-in deadlines at 1/20 of human pace
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.05 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['hadd'], pairs: true } }), state: null, notes: [] };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  c.socket.on('announce', (n: Announcement) => c.notes.push(n));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

/** the per-player rate limit can refuse a machine-fast move: wait and send again */
async function send(c: Client, event: string, payload: object = {}): Promise<Res> {
  for (let i = 0; ; i++) {
    const res: Res = await c.socket.timeout(3000).emitWithAck(event, payload);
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

const haddOf = (c: Client) => (c.state!.plugged as { kind: 'hadd'; hadd: HaddView }).hadd;
const lock = (c: Client, cell: number) => send(c, 'game:move', { kind: 'hadd', move: { type: 'lock', cell } });

describe('Hadd over sockets', () => {
  it('a person and two bots play every turn; a lock is final and refused outside reach; the deadline plays a stand-in', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'P0' });
    for (let i = 0; i < 2; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'hadd', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert' })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'hadd');
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'hadd');
    const meId = me.state!.meId;
    const first = haddOf(me);
    expect(first).toMatchObject({ size: 8, turn: 1, turns: 28, myLock: null });
    expect(first.reach.length).toBeGreaterThan(0);
    const played = new Set<number>();
    while (me.state!.phase === 'playing') {
      const v = haddOf(me);
      if (!v.over && !played.has(v.turn) && !v.lock.locked.includes(meId)) {
        played.add(v.turn);
        if (v.turn === 1) expect(await lock(me, 63)).toEqual({ ok: false, error: 'Pick a cell in your land or one step outside it' });
        // turn 3: no lock, the deadline plays the person's stand-in
        if (v.turn === 3) continue;
        const res = await lock(me, decide(v, meId, 'hard', Math.random).cell);
        if (res.ok) {
          // a second lock is refused, unless my lock closed the turn and this one went to the next
          const again = await lock(me, v.reach[0]);
          if (again.ok) expect(haddOf(me).turn).toBeGreaterThan(v.turn);
          else expect(again.error).toMatch(/^(Already locked|Pick a cell in your land or one step outside it)$/);
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await until(() => me.notes.some((n) => n.kind === 'over'));
    const v = haddOf(me);
    expect([v.over, v.moves, v.lock.endsAt]).toEqual([true, 28, null]);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(v.winnerIds.length).toBeGreaterThan(0);
    expect(me.notes.some((n) => n.text === 'Hadd: 28 turns. Claim, fortify or chip one cell a turn')).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) \d+ points?( \(more cells\))? 🎉$/.test(n.text))).toBe(true);
  }, 120_000);

  it('Pair up: either partner locks for the seat, the first lock counts, the other side sees only that it locked', async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => client()));
    const created = await send(all[0], 'room:create', { name: 'P0' });
    expect(await send(all[0], 'room:config', { game: 'hadd', decks: 1, bluffRule: 'one', stake: 0, pairs: true })).toEqual({ ok: true });
    for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
    await until(() => all.every((p) => p.state?.config.game === 'hadd' && p.state.players.length === 4));
    expect(await send(all[0], 'room:start')).toEqual({ ok: true });
    await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'hadd'));
    const [p0, p1, p2] = all;
    const seat = p0.state!.seatId!;
    expect(p2.state!.seatId).toBe(seat);
    const v = haddOf(p2);
    expect(v.reach).toEqual(haddOf(p0).reach);
    expect(await lock(p2, v.reach[0])).toEqual({ ok: true });
    expect(await lock(p0, v.reach[1])).toEqual({ ok: false, error: 'Already locked' });
    await until(() => haddOf(p1).lock.locked.includes(seat) || haddOf(p1).turn > 1);
    if (haddOf(p1).turn === 1) {
      expect(haddOf(p1).myLock).toBeNull();
      expect(haddOf(p0).myLock).toBe(v.reach[0]);
    }
    // the other seat never locks: the deadline resolves the turn
    await until(() => haddOf(p0).turn === 2);
    expect(haddOf(p0).last!.picks[seat]).toBe(v.reach[0]);
  }, 60_000);
});
