import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { kancheFreeEdges, type Announcement, type KancheView, type RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['kanche'] } }), state: null, notes: [] };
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

const kancheOf = (c: Client) => (c.state!.plugged as { kind: 'kanche'; kanche: KancheView }).kanche;

describe('Kanche Jhatka over sockets', () => {
  it('two people and a bot play a whole game: place, move it, tilt, and a whole turn at once', async () => {
    const [a, b] = await Promise.all([client(), client()]);
    const created = await send(a, 'room:create', { name: 'P0' });
    expect(await send(b, 'room:join', { code: (created as { code?: string }).code, name: 'P1' })).toMatchObject({ ok: true });
    expect(await send(a, 'room:config', { game: 'kanche', decks: 1, bluffRule: 'one', stake: 0, opts: { tray: 6, marbles: 'fewer' } })).toEqual({ ok: true });
    expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    await until(() => [a, b].every((p) => p.state?.config.game === 'kanche'));
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b].every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'kanche'));
    const first = kancheOf(a);
    expect(first).toMatchObject({ size: 6, lockSize: 3, supply: 6, round: 1 });
    expect(first.seats).toHaveLength(3);
    let moved = false;
    let whole = false;
    while (a.state!.phase === 'playing') {
      for (const me of [a, b]) {
        if (me.state!.phase !== 'playing') break;
        const v = kancheOf(me);
        if (v.turnId !== me.state!.meId) continue;
        const free = kancheFreeEdges(v.cells, v.size);
        const seq = v.last?.seq ?? 0;
        const other = me === a ? b : a;
        expect(await send(other, 'game:move', { kind: 'kanche', move: { type: 'tilt', dir: 'down' } })).toEqual({ ok: false, error: 'Not your turn' });
        if (free.length === 0) {
          expect(await send(me, 'game:move', { kind: 'kanche', move: { type: 'tilt', dir: 'left' } })).toEqual({ ok: true });
        } else if (!whole && moved) {
          // a whole turn in one go
          whole = true;
          expect(await send(me, 'game:move', { kind: 'kanche', move: { type: 'turn', cell: free[0], dir: 'up' } })).toEqual({ ok: true });
        } else {
          expect(await send(me, 'game:move', { kind: 'kanche', move: { type: 'tilt', dir: 'up' } })).toEqual({ ok: false, error: 'Place a marble first' });
          expect(await send(me, 'game:move', { kind: 'kanche', move: { type: 'place', cell: free[0] } })).toEqual({ ok: true });
          await until(() => kancheOf(me).placed === free[0]);
          // everyone sees the placed marble before the tilt
          await until(() => kancheOf(other).placed === free[0]);
          if (!moved && free.length > 1) {
            moved = true;
            expect(await send(me, 'game:move', { kind: 'kanche', move: { type: 'place', cell: free[1] } })).toEqual({ ok: true });
            await until(() => kancheOf(me).placed === free[1]);
            expect(kancheOf(me).cells[free[0]]).toBe(-1);
          }
          expect(await send(me, 'game:move', { kind: 'kanche', move: { type: 'tilt', dir: (['down', 'right', 'up', 'left'] as const)[seq % 4] } })).toEqual({ ok: true });
        }
        await until(() => me.state!.phase !== 'playing' || (kancheOf(me).last?.seq ?? 0) > seq);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(moved && whole).toBe(true);
    const v = kancheOf(a);
    expect(Object.values(v.left).every((l) => l === 0)).toBe(true);
    expect(Object.values(v.places).sort()).toEqual([1, 2, 3]);
    expect(v.winner).toBe(Object.keys(v.places).find((id) => v.places[id] === 1));
    expect(a.notes.some((n) => n.kind === 'round' && n.text === 'Aakhri Chakkar! Last round')).toBe(true);
    expect(a.notes.some((n) => n.kind === 'over' && n.text.includes('locked marbles'))).toBe(true);
  }, 60_000);
});
