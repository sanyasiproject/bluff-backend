import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/hawa/brain.js';
import { createBluffServer } from '../src/server.js';
import type { Announcement, HawaView, RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['hawa'], pairs: true } }), state: null, notes: [] };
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

const hawaOf = (c: Client) => (c.state!.plugged as { kind: 'hawa'; hawa: HawaView }).hawa;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'hawa', move: m });

describe('Hawa Ka Rukh over sockets', () => {
  it('a person and two expert bots fly 12 rounds; sets stay private, a lock is final, bots lock by themselves', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'P0' });
    for (let i = 0; i < 2; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'hawa', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert' })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'hawa');
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'hawa');
    const meId = me.state!.meId;
    const first = hawaOf(me);
    expect(first).toMatchObject({ rows: 8, cols: 24, sector: 8, round: 1, rounds: 12, shiftRound: 7, myDraft: [0, 0], myLock: null });
    expect(first.balloons).toHaveLength(6);
    expect(first.villages).toHaveLength(12);
    const played = new Set<number>();
    while (me.state!.phase === 'playing') {
      const v = hawaOf(me);
      if (!v.over && !played.has(v.round) && !v.lock.locked.includes(meId)) {
        played.add(v.round);
        if (v.round === 1) {
          expect(await move(me, { type: 'set', balloon: 0, d: 2 })).toEqual({ ok: false, error: 'Pick up, hold or down' });
          const res = await move(me, { type: 'set', balloon: 1, d: 1 });
          if (res.ok) await until(() => hawaOf(me).round !== 1 || hawaOf(me).myDraft?.[1] === 1);
        }
        // round 3: no lock, the deadline plays the person's stand-in
        if (v.round === 3) continue;
        const res = await move(me, decide(v, meId, 'hard', Math.random));
        if (res.ok) expect(await move(me, { type: 'lock' })).toMatchObject({ ok: false });
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await until(() => me.notes.some((n) => n.kind === 'over'));
    const v = hawaOf(me);
    expect(v.over).toBe(true);
    expect(v.moves).toBe(12);
    expect(v.lock.endsAt).toBeNull();
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(v.winnerIds.length).toBeGreaterThan(0);
    expect(me.notes.some((n) => n.text === 'Monsoon shift! The high wind now blows west 🌬️')).toBe(true);
  }, 90_000);

  it('Pair up: partners share one seat’s sets, the first lock counts, the other side sees only that it locked', async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => client()));
    const created = await send(all[0], 'room:create', { name: 'P0' });
    expect(await send(all[0], 'room:config', { game: 'hawa', decks: 1, bluffRule: 'one', stake: 0, pairs: true })).toEqual({ ok: true });
    for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
    await until(() => all.every((p) => p.state?.config.game === 'hawa' && p.state.players.length === 4));
    expect(await send(all[0], 'room:start')).toEqual({ ok: true });
    await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'hawa'));
    const [p0, p1, p2] = all;
    const seat = p0.state!.seatId!;
    expect(p2.state!.seatId).toBe(seat);
    expect(hawaOf(p0).balloons).toHaveLength(6);
    expect(await move(p2, { type: 'set', balloon: 2, d: -1 })).toEqual({ ok: true });
    await until(() => hawaOf(p0).myDraft?.[2] === -1);
    expect(hawaOf(p1).myDraft).toEqual([0, 0, 0]);
    expect(await move(p0, { type: 'lock' })).toEqual({ ok: true });
    expect(await move(p2, { type: 'lock', d: [1, 1, 1] })).toEqual({ ok: false, error: 'Already locked' });
    await until(() => hawaOf(p1).lock.locked.includes(seat) || hawaOf(p1).round > 1);
    if (hawaOf(p1).round === 1) {
      expect(hawaOf(p1).myLock).toBeNull();
      expect(hawaOf(p2).myLock).toEqual([0, 0, -1]);
    }
    // the other seat never locks: the deadline resolves the round
    await until(() => hawaOf(p0).round === 2);
    expect(hawaOf(p0).last!.choices[seat]).toEqual([0, 0, -1]);
  }, 60_000);
});
