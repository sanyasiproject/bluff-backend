import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnkGame } from '../src/games/ank/game.js';
import { BingoGame } from '../src/games/bingo/game.js';
import { bingoModule } from '../src/games/bingo/module.js';
import { BombGame } from '../src/games/bomb/game.js';
import { SnakesGame } from '../src/games/snakes/game.js';
import { snakesModule } from '../src/games/snakes/module.js';
import { WordHuntGame } from '../src/games/wordhunt/game.js';
import { createBluffServer } from '../src/server.js';
import type { GameEvent } from '../src/models.js';
import { mulberry32 } from '../src/rand.js';
import { ankRun, BINGO_GOAL, BINGO_MAX, MAX_SEATS, SNAKES_COLORS, SNAKES_GOAL, type BotLevel, type GameConfig, type GameKind, type RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

/** the easy party group: up to 8 seats in casual rooms */
const LV: BotLevel[] = ['normal', 'hard', 'expert'];
const idsOf = (n: number, p = 'S') => Array.from({ length: n }, (_, i) => `${p}${i}`);
const cfg = (game: GameKind, botLevel: BotLevel = 'hard', opts: object = {}): GameConfig => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game, opts }), botLevel });
const intOf = (r: () => number) => (n: number) => Math.floor(r() * n);
/** places 1..n, each once */
const oneToN = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('easy party games take 2 to 8 players', () => {
  it('each engine seats 6 and 8 and refuses 9 with the new limit', () => {
    const t = () => 0;
    const make: Record<string, (ids: string[]) => unknown> = {
      Bingo: (ids) => new BingoGame(ids, cfg('bingo'), t),
      'Ank Nishana': (ids) => new AnkGame(ids, cfg('ank'), t),
      'Bomb Pass': (ids) => new BombGame(ids, cfg('bomb'), t),
      'Saanp Seedhi': (ids) => new SnakesGame(ids, cfg('snakes'), t),
    };
    for (const [name, f] of Object.entries(make)) {
      expect(f(idsOf(6))).toBeTruthy();
      expect(f(idsOf(MAX_SEATS))).toBeTruthy();
      expect(() => f(idsOf(9)), name).toThrow(`${name} needs 2 to 8 players`);
      expect(() => f(idsOf(1)), name).toThrow(`${name} needs 2 to 8 players`);
    }
    expect(new WordHuntGame(idsOf(8), cfg('wordhunt'), t).order).toHaveLength(8);
    expect(() => new WordHuntGame(idsOf(9), cfg('wordhunt'), t)).toThrow('Word Grid Hunt needs 2 to 8 players');
  });
});

// ─── Bingo ──────────────────────────────────────────────────────────────────

/** a Bingo game played out: bots through the module, people (ids not in bots) call the lowest open number */
function bingoGame(n: number, bots: number, seed: number) {
  const r = mulberry32(seed);
  const ids = idsOf(n);
  const botIds = ids.slice(n - bots);
  const g = new BingoGame(ids, cfg('bingo', LV[seed % 3]), intOf(r), botIds);
  for (const id of ids) if (!botIds.includes(id)) g.markReady(id);
  for (let i = 0; i < n && g.phase === 'setup'; i++) bingoModule.auto(g)!.run();
  const callers: string[] = [];
  while (!g.over) {
    const id = g.turnId!;
    callers.push(id);
    if (botIds.includes(id)) bingoModule.move(g, id, bingoModule.botMove(g, id, LV[(ids.indexOf(id) + seed) % 3], r));
    else g.call(id, Array.from({ length: BINGO_MAX }, (_, k) => k + 1).find((x) => !g.called.includes(x))!);
    if (callers.length > BINGO_MAX) throw new Error('game did not end');
  }
  return { g, ids, callers };
}

