import { describe, expect, it } from 'vitest';
import { closest, solve, stepsFor, within } from '../src/games/ank/solver.js';
import { ANK_COUNTDOWN_MS, ANK_REVEAL_MS, AnkGame } from '../src/games/ank/game.js';
import { ankModule, parseAnkMove } from '../src/games/ank/module.js';
import { mulberry32 } from '../src/rand.js';
import { ANK_LARGE, ANK_TARGET_MAX, ANK_TARGET_MIN, ankRun, type AnkStep, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: object = {}, botLevel: BotLevel = 'normal') => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'ank', opts }), botLevel });
const intOf = (seed: number) => {
  const r = mulberry32(seed);
  return (n: number) => Math.floor(r() * n);
};
const name = (id: string | null) => id ?? '?';

/** a game with a clock the test moves */
function setUp(ids = ['A', 'B'], bots: string[] = [], opts: object = {}, level: BotLevel = 'normal', seed = 1) {
  const clock = { t: 1_000 };
  const g = new AnkGame(ids, cfg(opts, level), intOf(seed), bots, mulberry32(seed + 7), () => clock.t);
  return { g, clock };
}

/** runs every timed step due by time t */
function runTo(g: AnkGame, clock: { t: number }, t: number): void {
  for (let step = g.nextStep(); step && step.at <= t; step = g.nextStep()) {
    clock.t = Math.max(clock.t, step.at);
    step.run();
  }
  clock.t = t;
}

// 75 4 3 2 1 10, target 302: 75×4 = 300, + 2 = 302
const NUMS = [75, 4, 3, 2, 1, 10];
const EXACT: AnkStep[] = [{ a: 0, op: '*', b: 1 }, { a: 6, op: '+', b: 3 }];
const OFF2: AnkStep[] = [{ a: 0, op: '*', b: 1 }];
const OFF8: AnkStep[] = [{ a: 0, op: '*', b: 1 }, { a: 6, op: '+', b: 5 }];
const OFF12: AnkStep[] = [{ a: 0, op: '*', b: 1 }, { a: 6, op: '-', b: 5 }];

/** a game in play on the fixed numbers */
function playing(ids = ['A', 'B'], bots: string[] = [], opts: object = {}) {
  const s = setUp(ids, bots, opts);
  s.g.nums = [...NUMS];
  s.g.target = 302;
  s.g.best = stepsFor(solve(NUMS), 302)!.steps;
  s.g.bestValue = 302;
  runTo(s.g, s.clock, s.g.startsAt);
  expect(s.g.phase).toBe('play');
  return s;
}

const send = (g: AnkGame, id: string, move: object) => ankModule.move(g, id, { type: 'submit', round: g.round, ...move });

describe('Ank Nishana solver', () => {
  it('finds known exact answers and every step list it gives passes ankRun', () => {
    const s = solve([100, 75, 50, 25, 6, 3]);
    expect(s.values.has(812)).toBe(false);
    for (const t of [952, 101, 999, 123]) {
      expect(s.values.has(t)).toBe(true);
      const b = stepsFor(s, t)!;
      const r = ankRun(s.nums, b.steps);
      expect(r.error).toBeNull();
      expect(r.values[b.answer]).toBe(t);
    }
    // a plain number needs no steps
    expect(stepsFor(s, 75)).toEqual({ steps: [], answer: 1 });
  });

  it('reaches exactly what a plain brute force reaches (101–999)', () => {
    // every value from any list, memoised on the sorted list
    const brute = (start: number[]) => {
      const seen = new Set<string>();
      const out = new Set<number>();
      const go = (xs: number[]) => {
        const key = [...xs].sort((a, b) => a - b).join(',');
        if (seen.has(key)) return;
        seen.add(key);
        for (const x of xs) out.add(x);
        for (let i = 0; i < xs.length; i++) for (let j = 0; j < xs.length; j++) {
          if (i === j) continue;
          const rest = xs.filter((_, k) => k !== i && k !== j);
          const [x, y] = [xs[i], xs[j]];
          const next = [x + y, x * y, x - y, y !== 0 && x % y === 0 ? x / y : -1].filter((v) => v >= 0);
          for (const v of next) go([...rest, v]);
        }
      };
      go(start);
      return out;
    };
    for (const nums of [[100, 75, 50, 25, 6, 3], [25, 1, 1, 2, 2, 3], [50, 10, 9, 7, 3, 3]]) {
      const b = brute(nums);
      const s = solve(nums);
      for (let t = 101; t <= 999; t++) expect(s.values.has(t), `${nums} ${t}`).toBe(b.has(t));
    }
  });

  it('refuses targets out of reach and gives the closest instead', () => {
    const s = solve([1, 1, 2, 2, 3, 25]);
    // the most these make is (3 + 1) × (2 + 1) × (2 + 1) × 25 = 900
    expect(s.values.has(999)).toBe(false);
    expect(stepsFor(s, 999)).toBeNull();
    const c = closest(s, 999)!;
    expect(c).toBeLessThan(999);
    const b = stepsFor(s, c)!;
    expect(ankRun(s.nums, b.steps).values[b.answer]).toBe(c);
    expect(within(s, 999, 1, 5)).toEqual([]);
  });

  it('is fast: well under 150 ms per round', () => {
    const r = intOf(3);
    let worst = 0;
    for (let k = 0; k < 40; k++) {
      const nums = [100, 75, 50, 25].slice(0, 1 + r(2)).concat(Array.from({ length: 6 }, () => 1 + r(10))).slice(0, 6);
      const t = performance.now();
      solve(nums);
      worst = Math.max(worst, performance.now() - t);
    }
    expect(worst).toBeLessThan(150);
  });
});

