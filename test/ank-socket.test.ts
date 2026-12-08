import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { solve, stepsFor } from '../src/games/ank/solver.js';
import { createBluffServer } from '../src/server.js';
import type { AnkView, Announcement, RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['ank'] } }), state: null, notes: [] };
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

const ankOf = (c: Client) => (c.state!.plugged as { kind: 'ank'; ank: AnkView }).ank;
const submit = (c: Client, move: object) => send(c, 'game:move', { kind: 'ank', move: { type: 'submit', ...move } });

describe('Ank Nishana over sockets', () => {
  it('two people and a bot play 5 rounds; answers stay hidden until the reveal; a silent round ends on time', async () => {
    const [a, b] = await Promise.all([client(), client()]);
    const created = await send(a, 'room:create', { name: 'P0' });
    expect(await send(b, 'room:join', { code: (created as { code?: string }).code, name: 'P1' })).toMatchObject({ ok: true });
    expect(await send(a, 'room:config', { game: 'ank', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert', opts: { time: 45, large: 'mix' } })).toEqual({ ok: true });
    expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    await until(() => [a, b].every((p) => p.state?.config.game === 'ank'));
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b].every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'ank'));
    // the game's clock runs 20× fast, matching the test server's bot pace
    const g = (server.rooms.get(a.state!.code) as unknown as { plugged: { now: () => number } }).plugged;
    const t0 = Date.now();
    g.now = () => t0 + (Date.now() - t0) * 20;
    const aId = a.state!.meId!;
    const bId = b.state!.meId!;
    expect(ankOf(a)).toMatchObject({ phase: 'countdown', nums: [], target: 0, time: 45 });
    const played = new Set<number>();
    while (a.state!.phase === 'playing') {
      const v = ankOf(a);
      if (v.phase === 'play' && !played.has(v.round)) {
        played.add(v.round);
        // round 2: nobody but the bot answers, so it ends when time runs out
        if (v.round === 2) continue;
        expect(await submit(a, { round: v.round, steps: [{ a: 5, op: '-', b: 0 }], answer: 6 })).toMatchObject({ ok: false });
        const best = stepsFor(solve(v.nums), v.target)!;
        const res = await submit(a, { round: v.round, ...best });
        if (!res.ok) {
          expect(res.error).toBe('This round is over');
          continue;
        }
        expect(await submit(a, { round: v.round, ...best })).toEqual({ ok: false, error: 'You already locked your answer' });
        await until(() => ankOf(b).locked[aId] || ankOf(b).phase !== 'play');
        const seen = ankOf(b);
        if (seen.phase === 'play') {
          expect(seen.mine).toBeNull();
          // past rounds are public; this round shows only ticks
          expect(JSON.stringify({ ...seen, history: [] })).not.toContain('"steps"');
          expect(ankOf(a).mine).toMatchObject({ value: v.target, diff: 0 });
          expect(await submit(b, { round: v.round, steps: [], answer: 0 })).toEqual({ ok: true });
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = ankOf(a);
    expect(played.size).toBe(5);
    expect(v.phase).toBe('over');
    expect(v.history.map((h) => h.round)).toEqual([1, 2, 3, 4, 5]);
    // the silent round: the people sent nothing and got the whole round's time
    expect(v.history[1].answers[aId]).toBeNull();
    expect(v.history[1].answers[bId]).toBeNull();
    expect(v.history[0].answers[aId]).toMatchObject({ diff: 0, points: expect.any(Number) });
    expect(Object.keys(v.places)).toHaveLength(3);
    expect(v.winner).not.toBeNull();
    expect(a.notes.some((n) => /^Round 1 of 5\. Target \d+! 🎯$/.test(n.text))).toBe(true);
    expect(a.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 90_000);
});
