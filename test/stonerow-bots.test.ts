import { describe, expect, it } from 'vitest';
import { decide, solvePiles } from '../src/games/stonerow/brain.js';
import { StoneRowGame } from '../src/games/stonerow/game.js';
import { stonerowModule } from '../src/games/stonerow/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean>) => parseConfig({ decks: 1, bluffRule: 'one', game: 'stonerow', opts });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plain minimax on the margin, no memo: the check for the solver */
function margin(row: number[], m: number): number {
  if (row.length === 0) return 0;
  let best = -Infinity;
  for (let x = 1; x <= Math.min(2 * m, row.length); x++) {
    best = Math.max(best, row.slice(0, x).reduce((a, b) => a + b, 0) - margin(row.slice(x), Math.max(m, x)));
  }
  return best;
}

function playOut(ids: string[], levels: BotLevel[], seed: number, opts: Record<string, string | number | boolean>): StoneRowGame {
  const r = mulberry32(seed);
  const g = new StoneRowGame(ids, cfg(opts), (m) => Math.floor(r() * m), ids);
  let turns = 0;
  while (!g.over) {
    const id = g.turnId!;
    stonerowModule.move(g, id, stonerowModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++turns > 20) throw new Error('too many turns');
  }
  return g;
}

describe('Row of Piles solver', () => {
  it('two players: the max-n gains match plain minimax on the margin', () => {
    const r = mulberry32(3);
    for (let t = 0; t < 40; t++) {
      const row = Array.from({ length: 2 + (t % 9) }, () => 1 + Math.floor(r() * 20));
      for (const m of [1, 2, 3]) {
        const { gains, count } = solvePiles(row, m, 2, 0);
        expect(gains[0] - gains[1]).toBe(margin(row, m));
        expect(count).toBeGreaterThanOrEqual(1);
        expect(count).toBeLessThanOrEqual(Math.min(2 * m, row.length));
      }
    }
  });
});

describe('Row of Piles bots finish games', () => {
  it.each([2, 3, 4])('%i players: 300 games end with every pile taken and sound places', (n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    for (let seed = 1; seed <= 300; seed++) {
      const g = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed, { piles: [8, 10, 12][seed % 3], values: seed % 2 ? 'small' : 'big' });
      const v = g.view();
      expect(v.row).toEqual([]);
      const top = Math.max(...ids.map((id) => v.totals[id]));
      expect(g.winners()).toEqual(ids.filter((id) => v.totals[id] === top));
      for (const id of ids) expect(v.places[id]).toBe(1 + ids.filter((o) => v.totals[o] > v.totals[id]).length);
    }
  });

  it('a bot after a leaver still makes a legal move', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const r = mulberry32(seed);
      const g = new StoneRowGame(['A', 'B', 'C'], cfg({ piles: 12 }), (m) => Math.floor(r() * m));
      stonerowModule.move(g, g.turnId!, decide(g, g.turnId!, 'expert', r));
      g.leave(['A', 'B', 'C'][seed % 3]);
      while (!g.over) stonerowModule.move(g, g.turnId!, decide(g, g.turnId!, LEVELS[seed % 3], r));
      expect(g.winners().length).toBeGreaterThan(0);
    }
  });
});

describe('Row of Piles bot levels', () => {
  /** X against Y over seeded 2-player games; lostAtStart: X's losses where perfect play from X's first turn loses too */
  const duel = (a: BotLevel, b: BotLevel, games: number) => {
    let wins = 0;
    let losses = 0;
    let lostAtStart = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = seed % 2 ? ['X', 'Y'] : ['Y', 'X'];
      const r = mulberry32(seed + 9000);
      const g = new StoneRowGame(ids, cfg({ piles: [8, 10, 12][seed % 3], values: seed % 3 ? 'small' : 'big' }), (m) => Math.floor(r() * m), ids);
      let doomed: boolean | null = null;
      while (!g.over) {
        const id = g.turnId!;
        if (id === 'X' && doomed === null) {
          const [mine, theirs] = solvePiles(g.row, g.m, 2, 0).gains;
          doomed = g.totals.X + mine < g.totals.Y + theirs;
        }
        stonerowModule.move(g, id, stonerowModule.botMove(g, id, id === 'X' ? a : b, r));
      }
      if (g.totals.X > g.totals.Y) wins++;
      if (g.totals.X < g.totals.Y) {
        losses++;
        if (doomed) lostAtStart++;
      }
    }
    return { wins, losses, lostAtStart };
  };

  it('Expert beats Normal clearly and loses only games lost from its first turn', () => {
    const { wins, losses, lostAtStart } = duel('expert', 'normal', 200);
    expect(wins).toBeGreaterThanOrEqual(140);
    expect(wins).toBeGreaterThan(3 * losses);
    expect(lostAtStart).toBe(losses);
  });

  it('Hard beats Normal more often than not; Expert does better than Hard', () => {
    const hard = duel('hard', 'normal', 200);
    expect(hard.wins).toBeGreaterThan(hard.losses * 2);
    const top = duel('expert', 'hard', 200);
    expect(top.wins).toBeGreaterThan(top.losses);
  });

  it('Expert thinks fast: 12 piles, 4 players under 20 ms a move', () => {
    const g = new StoneRowGame(['A', 'B', 'C', 'D'], cfg({ piles: 12, values: 'big' }), (m) => m - 1);
    const t = performance.now();
    decide(g, g.turnId!, 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(20);
  });
});
