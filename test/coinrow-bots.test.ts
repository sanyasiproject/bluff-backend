import { describe, expect, it } from 'vitest';
import { coinTakes, decide, solveRow } from '../src/games/coinrow/brain.js';
import { CoinRowGame } from '../src/games/coinrow/game.js';
import { coinrowModule } from '../src/games/coinrow/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean>) => parseConfig({ decks: 1, bluffRule: 'one', game: 'coinrow', opts });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plain minimax on the margin, no memo: the check for the solver */
function margin(row: number[], takeMax: number): number {
  if (row.length === 0) return 0;
  let best = -Infinity;
  for (const m of coinTakes(row.length, takeMax)) {
    const got = m.end === 'left' ? row.slice(0, m.count) : row.slice(row.length - m.count);
    const rest = m.end === 'left' ? row.slice(m.count) : row.slice(0, row.length - m.count);
    best = Math.max(best, got.reduce((a, b) => a + b, 0) - margin(rest, takeMax));
  }
  return best;
}

function playOut(ids: string[], levels: BotLevel[], seed: number, opts: Record<string, string | number | boolean>): CoinRowGame {
  const r = mulberry32(seed);
  const g = new CoinRowGame(ids, cfg(opts), (m) => Math.floor(r() * m), ids);
  let turns = 0;
  while (!g.over) {
    const id = g.turnId!;
    coinrowModule.move(g, id, coinrowModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++turns > 40) throw new Error('too many turns');
  }
  return g;
}

describe('Coins in a Row solver', () => {
  it('two players: the max-n gains match plain minimax on the margin', () => {
    const r = mulberry32(7);
    for (let t = 0; t < 60; t++) {
      const row = Array.from({ length: 3 + (t % 8) }, () => 1 + Math.floor(r() * 20));
      for (const takeMax of [1, 2]) {
        const { gains } = solveRow(row, takeMax, 2, 0);
        expect(gains[0] - gains[1]).toBe(margin(row, takeMax));
        expect(gains[0] + gains[1]).toBe(row.reduce((a, b) => a + b, 0));
      }
    }
  });

  it('an even row with one coin a take: the first player never loses', () => {
    const r = mulberry32(11);
    for (let t = 0; t < 50; t++) {
      const row = Array.from({ length: 14 }, () => 1 + Math.floor(r() * 9));
      const { gains } = solveRow(row, 1, 2, 0);
      expect(gains[0]).toBeGreaterThanOrEqual(gains[1]);
    }
  });
});

describe('Coins in a Row bots finish games', () => {
  it.each([2, 3, 4])('%i players: 300 games end with every coin taken and sound places', (n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    for (let seed = 1; seed <= 300; seed++) {
      const opts = { length: [10, 14, 18][seed % 3], take: 1 + (seed % 2), values: seed % 4 < 2 ? 'small' : 'big' };
      const g = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed, opts);
      const v = g.view();
      expect(v.row).toEqual([]);
      expect(Object.keys(v.places).sort()).toEqual([...ids].sort());
      const top = Math.max(...ids.map((id) => v.totals[id]));
      expect(g.winners()).toEqual(ids.filter((id) => v.totals[id] === top));
      for (const id of ids) expect(v.places[id]).toBe(1 + ids.filter((o) => v.totals[o] > v.totals[id]).length);
    }
  });

  it('a bot after a leaver still makes a legal move', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const r = mulberry32(seed);
      const g = new CoinRowGame(['A', 'B', 'C', 'D'], cfg({ take: 2 }), (m) => Math.floor(r() * m));
      g.leave(['A', 'B', 'C', 'D'][seed % 4]);
      while (!g.over) coinrowModule.move(g, g.turnId!, decide(g, g.turnId!, LEVELS[seed % 3], r));
      expect(g.winners().length).toBeGreaterThan(0);
    }
  });
});

describe('Coins in a Row bot levels', () => {
  /** X against Y over seeded 2-player games; lostAtStart: X's losses where perfect play from X's first turn loses too */
  const duel = (a: BotLevel, b: BotLevel, games: number, take: number) => {
    let wins = 0;
    let losses = 0;
    let lostAtStart = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = seed % 2 ? ['X', 'Y'] : ['Y', 'X'];
      const r = mulberry32(seed + 5000);
      const g = new CoinRowGame(ids, cfg({ length: [10, 14, 18][seed % 3], take, values: seed % 3 ? 'small' : 'big' }), (m) => Math.floor(r() * m), ids);
      let doomed: boolean | null = null;
      while (!g.over) {
        const id = g.turnId!;
        if (id === 'X' && doomed === null) {
          const [mine, theirs] = solveRow(g.row, take, 2, 0).gains;
          doomed = g.totals.X + mine < g.totals.Y + theirs;
        }
        coinrowModule.move(g, id, coinrowModule.botMove(g, id, id === 'X' ? a : b, r));
      }
      if (g.totals.X > g.totals.Y) wins++;
      if (g.totals.X < g.totals.Y) {
        losses++;
        if (doomed) lostAtStart++;
      }
    }
    return { wins, losses, lostAtStart };
  };

  it.each([1, 2])('take %i: Expert beats Normal clearly and loses only games lost from its first turn', (take) => {
    const { wins, losses, lostAtStart } = duel('expert', 'normal', 200, take);
    expect(wins).toBeGreaterThanOrEqual(140);
    expect(wins).toBeGreaterThan(3 * losses);
    expect(lostAtStart).toBe(losses);
  });

  it('Hard beats Normal more often than not; Expert does at least as well as Hard', () => {
    const hard = duel('hard', 'normal', 200, 1);
    expect(hard.wins).toBeGreaterThan(hard.losses * 2);
    const top = duel('expert', 'hard', 200, 2);
    expect(top.wins).toBeGreaterThan(top.losses);
  });

  it('Expert thinks fast: 18 coins, take 2, 4 players under 20 ms a move', () => {
    const g = new CoinRowGame(['A', 'B', 'C', 'D'], cfg({ length: 18, take: 2, values: 'big' }), (m) => m - 1);
    const t = performance.now();
    decide(g, g.turnId!, 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(20);
  });
});
