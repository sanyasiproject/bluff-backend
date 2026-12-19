import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide } from '../src/games/dhoop/brain.js';
import { createBluffServer } from '../src/server.js';
import { DHOOP_PHASES, type Announcement, type DhoopView, type RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string; code?: string };

let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  // bots and lock-in deadlines at 1/20 of human pace (a phase's 20 s is 1 s)
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.05 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['dhoop'] } }), state: null, notes: [] };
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

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const dhoopOf = (c: Client) => (c.state!.plugged as { kind: 'dhoop'; dhoop: DhoopView }).dhoop;
const lock = (actions: unknown[]) => ({ kind: 'dhoop', move: { type: 'lock', actions } });

describe('Dhoop Chhaon over sockets', () => {
  it('two people and a bot: one locks every phase, the other times out to stand-ins; 12 phases to sunset', async () => {
    const me = await client();
    const friend = await client();
    const created = await send(me, 'room:create', { name: 'Asha' });
    expect(await send(friend, 'room:join', { code: created.code, name: 'Ravi' })).toMatchObject({ ok: true });
    expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:config', { game: 'dhoop', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
    await until(() => me.state?.config.game === 'dhoop' && me.state.players.length === 3);
    expect(await send(me, 'room:start')).toEqual({ ok: true });
    await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'dhoop');
    const first = dhoopOf(me);
    expect([first.size, first.phase, first.tariff]).toEqual([7, 0, 20]);
    expect(first.lock.endsAt! - first.lock.now).toBeGreaterThan(19_000);
    const id = me.state!.meId;
    let locked = 0;
    let checked = false;
    while (me.state!.phase === 'playing') {
      const v = dhoopOf(me);
      if (!v.over && !v.lock.locked.includes(id)) {
        if (!checked) {
          const pole = v.owner.findIndex((o, i) => o === v.seats.indexOf(id) && v.height[i] === 0);
          expect(await send(me, 'game:move', lock([{ kind: 'sell', cell: 0 }]))).toMatchObject({ ok: false, error: 'Sell one of your towers' });
          expect(await send(me, 'game:move', lock([{ kind: 'grow', cell: pole }, { kind: 'grow', cell: pole }]))).toMatchObject({ ok: false, error: 'Two actions on one cell' });
        }
        const m = decide(v, id, 'hard', Math.random);
        const res = await send(me, 'game:move', lock(m.actions));
        // the deadline may have resolved the phase just now
        if (res.ok) {
          locked++;
          const w = dhoopOf(me);
          if (w.phase === v.phase && !w.over) {
            expect(w.myLock).toEqual(m.actions);
            expect(w.lock.locked).toContain(id);
            if (!checked) expect(await send(me, 'game:move', lock([]))).toMatchObject({ ok: false, error: 'Already locked' });
            // the friend sees that I locked, never what
            await until(() => dhoopOf(friend).lock.locked.includes(id) || dhoopOf(friend).phase !== v.phase || friend.state!.phase !== 'playing');
            if (dhoopOf(friend).phase === v.phase) expect(dhoopOf(friend).myLock).toBeNull();
          }
          checked = true;
        }
        await until(() => me.state!.phase !== 'playing' || dhoopOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = dhoopOf(me);
    expect(locked).toBeGreaterThanOrEqual(DHOOP_PHASES - 1);
    expect([v.over, v.moves, v.phase]).toEqual([true, DHOOP_PHASES, DHOOP_PHASES - 1]);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(Object.values(v.places)).toContain(1);
    expect(me.notes.some((n) => n.kind === 'round' && n.text === 'Day 2: Morning ☀️')).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Sunset\. .+ (wins|share) the park with \d+ points 🎉$/.test(n.text))).toBe(true);
  }, 120_000);
});
