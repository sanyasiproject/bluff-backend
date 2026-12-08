import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, NavaView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['nava'];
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
  expect(await send(all[0], 'room:config', { game: 'nava', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'nava'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'nava'));
  return all;
}

const navaOf = (c: Client) => (c.state!.plugged as { kind: 'nava'; nava: NavaView }).nava;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'nava', move: m });

describe('Navakankari over sockets', () => {
  it('a person and a bot play a whole game from the legal lists', async () => {
    const [me] = await room(1, 1, { flying: true, doubleMill: 1 });
    const meId = me.state!.meId;
    expect(navaOf(me).seats).toContain(meId);
    expect(navaOf(me).phase).toBe('place');
    while (me.state!.phase === 'playing') {
      const v = navaOf(me);
      if (v.turnId === meId) {
        const m = v.step === 'remove' ? { type: 'remove', at: v.legal.remove[0] } : v.phase === 'place' ? { type: 'place', to: v.legal.place[0] } : { type: 'move', from: v.legal.move[0][0], to: v.legal.move[0][1] };
        expect(await move(me, m)).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || navaOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = navaOf(me);
    expect(v.end).not.toBeNull();
    expect(v.phase).toBe('over');
    expect(v.legal).toEqual({ place: [], move: [], remove: [] });
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 90_000);

  it('two people: turns, a line of three and the take, errors, then a resign', async () => {
    const [a, b] = await room(2, 0, {});
    const v0 = navaOf(a);
    const [first, second] = v0.starter === a.state!.meId ? [a, b] : [b, a];
    const firstName = first === a ? 'P0' : 'P1';
    const secondName = first === a ? 'P1' : 'P0';
    expect(await move(second, { type: 'place', to: 0 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(first, { type: 'move', from: 0, to: 1 })).toEqual({ ok: false, error: 'Place all your gotis first' });
    expect(await move(first, { type: 'jump' })).toEqual({ ok: false, error: 'Invalid move' });
    const steps: [Client, number][] = [[first, 0], [second, 8], [first, 1], [second, 9], [first, 2]];
    for (const [c, to] of steps) {
      const n = navaOf(c).moves;
      expect(await move(c, { type: 'place', to })).toEqual({ ok: true });
      await until(() => navaOf(a).moves > n && navaOf(b).moves > n);
    }
    expect(navaOf(a)).toMatchObject({ step: 'remove', turnId: first.state!.meId, removeLeft: 1 });
    await until(() => a.notes.some((x) => x.text === `${firstName} makes a line of three! ⭕`));
    expect(await move(first, { type: 'place', to: 3 })).toEqual({ ok: false, error: 'Take one of their gotis first' });
    expect(await move(first, { type: 'remove', at: 0 })).toEqual({ ok: false, error: 'Pick one of their gotis' });
    expect(await move(first, { type: 'remove', at: 8 })).toEqual({ ok: true });
    await until(() => navaOf(b).turnId === second.state!.meId);
    expect(navaOf(a).taken[first.state!.meId]).toBe(1);
    expect(navaOf(a).cells[8]).toBe(-1);
    // resign on the other's turn
    expect(await move(first, { type: 'resign' })).toEqual({ ok: true });
    await until(() => a.state!.phase !== 'playing' && b.state!.phase !== 'playing');
    expect(navaOf(a)).toMatchObject({ end: 'resign', winner: second.state!.meId });
    expect(a.notes.some((n) => n.kind === 'over' && n.text === `${firstName} resigns. ${secondName} wins 🎉`)).toBe(true);
  }, 60_000);
});
