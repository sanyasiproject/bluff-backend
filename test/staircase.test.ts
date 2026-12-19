import { describe, expect, it } from 'vitest';
import { staircaseLost, staircaseRules } from '../src/games/staircase/brain.js';
import { StaircaseGame } from '../src/games/staircase/game.js';
import { parseStaircaseMove, staircaseModule } from '../src/games/staircase/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'staircase', opts });
const name = (id: string | null) => id ?? '?';
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
/** A is seat 0 and moves first */
function fresh(steps: number[]): StaircaseGame {
  const g = new StaircaseGame(['A', 'B'], cfg(), () => 0);
  g.steps.splice(0, g.steps.length, ...steps);
  return g;
}
const say = (g: StaircaseGame, ev: GameEvent[]) => ev.map((e) => staircaseModule.describe(g, e, name)).filter((x) => x !== null);
const mv = (step: number, count: number) => ({ type: 'move', step, count });

describe('Staircase Nim setup', () => {
  it('steps and coins follow the options', () => {
    for (const [coins, [lo, hi]] of Object.entries({ few: [1, 4], more: [2, 7] })) {
      const seen = new Set<number>();
      for (let s = 0; s < 200; s++) {
        const steps = 4 + (s % 3);
        const g = new StaircaseGame(['A', 'B'], cfg({ coins, steps }), ints(s));
        expect(g.steps).toHaveLength(steps);
        for (const n of g.steps) {
          expect(n).toBeGreaterThanOrEqual(lo);
          expect(n).toBeLessThanOrEqual(hi);
          seen.add(n);
        }
      }
      expect(seen.size).toBe(hi - lo + 1);
    }
    const v = new StaircaseGame(['A', 'B'], cfg(), () => 1).view();
    expect(v).toMatchObject({ seats: ['A', 'B'], turnId: 'B', ground: 0, last: null, moves: 0, winner: null, places: {} });
    expect(v.steps).toHaveLength(5);
    expect(() => new StaircaseGame(['A', 'B', 'C', 'D', 'E'], cfg(), () => 0)).toThrow('Staircase Nim is for 2 to 4 players');
  });
});

describe('Staircase Nim moves', () => {
  it('parses moves and refuses bad payloads', () => {
    expect(parseStaircaseMove({ type: 'move', step: 2, count: 1 })).toEqual({ type: 'move', step: 2, count: 1 });
    expect(() => parseStaircaseMove({ type: 'take', step: 2, count: 1 })).toThrow('Invalid move');
    const g = fresh([0, 3, 1, 0]);
    expect(() => staircaseModule.move(g, 'B', mv(2, 1))).toThrow('Not your turn');
    expect(() => staircaseModule.move(g, 'W', mv(2, 1))).toThrow("You're not playing this game");
    expect(() => staircaseModule.move(g, 'A', mv(1, 1))).toThrow('Pick a step with coins');
    expect(() => staircaseModule.move(g, 'A', mv(0, 1))).toThrow('Pick a step with coins');
    expect(() => staircaseModule.move(g, 'A', mv(5, 1))).toThrow('Pick a step with coins');
    expect(() => staircaseModule.move(g, 'A', mv(2, 4))).toThrow('Move 1 to 3 coins');
    expect(() => staircaseModule.move(g, 'A', mv(2, 0))).toThrow('Move 1 to 3 coins');
    expect(() => staircaseModule.move(g, 'A', mv(3, 2))).toThrow('Move 1 coin');
    expect(() => staircaseModule.move(g, 'A', { type: 'move', step: 2 })).toThrow('Move 1 to 3 coins');
  });

  it('coins go down one step; from step 1 they leave; the last move wins', () => {
    const g = fresh([1, 2, 0, 0]);
    let ev = staircaseModule.move(g, 'A', mv(2, 2));
    expect(ev).toEqual([{ kind: 'staircase', ev: { type: 'move', playerId: 'A', step: 2, count: 2, auto: false } }]);
    expect(say(g, ev)).toEqual([['play', 'A moved 2 coins from step 2 to 1']]);
    expect(g.view()).toMatchObject({ steps: [3, 0, 0, 0], ground: 0, turnId: 'B', moves: 1, last: { seq: 1, playerId: 'A', step: 2, count: 2, auto: false } });
    ev = staircaseModule.move(g, 'B', mv(1, 1));
    expect(say(g, ev)).toEqual([['play', 'B moved 1 coin off the stairs']]);
    expect(g.view()).toMatchObject({ steps: [2, 0, 0, 0], ground: 1 });
    ev = staircaseModule.move(g, 'A', mv(1, 2));
    expect(say(g, ev)).toEqual([['play', 'A moved 2 coins off the stairs'], ['over', 'Every coin is down. A made the last move and wins 🎉']]);
    expect(g.view()).toMatchObject({ steps: [0, 0, 0, 0], ground: 3, winner: 'A', turnId: null, places: { A: 1, B: 2 } });
    expect([g.winners(), g.losers()]).toEqual([['A'], ['B']]);
    expect(() => staircaseModule.move(g, 'B', mv(1, 1))).toThrow('The game is over');
  });

  it('walk-out, kick and close', () => {
    let g = fresh([1, 2, 3, 4]);
    expect(say(g, g.leave('B'))).toEqual([['over', 'Game over. A wins 🎉']]);
    expect([g.winners(), g.losers()]).toEqual([['A'], ['B']]);
    g = fresh([1, 2, 3, 4]);
    expect(say(g, g.removePlayer('B'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    g = fresh([1, 2, 3, 4]);
    expect(say(g, g.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
  });

  it('the timer plays a person’s move marked automatic', () => {
    const g = fresh([1, 2, 3, 4]);
    const m = staircaseModule.botMove(g, 'A', 'hard', mulberry32(5));
    expect(m).toMatchObject({ auto: true, type: 'move' });
    expect(staircaseModule.move(g, 'A', m)[0]).toMatchObject({ ev: { auto: true } });
  });
});

describe('Staircase Nim theory', () => {
  it('XOR of the odd steps matches a brute force', () => {
    const memo = new Map<string, boolean>();
    const lost = (p: number[]): boolean => {
      const key = p.join(',');
      if (!memo.has(key)) memo.set(key, staircaseRules.moves(p).every((m) => !lost(staircaseRules.play(p, m))));
      return memo.get(key)!;
    };
    const rand = mulberry32(6);
    for (let t = 0; t < 120; t++) {
      const p = Array.from({ length: 4 }, () => Math.floor(rand() * 4));
      expect(staircaseLost(p)).toBe(lost(p));
    }
    expect(staircaseLost([3, 9, 3, 9])).toBe(true);
    expect(staircaseLost([3, 0, 2, 0])).toBe(false);
  });
});
