import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameError } from '../src/errors.js';
import { seeded } from '../src/games/chess/budget.js';
import { thinkMove, type ThinkJob } from '../src/games/chess/think.js';
import { moduleOf } from '../src/games/registry.js';
import { localModuleOf } from '../src/local/games.js';
import { createLocalGame, LOCAL_GAMES, LocalRunner, restoreLocalGame, type LocalAction, type LocalKind, type LocalSeat } from '../src/local/runner.js';
import type { BotLevel, GameConfig, PluggedMove } from '../src/types.js';

type Opts = Record<string, string | number | boolean>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const seededInt = (seed: number) => {
  const r = seeded(seed);
  return (max: number) => Math.floor(r() * max);
};
const chessBot = async (j: ThinkJob) => thinkMove({ ...j, maxMs: Math.min(j.maxMs, 10) });
const flush = () => new Promise<void>((r) => setImmediate(r));

/** a scripted person: the Hard brain (chess: the engine at level 1) */
function personMove(r: LocalRunner, id: string, rnd: () => number): unknown {
  if (r.kind === 'chess') {
    const g = r.game as Any;
    return { type: 'move', uci: thinkMove({ variant: g.variant, initialFen: g.initialFen, moves: [...g.uci], level: 1, maxMs: 5, seed: Math.floor(rnd() * 1e9) }), ply: g.uci.length };
  }
  return localModuleOf(r.kind).botMove(r.game, id, 'hard', rnd);
}

const seatsOf = (people: number, bots: number, level: BotLevel | number = 'normal'): LocalSeat[] => [
  ...Array.from({ length: people }, (_, i) => ({ id: `p${i + 1}`, name: `Person ${i + 1}` })),
  ...Array.from({ length: bots }, (_, i) => ({ id: `b${i + 1}`, name: `Bot ${i + 1}`, bot: level })),
];