describe('Bingo with 6 to 8', () => {
  it.each([6, 7, 8])('%i bots finish 150 games: calls go round every seat, one winner, places 1..n', (n) => {
    let wrapped = 0;
    for (let s = 0; s < 150; s++) {
      const { g, ids, callers } = bingoGame(n, n, 500 * n + s);
      // each call is the next seat after the last caller, round the whole table
      for (let k = 1; k < callers.length; k++) expect(ids.indexOf(callers[k])).toBe((ids.indexOf(callers[k - 1]) + 1) % n);
      if (callers.some((c, k) => k > 0 && c === ids[0] && callers[k - 1] === ids[n - 1])) wrapped++;
      expect(g.winners()).toHaveLength(1);
      expect(g.linesOf(g.winners()[0])).toBeGreaterThanOrEqual(BINGO_GOAL);
      expect(ids.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(oneToN(n));
      expect(new Set(g.called).size).toBe(g.called.length);
    }
    expect(wrapped).toBeGreaterThan(100);
  });

  it('7 bots and a person: the person calls on their turn and every grid shows at the end', () => {
    for (let s = 0; s < 40; s++) {
      const { g, ids, callers } = bingoGame(8, 7, 9000 + s);
      expect(callers).toContain(ids[0]);
      const v = g.view(ids[0], true);
      expect(Object.keys(v.grids)).toHaveLength(8);
      expect(Object.values(v.places).sort((a, b) => a - b)).toEqual(oneToN(8));
    }
  });

  it('a player leaving at 8 skips their calls; the rest still play to a winner', () => {
    const r = mulberry32(3);
    const ids = idsOf(8);
    const g = new BingoGame(ids, cfg('bingo'), intOf(r), ids);
    for (const id of ids) g.markReady(id);
    g.leave(ids[3]);
    let guard = 0;
    while (!g.over && guard++ < 30) {
      const id = g.turnId!;
      expect(id).not.toBe(ids[3]);
      bingoModule.move(g, id, bingoModule.botMove(g, id, 'hard', r));
    }
    expect(g.over).toBe(true);
    expect(g.placeOf(ids[3])).toBe(8);
  });
});

// ─── Ank Nishana ────────────────────────────────────────────────────────────

/** an Ank game on a moved clock: bots lock through nextStep; a person (S0 when people > 0) gives a plain number at once */
function ankGame(n: number, bots: number, seed: number) {
  const ids = idsOf(n);
  const botIds = ids.slice(n - bots);
  const clock = { t: 0 };
  const g = new AnkGame(ids, cfg('ank', LV[seed % 3]), intOf(mulberry32(seed)), botIds, mulberry32(seed * 7 + 1), () => clock.t);
  let steps = 0;
  for (let s = g.nextStep(); s && steps < 800; s = g.nextStep(), steps++) {
    clock.t = Math.max(clock.t, s.at);
    s.run();
    if (g.phase === 'play') for (const id of ids) if (!botIds.includes(id) && !g.answers.has(id)) g.submit(id, g.round, [], 0);
  }
  return { g, ids };
}

describe('Ank Nishana with 6 to 8', () => {
  it.each([6, 8])('%i bots finish 60 games: 5 rounds, every answer real, places 1..n', (n) => {
    for (let s = 1; s <= 60; s++) {
      const { g, ids } = ankGame(n, n, 100 * n + s);
      expect(g.over).toBe(true);
      expect(g.history).toHaveLength(5);
      for (const r of g.history) {
        expect(Object.keys(r.answers)).toHaveLength(n);
        for (const id of ids) {
          const a = r.answers[id]!;
          expect(ankRun(r.nums, a.steps).values[a.answer]).toBe(a.value);
        }
      }
      expect(g.winners()).toHaveLength(1);
      expect(ids.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(oneToN(n));
    }
  }, 60_000);

  it('7 bots and a person: the round ends once all 8 have locked', () => {
    const { g, ids } = ankGame(8, 7, 77);
    expect(g.over).toBe(true);
    for (const r of g.history) expect(r.answers[ids[0]]).not.toBeNull();
    expect(Object.keys(g.view(ids[0], true).places)).toHaveLength(8);
  });
});

// ─── Word Grid Hunt ─────────────────────────────────────────────────────────

/** a Word Hunt game on a moved clock: bots find words through nextStep; a person (S0 when people > 0) finds one long word a round */
function huntGame(n: number, bots: number, seed: number) {
  const ids = idsOf(n);
  const botIds = ids.slice(n - bots);
  const clock = { t: 0 };
  const g = new WordHuntGame(ids, cfg('wordhunt', LV[seed % 3]), intOf(mulberry32(seed)), botIds, mulberry32(seed * 5 + 3), () => clock.t);
  let steps = 0;
  for (let s = g.nextStep(); s && steps < 20_000; s = g.nextStep(), steps++) {
    clock.t = Math.max(clock.t, s.at);
    s.run();
    if (g.phase !== 'play') continue;
    for (const id of ids) {
      if (botIds.includes(id) || g.found.get(id)!.length > 0) continue;
      const [w, x] = [...g.solved.entries()].sort((a, b) => b[0].length - a[0].length)[0];
      expect(w.length).toBeGreaterThanOrEqual(g.minLen);
      g.word(id, g.round, x.path);
    }
  }
  return { g, ids };
}

describe('Word Grid Hunt with 6 to 8', () => {
  it.each([6, 8])('%i bots finish 3 rounds: double only for words one player found, places by total', (n) => {
    for (let s = 1; s <= 6; s++) {
      const { g, ids } = huntGame(n, n, 40 * n + s);
      expect(g.over).toBe(true);
      expect(g.reveal!.round).toBe(3);
      const who = new Map<string, number>();
      for (const id of ids) for (const w of g.reveal!.words[id]) who.set(w.word, (who.get(w.word) ?? 0) + 1);
      for (const id of ids) for (const w of g.reveal!.words[id]) expect(w.unique).toBe(who.get(w.word) === 1);
      // a higher total never has a worse place; ties share
      for (const a of ids) for (const b of ids) if (g.scores.get(a)! > g.scores.get(b)!) expect(g.placeOf(a)!).toBeLessThan(g.placeOf(b)!);
      expect(Math.min(...ids.map((id) => g.placeOf(id)!))).toBe(1);
      expect(Object.keys(g.view(ids[0], true).places)).toHaveLength(n);
    }
  }, 60_000);

  it('7 bots and a person: the person scores and gets a place', () => {
    const { g, ids } = huntGame(8, 7, 5);
    expect(g.over).toBe(true);
    expect(g.scores.get(ids[0])!).toBeGreaterThan(0);
    expect(g.placeOf(ids[0])).not.toBeNull();
  }, 30_000);
});

// ─── Bomb Pass ──────────────────────────────────────────────────────────────

/** a Bomb game on a moved clock: bots answer through nextStep, people (S0 when people > 0) answer right at once */
function bombGame(n: number, bots: number, seed: number, opts: object = {}) {
  let t = 1e12;
  const r = mulberry32(seed);
  const ids = idsOf(n);
  const botIds = ids.slice(n - bots);
  const g = new BombGame(ids, cfg('bomb', LV[seed % 3], opts), intOf(r), botIds, r, () => t);
  const passes: [number, number][] = [];
  /** a pass skips only seats already out */
  const check = (events: GameEvent[]) => {
    for (const e of events) {
      if (e.kind !== 'bomb' || e.ev.type !== 'pass') continue;
      const [a, b] = [ids.indexOf(e.ev.from), ids.indexOf(e.ev.to)];
      for (let k = (a + 1) % n; k !== b; k = (k + 1) % n) expect(g.alive(ids[k])).toBe(false);
      passes.push([a, b]);
    }
  };
  for (let steps = 0; !g.over && steps < 50_000; steps++) {
    const h = g.holder;
    if (g.phase === 'play' && h && !botIds.includes(h) && g.newTaskAt === null && g.task) check(g.answer(h, g.task.task.id, g.task.answer));
    const s = g.nextStep()!;
    t = Math.max(t, s.at);
    check(s.run());
  }
  return { g, ids, passes };
}

describe('Bomb Pass with 6 to 8', () => {
  it.each([6, 8])('%i bots finish 60 games: clockwise passes round the table, one left standing, places 1..n', (n) => {
    let wrapped = 0;
    for (let s = 1; s <= 60; s++) {
      const { g, ids, passes } = bombGame(n, n, 300 * n + s, s % 2 ? {} : { hearts: 2 });
      expect(g.over).toBe(true);
      expect(g.winners()).toHaveLength(1);
      expect(ids.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(oneToN(n));
      if (passes.some(([a, b]) => b < a)) wrapped++;
      expect(g.outOrder).toHaveLength(n - 1);
    }
    expect(wrapped).toBe(60);
  });

  it('7 bots and a person: the person passes, and the game still ends with 8 places', () => {
    for (let s = 1; s <= 20; s++) {
      const { g, ids, passes } = bombGame(8, 7, 900 + s);
      expect(g.over).toBe(true);
      expect(passes.some(([a]) => a === 0)).toBe(true);
      expect(Object.keys(g.view().places)).toHaveLength(8);
      expect(ids.every((id) => g.placeOf(id) !== null)).toBe(true);
    }
  });
});

// ─── Saanp Seedhi ───────────────────────────────────────────────────────────

/** a Snakes game: bots roll through the module's auto step, people (S0 when people > 0) roll themselves */
function snakesGame(n: number, bots: number, seed: number) {
  const r = mulberry32(seed);
  const ids = idsOf(n);
  const botIds = ids.slice(n - bots);
  const g = new SnakesGame(ids, cfg('snakes'), intOf(r), botIds, r);
  let wrapped = false;
  for (let k = 0; !g.over; k++) {
    if (k > 20_000) throw new Error('game did not end');
    const id = g.turnId!;
    if (botIds.includes(id)) snakesModule.auto(g)!.run();
    else g.roll(id);
    const next = g.turnId;
    if (!next || next === id) continue;
    // the turn goes to the next seat still playing, round all n
    const [a, b] = [ids.indexOf(id), ids.indexOf(next)];
    for (let s = (a + 1) % n; s !== b; s = (s + 1) % n) expect(g.inPlay(ids[s])).toBe(false);
    if (b < a) wrapped = true;
  }
  return { g, ids, wrapped };
}

describe('Saanp Seedhi with 6 to 8', () => {
  it('8 seats get 8 different colours: the first 4 as before', () => {
    expect(SNAKES_COLORS).toHaveLength(MAX_SEATS);
    const g = new SnakesGame(idsOf(8), cfg('snakes'), () => 0);
    expect(g.seats.map((s) => s.color)).toEqual(['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'white']);
    expect(new SnakesGame(idsOf(4), cfg('snakes'), () => 0).seats.map((s) => s.color)).toEqual(['red', 'blue', 'green', 'yellow']);
  });

  it.each([6, 8])('%i bots finish 40 games: turns go round the table, places 1..n', (n) => {
    for (let s = 1; s <= 40; s++) {
      const { g, ids, wrapped } = snakesGame(n, n, 70 * n + s);
      expect(wrapped).toBe(true);
      expect(g.places).toHaveLength(n - 1);
      expect(g.seats.filter((x) => x.pos === SNAKES_GOAL)).toHaveLength(n - 1);
      expect(ids.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(oneToN(n));
      expect(g.winners()).toEqual([g.places[0]]);
    }
  });

  it('7 bots and a person: the person rolls in turn and gets a place', () => {
    const { g, ids } = snakesGame(8, 7, 31);
    expect(g.over).toBe(true);
    expect(g.placeOf(ids[0])).not.toBeNull();
    expect(snakesModule.view(g, ids[0], true)).toMatchObject({ kind: 'snakes' });
  });
});

// ─── Rooms: a casual table starts at 6 and at 8 ─────────────────────────────

const EASY = ['bingo', 'ank', 'wordhunt', 'bomb', 'snakes'] as const;
type Client = { socket: Socket; state: RoomView | null };
type Res = { ok: boolean; error?: string; code?: string };
let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.05 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: [...EASY] } }), state: null };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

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

/** one person and bots up to `seats`, started */
async function table(game: (typeof EASY)[number], seats: number) {
  const me = await client();
  expect(await send(me, 'room:create', { name: 'Ravi' })).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game, decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
  for (let i = 1; i < seats; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
  await until(() => me.state?.config.game === game && me.state.players.length === seats);
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state?.phase === 'playing' && me.state.plugged?.kind === game);
  return me;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const viewOf = (c: Client): any => (c.state!.plugged as Record<string, unknown>)[c.state!.plugged!.kind];

/** the seats a game's view lists */
const seatsIn = (game: string, v: Record<string, unknown>): number => {
  if (game === 'wordhunt') return Object.keys(v.scores as object).length;
  if (game === 'bomb') return Object.keys(v.hearts as object).length;
  return (v.seats as unknown[]).length;
};

describe('casual rooms start the easy games at 6 and at 8', () => {
  for (const game of EASY) {
    it.each([6, 8])(`${game}: a person and bots start at %i`, async (n) => {
      const me = await table(game, n);
      expect(me.state!.players).toHaveLength(n);
      expect(seatsIn(game, viewOf(me))).toBe(n);
      expect(await send(me, 'room:addBot')).toMatchObject({ ok: false });
    }, 30_000);
  }

  it('an 8-seat room is full: a 9th bot is refused in the lobby', async () => {
    const me = await client();
    await send(me, 'room:create', { name: 'Ravi' });
    expect(await send(me, 'room:config', { game: 'bomb', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
    for (let i = 1; i < 8; i++) expect(await send(me, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(me, 'room:addBot')).toMatchObject({ ok: false });
  }, 30_000);

  it('Bingo at 8 plays to the end over sockets', async () => {
    const me = await table('bingo', 8);
    expect(await send(me, 'game:move', { kind: 'bingo', move: { type: 'ready' } })).toEqual({ ok: true });
    await until(() => viewOf(me).phase !== 'setup', 15_000);
    while (viewOf(me).phase === 'play') {
      const v = viewOf(me);
      if (v.turnId === me.state!.meId) {
        const num = Array.from({ length: 25 }, (_, i) => i + 1).find((x) => !v.called.includes(x))!;
        if ((await send(me, 'game:move', { kind: 'bingo', move: { type: 'call', num } })).ok) await until(() => viewOf(me).called.length > v.called.length || viewOf(me).phase === 'over');
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await until(() => viewOf(me).phase === 'over', 15_000);
    expect(Object.keys(viewOf(me).places)).toHaveLength(8);
    expect(Object.keys(viewOf(me).grids)).toHaveLength(8);
  }, 60_000);

  it('Saanp Seedhi at 8: 8 colours and the turn comes round to the person', async () => {
    const me = await table('snakes', 8);
    const v = viewOf(me);
    expect(v.seats.map((s: { color: string }) => s.color)).toEqual([...SNAKES_COLORS]);
    let rolls = 0;
    while (rolls < 2) {
      if (viewOf(me).turnId === me.state!.meId && (await send(me, 'game:move', { kind: 'snakes', move: { type: 'roll' } })).ok) {
        rolls++;
        await until(() => viewOf(me).turnId !== me.state!.meId || viewOf(me).rollSeq > 0, 15_000);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(rolls).toBe(2);
  }, 60_000);
});
