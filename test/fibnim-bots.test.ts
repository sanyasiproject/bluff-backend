import { describe, expect, it } from 'vitest';
import { decide, fibnimLost, fibnimRules, zeckendorfMin } from '../src/games/fibnim/brain.js';
import { FibNimGame } from '../src/games/fibnim/game.js';
import { fibnimModule } from '../src/games/fibnim/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
type Player = BotLevel | 'random';
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'fibnim', opts });
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
const OPTS: Opts[] = [{}, { coins: 'small' }, { coins: 'big' }];
const posOf = (g: FibNimGame) => ({ coins: g.coins, max: g.maxTake() });

/** one game: A plays a, B plays b; first: who moves first (else the seeded pick) */
function play(a: Player, b: Player, seed: number, opts: Opts, first?: (g: FibNimGame) => string): FibNimGame {
  const r = mulberry32(seed * 7 + 1);
  const g = new FibNimGame(['A', 'B'], cfg(opts), ints(seed), ['A', 'B']);
  if (first) g.startWith(first(g));
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    const ms = fibnimRules.moves(posOf(g));
    fibnimModule.move(g, id, lv === 'random' ? ms[Math.floor(r() * ms.length)] : decide(g, id, lv, r));
    expect(g.moves).toBeLessThan(100);
  }
  return g;
}

describe('Fibonacci Nim bots', () => {
  it('every level finishes hundreds of seeded games with legal moves only', () => {
    const levels: Player[] = ['normal', 'hard', 'expert', 'random'];
    for (let k = 0; k < 400; k++) {
      const g = play(levels[k % 4], levels[(k >> 2) % 4], k, OPTS[k % OPTS.length]);
      expect(g.coins).toBe(0);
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
      const g = play('expert', 'random', 3000 + k, OPTS[k % OPTS.length], (x) => (fibnimLost(posOf(x)) ? 'B' : 'A'));
      expect(g.winner).toBe('A');
    }
  }, 60_000);

  it('Expert takes the smallest Zeckendorf term; from a lost spot it takes one coin', () => {
    const g = new FibNimGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    for (const [coins, z] of [[20, 2], [33, 1], [40, 1], [54, 2], [27, 1], [42, 8]]) {
      g.coins = coins;
      expect(zeckendorfMin(coins)).toBe(z);
      expect(decide(g, 'A', 'expert', mulberry32(coins))).toEqual({ type: 'take', count: z });
    }
    // 34 is a Fibonacci number: the first player has lost
    g.coins = 34;
    for (let s = 0; s < 10; s++) expect(decide(g, 'A', 'expert', mulberry32(s))).toEqual({ type: 'take', count: 1 });
  });
});
