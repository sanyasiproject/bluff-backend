import { describe, expect, it } from 'vitest';
import { bites, chompWins, decide, pickBite } from '../src/games/chomp/brain.js';
import { bite, ChompGame } from '../src/games/chomp/game.js';
import { chompModule } from '../src/games/chomp/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (board: string) => parseConfig({ decks: 1, bluffRule: 'one', game: 'chomp', opts: { board } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const BOARDS = ['4x5', '5x6', '6x7', '7x8'];

/** plays to the end, running the poison step as the room would */
function playOut(ids: string[], levels: BotLevel[], seed: number, board: string): ChompGame {
  const r = mulberry32(seed);
  const g = new ChompGame(ids, cfg(board), (m) => Math.floor(r() * m), ids);
  let turns = 0;
  while (!g.over) {
    const step = chompModule.auto(g);
    if (step) step.run();
    else {
      const id = g.turnId!;
      chompModule.move(g, id, chompModule.botMove(g, id, levels[ids.indexOf(id)], r));
    }
    if (++turns > 60) throw new Error('too many turns');
  }
  return g;
}

describe('Chomp solver', () => {
  it('known positions: every bigger rectangle is a first-player win; [a, a - 1] and square L shapes are losses', () => {
    for (let rows = 1; rows <= 7; rows++) for (let cols = 1; cols <= 8; cols++) {
      expect(chompWins(new Array(rows).fill(cols))).toBe(rows * cols > 1);
    }
    for (let a = 2; a <= 8; a++) expect(chompWins([a, a - 1])).toBe(false);
    for (let a = 2; a <= 7; a++) expect(chompWins([a, ...new Array(a - 1).fill(1)])).toBe(false);
    expect(chompWins([3, 1])).toBe(true);
    expect(chompWins([1])).toBe(false);
  });

  it('the exact bot always takes a winning bite when there is one', () => {
    const r = mulberry32(5);
    for (let t = 0; t < 200; t++) {
      // a random bar reached by random bites
      let w = new Array(2 + (t % 6)).fill(3 + (t % 6));
      for (let k = 0; k < t % 5; k++) {
        const all = bites(w);
        if (all.length <= 1) break;
        const b = all[Math.floor(r() * all.length)];
        w = bite(w, b.row, b.col).widths;
      }
      if (bites(w).length === 0) continue;
      const b = pickBite(w, 'expert', r);
      if (chompWins(w)) expect(chompWins(bite(w, b.row, b.col).widths)).toBe(false);
    }
  });

  it('the first think on the biggest bar is quick', () => {
    const g = new ChompGame(['A', 'B'], cfg('7x8'), () => 0);
    const t = performance.now();
    decide(g, 'A', 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe('Chomp bots finish games', () => {
  it.each([2, 3, 4])('%i players: 300 games end with one poison eater and everyone else sharing 1st', (n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    for (let seed = 1; seed <= 300; seed++) {
      const g = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed, BOARDS[seed % 4]);
      const v = g.view();
      expect(v.widths.every((w) => w === 0)).toBe(true);
      expect(v.loser).not.toBeNull();
      expect(v.places[v.loser!]).toBe(n);
      expect(g.winners()).toEqual(ids.filter((id) => id !== v.loser));
    }
  });

  it('a stand-in (Hard) bite is always legal, also after a leaver', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = mulberry32(seed);
      const g = new ChompGame(['A', 'B', 'C'], cfg(BOARDS[seed % 4]), (m) => Math.floor(r() * m));
      g.leave(['A', 'B', 'C'][seed % 3]);
      while (!g.over) {
        const step = chompModule.auto(g);
        if (step) step.run();
        else chompModule.move(g, g.turnId!, chompModule.botMove(g, g.turnId!, 'hard', r));
      }
      expect(g.winners()).toHaveLength(1);
    }
  });
});

describe('Chomp bot levels', () => {
  const duel = (a: BotLevel, b: BotLevel, games: number) => {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = seed % 2 ? ['X', 'Y'] : ['Y', 'X'];
      const g = playOut(ids, ids.map((id) => (id === 'X' ? a : b)), seed + 7000, BOARDS[seed % 4]);
      if (g.winners()[0] === 'X') wins++;
    }
    return wins;
  };

  it('Expert beats Normal in at least 85 of 100 games; Expert never loses moving first', () => {
    expect(duel('expert', 'normal', 100)).toBeGreaterThanOrEqual(85);
    for (let seed = 1; seed <= 40; seed++) {
      const g = new ChompGame(['X', 'Y'], cfg(BOARDS[seed % 4]), () => 0);
      const r = mulberry32(seed);
      while (!g.over) {
        const step = chompModule.auto(g);
        if (step) step.run();
        else chompModule.move(g, g.turnId!, chompModule.botMove(g, g.turnId!, g.turnId === 'X' ? 'expert' : LEVELS[seed % 3], r));
      }
      expect(g.winners()).toEqual(['X']);
    }
  });

  it('Hard beats Normal more often than not', () => {
    expect(duel('hard', 'normal', 100)).toBeGreaterThan(60);
  });
});
