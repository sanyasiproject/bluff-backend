import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import {
  AAINA_PUSH_LINES, aainaOpposite, aainaPush, aainaTrace, sameAainaSlot,
  type AainaSide, type AainaTile, type AainaView, type Announcement, type RoomView,
} from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['aaina'] } }), state: null, notes: [] };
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

const aainaOf = (c: Client) => (c.state!.plugged as { kind: 'aaina'; aaina: AainaView }).aaina;
const push = (side: AainaSide, index: number, tile: AainaTile) => ({ kind: 'aaina', move: { type: 'push', side, index, tile } });

/** my best push by the shared helpers the app previews with: the most my beam lights */
function bestPush(v: AainaView, me: string): { side: AainaSide; index: number; tile: AainaTile; gain: number } {
  const tiles: AainaTile[] = v.spare === 0 ? [0] : [1, 2];
  let best = { side: 'T' as AainaSide, index: 1, tile: tiles[0], gain: -1 };
  for (const side of ['T', 'R', 'B', 'L'] as AainaSide[]) {
    for (const index of AAINA_PUSH_LINES) {
      if (sameAainaSlot({ side, index }, v.blocked)) continue;
      for (const tile of tiles) {
        const exit = aainaTrace(aainaPush(v.tiles, { side, index }, tile).tiles, v.lanterns[me]).exit;
        const gain = v.murals.find((m) => sameAainaSlot(m, exit))?.value ?? 0;
        if (gain > best.gain) best = { side, index, tile, gain };
      }
    }
  }
  return best;
}

/** one person and some bots; the person checks a few refusals, then pushes for their own beam every turn */
async function playGame(bots: number, opts: object) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'aaina', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'aaina');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'aaina');
  const first = aainaOf(me);
  let turns = 0;
  while (me.state!.phase === 'playing') {
    const v = aainaOf(me);
    const id = me.state!.meId;
    if (v.turnId === id) {
      expect(await send(me, 'game:move', push('T', 2, 0))).toMatchObject({ ok: false, error: "That row can't be pushed" });
      if (v.blocked) expect(await send(me, 'game:move', push(v.blocked.side, v.blocked.index, v.spare))).toMatchObject({ ok: false, error: "You can't push back the line just pushed" });
      const open: AainaSide = sameAainaSlot({ side: 'T', index: 1 }, v.blocked) ? 'L' : 'T';
      if (v.spare === 0) expect(await send(me, 'game:move', push(open, 1, 1))).toMatchObject({ ok: false, error: "Turn the mirror or keep it: plain tiles can't turn" });
      const m = bestPush(v, id);
      expect(await send(me, 'game:move', push(m.side, m.index, m.tile))).toEqual({ ok: true });
      // the view after my push: the board the shared helpers predicted, my gain, and the far end blocked
      const w = aainaOf(me);
      expect(w.last).toMatchObject({ seq: v.moves + 1, playerId: id, at: { side: m.side, index: m.index }, tile: m.tile });
      expect(w.last!.gained[id]).toBe(m.gain);
      if (!w.over) {
        expect(w.tiles).toEqual(aainaPush(v.tiles, { side: m.side, index: m.index }, m.tile).tiles);
        expect(w.blocked).toEqual(aainaOpposite({ side: m.side, index: m.index }));
      }
      turns++;
      await until(() => me.state!.phase !== 'playing' || aainaOf(me).moves > v.moves);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: aainaOf(me), turns };
}

describe('Aaina over sockets', () => {
  it('a person and a bot play 6 rounds; the announcer reads the pushes and the result', async () => {
    const { me, first, v, turns } = await playGame(1, { rounds: 6 });
    expect([first.tiles.length, first.murals.length, first.round, first.rounds]).toEqual([49, 10, 1, 6]);
    expect(Object.keys(first.lanterns)).toHaveLength(2);
    expect(turns).toBe(6);
    expect([v.over, v.moves, v.round]).toEqual([true, 12, 6]);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.filter((n) => n.kind === 'play' && / pushed (row|column) \d (up|down|left|right)/.test(n.text)).length).toBeGreaterThanOrEqual(12);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) \d+ points? 🎉$/.test(n.text))).toBe(true);
  }, 90_000);

  it('a person and 3 bots: everyone pushes once a round', async () => {
    const { first, v, turns } = await playGame(3, { rounds: 6, mirrors: 'many' });
    expect(Object.values(first.lanterns).map((l) => `${l.side}${l.index}`)).toEqual(['L2', 'T4', 'R4', 'B2']);
    expect(turns).toBe(6);
    expect([v.over, v.moves]).toEqual([true, 24]);
    expect(Object.values(v.places)).toContain(1);
    expect(Object.keys(v.places)).toHaveLength(4);
  }, 120_000);
});