/** where two views differ (null: the same); times and clocks may be a few ms apart, since the two copies run a moment apart */
function diffAt(a: unknown, b: unknown, path = '$'): string | null {
  if (typeof a === 'number' && typeof b === 'number') return a === b || (a > 1e12 && Math.abs(a - b) <= 5_000) || ((Math.abs(a) > 1000 || path.includes('clock')) && Math.abs(a - b) <= 50) ? null : `${path}: ${a} vs ${b}`;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b) ? null : `${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const d = diffAt((a as Any)[k], (b as Any)[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

/** a server copy of the game (the room's registry module) that replays every action the runner reports */
function mirrorOf(r: LocalRunner, seed: number) {
  const mod = moduleOf(r.kind);
  const order = r.seats.map((s) => s.id);
  const config = structuredClone(r.config) as GameConfig;
  const g = mod.create(order, config, seededInt(seed), order.filter((id) => r.isBot(id)));
  if (r.kind === 'chess') for (const s of r.seats) if (s.bot !== undefined) (g as Any).botLevels.set(s.id, (r.game as Any).botLevels.get(s.id));
  mod.onStart?.(g, r.seats.map((s, i) => ({ id: s.id, userId: null, name: s.name, bot: s.bot !== undefined, host: i === 0 })));
  // chess picks colours with crypto random (and swaps them for a rematch): same colours as the runner
  if (r.kind === 'chess') (g as Any).colors = { ...(r.game as Any).colors };
  return {
    g,
    apply(a: LocalAction) {
      if (a.type === 'move') mod.move(g, a.seat, a.move);
      else if (a.type === 'auto') mod.auto(g)!.run();
      else if (a.type === 'clock') mod.clock(g)!.run();
      else if (a.type === 'leave') g.leave(a.seat);
      else g.close();
    },
    check() {
      for (const s of r.seats) expect(diffAt(JSON.parse(JSON.stringify(r.view(s.id))), JSON.parse(JSON.stringify(mod.view(g, s.id, true))))).toBeNull();
      expect(g.over).toBe(r.over);
    },
  };
}

interface PlayOptions {
  teams?: boolean;
  seed?: number;
  mirror?: boolean;
  maxSteps?: number;
}

/** plays a whole game: people move as soon as it's their turn, bots and timed steps through tick */
async function playOut(kind: LocalKind, opts: Opts, seats: LocalSeat[], o: PlayOptions = {}) {
  const seed = o.seed ?? 7;
  const actions: LocalAction[] = [];
  let mirror: ReturnType<typeof mirrorOf> | null = null;
  const r = createLocalGame(kind, opts, seats, {
    teams: o.teams,
    // human pace: the loop skips ahead to each step, and people answer before their turn runs out
    speed: 1,
    rand: seededInt(seed),
    random: seeded(seed + 1),
    chessBot,
    onAction: (a) => {
      actions.push(a);
      if (mirror) {
        mirror.apply(a);
        mirror.check();
      }
    },
  });
  if (o.mirror !== false) {
    mirror = mirrorOf(r, seed);
    // jitter (bot pace, the dart's shake) is the games' own Math.random: the same sequence on both copies
    if ('jitter' in (r.game as Any)) {
      (r.game as Any).jitter = seeded(seed + 2);
      (mirror.g as Any).jitter = seeded(seed + 2);
    }
    mirror.check();
  }
  const rnd = seeded(seed + 3);
  let now = Date.now();
  let steps = 0;
  for (; steps < (o.maxSteps ?? 40_000) && !r.over; steps++) {
    now = Math.max(now + 20, Math.min(r.nextAt() ?? now + 20, now + 5_000));
    jumpTo(now);
    now = Date.now();
    r.tick(now);
    await flush();
    const t = r.turnId;
    if (!r.over && t && !r.isBot(t)) {
      try {
        r.move(t, { kind, move: personMove(r, t, rnd) } as PluggedMove);
      } catch (err) {
        // a step still showing (chain, settle) refuses moves for a moment
        if (!(err instanceof GameError)) throw err;
      }
    }
  }
  return { r, actions, steps };
}

// game clocks read Date.now: real time plus whatever the test skips ahead (bots' think deadlines still pass)
let skipped = 0;
const realNow = Date.now.bind(Date);
/** moves the clock on to `at` (never back) */
const jumpTo = (at: number) => {
  skipped += Math.max(0, at - Date.now());
};
beforeEach(() => {
  skipped = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skipped);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** every option combination that changes play, with people and bots */
const CASES: { kind: LocalKind; opts: Opts; seats: LocalSeat[]; teams?: boolean }[] = [
  { kind: 'ludo', opts: { mode: 'classic' }, seats: seatsOf(1, 1) },
  { kind: 'ludo', opts: { mode: 'quick' }, seats: seatsOf(2, 1, 'hard') },
  { kind: 'ludo', opts: { mode: 'timed', time: 5 }, seats: seatsOf(1, 3, 'expert') },
  { kind: 'ludo', opts: { mode: 'master' }, seats: seatsOf(2, 0) },
  { kind: 'ludo', opts: { mode: 'quick' }, seats: seatsOf(2, 2), teams: true },
  { kind: 'snakes', opts: {}, seats: seatsOf(2, 1) },
  { kind: 'snakes', opts: { exact: false, six: false, bonus: false, bite: false }, seats: seatsOf(1, 3, 'expert') },
  // one phone seats 5: the purple 5th seat
  { kind: 'snakes', opts: {}, seats: seatsOf(2, 3, 'hard') },
  ...(['standard', 'chess960', 'crazyhouse', 'kingOfTheHill', 'threeCheck', 'antichess', 'atomic', 'horde', 'racingKings'] as const).map((variant) => ({
    kind: 'chess' as const,
    opts: { variant, time: 'none' },
    seats: seatsOf(1, 1, 2),
  })),
  { kind: 'chess', opts: { time: '1+0', color: 'black' }, seats: seatsOf(1, 1, 'hard') },
  { kind: 'chess', opts: { time: '3+2' }, seats: seatsOf(2, 0) },
  { kind: 'gomoku', opts: {}, seats: seatsOf(1, 1) },
  { kind: 'gomoku', opts: {}, seats: seatsOf(2, 1, 'hard') },
  { kind: 'gomoku', opts: {}, seats: seatsOf(1, 3, 'expert') },
  // one phone seats 5 (five still wins: four is for 6 or more)
  { kind: 'gomoku', opts: {}, seats: seatsOf(2, 3, 'hard') },
  { kind: 'uttt', opts: {}, seats: seatsOf(1, 1, 'expert') },
  { kind: 'uttt', opts: {}, seats: seatsOf(2, 0) },
  { kind: 'dots', opts: { size: 4 }, seats: seatsOf(1, 1) },
  { kind: 'dots', opts: { size: 6 }, seats: seatsOf(2, 2, 'expert') },
  // one phone seats 5 (the board as picked: the 6 × 6 floor is for 6 or more)
  { kind: 'dots', opts: { size: 4 }, seats: seatsOf(2, 3, 'normal') },
  { kind: 'colorwar', opts: { size: 5 }, seats: seatsOf(1, 1) },
  { kind: 'colorwar', opts: { size: 8 }, seats: seatsOf(2, 2, 'hard') },
  // one phone seats 5
  { kind: 'colorwar', opts: { size: 7 }, seats: seatsOf(2, 3, 'hard') },
  { kind: 'carrom', opts: { mode: 'classic', length: 'quick' }, seats: seatsOf(1, 1) },
  { kind: 'carrom', opts: { mode: 'classic', length: 'quick' }, seats: seatsOf(2, 2, 'hard'), teams: true },
  { kind: 'carrom', opts: { mode: 'freestyle' }, seats: seatsOf(1, 2, 'expert') },
  { kind: 'darts', opts: { start: 301 }, seats: seatsOf(1, 1) },
  { kind: 'darts', opts: { start: 501 }, seats: seatsOf(2, 2, 'expert') },
  { kind: 'darts', opts: { start: 301, darts: 3 }, seats: seatsOf(1, 2, 'hard') },
  // one phone seats 5
  { kind: 'darts', opts: { start: 301, darts: 3 }, seats: seatsOf(2, 3, 'normal') },
];

describe('local runner: full games', () => {
  it('covers all 9 offline games', () => {
    expect(new Set(CASES.map((c) => c.kind))).toEqual(new Set(LOCAL_GAMES));
    expect(LOCAL_GAMES).toHaveLength(9);
  });

  for (const [i, c] of CASES.entries()) {
    const label = `${c.kind} ${JSON.stringify(c.opts)} ${c.seats.map((s) => (s.bot === undefined ? 'P' : `B:${s.bot}`)).join(',')}${c.teams ? ' 2v2' : ''}`;
    it(`${label}: plays to the end with the server's views`, async () => {
      const { r, actions } = await playOut(c.kind, c.opts, c.seats, { teams: c.teams, seed: 11 + i });
      expect(r.over).toBe(true);
      expect(actions.length).toBeGreaterThan(2);
      // people moved, and bots too when there were any
      expect(actions.some((a) => a.type === 'move' && !a.bot)).toBe(true);
      if (c.seats.some((s) => s.bot !== undefined)) expect(actions.some((a) => a.type === 'move' && a.bot) || actions.some((a) => a.type === 'auto')).toBe(true);
      const res = r.results();
      expect(res).toHaveLength(c.seats.length);
      // every seat gets a place once over: 1 for winners, ties shared
      if (!r.game.aborted) {
        for (const x of res) expect(x.place).toBeGreaterThanOrEqual(1);
        for (const x of res) if (x.won) expect(x.place).toBe(1);
        for (const x of res) expect(x.shared).toBe(res.filter((y) => y.place === x.place).length > 1);
      }
      expect(r.game.aborted || res.some((x) => x.won) || r.game.winners().length === 0).toBe(true);
      expect(r.describe([{ kind: 'gameOver', loserId: null }]).length).toBeLessThanOrEqual(1);
    }, 60_000);
  }
});

