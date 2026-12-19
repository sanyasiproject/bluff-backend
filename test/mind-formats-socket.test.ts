import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, GrundyView, NimView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['nim', 'grundy'];
let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  // bots and pauses (the knockout hold too) at 1/20 of human pace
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

async function room(game: string, people: number, bots: number, config: object) {
  const all = await Promise.all(Array.from({ length: people }, () => client()));
  const created = await send(all[0], 'room:create', { name: 'P0' });
  for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: (created as { code?: string }).code, name: `P${i + 1}` })).toMatchObject({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(all[0], 'room:config', { game, decks: 1, bluffRule: 'one', stake: 0, ...config })).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === game));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === game));
  return all;
}

const nimOf = (c: Client) => (c.state!.plugged as { kind: 'nim'; nim: NimView }).nim;
const grundyOf = (c: Client) => (c.state!.plugged as { kind: 'grundy'; grundy: GrundyView }).grundy;

describe('mind game formats over sockets', () => {
  it('Nim knockout: three people, two round winners, a fresh deal after the hold, the one left finishes last', async () => {
    const all = await room('nim', 3, 0, { opts: { piles: 2, size: 'small' } });
    expect(nimOf(all[0])).toMatchObject({ format: 'knockout', teams: null, out: [], round: 1, winnerIds: [] });
    // whoever is to move takes 1 from the first pile with coins
    while (all[0].state!.phase === 'playing') {
      const v = nimOf(all[0]);
      const me = all.find((c) => c.state!.meId === v.turnId && nimOf(c).moves === v.moves);
      if (me) {
        const pile = v.piles.findIndex((n) => n > 0);
        expect(await send(me, 'game:move', { kind: 'nim', move: { type: 'take', pile, count: 1 } })).toEqual({ ok: true });
        await until(() => all[0].state!.phase !== 'playing' || nimOf(all[0]).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = nimOf(all[0]);
    expect(v).toMatchObject({ format: 'knockout', round: 2, left: [] });
    expect(v.out).toHaveLength(2);
    // the first round's winner wins; the one left finishes last
    const last = v.seats.find((id) => !v.out.includes(id))!;
    expect(v.winnerIds).toEqual([v.out[0]]);
    expect(v.winner).toBe(v.out[0]);
    expect(v.places).toEqual({ [v.out[0]]: 1, [v.out[1]]: 2, [last]: 3 });
    await until(() => all[0].notes.some((n) => n.kind === 'over'));
    const texts = all[0].notes.map((n) => n.text);
    const nameOf = (id: string) => `P${all.findIndex((c) => c.state!.meId === id)}`;
    expect(texts).toContain(`${nameOf(v.out[0])} takes the last coin and wins round 1 🏆`);
    expect(texts).toContain('Round 2: a fresh deal for the last 2');
    expect(texts).toContain(`${nameOf(v.out[1])} takes the last coin and wins round 2 🏆`);
    expect(texts).toContain(`Game over. ${nameOf(last)} finishes last`);
  }, 60_000);

  it('Grundy Split 2 vs 2: a person and 3 bots, the teams alternate, both partners win', async () => {
    const [me] = await room('grundy', 1, 3, { teams: true, opts: { size: 'small' } });
    const first = grundyOf(me);
    expect(first).toMatchObject({ format: 'teams', out: [], round: 1, winnerIds: [] });
    expect(first.teams!.flat().sort()).toEqual([...first.seats].sort());
    expect(first.teams).toEqual([[first.seats[0], first.seats[2]], [first.seats[1], first.seats[3]]]);
    expect(me.state!.teams).toEqual(first.teams);
    const teamOf = (id: string) => (first.teams![0].includes(id) ? 0 : 1);
    // moves seen one after the other always come from different teams
    let prev: { seq: number; id: string } | null = null;
    let checked = 0;
    while (me.state!.phase === 'playing') {
      const v = grundyOf(me);
      if (v.last && (!prev || v.last.seq > prev.seq)) {
        if (prev && v.last.seq === prev.seq + 1) {
          expect(teamOf(v.last.playerId)).not.toBe(teamOf(prev.id));
          checked++;
        }
        prev = { seq: v.last.seq, id: v.last.playerId };
      }
      if (v.turnId === me.state!.meId) {
        const pile = v.piles.findIndex((n) => n >= 3);
        expect(await send(me, 'game:move', { kind: 'grundy', move: { type: 'split', pile, take: 1 } })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || grundyOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = grundyOf(me);
    expect(checked).toBeGreaterThan(0);
    expect(v.winnerIds).toHaveLength(2);
    expect(first.teams!.some((t) => [...t].sort().join() === [...v.winnerIds].sort().join())).toBe(true);
    expect(Object.values(v.places).sort()).toEqual([1, 1, 2, 2]);
    await until(() => me.notes.some((n) => n.kind === 'over'));
    expect(me.notes.find((n) => n.kind === 'over')!.text).toMatch(/has no split left\. .+ and .+ win 🎉$/);
  }, 90_000);
});
