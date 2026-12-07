import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Announcement, GotiView, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[] };
type Res = { ok: boolean; error?: string };

const GAMES = ['goti'];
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
  expect(await send(all[0], 'room:config', { game: 'goti', decks: 1, bluffRule: 'one', stake: 0, opts })).toEqual({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === 'goti'));
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing' && p.state.plugged?.kind === 'goti'));
  return all;
}

const gotiOf = (c: Client) => (c.state!.plugged as { kind: 'goti'; goti: GotiView }).goti;
const move = (c: Client, m: object) => send(c, 'game:move', { kind: 'goti', move: m });

describe('Goti Kood over sockets', () => {
  it('a person and a bot play a whole game from the legal paths; the bot says no to an early draw', async () => {
    const [me] = await room(1, 1, { style: 'russian', color: 'white' });
    const v0 = gotiOf(me);
    expect(v0.white).toBe(me.state!.meId);
    expect(v0.size).toBe(8);
    // an early draw offer: the bot declines
    expect(await move(me, { type: 'drawOffer' })).toEqual({ ok: true });
    await until(() => gotiOf(me).drawOffer === null);
    expect(me.notes.some((n) => n.text.endsWith('says no to a draw'))).toBe(true);
    expect(await move(me, { type: 'move', path: [0, 9] })).toEqual({ ok: false, error: 'That move is not allowed' });
    while (me.state!.phase === 'playing') {
      const v = gotiOf(me);
      if (v.turnId === me.state!.meId) {
        // the longest capture, else the first move
        const path = [...v.legal].sort((a, b) => b.length - a.length)[0];
        expect(await move(me, { type: 'move', path })).toEqual({ ok: true });
        await until(() => me.state!.phase !== 'playing' || gotiOf(me).moves > v.moves);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const v = gotiOf(me);
    expect(v.end).not.toBeNull();
    expect(v.legal).toEqual([]);
    expect(me.notes.some((n) => n.kind === 'over')).toBe(true);
  }, 60_000);

  it('two people: turns and a draw offer accepted', async () => {
    const [a, b] = await room(2, 0, { style: 'international', color: 'black' });
    const v = gotiOf(a);
    expect(v.size).toBe(10);
    expect(v.black).toBe(a.state!.meId);
    expect(v.turnId).toBe(b.state!.meId);
    expect(await move(a, { type: 'move', path: v.legal[0] })).toEqual({ ok: false, error: 'Not your turn' });
    expect(await move(a, { type: 'drawAnswer', yes: true })).toEqual({ ok: false, error: 'No draw offer to answer' });
    expect(await move(b, { type: 'move', path: v.legal[0] })).toEqual({ ok: true });
    await until(() => gotiOf(a).turnId === a.state!.meId);
    expect(await move(a, { type: 'drawOffer' })).toEqual({ ok: true });
    await until(() => gotiOf(b).drawOffer === a.state!.meId);
    expect(b.notes.some((n) => n.text === 'P0 offers a draw 🤝')).toBe(true);
    expect(await move(b, { type: 'drawAnswer', yes: true })).toEqual({ ok: true });
    await until(() => a.state!.phase !== 'playing');
    expect(gotiOf(a)).toMatchObject({ draw: true, end: 'agreed' });
    expect(a.notes.some((n) => n.kind === 'over' && n.text === 'Draw agreed 🤝')).toBe(true);
  }, 60_000);

  it('resign hands the game to the other player', async () => {
    const [a, b] = await room(2, 0, {});
    expect(await move(b, { type: 'resign' })).toEqual({ ok: true });
    await until(() => a.state!.phase !== 'playing');
    expect(gotiOf(a)).toMatchObject({ end: 'resign', winner: a.state!.meId });
    expect(a.notes.some((n) => n.kind === 'over' && n.text === 'P1 resigns. P0 wins 🎉')).toBe(true);
  }, 30_000);
});
