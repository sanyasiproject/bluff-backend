import { describe, expect, it } from 'vitest';
import { decide, wythoffCold, wythoffRules } from '../src/games/wythoff/brain.js';
import { WythoffGame } from '../src/games/wythoff/game.js';
import { wythoffModule } from '../src/games/wythoff/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
type Player = BotLevel | 'random';
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'wythoff', opts });
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
const OPTS: Opts[] = [{}, { size: 'small' }, { size: 'big' }];

/** one game: A plays a, B plays b; first: who moves first (else the seeded pick) */
function play(a: Player, b: Player, seed: number, opts: Opts, first?: (g: WythoffGame) => string): WythoffGame {
  const r = mulberry32(seed * 7 + 1);
  const g = new WythoffGame(['A', 'B'], cfg(opts), ints(seed), ['A', 'B']);
  if (first) g.startWith(first(g));
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    const ms = wythoffRules.moves([g.piles[0], g.piles[1]]);
    wythoffModule.move(g, id, lv === 'random' ? ms[Math.floor(r() * ms.length)] : decide(g, id, lv, r));
    expect(g.moves).toBeLessThan(100);
  }
  return g;
}

describe('Wythoff bots', () => {
  it('every level finishes hundreds of seeded games with legal moves only', () => {
    const levels: Player[] = ['normal', 'hard', 'expert', 'random'];
    for (let k = 0; k < 400; k++) {
      const g = play(levels[k % 4], levels[(k >> 2) % 4], k, OPTS[k % OPTS.length]);
      expect(g.piles).toEqual([0, 0]);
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
      const g = play('expert', 'random', 3000 + k, OPTS[k % OPTS.length], (x) => (wythoffCold(x.piles[0], x.piles[1]) ? 'B' : 'A'));
      expect(g.winner).toBe('A');
    }
  }, 60_000);

  it('Expert moves to a cold position when it can; from a cold one it takes a single coin', () => {
    const g = new WythoffGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    for (let s = 0; s < 30; s++) {
      g.piles[0] = 4;
      g.piles[1] = 9;
      const m = decide(g, 'A', 'expert', mulberry32(s));
      const [a, b] = wythoffRules.play([4, 9], m);
      expect(wythoffCold(a, b)).toBe(true);
      g.piles[0] = 6;
      g.piles[1] = 10;
      expect(decide(g, 'A', 'expert', mulberry32(s)).count).toBe(1);
    }
  });
});
