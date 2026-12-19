import { describe, expect, it } from 'vitest';
import { grundyRules, grundyValue } from '../src/games/grundy/brain.js';
import { GrundyGame } from '../src/games/grundy/game.js';
import { grundyModule, parseGrundyMove } from '../src/games/grundy/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'grundy', opts });
const name = (id: string | null) => id ?? '?';
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
/** A is seat 0 and moves first */
function fresh(piles: number[]): GrundyGame {
  const g = new GrundyGame(['A', 'B'], cfg(), () => 0);
  g.piles.splice(0, g.piles.length, ...piles);
  return g;
}
const say = (g: GrundyGame, ev: GameEvent[]) => ev.map((e) => grundyModule.describe(g, e, name)).filter((x) => x !== null);
const split = (pile: number, take: number) => ({ type: 'split', pile, take });

describe('Grundy Split setup', () => {
  it('one pile, or 2 or 3 piles of 3+ adding up to the size range', () => {
    const ranges: Record<string, [number, number]> = { small: [8, 12], medium: [12, 18], big: [18, 25] };
    for (const [size, [lo, hi]] of Object.entries(ranges)) {
      const totals = new Set<number>();
      const counts = new Set<number>();
      for (let s = 0; s < 300; s++) {
        const one = new GrundyGame(['A', 'B'], cfg({ size }), ints(s));
        expect(one.piles).toHaveLength(1);
        expect(one.piles[0]).toBeGreaterThanOrEqual(lo);
        expect(one.piles[0]).toBeLessThanOrEqual(hi);
        totals.add(one.piles[0]);
        const few = new GrundyGame(['A', 'B'], cfg({ size, start: 'few' }), ints(s));
        counts.add(few.piles.length);
        expect(few.piles.length === 2 || few.piles.length === 3).toBe(true);
        expect(few.piles.every((n) => n >= 3)).toBe(true);
        const sum = few.piles.reduce((a, b) => a + b, 0);
        expect(sum).toBeGreaterThanOrEqual(lo);
        expect(sum).toBeLessThanOrEqual(hi);
      }
      expect(totals.size).toBe(hi - lo + 1);
      expect([...counts].sort()).toEqual([2, 3]);
    }
    expect(new GrundyGame(['A', 'B'], cfg(), () => 0).view()).toMatchObject({ seats: ['A', 'B'], turnId: 'A', last: null, moves: 0, winner: null, places: {} });
    expect(() => new GrundyGame(['A'], cfg(), () => 0)).toThrow('Grundy Split is for 2 to 4 players');
  });
});

describe('Grundy Split moves', () => {
  it('parses moves and refuses bad payloads', () => {
    expect(parseGrundyMove({ type: 'split', pile: 0, take: 2 })).toEqual({ type: 'split', pile: 0, take: 2 });
    expect(() => parseGrundyMove({ type: 'take', pile: 0, take: 2 })).toThrow('Invalid move');
    const g = fresh([2, 8]);
    expect(() => grundyModule.move(g, 'B', split(1, 3))).toThrow('Not your turn');
    expect(() => grundyModule.move(g, 'Q', split(1, 3))).toThrow("You're not playing this game");
    expect(() => grundyModule.move(g, 'A', split(0, 1))).toThrow('Pick a pile of 3 or more coins');
    expect(() => grundyModule.move(g, 'A', split(2, 1))).toThrow('Pick a pile of 3 or more coins');
    expect(() => grundyModule.move(g, 'A', split(1, 4))).toThrow('Split it into two unequal piles');
    expect(() => grundyModule.move(g, 'A', split(1, 0))).toThrow('Split it into two unequal piles');
    expect(() => grundyModule.move(g, 'A', split(1, 8))).toThrow('Split it into two unequal piles');
    expect(() => grundyModule.move(g, 'A', { type: 'split', pile: 1 })).toThrow('Split it into two unequal piles');
  });

  it('a split puts two piles in its place; the bigger part may come first', () => {
    const g = fresh([2, 8, 5]);
    const ev = grundyModule.move(g, 'A', split(1, 5));
    expect(ev).toEqual([{ kind: 'grundy', ev: { type: 'split', playerId: 'A', pile: 1, a: 5, b: 3, auto: false } }]);
    expect(say(g, ev)).toEqual([['play', 'A split 8 into 5 and 3']]);
    expect(g.view()).toMatchObject({ piles: [2, 5, 3, 5], turnId: 'B', moves: 1, last: { seq: 1, playerId: 'A', pile: 1, a: 5, b: 3, auto: false } });
  });

  it('no split left for the next player: they lose at once', () => {
    const g = fresh([4, 1]);
    // 4 into 3 + 1: B can still split the 3
    grundyModule.move(g, 'A', split(0, 3));
    expect(g.over).toBe(false);
    const ev = grundyModule.move(g, 'B', split(0, 2));
    expect(ev.map((e) => e.kind)).toEqual(['grundy', 'gameOver']);
    expect(say(g, ev)).toEqual([['play', 'B split 3 into 2 and 1'], ['over', 'A has no split left. B wins 🎉']]);
    expect(g.view()).toMatchObject({ piles: [2, 1, 1, 1], winner: 'B', turnId: null, places: { B: 1, A: 2 } });
    expect(() => grundyModule.move(g, 'A', split(0, 1))).toThrow('The game is over');
    const h = fresh([3, 2, 1]);
    expect(say(h, grundyModule.move(h, 'A', split(0, 2))).at(-1)).toEqual(['over', 'B has no split left. A wins 🎉']);
    expect([h.winners(), h.losers()]).toEqual([['A'], ['B']]);
  });

  it('walk-out, kick and close', () => {
    let g = fresh([10]);
    expect(say(g, g.leave('A'))).toEqual([['over', 'Game over. B wins 🎉']]);
    g = fresh([10]);
    expect(say(g, g.removePlayer('A'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    g = fresh([10]);
    expect(say(g, g.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
  });

  it('the timer plays a person’s split marked automatic', () => {
    const g = fresh([12]);
    const m = grundyModule.botMove(g, 'A', 'hard', mulberry32(3));
    expect(m).toMatchObject({ auto: true, type: 'split', pile: 0 });
    expect(grundyModule.move(g, 'A', m)[0]).toMatchObject({ ev: { auto: true } });
  });
});

describe('Grundy Split theory', () => {
  it('Grundy values match the known sequence and a brute force', () => {
    expect(Array.from({ length: 21 }, (_, n) => grundyValue(n))).toEqual([0, 0, 0, 1, 0, 2, 1, 0, 2, 1, 0, 2, 1, 3, 2, 1, 3, 2, 4, 3, 0]);
    const memo = new Map<string, boolean>();
    const lost = (p: number[]): boolean => {
      const key = [...p].sort((a, b) => a - b).join(',');
      if (!memo.has(key)) memo.set(key, grundyRules.moves(p).every((m) => !lost(grundyRules.play(p, m))));
      return memo.get(key)!;
    };
    const rand = mulberry32(8);
    for (let t = 0; t < 200; t++) {
      const p = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => 1 + Math.floor(rand() * 9));
      expect(grundyRules.lost(p)).toBe(lost(p));
    }
  });
});