describe('Ank Nishana rounds and numbers', () => {
  it('needs 2 to 8 players and reads its options', () => {
    expect(() => setUp(['A'])).toThrow('Ank Nishana needs 2 to 8 players');
    expect(() => setUp(Array.from({ length: 9 }, (_, i) => `P${i}`))).toThrow('Ank Nishana needs 2 to 8 players');
    expect(setUp(Array.from({ length: 5 }, (_, i) => `P${i}`)).g.order).toHaveLength(5);
    expect(setUp(Array.from({ length: 8 }, (_, i) => `P${i}`)).g.order).toHaveLength(8);
    const d = setUp().g;
    expect([d.roundMs, d.large]).toEqual([60_000, 'mix']);
    const o = setUp(['A', 'B'], [], { time: 45, large: 2 }).g;
    expect([o.roundMs, o.large]).toEqual([45_000, 2]);
    expect(setUp(['A', 'B'], [], { time: 90, large: 1 }).g.roundMs).toBe(90_000);
  });

  it.each([1, 2, 'mix'] as const)('draws 6 numbers (large %s) and a target the solver reaches', (large) => {
    const counts = new Set<number>();
    for (let seed = 1; seed <= 40; seed++) {
      const g = setUp(['A', 'B'], [], { large }, 'normal', seed).g;
      expect(g.nums).toHaveLength(6);
      const big = g.nums.filter((x) => ANK_LARGE.includes(x));
      expect(new Set(big).size).toBe(big.length);
      counts.add(big.length);
      if (large !== 'mix') expect(big.length).toBe(large);
      const small = g.nums.filter((x) => !ANK_LARGE.includes(x));
      for (const x of small) {
        expect(x >= 1 && x <= 10).toBe(true);
        expect(small.filter((y) => y === x).length).toBeLessThanOrEqual(2);
      }
      expect(g.target >= ANK_TARGET_MIN && g.target <= ANK_TARGET_MAX).toBe(true);
      // the best answer is exact
      const r = ankRun(g.nums, g.best);
      expect(r.error).toBeNull();
      expect(g.bestValue).toBe(g.target);
      expect(r.values.includes(g.target)).toBe(true);
    }
    if (large === 'mix') expect([...counts].sort()).toEqual([1, 2]);
  });

  it('countdown, play, reveal, next countdown; 5 rounds then over', () => {
    const { g, clock } = setUp();
    expect(g.view('A', true)).toMatchObject({ phase: 'countdown', nums: [], target: 0, round: 1, rounds: 5, time: 60, startsAt: 1_000 + ANK_COUNTDOWN_MS });
    expect(ankModule.turnKey(g)).toBe('0');
    expect(g.turnId).toBeNull();
    const a = ankModule.auto(g)!;
    expect(a.delayMs).toBe(ANK_COUNTDOWN_MS);
    expect(a.quiet).toBe(true);
    expect(a.run()).toEqual([{ kind: 'ank', ev: { type: 'round', round: 1 } }]);
    expect(g.view('A', true).nums).toHaveLength(6);
    expect(ankModule.auto(g)!.delayMs).toBe(60_000 + ANK_COUNTDOWN_MS);
    clock.t = g.endsAt;
    const ends = ankModule.auto(g)!.run();
    expect(ends).toEqual([{ kind: 'ank', ev: { type: 'reveal', round: 1, firstExact: null, exact: [] } }]);
    expect(g.view('A', true)).toMatchObject({ phase: 'reveal', nextAt: g.endsAt + ANK_REVEAL_MS });
    expect(ankModule.auto(g)!.delayMs).toBe(ANK_REVEAL_MS);
    runTo(g, clock, g.nextAt!);
    expect(g.view('A', true)).toMatchObject({ phase: 'countdown', round: 2, nums: [], target: 0, reveal: null });
    for (let k = 0; k < 10 && !g.over; k++) runTo(g, clock, clock.t + 100_000);
    expect(g.over).toBe(true);
    expect(g.history.map((h) => h.round)).toEqual([1, 2, 3, 4, 5]);
    const v = g.view('A', true);
    expect(v).toMatchObject({ phase: 'over', nextAt: null, reveal: { round: 5 } });
    // no answers: everyone scores 0 and the whole round's time; seat order breaks the tie
    expect(v.scores).toEqual({ A: 0, B: 0 });
    expect(v.timeMs).toEqual({ A: 300_000, B: 300_000 });
    expect(v.places).toEqual({ A: 1, B: 2 });
    expect(ankModule.auto(g)).toBeNull();
  });
});