/** ticks until a person can move (no timed step showing), returning whose turn it is */
async function untilPersonTurn(r: LocalRunner): Promise<string> {
  let now = Date.now();
  for (let i = 0; i < 2_000; i++) {
    now += 50;
    jumpTo(now);
    r.tick(now);
    await flush();
    const t = r.turnId;
    const busy = r.nextAt();
    // a person's own turn timer is long; a short pause is a step still showing (carrom: coins still rolling)
    if (t && !r.isBot(t) && (busy === null || busy - now > 5_000) && now >= ((r.game as Any).settleAt ?? 0)) return t;
  }
  throw new Error('no person turn');
}

describe('local runner: refused moves', () => {
  for (const kind of LOCAL_GAMES) {
    it(`${kind}: refuses moves out of turn, malformed, for another game, or from a stranger, and changes nothing`, async () => {
      const r = createLocalGame(kind, kind === 'chess' ? { time: 'none' } : {}, seatsOf(2, 0), { rand: seededInt(3), random: seeded(4), chessBot });
      const turn = await untilPersonTurn(r);
      const other = r.seats.find((s) => s.id !== turn)!.id;
      const before = JSON.parse(JSON.stringify(r.seats.map((s) => r.view(s.id))));
      const good = personMove(r, turn, seeded(5));
      const bad: [string, unknown][] = [
        [other, { kind, move: good }],
        [turn, { kind: kind === 'ludo' ? 'snakes' : 'ludo', move: good }],
        [turn, { kind, move: null }],
        [turn, { kind, move: { type: 'nonsense' } }],
        [turn, { kind, move: 'x' }],
        ['ghost', { kind, move: good }],
      ];
      for (const [seat, m] of bad) expect(() => r.move(seat, m as PluggedMove), `${seat} ${JSON.stringify(m)}`).toThrow(GameError);
      expect(diffAt(JSON.parse(JSON.stringify(r.seats.map((s) => r.view(s.id)))), before)).toBeNull();
      // the same move from the right seat goes through
      expect(() => r.move(turn, { kind, move: good } as PluggedMove)).not.toThrow();
    });
  }

  it('a bot seat never takes a move from the phone', async () => {
    const r = createLocalGame('gomoku', {}, seatsOf(1, 1), { speed: 0 });
    expect(() => r.move('b1', { kind: 'gomoku', move: { type: 'place', at: 0 } })).toThrow(/computer/);
  });

  it('checks seats and options like a room start', () => {
    expect(() => createLocalGame('chess', {}, seatsOf(2, 1), { chessBot })).toThrow(GameError);
    expect(() => createLocalGame('ludo', {}, seatsOf(1, 0))).toThrow(GameError);
    expect(() => createLocalGame('ludo', {}, seatsOf(0, 2))).toThrow(/person/);
    expect(() => createLocalGame('ludo', {}, seatsOf(2, 1), { teams: true })).toThrow(/Teams/);
    expect(() => createLocalGame('gomoku', {}, seatsOf(2, 2), { teams: true })).toThrow(/Teams/);
    expect(() => createLocalGame('carrom', { mode: 'classic' }, seatsOf(2, 1))).toThrow(/Pick Points/);
    expect(() => createLocalGame('dots', {}, [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }])).toThrow(GameError);
    expect(() => createLocalGame('fruit' as LocalKind, {}, seatsOf(2, 0))).toThrow(/offline/);
    // unknown options fall back to the defaults, the old rated switch too; offline chess is never rated
    const r = createLocalGame('chess', { variant: 'nope', rated: 'yes', time: '5+0' }, seatsOf(2, 0));
    expect(r.config.opts).toEqual({ time: '5+0' });
    expect((r.view('p1') as { kind: 'chess'; chess: { rated: boolean } }).chess.rated).toBe(false);
  });
});

