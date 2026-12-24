import { describe, expect, it } from 'vitest';
import { decide, nimRules } from '../src/games/nim/brain.js';
import { NimGame } from '../src/games/nim/game.js';
import { nimModule } from '../src/games/nim/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel, NimMoveInput } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
type Player = BotLevel | 'random';
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'nim', opts });
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
const OPTS: Opts[] = [{}, { take: 3 }, { last: 'loses' }, { take: 2, last: 'loses' }, { piles: 6, size: 'big' }, { piles: 2, size: 'small', take: 4 }, { piles: 4, size: 'big', take: 5, last: 'loses' }, { piles: 1 }, { piles: 1, size: 'big', take: 5, last: 'loses' }];

const randomMove = (g: NimGame, r: () => number): NimMoveInput => {
  const ms = nimRules(g.maxTake, g.lastWins).moves(g.piles);
  return ms[Math.floor(r() * ms.length)];
};

/** one game: A plays a, B plays b; first: who moves first (else the seeded pick) */
function play(a: Player, b: Player, seed: number, opts: Opts, first?: (g: NimGame) => string): NimGame {
  const r = mulberry32(seed * 7 + 1);
  const g = new NimGame(['A', 'B'], cfg(opts), ints(seed), ['A', 'B']);
  if (first) g.startWith(first(g));
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    nimModule.move(g, id, lv === 'random' ? randomMove(g, r) : decide(g, id, lv, r));
    expect(g.moves).toBeLessThan(200);
  }
  return g;
}

describe('Nim bots', () => {
  it('every level finishes hundreds of seeded games with legal moves only', () => {
    const levels: Player[] = ['normal', 'hard', 'expert', 'random'];
    for (let k = 0; k < 400; k++) {
      const g = play(levels[k % 4], levels[(k >> 2) % 4], k, OPTS[k % OPTS.length]);
      expect(g.winner).not.toBeNull();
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
    expect(expert).toBeGreaterThanOrEqual(170);
    expect(hard).toBeGreaterThanOrEqual(120);
  }, 60_000);

  it('Expert from a winning start never loses to random play', () => {
    const exact = { left: 1e7 };
    for (let k = 0; k < 280; k++) {
      const opts = OPTS[k % OPTS.length];
      const g = play('expert', 'random', 3000 + k, opts, (x) => (nimRules(x.maxTake, x.lastWins, exact).lost(x.piles) ? 'B' : 'A'));
      expect(g.winner).toBe('A');
    }
  }, 60_000);

  it('Expert in a lost spot keeps the game long: one coin, never the last one in misère', () => {
    const g = new NimGame(['A', 'B'], cfg(), () => 0, ['A', 'B']);
    g.piles.splice(0, g.piles.length, 6, 6);
    for (let s = 0; s < 20; s++) expect(decide(g, 'A', 'expert', mulberry32(s)).count).toBe(1);
    // misère: 1, 1, 1 is lost, so 3, 1, 1 wins by taking 2 from the 3
    const m = new NimGame(['A', 'B'], cfg({ last: 'loses' }), () => 0, ['A', 'B']);
    m.piles.splice(0, m.piles.length, 3, 1, 1);
    expect(decide(m, 'A', 'expert', mulberry32(1))).toEqual({ type: 'take', pile: 0, count: 2 });
  });

  it('bots read only the board: a copy built from the view picks the same move', () => {
    const g = play('normal', 'normal', 5, {});
    const h = new NimGame(['A', 'B'], cfg({ take: 3 }), ints(9), ['A', 'B']);
    nimModule.move(h, h.turnId!, decide(h, h.turnId!, 'normal', mulberry32(1)));
    const v = h.view();
    const copy = new NimGame(['A', 'B'], cfg({ take: 3 }), () => (v.turnId === 'A' ? 0 : 1), ['A', 'B']);
    copy.piles.splice(0, copy.piles.length, ...v.piles);
    for (const lv of ['normal', 'hard', 'expert'] as const) expect(decide(copy, v.turnId!, lv, mulberry32(4))).toEqual(decide(h, v.turnId!, lv, mulberry32(4)));
    expect(g.over).toBe(true);
  });
});
