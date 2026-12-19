import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { imliSow, type Announcement, type ImliView, type RoomView } from '../src/types.js';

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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['imli'] } }), state: null, notes: [] };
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

const imliOf = (c: Client) => (c.state!.plugged as { kind: 'imli'; imli: ImliView }).imli;
const sow = (pit: number) => ({ kind: 'imli', move: { type: 'sow', pit } });

/** one person and some bots; the person checks refusals, then sows the pit that banks the most now */
async function playGame(bots: number, games: string) {
  const me = await client();
  await send(me, 'room:create', { name: 'P0' });
  for (let i = 0; i < bots; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game: 'imli', decks: 1, bluffRule: 'one', stake: 0, opts: { games } })).toEqual({ ok: true });
  await until(() => me.state?.config.game === 'imli');
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === 'imli');
  const first = imliOf(me);
  let turns = 0;
  const firsts: string[] = [];
  while (me.state!.phase === 'playing') {
    const v = imliOf(me);
    const id = me.state!.meId;
    if (!firsts.includes(`${v.game}:${v.firstId}`)) firsts.push(`${v.game}:${v.firstId}`);
    if (v.turnId === id) {
      const empty = v.pits.findIndex((x) => x === 0);
      if (empty >= 0) expect(await send(me, 'game:move', sow(empty))).toMatchObject({ ok: false, error: 'That pit is empty' });
      const legal = v.pits.flatMap((x, i) => (x > 0 ? [i] : []));
      const n = v.seats.length;
      const pit = legal.reduce((b, i) => (imliSow(v.pits, i, n, v.kitty).toMover > imliSow(v.pits, b, n, v.kitty).toMover ? i : b), legal[0]);
      const want = imliSow(v.pits, pit, n, v.kitty);
      expect(await send(me, 'game:move', sow(pit))).toEqual({ ok: true });
      const w = imliOf(me);
      expect(w.last).toMatchObject({ seq: v.moves + 1, playerId: id, from: pit, land: want.land, toll: want.toll, capture: want.capture });
      if (w.game === v.game && !w.over) expect(w.pits).toEqual(want.pits);
      turns++;
      await until(() => me.state!.phase !== 'playing' || imliOf(me).moves > v.moves);
    } else if (v.turnId && v.turnId !== id) {
      // a bot may hand me the turn while this is on its way: then the sow is a fair move
      const res = await send(me, 'game:move', sow(v.pits.findIndex((x) => x > 0)));
      // any other refusal only after the table moved on (a bot's sow, the next game's deal, the end)
      if (!res.ok && res.error !== 'Not your turn') await until(() => me.state!.phase !== 'playing' || imliOf(me).moves > v.moves || imliOf(me).game !== v.game);
      await until(() => me.state!.phase !== 'playing' || imliOf(me).moves > v.moves || imliOf(me).turnId === id);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { me, first, v: imliOf(me), turns, firsts };
}

describe('Imli Daana over sockets', () => {
  it('a person and a bot play one game; the announcer reads the sows and the result', async () => {
    const { me, first, v, turns } = await playGame(1, 'single');
    expect([first.pits.length, first.pits.reduce((a, b) => a + b, 0), first.games, first.kitty]).toEqual([7, 20, 1, 0]);
    expect(turns).toBeGreaterThan(0);
    expect(v.over).toBe(true);
    expect(v.pits.every((x) => x === 0)).toBe(true);
    expect(Object.keys(v.places)).toHaveLength(2);
    expect(me.notes.some((n) => n.kind === 'play' && /sowed pit \d+/.test(n.text))).toBe(true);
    expect(me.notes.some((n) => n.kind === 'over' && /^Game over\. .+ (wins with|share first with) \d+ seeds? 🎉$/.test(n.text))).toBe(true);
  }, 90_000);

  it('a person and 2 bots play a match of 3 games, each started by the next seat', async () => {
    const { me, first, v, firsts } = await playGame(2, 'match');
    expect([first.pits.length, first.games, first.game]).toEqual([9, 3, 1]);
    expect([v.over, v.game]).toEqual([true, 3]);
    expect(new Set(firsts.map((f) => f.split(':')[1])).size).toBe(3);
    const sum = Object.values(v.scores).reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(27 * 3);
    expect(me.notes.filter((n) => n.kind === 'round' && /^Game [23] of 3: .+ sows first/.test(n.text))).toHaveLength(2);
  }, 120_000);
});