describe('Ank Nishana answers and scoring', () => {
  it('refuses bad answers with plain words', () => {
    const { g } = playing();
    expect(() => ankModule.move(g, 'A', { type: 'nope' })).toThrow('Invalid move');
    expect(() => ankModule.move(g, 'A', { type: 'submit', round: 1, steps: [{ a: 0, op: '%', b: 1 }], answer: 6 })).toThrow('Invalid move');
    expect(() => send(g, 'A', { steps: [{ a: 0, op: '+', b: 0 }], answer: 6 })).toThrow('Use each number once');
    expect(() => send(g, 'A', { steps: [{ a: 0, op: '+', b: 1 }, { a: 0, op: '+', b: 2 }], answer: 7 })).toThrow('Use each number once');
    expect(() => send(g, 'A', { steps: [{ a: 0, op: '+', b: 9 }], answer: 6 })).toThrow('Use each number once');
    expect(() => send(g, 'A', { steps: [{ a: 1, op: '-', b: 0 }], answer: 6 })).toThrow('No negatives');
    expect(() => send(g, 'A', { steps: [{ a: 0, op: '/', b: 1 }], answer: 6 })).toThrow('Only whole-number division');
    const six = Array.from({ length: 6 }, () => ({ a: 0, op: '+', b: 1 }));
    expect(() => send(g, 'A', { steps: six, answer: 6 })).toThrow('Too many steps');
    expect(() => send(g, 'A', { steps: OFF2, answer: 7 })).toThrow('Pick the number you want to give');
    expect(() => send(g, 'A', { steps: OFF2, answer: -1 })).toThrow('Pick the number you want to give');
    expect(() => send(g, 'A', { steps: OFF2, answer: 'x' })).toThrow('Pick the number you want to give');
    expect(() => ankModule.move(g, 'A', { type: 'submit', round: 2, steps: OFF2, answer: 6 })).toThrow('This round is over');
    expect(() => send(g, 'Z', { steps: OFF2, answer: 6 })).toThrow("You're not playing this game");
    // nothing was locked by the refusals
    expect(g.view('A', true).locked).toEqual({ A: false, B: false });
    send(g, 'A', { steps: OFF2, answer: 6 });
    expect(() => send(g, 'A', { steps: EXACT, answer: 7 })).toThrow('You already locked your answer');
  });

  it('refuses answers in the countdown and after time runs out', () => {
    const { g, clock } = setUp();
    expect(() => send(g, 'A', { steps: [], answer: 0 })).toThrow('This round is over');
    runTo(g, clock, g.startsAt);
    clock.t = g.endsAt + 1;
    expect(() => send(g, 'A', { steps: [], answer: 0 })).toThrow('This round is over');
  });

  it('scores 10 (+1 for the first exact), 7 within 5, 5 within 10; no answer 0', () => {
    const { g, clock } = playing(['A', 'B', 'C', 'D', 'F']);
    clock.t = g.startsAt + 4_000;
    expect(send(g, 'B', { steps: EXACT, answer: 7 })).toEqual([{ kind: 'ank', ev: { type: 'lock', playerId: 'B' } }]);
    clock.t += 1_000;
    send(g, 'A', { steps: EXACT, answer: 7 });
    send(g, 'C', { steps: OFF2, answer: 6 });
    send(g, 'D', { steps: OFF8, answer: 7 });
    expect(g.view('B', true).mine).toMatchObject({ value: 302, diff: 0, points: 11, first: true, ms: 4_000 });
    expect(g.view('A', true).mine).toMatchObject({ value: 302, points: 10, first: false, ms: 5_000 });
    clock.t = g.endsAt;
    const ev = ankModule.auto(g)!.run();
    expect(ev).toEqual([{ kind: 'ank', ev: { type: 'reveal', round: 1, firstExact: 'B', exact: ['A', 'B'] } }]);
    const r = g.view('F', true).reveal!;
    expect(r).toMatchObject({ round: 1, nums: NUMS, target: 302, bestValue: 302 });
    expect(ankRun(NUMS, r.best).values).toContain(302);
    expect(Object.fromEntries(Object.entries(r.answers).map(([id, a]) => [id, a && [a.value, a.diff, a.points]]))).toEqual({
      A: [302, 0, 10], B: [302, 0, 11], C: [300, 2, 7], D: [310, 8, 5], F: null,
    });
    expect(r.answers.C!.steps).toEqual(OFF2);
    const v = g.view('F', true);
    expect(v.scores).toEqual({ A: 10, B: 11, C: 7, D: 5, F: 0 });
    expect(v.exacts).toEqual({ A: 1, B: 1, C: 0, D: 0, F: 0 });
    expect(v.timeMs.F).toBe(60_000);
    expect(ankModule.tallies(g, 'B')).toEqual({ exacts: 1, bestScore: 0 });
    expect(ankModule.describe(g, ev[0], name)).toEqual(['round', 'B hits it first! 🎯']);
  });

  it('a plain number as it is: further than 10 off scores 0', () => {
    const { g, clock } = playing(['A', 'E']);
    clock.t = g.startsAt + 4_000;
    send(g, 'E', { steps: OFF12, answer: 0 });
    clock.t = g.endsAt;
    ankModule.auto(g)!.run();
    const a = g.view('A', true).reveal!.answers.E!;
    expect([a.value, a.diff, a.points]).toEqual([75, 227, 0]);
  });

  it('the round ends at once when everyone still in has locked', () => {
    const { g } = playing(['A', 'B', 'C']);
    send(g, 'A', { steps: OFF2, answer: 6 });
    send(g, 'B', { steps: OFF8, answer: 7 });
    const ev = send(g, 'C', { steps: [], answer: 0 });
    expect(ev.map((e) => (e as { ev: { type: string } }).ev.type)).toEqual(['lock', 'reveal']);
    expect(g.phase).toBe('reveal');
    expect(ankModule.describe(g, ev[1], name)).toBeNull();
    expect(() => send(g, 'A', { steps: [], answer: 0 })).toThrow('This round is over');
  });

  it('hides answers until the reveal: only my own, ticks for others, nothing for watchers', () => {
    const { g, clock } = playing();
    send(g, 'A', { steps: EXACT, answer: 7 });
    const a = g.view('A', true);
    const b = g.view('B', true);
    const w = g.view('W', false);
    expect(a.mine).toMatchObject({ value: 302 });
    expect(b.mine).toBeNull();
    expect(w.mine).toBeNull();
    // a seated id viewed as a watcher sees no answer either
    expect(g.view('A', false).mine).toBeNull();
    for (const v of [b, w]) {
      expect(v.locked).toEqual({ A: true, B: false });
      expect(v.reveal).toBeNull();
      expect(JSON.stringify(v)).not.toContain('"steps"');
    }
    clock.t = g.endsAt;
    ankModule.auto(g)!.run();
    expect(g.view('W', false).reveal!.answers.A).toMatchObject({ value: 302 });
  });

  it('announces the round with its target', () => {
    const { g } = playing();
    expect(ankModule.describe(g, { kind: 'ank', ev: { type: 'round', round: 1 } }, name)).toEqual(['round', 'Round 1 of 5. Target 302! 🎯']);
    expect(ankModule.describe(g, { kind: 'ank', ev: { type: 'lock', playerId: 'A' } }, name)).toBeNull();
  });
});

