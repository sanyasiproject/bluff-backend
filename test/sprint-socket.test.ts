import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SprintGame } from '../src/games/sprint/game.js';
import { createBluffServer } from '../src/server.js';
import { SPRINT_FUEL_START, sprintRun, sprintStartCar, sprintStartLane, type Announcement, type RoomView, type SprintView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[]; states: number };
type Res = { ok: boolean; error?: string; code?: string };

let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  // bots and timed steps at 1/20 of the real pace; each test runs its game's clock 20× fast to match
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.05 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['sprint'] } }), state: null, notes: [], states: 0 };
  c.socket.on('state', (s: RoomView) => {
    c.state = s;
    c.states++;
  });
  c.socket.on('announce', (n: Announcement) => c.notes.push(n));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(2000).emitWithAck(event, payload);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(5);
  }
}

const sprintOf = (c: Client): SprintView => (c.state!.plugged as { kind: 'sprint'; sprint: SprintView }).sprint;
const input = (c: Client, tick: number, lane: number, boost: boolean, gas = false, use = false) => send(c, 'game:move', { kind: 'sprint', move: { type: 'input', tick, lane, boost, gas, use } });

/** the running game in a client's room, with its clock running 20× fast from now on */
function fastGame(c: Client): SprintGame {
  const g = (server.rooms.get(c.state!.code) as unknown as { plugged: SprintGame }).plugged;
  const t0 = Date.now();
  (g as unknown as { now: () => number }).now = () => t0 + (Date.now() - t0) * 20;
  return g;
}

describe('Sadak Sprint over sockets', () => {
  it('two people race to the end: inputs in the countdown and the race, ghosts in every view, finishes announced', async () => {
    const [a, b] = [await client(), await client()];
    const created = await send(a, 'room:create', { name: 'Asha' });
    expect(await send(b, 'room:join', { code: created.code, name: 'Ravi' })).toMatchObject({ ok: true });
    expect(await send(a, 'room:config', { game: 'sprint', decks: 1, bluffRule: 'one', stake: 0, opts: { length: 'short', traffic: 'heavy' } })).toEqual({ ok: true });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => [a, b].every((c) => c.state?.phase === 'playing' && c.state.plugged?.kind === 'sprint'));
    const g = fastGame(a);
    const [ida, idb] = [a.state!.meId, b.state!.meId];
    const v = sprintOf(a);
    // no race type picked: Normal, every tank empty
    expect(v).toMatchObject({ phase: 'countdown', mode: 'normal', tick: 0, traffic: 'heavy', places: {}, endsAt: null });
    expect(Object.values(v.cars).map((c) => c.fuel)).toEqual([0, 0]);
    expect(Object.keys(v.cars).sort()).toEqual([ida, idb].sort());
    expect(a.state!.turnId).toBeNull();
    // set in the countdown: counts from step 0
    expect(await input(a, 0, 0, true, true)).toEqual({ ok: true });
    expect(await send(a, 'game:move', { kind: 'sprint', move: { type: 'input', tick: 0, lane: 3, boost: false, gas: false, use: false } })).toEqual({ ok: false, error: 'Invalid move' });
    // the old shape, without Gas and Power
    expect(await send(a, 'game:move', { kind: 'sprint', move: { type: 'input', tick: 0, lane: 1, boost: false } })).toEqual({ ok: false, error: 'Invalid move' });
    expect(await send(a, 'game:move', { kind: 'spikes', move: { type: 'move', x: 1, y: 1 } })).toEqual({ ok: false, error: 'That move is for another game' });
    await until(() => sprintOf(b).phase === 'race' && sprintOf(b).cars[ida].d > 2_000);
    // B sees A's ghost moving with the server's replay
    expect(sprintOf(b).cars[ida].lane).toBe(0);
    // a burst of inputs: past the usual 40 events per 10 s, never "Too fast"
    const errors: string[] = [];
    for (let i = 0; i < 50 && sprintOf(b).phase === 'race'; i++) {
      const res = await input(b, sprintOf(b).tick + (i % 2 ? 500 : 0), i % 3, i % 4 === 0, i % 3 !== 1, i % 5 === 0);
      if (!res.ok) errors.push(res.error!);
    }
    expect(errors.filter((e) => e !== "You've already finished" && e !== 'The race is over')).toEqual([]);
    await until(() => a.state!.phase === 'over' && b.state!.phase === 'over', 20_000);
    const end = sprintOf(b);
    expect(end.phase).toBe('over');
    expect(Object.keys(end.places).sort()).toEqual([ida, idb].sort());
    // the server's numbers are the replay of each car's own inputs
    for (const id of [ida, idb]) expect(g.car(id).d).toBe(sprintRun(g.items, g.length, g.tracks.get(id)!.inputs, g.tick, sprintStartCar(sprintStartLane(g.order.indexOf(id), g.order.length), end.mode)).d);
    const texts = a.notes.map((n) => n.text);
    expect(texts).toContain('Go! 🏎️');
    expect(texts.some((t) => /^(Asha|Ravi) finishes 1st! 🏁 \(\d+\.\d\d s\)$/.test(t))).toBe(true);
    expect(texts.some((t) => t.startsWith('Game over.'))).toBe(true);
    // no line per input
    expect(texts.length).toBeLessThan(8);
    // timed steps push views several times a second of race time
    expect(b.states).toBeGreaterThan(50);
  }, 40_000);

  it('the last person leaving mid-race hands the race to the bot, and still loses', async () => {
    const a = await client();
    await send(a, 'room:create', { name: 'Asha' });
    expect(await send(a, 'room:config', { game: 'sprint', decks: 1, bluffRule: 'one', stake: 0, botLevel: 'expert', opts: { length: 'short', mode: 'powers' } })).toEqual({ ok: true });
    expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.plugged?.kind === 'sprint');
    const g = fastGame(a);
    const bot = a.state!.players.find((p) => p.bot)!.id;
    // Super powers: the cars line up with SPRINT_FUEL_START of Nitro
    expect(sprintOf(a)).toMatchObject({ phase: 'countdown', mode: 'powers' });
    expect(Object.values(sprintOf(a).cars).map((c) => c.fuel)).toEqual([SPRINT_FUEL_START, SPRINT_FUEL_START]);
    await until(() => sprintOf(a).cars[bot].d > 3_000);
    // the bot steers, holds Gas and boosts by itself
    expect(g.tracks.get(bot)!.inputs.some((i) => i.boost)).toBe(true);
    expect(g.tracks.get(bot)!.inputs.some((i) => i.gas)).toBe(true);
    expect(await send(a, 'room:leave')).toMatchObject({ ok: true });
    await until(() => g.over);
    expect(g.winners()).toEqual([bot]);
    expect(g.losers()).toEqual([a.state!.meId]);
  }, 30_000);
});
