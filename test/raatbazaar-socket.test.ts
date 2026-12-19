import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/raatbazaar/brain.js';
import { createBluffServer } from '../src/server.js';
import type { Announcement, RaatBazaarView, RoomView } from '../src/types.js';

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

async function client(pairs = false): Promise<Client> {
  const auth = { rang: true, games: ['raatbazaar'], ...(pairs && { pairs: true }) };
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth }), state: null, notes: [] };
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

const rbOf = (c: Client) => (c.state!.plugged as { kind: 'raatbazaar'; raatbazaar: RaatBazaarView }).raatbazaar;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'raatbazaar', move: m });

describe('Raat Bazaar over sockets', () => {
  it('a person and two Expert bots play one market with setup stalls; orders stay secret', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'P0' });
    for (let i = 0; i < 2; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'raatbazaar', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert', opts: { markets: 1, advanced: true } })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'raatbazaar');
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'raatbazaar');
    const meId = me.state!.meId;
    const first = rbOf(me);
    expect(first).toMatchObject({ market: 1, markets: 1, advanced: true, minute: 0, myOrders: [null, null] });
    expect(first.runners).toHaveLength(6);
    expect(first.stalls.some((s) => s.setup)).toBe(true);
    expect(await move(me, { type: 'order', runner: 5, node: 0 })).toEqual({ ok: false, error: 'Pick one of your runners' });
    expect(await move(me, { type: 'order', runner: 0, node: 999 })).toEqual({ ok: false, error: 'Pick a junction on the map' });
    let minute = -1;
    let sent = 0;
    while (me.state!.phase === 'playing') {
      const v = rbOf(me);
      expect(v.myOrders).not.toBeNull();
      if (!v.over && v.lock.endsAt !== null && v.minute !== minute) {
        minute = v.minute;
        const want = decide(v, meId, 'hard', Math.random);
        for (let k = 0; k < want.length; k++) {
          if (want[k] === v.myOrders![k]) continue;
          const res = await move(me, { type: 'order', runner: k, node: want[k] });
          // the minute may have moved on under us (a stall just opened)
          if (res.ok) sent++;
          else expect(['That stall is already open', 'The next market is opening', 'The game is over']).toContain(res.error);
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await until(() => me.notes.some((n) => n.kind === 'over'));
    const v = rbOf(me);
    expect(sent).toBeGreaterThan(0);
    expect(v.over).toBe(true);
    expect(v.minute).toBeGreaterThan(0);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(v.winnerIds.length).toBeGreaterThanOrEqual(1);
    expect(v.stalls.some((s) => s.openedBy.length > 0)).toBe(true);
  }, 60_000);

  it('Pair up: two people fly one seat, each sets a runner; the seat locks once both runners have orders', async () => {
    const [a, b, c] = await Promise.all([client(true), client(true), client(true)]);
    const created = (await send(a, 'room:create', { name: 'P0' })) as Res & { code?: string };
    expect(await send(a, 'room:config', { game: 'raatbazaar', decks: 1, bluffRule: 'one', stake: 0, pairs: true, botLevel: 'normal', opts: { markets: 1 } })).toEqual({ ok: true });
    expect(await send(b, 'room:join', { code: created.code, name: 'P1' })).toMatchObject({ ok: true });
    expect(await send(c, 'room:join', { code: created.code, name: 'P2' })).toMatchObject({ ok: true });
    await until(() => [a, b, c].every((p) => p.state?.config.game === 'raatbazaar' && p.state.players.length >= 2));
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b, c].every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'raatbazaar'));
    // P0 and P2 share the first seat
    const seat = a.state!.seatId!;
    expect(c.state!.seatId).toBe(seat);
    const v = rbOf(a);
    expect(v.seats).toHaveLength(2);
    const gate = v.gates[v.seats.indexOf(seat)];
    const target = v.stalls[0].node;
    expect(await move(a, { type: 'order', runner: 0, node: target })).toEqual({ ok: true });
    await until(() => rbOf(c).myOrders?.[0] === target || rbOf(c).minute > 0);
    // the rival seat sees only its own (empty) orders
    if (rbOf(b).minute === 0) expect(rbOf(b).myOrders).toEqual([null, null]);
    expect(await move(c, { type: 'order', runner: 1, node: gate })).toEqual({ ok: true });
    await until(() => rbOf(a).lock.locked.includes(seat) || rbOf(a).minute > 0);
    await until(() => JSON.stringify(rbOf(a).myOrders) === JSON.stringify(rbOf(c).myOrders));
    // b plays nothing: stand-ins move b's runners at each deadline
    await until(() => a.state!.phase !== 'playing', 30_000);
    await until(() => a.notes.some((n) => n.kind === 'over'));
    expect(rbOf(a).over && rbOf(c).over).toBe(true);
    expect(rbOf(b).runners.filter((r) => r.seat === rbOf(b).seats.indexOf(b.state!.seatId!)).some((r) => r.node !== rbOf(b).gates[r.seat])).toBe(true);
  }, 60_000);
});