describe('local runner: bots, levels and save', () => {
  it('each bot seat plays at its own level', async () => {
    const seen: string[] = [];
    const r = createLocalGame('dots', { size: 4 }, [{ id: 'p', name: 'P' }, { id: 'n', name: 'N', bot: 'normal' }, { id: 'x', name: 'X', bot: 'expert' }], { speed: 0 });
    const mod = localModuleOf('dots');
    const orig = mod.botMove;
    mod.botMove = (g, id, level, rand) => {
      seen.push(`${id}:${level}`);
      return orig(g, id, level, rand);
    };
    try {
      await playOut('dots', { size: 4 }, r.seats as LocalSeat[], { mirror: false, maxSteps: 400 });
    } finally {
      mod.botMove = orig;
    }
    expect(seen).toContain('n:normal');
    expect(seen).toContain('x:expert');
    expect(seen.some((s) => s === 'n:expert' || s === 'x:normal')).toBe(false);
  });

  it('chess bots ask the app for their move and wait at least a moment', async () => {
    const jobs: ThinkJob[] = [];
    // fresh seat ids: chess swaps colours for a rematch between the same two seats
    const r = createLocalGame('chess', { time: 'none', color: 'black' }, [{ id: 'q1', name: 'Q' }, { id: 'c1', name: 'C', bot: 5 }], {
      chessBot: async (j) => {
        jobs.push(j);
        return thinkMove({ ...j, maxMs: 10 });
      },
    });
    const t0 = Date.now();
    r.tick(t0);
    await flush();
    await flush();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].level).toBe(5);
    expect(r.tick(t0 + 100)).toEqual([]);
    jumpTo(t0 + 600);
    const ev = r.tick(t0 + 600);
    expect(ev.some((e) => e.kind === 'chess' && e.ev.type === 'move')).toBe(true);
    expect(r.turnId).toBe('q1');
  });

  for (const kind of LOCAL_GAMES) {
    it(`${kind}: saves to JSON mid-game and carries on from it`, async () => {
      const seats = kind === 'chess' || kind === 'uttt' ? seatsOf(1, 1, kind === 'chess' ? 1 : 'normal') : seatsOf(2, 1);
      const opts: Opts = kind === 'chess' ? { time: '5+0' } : kind === 'carrom' ? { mode: 'freestyle' } : {};
      const { r } = await playOut(kind, opts, seats, { mirror: false, maxSteps: 30, seed: 21 });
      const saved = r.save();
      expect(typeof saved).toBe('string');
      const leftW = kind === 'chess' ? (r.game as Any).timeLeft('w') : null;
      const later = Date.now() + 3_600_000;
      jumpTo(later);
      const back = kind === 'ludo' ? LocalRunner.restore(saved, { chessBot }, later) : restoreLocalGame(saved, { chessBot }, later);
      expect(back.kind).toBe(kind);
      expect(back.over).toBe(r.over);
      expect(back.turnId).toBe(r.turnId);
      for (const s of seats) {
        const a = JSON.parse(JSON.stringify(back.view(s.id)));
        const b = JSON.parse(JSON.stringify(r.view(s.id)));
        // clock times move on by the hour it was put away; the rest is the same
        expect(JSON.stringify(a, (_k, v) => (typeof v === 'number' && v > 1e12 ? 0 : v))).toBe(JSON.stringify(b, (_k, v) => (typeof v === 'number' && v > 1e12 ? 0 : v)));
      }
      // the clock was paused while it was put away
      if (kind === 'chess') expect(Math.abs((back.game as Any).timeLeft('w') - leftW)).toBeLessThan(50);
      // and it plays on to the end
      let now = later;
      const rnd = seeded(9);
      for (let i = 0; i < 40_000 && !back.over; i++) {
        now = Math.max(now + 20, Math.min(back.nextAt() ?? now + 20, now + 5_000));
        jumpTo(now);
        back.tick(now);
        await flush();
        const t = back.turnId;
        if (!back.over && t && !back.isBot(t)) {
          try {
            back.move(t, { kind, move: personMove(back, t, rnd) } as PluggedMove);
          } catch (err) {
            if (!(err instanceof GameError)) throw err;
          }
        }
      }
      expect(back.over).toBe(true);
    }, 60_000);
  }

  it('a walk-out is a forfeit, and the game ends once no person is left playing', async () => {
    const r = createLocalGame('gomoku', {}, seatsOf(1, 2), { speed: 0 });
    const ev = r.leave('p1');
    expect(r.over).toBe(true);
    expect(ev.some((e) => e.kind === 'gameOver')).toBe(true);
    expect(r.results().find((x) => x.id === 'p1')!.won).toBe(false);
  });
});