/** plays the remaining rounds with these answers per player (null: no answer), each at its ms into the round */
function playOut(g: AnkGame, clock: { t: number }, plan: Record<string, { steps: AnkStep[]; answer: number; ms: number } | null>) {
  for (let k = 0; k < 12 && !g.over; k++) {
    runTo(g, clock, g.startsAt);
    g.nums = [...NUMS];
    g.target = 302;
    const order = Object.entries(plan).filter(([id, p]) => p && g.inPlay(id)).sort((a, b) => a[1]!.ms - b[1]!.ms);
    for (const [id, p] of order) {
      clock.t = g.startsAt + p!.ms;
      if (g.phase === 'play') g.submit(id, g.round, p!.steps, p!.answer);
    }
    runTo(g, clock, Math.max(clock.t, g.endsAt));
    runTo(g, clock, g.nextAt ?? clock.t);
  }
}

describe('Ank Nishana results', () => {
  it('the highest total wins with its points announced', () => {
    const { g, clock } = setUp(['A', 'B', 'C']);
    playOut(g, clock, { A: { steps: OFF2, answer: 6, ms: 1_000 }, B: { steps: EXACT, answer: 7, ms: 9_000 }, C: null });
    expect(g.over).toBe(true);
    expect(g.scores.get('B')).toBe(55);
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A', 'C']);
    expect(g.view('A', true)).toMatchObject({ winner: 'B', places: { B: 1, A: 2, C: 3 } });
    expect(ankModule.tallies(g, 'B')).toEqual({ exacts: 5, bestScore: 55 });
    expect(ankModule.tallies(g, 'A')).toEqual({ exacts: 0, bestScore: 35 });
    expect(ankModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'B wins with 55 points 🎉']);
  });

  it('ties go to more exact answers, then the faster total time, then seat order', () => {
    // equal totals set by hand, then round 5 ends
    const { g } = setUp(['A', 'B', 'C', 'D']);
    g.scores.set('A', 30).set('B', 30).set('C', 30).set('D', 30);
    g.exacts.set('A', 1).set('B', 2).set('C', 1).set('D', 1);
    g.times.set('A', 90_000).set('B', 200_000).set('C', 50_000).set('D', 90_000);
    g.round = 5;
    g.phase = 'play';
    g.endsAt = g.now();
    (g.nextStep()!.run)();
    expect(g.places).toEqual(['B', 'C', 'A', 'D']);
    expect(['A', 'B', 'C', 'D'].map((id) => g.placeOf(id))).toEqual([3, 1, 2, 4]);
  });

  it('a walk-out ranks below everyone still in; one left wins', () => {
    const { g } = playing(['A', 'B', 'C']);
    g.scores.set('A', 50);
    expect(g.leave('A')).toEqual([]);
    expect(g.inPlay('A')).toBe(false);
    expect(() => send(g, 'A', { steps: [], answer: 0 })).toThrow("You're not playing this game");
    const ev = g.leave('B');
    expect(ev).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(g.winners()).toEqual(['C']);
    expect(g.places).toEqual(['C', 'A', 'B']);
    expect(g.losers()).toEqual(['A', 'B']);
    expect(ankModule.describe(g, ev[0], name)).toEqual(['over', 'Game over. C wins 🎉']);
  });

  it('a walk-out ends the round when the rest have locked', () => {
    const { g } = playing(['A', 'B', 'C']);
    send(g, 'A', { steps: OFF2, answer: 6 });
    send(g, 'B', { steps: OFF2, answer: 6 });
    const ev = g.leave('C');
    expect(ev[0]).toMatchObject({ kind: 'ank', ev: { type: 'reveal', round: 1 } });
    expect(g.phase).toBe('reveal');
  });

  it('a kick leaving fewer than 2 stops the game; with more left it goes on', () => {
    const three = playing(['A', 'B', 'C']).g;
    expect(three.removePlayer('C')).toEqual([]);
    expect(three.over).toBe(false);
    expect(three.view('A', true).seats).toEqual(['A', 'B', 'C']);
    const ev = three.removePlayer('B');
    expect(three.aborted).toBe(true);
    expect(three.winners()).toEqual([]);
    expect(three.losers()).toEqual([]);
    expect(three.placeOf('A')).toBeNull();
    expect(ankModule.describe(three, ev[0], name)).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
    expect(() => send(three, 'A', { steps: [], answer: 0 })).toThrow('The game is over');
  });

  it('closing with only bots left names no winner', () => {
    const { g } = playing();
    const ev = g.close();
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect(ankModule.describe(g, ev[0], name)).toEqual(['over', 'Game over. Only bots are left playing']);
    expect(g.close()).toEqual([]);
  });

  it('has no turns: no starter to pick on Play again, turnKey follows the steps', () => {
    const { g } = playing();
    expect(ankModule.onStart).toBeUndefined();
    expect(g.turnId).toBeNull();
    const k = ankModule.turnKey(g);
    send(g, 'A', { steps: [], answer: 0 });
    expect(ankModule.turnKey(g)).not.toBe(k);
    expect(ankModule.moveRate).toBe(20);
    expect(parseAnkMove({ type: 'submit', round: 1, steps: [{ a: 0, op: '-', b: 1, x: 9 }], answer: 6 })).toEqual({ type: 'submit', round: 1, steps: [{ a: 0, op: '-', b: 1 }], answer: 6 });
  });
});
