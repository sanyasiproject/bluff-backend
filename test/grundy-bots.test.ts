import { describe, expect, it } from 'vitest';
import { decide, grundyRules } from '../src/games/grundy/brain.js';
import { GrundyGame } from '../src/games/grundy/game.js';
import { grundyModule } from '../src/games/grundy/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
type Player = BotLevel | 'random';
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'grundy', opts });
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
const OPTS: Opts[] = [{}, { size: 'small' }, { size: 'big' }, { start: 'few' }, { start: 'few', size: 'big' }, { start: 'few', size: 'small' }];

/** one game: A plays a, B plays b; first: who moves first (else the seeded pick) */
function play(a: Player, b: Player, seed: number, opts: Opts, first?: (g: GrundyGame) => string): GrundyGame {
  const r = mulberry32(seed * 7 + 1);
  const g = new GrundyGame(['A', 'B'], cfg(opts), ints(seed), ['A', 'B']);
  if (first) g.startWith(first(g));
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    const ms = grundyRules.moves(g.piles);
    grundyModule.move(g, id, lv === 'random' ? ms[Math.floor(r() * ms.length)] : decide(g, id, lv, r));
    expect(g.moves).toBeLessThan(100);
  }
  return g;
}

describe('Grundy Split bots', () => {
  it('every level finishes hundreds of seeded games with legal moves only', () => {
    const levels: Player[] = ['normal', 'hard', 'expert', 'random'];
    for (let k = 0; k < 400; k++) {
      const g = play(levels[k % 4], levels[(k >> 2) % 4], k, OPTS[k % OPTS.length]);
      expect(g.piles.every((n) => n <= 2)).toBe(true);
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
      const g = play('expert', 'random', 3000 + k, OPTS[k % OPTS.length], (x) => (grundyRules.lost(x.piles) ? 'B' : 'A'));
      expect(g.winner).toBe('A');
    }
  }, 60_000);

  it('Expert splits to a Grundy sum of 0; from a lost spot it never ends the game at once', () => {
    const g = new GrundyGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    for (let s = 0; s < 20; s++) {
      g.piles.splice(0, g.piles.length, 13, 4);
      const m = decide(g, 'A', 'expert', mulberry32(s));
      expect(grundyRules.lost(grundyRules.play([13, 4], m))).toBe(true);
      // 20 is lost (Grundy value 0): split off 1 and play on
      g.piles.splice(0, g.piles.length, 20);
      const q = grundyRules.play([20], decide(g, 'A', 'expert', mulberry32(s)));
      expect(grundyRules.done(q)).toBe(false);
    }
  });
});
