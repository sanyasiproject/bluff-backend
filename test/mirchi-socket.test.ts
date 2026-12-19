import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { gridNear8, MIRCHI_CLOSED, MIRCHI_PLANT, MIRCHI_ROUNDS, type Announcement, type MirchiMoveInput, type MirchiView, type RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string; code?: string };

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['mirchi'], pairs: true } }), state: null, notes: [] };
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

const mirchiOf = (c: Client) => (c.state!.plugged as { kind: 'mirchi'; mirchi: MirchiView }).mirchi;
const move = (c: Client, m: MirchiMoveInput) => send(c, 'game:move', { kind: 'mirchi', move: m });

/** cells a chilli may go, from the view: closed, not the home row or gold */
const plantable = (v: MirchiView) => v.open.flatMap((o, i) => (o === MIRCHI_CLOSED && Math.floor(i / v.size) !== v.homeRow && !v.gold[i] && Math.abs(Math.floor(i / v.size) - Math.floor(v.size / 2)) > 1 ? [i] : []));

describe('Mirchi Maidan over sockets', () => {
  it('a person and 2 bots: plant, 25 lock-in rounds, the announcer and places', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'P0' });
    for (let i = 0; i < 2; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'mirchi', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'mirchi');
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'mirchi');
    const first = mirchiOf(me);
    expect([first.phase, first.size, first.diggers.length, first.rounds]).toEqual(['plant', 9, 6, MIRCHI_ROUNDS]);
    const spots = plantable(first);
    expect(await move(me, { type: 'plant', cells: spots.slice(0, 2) })).toMatchObject({ ok: false, error: `Plant exactly ${MIRCHI_PLANT[3]} chillies` });
    expect(await move(me, { type: 'plant', cells: spots.slice(0, MIRCHI_PLANT[3]) })).toEqual({ ok: true });
    await until(() => mirchiOf(me).phase === 'play', 10_000);
    const id = me.state!.meId;
    const seat = mirchiOf(me).seats.indexOf(id);
    expect(mirchiOf(me).myChillies).toHaveLength(MIRCHI_PLANT[3]);
    while (me.state!.phase === 'playing') {
      const v = mirchiOf(me);
      if (v.phase === 'play' && !v.lock.locked.includes(id)) {
        // dig the first closed neighbour that isn't my own chilli, else wait
        const orders = v.diggers.filter((d) => d.seat === seat).map((d) => {
          const c = gridNear8(v.size, d.cell).find((j) => v.open[j] === MIRCHI_CLOSED && !v.myChillies.includes(j));
          return c === undefined ? { kind: 'wait' as const } : { kind: 'dig' as const, cell: c };
        });
        expect(await move(me, { type: 'set', digger: 0, order: orders[0] })).toEqual({ ok: true });
        const res = await move(me, { type: 'lock', orders });
        if (res.ok) await until(() => me.state!.phase !== 'playing' || mirchiOf(me).round > v.round || mirchiOf(me).over);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = mirchiOf(me);
    expect([v.over, v.round, v.moves]).toEqual([true, MIRCHI_ROUNDS, MIRCHI_ROUNDS + 1]);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(me.notes.some((n) => n.text === 'The chillies are planted. Start digging!')).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) \d+ points? 🎉$/.test(n.text))).toBe(true);
  }, 120_000);

  it('Pair up: partners share one seat’s drafts, the first lock counts, the other seat sees only that it locked', async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => client()));
    const created = await send(all[0], 'room:create', { name: 'P0' });
    expect(await send(all[0], 'room:config', { game: 'mirchi', decks: 1, bluffRule: 'one', stake: 0, pairs: true })).toEqual({ ok: true });
    for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
    await until(() => all.every((p) => p.state?.config.game === 'mirchi' && p.state.players.length === 4));
    expect(await send(all[0], 'room:start')).toEqual({ ok: true });
    await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'mirchi'));
    const [p0, p1, p2] = all;
    const seat = p0.state!.seatId!;
    const other = p1.state!.seatId!;
    expect(p2.state!.seatId).toBe(seat);
    const spots = plantable(mirchiOf(p0));
    expect(await move(p0, { type: 'plant', cells: spots.slice(0, 5) })).toEqual({ ok: true });
    expect(await move(p2, { type: 'plant', cells: spots.slice(5, 10) })).toEqual({ ok: false, error: 'Already locked' });
    await until(() => mirchiOf(p2).myChillies.length === 5);
    expect(mirchiOf(p1).myChillies).toEqual([]);
    expect(await move(p1, { type: 'plant', cells: spots.slice(10, 15) })).toEqual({ ok: true });
    await until(() => mirchiOf(p0).phase === 'play');
    expect(await move(p2, { type: 'set', digger: 2, order: { kind: 'sniff' } })).toEqual({ ok: true });
    await until(() => mirchiOf(p0).myDraft?.[2]?.kind === 'sniff');
    expect(mirchiOf(p1).myDraft).toEqual([{ kind: 'wait' }, { kind: 'wait' }, { kind: 'wait' }]);
    expect(await move(p0, { type: 'lock' })).toEqual({ ok: true });
    expect(await move(p2, { type: 'lock' })).toEqual({ ok: false, error: 'Already locked' });
    await until(() => mirchiOf(p1).lock.locked.includes(seat));
    expect(mirchiOf(p1).myLock).toBeNull();
    expect(mirchiOf(p2).myLock?.[2]).toEqual({ kind: 'sniff' });
    expect(await move(p1, { type: 'lock' })).toEqual({ ok: true });
    await until(() => mirchiOf(p0).round === 2);
    expect(mirchiOf(p0).last!.orders[seat][2]).toEqual({ kind: 'sniff' });
    expect(mirchiOf(p0).sniffLeft).toEqual([other]);
  }, 60_000);
});
