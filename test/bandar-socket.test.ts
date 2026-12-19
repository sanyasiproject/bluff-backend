import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { bandarKidStep, type Announcement, type BandarView, type RoomView } from '../src/types.js';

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

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['bandar'] } }), state: null, notes: [] };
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

const bandarOf = (c: Client) => (c.state!.plugged as { kind: 'bandar'; bandar: BandarView }).bandar;
const lock = (c: Client, move: number, banana = false) => send(c, 'game:move', { kind: 'bandar', move: { type: 'lock', move, banana } });

describe('Bandar Aaya! over sockets', () => {
  it('two people and a bot play 20 rounds; locks stay hidden; a silent round ends on time with stand-ins', async () => {
    const [a, b] = await Promise.all([client(), client()]);
    const created = await send(a, 'room:create', { name: 'P0' });
    expect(await send(b, 'room:join', { code: (created as { code?: string }).code, name: 'P1' })).toMatchObject({ ok: true });
    expect(await send(a, 'room:config', { game: 'bandar', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert', opts: {} })).toEqual({ ok: true });
    expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    await until(() => [a, b].every((p) => p.state?.config.game === 'bandar'));
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b].every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'bandar'));
    // the game's clock runs 20× fast, matching the test server's bot pace
    const g = (server.rooms.get(a.state!.code) as unknown as { plugged: { now: () => number } }).plugged;
    const t0 = Date.now();
    g.now = () => t0 + (Date.now() - t0) * 20;
    const aId = a.state!.meId!;
    const v0 = bandarOf(a);
    expect(v0.seats).toHaveLength(3);
    expect(v0.monkeys).toHaveLength(4);
    expect(v0.mangoes).toHaveLength(11);
    const played = new Set<number>();
    while (a.state!.phase === 'playing') {
      const v = bandarOf(a);
      if (!v.over && !played.has(v.round) && !v.lock.locked.includes(aId)) {
        played.add(v.round);
        // round 3: the people send nothing, so it ends at the deadline
        if (v.round === 3) continue;
        const me = v.kids[v.seats.indexOf(aId)];
        const move = [4, 1, 3, 5, 7].find((m) => bandarKidStep(v.size, v.trees, me.cell, m) >= 0)!;
        const res = await lock(a, move);
        if (!res.ok) continue;
        expect(await lock(a, move)).toMatchObject({ ok: false });
        await until(() => bandarOf(b).lock.locked.includes(aId) || bandarOf(b).round !== v.round || bandarOf(b).over);
        const seen = bandarOf(b);
        if (seen.round === v.round && !seen.over) {
          // the other person sees only that I locked, never my move
          expect(seen.myLock).toBeNull();
          expect(bandarOf(a).myLock).toEqual({ move, banana: false });
          const them = seen.kids[seen.seats.indexOf(b.state!.meId!)];
          await lock(b, bandarKidStep(seen.size, seen.trees, them.cell, 4) >= 0 ? 4 : 1);
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = bandarOf(a);
    expect(v.over).toBe(true);
    expect(v.moves).toBe(20);
    expect(played.has(3)).toBe(true);
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(v.winnerIds.length).toBeGreaterThan(0);
    expect(a.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 120_000);
});
