import { describe, expect, it } from 'vitest';
import { coreOf, decide, evaluate, searchBest } from '../src/games/nava/brain.js';
import { NavaCore } from '../src/games/nava/core.js';
import { NavaGame } from '../src/games/nava/game.js';
import { navaModule } from '../src/games/nava/module.js';
import { navaMillsAt, navaMoves, navaRemovable, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Opts = Record<string, number | boolean>;
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'nava', opts });
const OPTS: Opts[] = [{}, { flying: false }, { doubleMill: 2 }, { flying: false, doubleMill: 2 }];

/** one bot game: A plays level a, B level b; seed picks the starter */
function play(a: BotLevel, b: BotLevel, seed: number, opts: Opts = {}, expertMs?: number): NavaGame {
  const rand = seeded(seed);
  const g = new NavaGame(['A', 'B'], cfg(opts), () => seed % 2, ['A', 'B']);
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    const m = decide(g, id, lv, rand, lv === 'expert' ? expertMs : undefined);
    expect(m.auto).toBeUndefined();
    navaModule.move(g, id, m);
    expect(g.moves).toBeLessThan(2000);
  }
  return g;
}

describe('Navakankari bots', () => {
  it('Normal finishes 200+ games across the options (legal moves only); Hard too', () => {
    let games = 0;
    const ends = new Set<string>();
    for (let k = 0; k < 204; k++) {
      const g = play('normal', 'normal', k, OPTS[k % 4]);
      expect(g.end).not.toBeNull();
      ends.add(g.end!);
      games++;
    }
    for (let k = 0; k < 8; k++) expect(play('hard', 'normal', 1000 + k, OPTS[k % 4]).end).not.toBeNull();
    expect(games).toBeGreaterThanOrEqual(200);
    expect(ends.has('two')).toBe(true);
  }, 120_000);

  it('Expert beats Normal in 70%+ of 100 games (both starters)', () => {
    let expert = 0;
    for (let k = 0; k < 100; k++) {
      const g = play('expert', 'normal', k, OPTS[k % 2], 5);
      if (g.winner === 'A') expert++;
    }
    expect(expert).toBeGreaterThanOrEqual(70);
  }, 120_000);

  it('Hard beats Normal clearly', () => {
    let hard = 0;
    let normal = 0;
    for (let k = 0; k < 20; k++) {
      const g = play('hard', 'normal', 500 + k);
      if (g.winner === 'A') hard++;
      else if (g.winner === 'B') normal++;
    }
    expect(hard).toBeGreaterThanOrEqual(15);
    expect(hard).toBeGreaterThan(normal * 4);
  }, 60_000);

  it('Hard is deterministic and under 50 ms; Expert keeps to its cap', () => {
    const g = new NavaGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    decide(g, 'A', 'hard', Math.random);
    const rand = seeded(9);
    const times: number[] = [];
    while (!g.over && g.moves < 120) {
      const id = g.turnId!;
      const t = performance.now();
      const one = decide(g, id, 'hard', rand);
      times.push(performance.now() - t);
      expect(decide(g, id, 'hard', () => 0.99)).toEqual(one);
      navaModule.move(g, id, decide(g, id, 'normal', rand));
    }
    expect(Math.max(...times)).toBeLessThan(50);
    const e = new NavaGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    const t = performance.now();
    decide(e, 'A', 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(400);
  });

  it('bots use only what the board view shows: a game rebuilt from the view picks the same move', () => {
    const g = play('normal', 'normal', 77);
    const h = new NavaGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    const rand = seeded(3);
    for (let i = 0; i < 40 && !h.over; i++) navaModule.move(h, h.turnId!, decide(h, h.turnId!, 'normal', rand));
    const v = h.view();
    const copy = new NavaGame(['A', 'B'], cfg(), () => (v.starter === 'A' ? 0 : 1), ['A', 'B']);
    v.cells.forEach((c, i) => (copy.cells[i] = c));
    copy.inHand[0] = v.inHand.A;
    copy.inHand[1] = v.inHand.B;
    copy.turnId = v.turnId;
    copy.step = v.step;
    copy.removeLeft = v.removeLeft;
    copy.quiet = v.quiet;
    copy.moves = v.moves;
    for (const [k, n] of h.seen) copy.seen.set(k, n);
    expect(decide(copy, v.turnId!, 'hard', Math.random)).toEqual(decide(h, v.turnId!, 'hard', Math.random));
    expect(g.over).toBe(true);
  });

  it('the search core agrees with the shared helpers', () => {
    const rand = seeded(5);
    for (let k = 0; k < 300; k++) {
      const cells = Array.from({ length: 24 }, () => {
        const r = rand();
        return r < 0.35 ? 0 : r < 0.7 ? 1 : -1;
      });
      const core = new NavaCore(cells, [0, 0], 0, true, 1);
      for (const side of [0, 1] as const) {
        expect(core.removable(side)).toEqual(navaRemovable(cells, side));
        const fly = core.canFly(side);
        expect(core.bases(side)).toEqual(navaMoves(cells, side, fly));
      }
      for (let p = 0; p < 24; p++) expect(core.millsAt(p)).toBe(navaMillsAt(cells, p).length);
      const [t0, t1, m0, m1] = core.lineCounts();
      expect([t0, t1, m0, m1]).toEqual([core.openTwos(0), core.openTwos(1), core.mills(0), core.mills(1)]);
    }
  });

  it('play and undo restore the core; evaluate is symmetric', () => {
    const g = play('normal', 'normal', 11);
    expect(g.over).toBe(true);
    const h = new NavaGame(['A', 'B'], cfg({ doubleMill: 2 }), () => 0);
    const core = coreOf(h);
    expect(evaluate(core, 0)).toBe(0);
    expect(evaluate(core, 1)).toBe(0);
    const before = core.key();
    for (const m of core.moves()) {
      core.play(m);
      core.undo();
    }
    expect(core.key()).toBe(before);
    expect([...core.hand, ...core.board]).toEqual([9, 9, 0, 0]);
  });

  it('the search closes a line and blocks theirs', () => {
    // A to place: 0-1-2 needs 1
    const g = new NavaGame(['A', 'B'], cfg(), () => 0);
    for (const p of [0, 2]) g.cells[p] = 0;
    for (const p of [12, 20]) g.cells[p] = 1;
    g.inHand[0] = 5;
    g.inHand[1] = 5;
    expect(searchBest(coreOf(g), 2, 1000).move).toMatchObject({ from: -1, to: 1 });
    // B threatens 12-13-14: A must block 13
    const b = new NavaGame(['A', 'B'], cfg(), () => 0);
    b.cells[0] = 0;
    for (const p of [12, 14]) b.cells[p] = 1;
    b.inHand[0] = 6;
    b.inHand[1] = 6;
    expect(decide(b, 'A', 'hard', Math.random)).toEqual({ type: 'place', to: 13, auto: true });
  });
});
