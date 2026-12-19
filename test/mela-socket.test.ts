import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/mela/brain.js';
import { createBluffServer } from '../src/server.js';
import type { Announcement, MelaView, RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['mela'], pairs: true } }), state: null, notes: [] };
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

const melaOf = (c: Client) => (c.state!.plugged as { kind: 'mela'; mela: MelaView }).mela;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'mela', move: m });

describe('Mela Maidan over sockets', () => {
  it('a person and two bots fill the fair; refusals read well; the announcer reads stalls and the result', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'P0' });
    for (let i = 0; i < 2; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'mela', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert', opts: { rule: 'snort' } })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'mela');
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'mela');
    const meId = me.state!.meId;
    const first = melaOf(me);
    expect(first.plots).toHaveLength(21);
    expect(first.rule).toBe('snort');
    let mine = 0;
    while (me.state!.phase === 'playing') {
      const v = melaOf(me);
      if (!v.over && v.turnId === meId && v.legal.length > 0) {
        const taken = v.plots.findIndex((p) => p.owner >= 0);
        if (taken >= 0) expect(await move(me, { type: 'place', plot: taken })).toEqual({ ok: false, error: 'That plot already has a stall' });
        expect(await move(me, { type: 'swap' })).toMatchObject({ ok: false });
        const m = decide(v, meId, 'hard', Math.random);
        expect(await move(me, m)).toEqual({ ok: true });
        mine++;
        await until(() => me.state!.phase !== 'playing' || melaOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await until(() => me.notes.some((n) => n.kind === 'over'));
    const v = melaOf(me);
    expect(v.over).toBe(true);
    expect(mine).toBeGreaterThan(0);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(me.notes.some((n) => n.text === 'Mela Maidan (Mela): place stalls; most coins wins')).toBe(true);
    expect(me.notes.filter((n) => / opens a stall on a \d-coin plot$/.test(n.text)).length).toBeGreaterThanOrEqual(mine);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) \d+ coins? 🎉$/.test(n.text))).toBe(true);
  }, 120_000);

  it('Pair up two-player: either partner plays the seat, a turn is the seat’s, the reply may swap', async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => client()));
    const created = await send(all[0], 'room:create', { name: 'P0' });
    expect(await send(all[0], 'room:config', { game: 'mela', decks: 1, bluffRule: 'one', stake: 0, pairs: true })).toEqual({ ok: true });
    for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
    await until(() => all.every((p) => p.state?.config.game === 'mela' && p.state.players.length === 4));
    expect(await send(all[0], 'room:start')).toEqual({ ok: true });
    await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'mela'));
    const seats = melaOf(all[0]).seats;
    expect(seats).toHaveLength(2);
    const v = melaOf(all[0]);
    // the two people of the seat on turn
    const onTurn = all.filter((p) => p.state!.seatId === v.turnId);
    const other = all.filter((p) => p.state!.seatId !== v.turnId);
    expect(onTurn).toHaveLength(2);
    expect(melaOf(onTurn[1]).legal).toHaveLength(16);
    expect(await move(other[0], { type: 'place', plot: 0 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(onTurn[1], { type: 'place', plot: 0 })).toEqual({ ok: true });
    await until(() => melaOf(other[1]).canSwap);
    expect(await move(other[1], { type: 'swap' })).toEqual({ ok: true });
    await until(() => melaOf(all[0]).moves === 2);
    expect(melaOf(all[0]).plots[0].owner).toBe(seats.indexOf(other[1].state!.seatId!));
    expect(melaOf(all[0]).turnId).toBe(v.turnId);
  }, 60_000);
});
