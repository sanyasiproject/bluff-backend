import { describe, expect, it } from 'vitest';
import { decide, staircaseLost, staircaseRules } from '../src/games/staircase/brain.js';
import { StaircaseGame } from '../src/games/staircase/game.js';
import { staircaseModule } from '../src/games/staircase/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
type Player = BotLevel | 'random';
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'staircase', opts });
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
const OPTS: Opts[] = [{}, { steps: 4 }, { steps: 6, coins: 'more' }, { coins: 'more' }, { steps: 6 }];

/** one game: A plays a, B plays b; first: who moves first (else the seeded pick) */
function play(a: Player, b: Player, seed: number, opts: Opts, first?: (g: StaircaseGame) => string): StaircaseGame {
  const r = mulberry32(seed * 7 + 1);
  const g = new StaircaseGame(['A', 'B'], cfg(opts), ints(seed), ['A', 'B']);
  if (first) g.startWith(first(g));
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    const ms = staircaseRules.moves(g.steps);
    staircaseModule.move(g, id, lv === 'random' ? ms[Math.floor(r() * ms.length)] : decide(g, id, lv, r));
    expect(g.moves).toBeLessThan(1000);
  }
  return g;
}

describe('Staircase Nim bots', () => {
  it('every level finishes hundreds of seeded games with legal moves only', () => {
    const levels: Player[] = ['normal', 'hard', 'expert', 'random'];
    for (let k = 0; k < 400; k++) {
      const g = play(levels[k % 4], levels[(k >> 2) % 4], k, OPTS[k % OPTS.length]);
      expect(g.steps.every((n) => n === 0)).toBe(true);
      expect(g.view().places[g.winner!]).toBe(1);
    }
  }, 60_000);

  it('Expert beats Normal clearly from random starts; Hard beats Normal', () => {
    let expert = 0;
    let hard = 0;
    for (let k = 0; k < 210; k++) {
      if (play('expert', 'normal', 1000 + k, OPTS[k % OPTS.length]).winner === 'A') expert++;
      if (play('normal', 'hard', 2000 + k, OPTS[k % OPTS.length]).winner === 'B') hard++;
    }
    expect(expert).toBeGreaterThanOrEqual(165);
    expect(hard).toBeGreaterThanOrEqual(115);
  }, 60_000);

  it('Expert from a winning start never loses to random play', () => {
    for (let k = 0; k < 300; k++) {
      const g = play('expert', 'random', 3000 + k, OPTS[k % OPTS.length], (x) => (staircaseLost(x.steps) ? 'B' : 'A'));
      expect(g.winner).toBe('A');
    }
  }, 60_000);

  it('Expert leaves the odd steps at XOR 0; from a lost spot it moves one coin from a high step', () => {
    const g = new StaircaseGame(['A', 'B'], cfg({ steps: 4 }), () => 0, ['A', 'B']);
    for (let s = 0; s < 20; s++) {
      g.steps.splice(0, 4, 3, 1, 1, 4);
      const m = decide(g, 'A', 'expert', mulberry32(s));
      expect(staircaseLost(staircaseRules.play([3, 1, 1, 4], m))).toBe(true);
      // lost: 2 on step 1 and 2 on step 3
      g.steps.splice(0, 4, 2, 0, 2, 3);
      expect(decide(g, 'A', 'expert', mulberry32(s)).count).toBe(1);
    }
  });
});
