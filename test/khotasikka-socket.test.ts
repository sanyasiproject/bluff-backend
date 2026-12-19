import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, KhotaSikkaView, RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['khotasikka'], pairs: true } }), state: null, notes: [] };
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

const ksOf = (c: Client) => (c.state!.plugged as { kind: 'khotasikka'; khotasikka: KhotaSikkaView }).khotasikka;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'khotasikka', move: m });

describe('Khota Sikka over sockets', () => {
  it('a person and 2 bots play to the end: forge, weigh on my turn, claim windows, the announcer reads the needle', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'P0' });
    for (let i = 0; i < 2; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'khotasikka', decks: 1, bluffRule: 'one', stake: 0, opts: { expert: 'both' } })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'khotasikka');
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'khotasikka');
    const id = me.state!.meId;
    const first = ksOf(me);
    expect([first.phase, first.coins, first.myDealt.length, first.expert, first.myJugaad]).toEqual(['forge', 12, 3, 'both', 'ready']);
    expect(await move(me, { type: 'forge', coin: 99, dir: 1 })).toMatchObject({ ok: false, error: 'No such coin' });
    expect(await move(me, { type: 'forge', coin: first.myDealt[0], dir: -1 })).toEqual({ ok: true });
    expect(await move(me, { type: 'forge', coin: first.myDealt[1], dir: -1 })).toMatchObject({ ok: false, error: 'Already locked' });
    let weighed = 0;
    while (me.state!.phase === 'playing') {
      const v = ksOf(me);
      if (v.phase === 'claim' && !v.lock.locked.includes(id)) {
        expect(await move(me, { type: 'pass' })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || ksOf(me).phase !== 'claim' || ksOf(me).history.length > v.history.length);
      } else if (v.phase === 'weigh' && v.turnId === id) {
        const caught = new Set(v.caught.map((c) => c.coin));
        const free = Array.from({ length: v.coins }, (_, i) => i + 1).filter((c) => !caught.has(c));
        expect(await move(me, { type: 'weigh', left: [free[0]], right: [free[1], free[2]] })).toMatchObject({ ok: false, error: 'Every pan needs the same number of coins' });
        expect(await move(me, { type: 'weigh', left: [free[0]], right: [free[1]] })).toEqual({ ok: true });
        weighed++;
        await until(() => ksOf(me).history.length > v.history.length);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = ksOf(me);
    expect(v.over).toBe(true);
    // every fake caught ends it early; else 3 weighings each
    expect(weighed).toBeGreaterThanOrEqual(1);
    expect(weighed).toBeLessThanOrEqual(3);
    expect(v.history.length === 9 || v.caught.length === 3).toBe(true);
    expect(v.forgeries && Object.keys(v.forgeries)).toHaveLength(3);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(me.notes.some((n) => n.kind === 'round' && /^Every coin is forged/.test(n.text))).toBe(true);
    expect(me.notes.some((n) => n.kind === 'play' && / weighed .+: (level|left pan down \d|right pan down \d|.*pan)/.test(n.text))).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. /.test(n.text))).toBe(true);
  }, 120_000);

  it('Pair up: partners share one seat, the first lock counts, the other side sees only that it locked', async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => client()));
    const created = await send(all[0], 'room:create', { name: 'P0' });
    expect(await send(all[0], 'room:config', { game: 'khotasikka', decks: 1, bluffRule: 'one', stake: 0, pairs: true })).toEqual({ ok: true });
    for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
    await until(() => all.every((p) => p.state?.config.game === 'khotasikka' && p.state.players.length === 4));
    expect(await send(all[0], 'room:start')).toEqual({ ok: true });
    await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'khotasikka'));
    const [p0, p1, p2] = all;
    const seat = p0.state!.seatId!;
    expect(p2.state!.seatId).toBe(seat);
    // partners see the same dealt coins; the other side sees none of them
    expect(ksOf(p2).myDealt).toEqual(ksOf(p0).myDealt);
    expect(ksOf(p1).myDealt.some((c) => ksOf(p0).myDealt.includes(c))).toBe(false);
    const coin = ksOf(p0).myDealt[1];
    expect(await move(p0, { type: 'forge', coin, dir: 1 })).toEqual({ ok: true });
    expect(await move(p2, { type: 'forge', coin: ksOf(p0).myDealt[0], dir: -1 })).toEqual({ ok: false, error: 'Already locked' });
    await until(() => ksOf(p1).lock.locked.includes(seat));
    expect(ksOf(p1).myLock).toBeNull();
    await until(() => ksOf(p2).myLock !== null);
    expect(ksOf(p2).myLock).toEqual({ forge: { coin, dir: 1 }, claim: null });
    expect(await move(p1, { type: 'forge', coin: ksOf(p1).myDealt[0], dir: -1 })).toEqual({ ok: true });
    await until(() => ksOf(p0).phase === 'weigh' && ksOf(p2).phase === 'weigh');
    expect(ksOf(p2).myForgery).toEqual({ coin, dir: 1 });
  }, 60_000);
});
