import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { domCorners, domPlaces } from '../src/games/domineering/core.js';
import { domineeringCornerCells, type Announcement, type DomineeringView, type RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['domineering'];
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
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: GAMES } }), state: null, notes: [] };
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

async function room(people: number, bots: number, opts: object) {
  const all = await Promise.all(Array.from({ length: people }, () => client()));
  const created = await send(all[0], 'room:create', { name: 'P0' });
  for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: (created as { code?: string }).code, name: `P${i + 1}` })).toMatchObject({ ok: true });
  expect(await send(all[0], 'room:config', { game: 'domineering', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'domineering'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'domineering'));
  return all;
}

const viewOf = (c: Client) => (c.state!.plugged as { kind: 'domineering'; domineering: DomineeringView }).domineering;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'domineering', move: m });

describe('Domineering over sockets', () => {
  it('a person and a bot play a whole game', async () => {
    const [me] = await room(1, 1, { size: 6 });
    const meId = me.state!.meId;
    expect(viewOf(me)).toMatchObject({ size: 6, options: { [meId]: 30 } });
    while (me.state!.phase === 'playing') {
      const v = viewOf(me);
      if (v.turnId === meId) {
        const cell = domPlaces(v.cells, v.size, v.roles[meId])[0];
        expect(await move(me, { type: 'place', cell })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || viewOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = viewOf(me);
    expect(v.winner).not.toBeNull();
    expect(Object.values(v.places).sort()).toEqual([1, 2]);
    const loser = v.seats.find((id) => id !== v.winner)!;
    expect(v.options[loser]).toBe(0);
    expect(me.notes.some((n) => n.kind === 'over' && n.text.includes('has no room for a domino'))).toBe(true);
  }, 60_000);

  it("two people: the host's role, turns and errors", async () => {
    const [a, b] = await room(2, 0, { role: 'across', size: 8 });
    const aId = a.state!.meId;
    const bId = b.state!.meId;
    expect(viewOf(a)).toMatchObject({ size: 8, roles: { [aId]: 'across', [bId]: 'down' }, turnId: bId });
    expect(await move(a, { type: 'place', cell: 0 })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(b, { type: 'place', cell: 56 })).toEqual({ ok: false, error: 'No room for a domino down there' });
    expect(await move(b, { type: 'jump' })).toEqual({ ok: false, error: 'Invalid move' });
    expect(await move(b, { type: 'place', cell: 0 })).toEqual({ ok: true });
    await until(() => viewOf(a).turnId === aId);
    expect(viewOf(a).cells[0]).toBe(viewOf(a).seats.indexOf(bId));
    expect(viewOf(a).cells[8]).toBe(viewOf(a).seats.indexOf(bId));
    expect(await move(a, { type: 'place', cell: 7 })).toEqual({ ok: false, error: 'No room for a domino across there' });
    expect(await move(a, { type: 'place', cell: 1 })).toEqual({ ok: true });
    await until(() => viewOf(b).moves === 2);
    expect(viewOf(b).last).toMatchObject({ playerId: aId, cell: 1, dir: 'across' });
  }, 30_000);

  it('corners on: a person lays L corners against a bot to the end; corners off refuses them', async () => {
    const [me] = await room(1, 1, { size: 6, pieces: 'corners' });
    const meId = me.state!.meId;
    // 30 dominoes and 25 boxes x 4 corners
    expect(viewOf(me)).toMatchObject({ pieces: 'corners', laid: [], options: { [meId]: 130 } });
    let mine = 0;
    while (me.state!.phase === 'playing') {
      const v = viewOf(me);
      if (v.turnId === meId) {
        if (mine === 0) expect(await move(me, { type: 'corner', cell: 5, corner: 0 })).toEqual({ ok: false, error: "That corner doesn't fit there" });
        const c = domCorners(v.cells, v.size)[0];
        const m = c ? { type: 'corner', ...c } : { type: 'place', cell: domPlaces(v.cells, v.size, v.roles[meId])[0] };
        expect(await move(me, m)).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || viewOf(me).moves > v.moves);
        const after = viewOf(me);
        const laid = after.laid[v.moves];
        expect(laid).toMatchObject({ seat: after.seats.indexOf(meId) });
        if (c) {
          expect(laid.cells).toEqual(domineeringCornerCells(v.size, c.cell, c.corner));
          // the bot may have moved already
          if (after.last?.seq === v.moves + 1) expect(after.last).toMatchObject({ playerId: meId, cell: c.cell, corner: c.corner });
          mine++;
        }
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(mine).toBeGreaterThan(0);
    const v = viewOf(me);
    expect(v.winner).not.toBeNull();
    expect(v.laid).toHaveLength(v.moves);
    expect(v.options[v.seats.find((id) => id !== v.winner)!]).toBe(0);
    const [a] = await room(1, 1, { size: 6 });
    await until(() => viewOf(a).turnId === a.state!.meId, 10_000);
    expect(await move(a, { type: 'corner', cell: 0, corner: 0 })).toEqual({ ok: false, error: 'Corners are off in this game' });
  }, 60_000);
});
