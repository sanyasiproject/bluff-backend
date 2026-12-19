import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/barsaat/brain.js';
import { createBluffServer } from '../src/server.js';
import type { Announcement, BarsaatView, RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['barsaat'], pairs: true } }), state: null, notes: [] };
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

const bsOf = (c: Client) => (c.state!.plugged as { kind: 'barsaat'; barsaat: BarsaatView }).barsaat;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'barsaat', move: m });

/** one person and some bots in a mode; the person plays the hard bot's choice, skipping one round for the stand-in */
async function playGame(mode: 'nadi' | 'baandh', bots: number) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'barsaat', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert', opts: { mode } })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'barsaat');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'barsaat');
  const meId = me.state!.meId;
  const first = bsOf(me);
  const done = new Set<string>();
  while (me.state!.phase === 'playing') {
    const v = bsOf(me);
    if (!v.over && v.phase === 'draft' && v.turnId === meId && !done.has(`d${v.moves}`)) {
      done.add(`d${v.moves}`);
      expect(await move(me, decide(v, meId, 'hard', Math.random))).toEqual({ ok: true });
    } else if (!v.over && v.phase === 'build' && !v.lock.locked.includes(meId) && !done.has(`r${v.round}`)) {
      done.add(`r${v.round}`);
      if (v.round !== 2) {
        const res = await move(me, decide(v, meId, 'hard', Math.random));
        if (res.ok) {
          const again = await move(me, decide(v, meId, 'normal', Math.random));
          if (again.ok) expect(bsOf(me).round).toBeGreaterThan(v.round);
          else expect(again.error).toBeTruthy();
        }
      }
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  await until(() => me.notes.some((n) => n.kind === 'over'));
  return { me, first, v: bsOf(me) };
}

describe('Barsaat over sockets', () => {
  it('Nadi Chor: a person and two bots play every round; the rain is announced; a stand-in plays a missed round', async () => {
    const { me, first, v } = await playGame('nadi', 2);
    expect(first).toMatchObject({ mode: 'nadi', phase: 'build', size: 12, rounds: 10, myLock: null });
    expect([v.over, v.moves, v.lock.endsAt]).toEqual([true, 10, null]);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(me.notes.filter((n) => /^Rain after round \d+: .+ \+[\d.]+, .+ \+[\d.]+, .+ \+[\d.]+$/.test(n.text))).toHaveLength(10);
    expect(me.notes.some((n) => n.text === 'Nadi Chor: 10 rounds. Dig, pile or dam one square a round')).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) [\d.]+ points? 🎉$/.test(n.text))).toBe(true);
  }, 120_000);

  it('Baandh: the field draft on turns, then 8 rounds with monsoons after 3, 6 and 8', async () => {
    const { me, first, v } = await playGame('baandh', 1);
    expect(first).toMatchObject({ mode: 'baandh', phase: 'draft', size: 6, rounds: 8 });
    expect(v.fields.filter((f) => f >= 0)).toHaveLength(6);
    expect([v.over, v.round]).toEqual([true, 8]);
    expect(me.notes.filter((n) => / takes a field$/.test(n.text))).toHaveLength(6);
    expect(me.notes.filter((n) => /^Monsoon ×[123] after round [368]: /.test(n.text))).toHaveLength(3);
  }, 120_000);

  it('Pair up: either partner locks for the seat, the first lock counts, the other side sees only that it locked', async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => client()));
    const created = await send(all[0], 'room:create', { name: 'P0' });
    expect(await send(all[0], 'room:config', { game: 'barsaat', decks: 1, bluffRule: 'one', stake: 0, pairs: true })).toEqual({ ok: true });
    for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
    await until(() => all.every((p) => p.state?.config.game === 'barsaat' && p.state.players.length === 4));
    expect(await send(all[0], 'room:start')).toEqual({ ok: true });
    await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'barsaat'));
    const [p0, p1, p2] = all;
    const seat = p0.state!.seatId!;
    expect(p2.state!.seatId).toBe(seat);
    const a = decide(bsOf(p2), seat, 'hard', Math.random);
    expect(await move(p2, a)).toEqual({ ok: true });
    expect(await move(p0, a)).toEqual({ ok: false, error: 'Already locked' });
    await until(() => bsOf(p1).lock.locked.includes(seat) || bsOf(p1).round > 1);
    if (bsOf(p1).round === 1) {
      expect(bsOf(p1).myLock).toBeNull();
      expect(bsOf(p0).myLock).toEqual({ action: (a as { action: unknown }).action, blocks: [] });
    }
    // the other seat never locks: the deadline resolves the round
    await until(() => bsOf(p0).round === 2);
    expect(bsOf(p0).last!.actions[seat]).toEqual((a as { action: unknown }).action);
  }, 60_000);
});
