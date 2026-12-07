import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/sikka/brain.js';
import { SikkaGame } from '../src/games/sikka/game.js';
import { sikkaModule } from '../src/games/sikka/module.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cfg = (opts: Record<string, string | number | boolean>, teams: boolean) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'sikka', opts }), teams });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plays one game to the end; Expert thinks for budgetMs */
function playOut(ids: string[], levels: BotLevel[], seed: number, opts: Record<string, string | number | boolean> = {}, teams = false, budgetMs = 4): SikkaGame {
  const r = seeded(seed);
  const g = new SikkaGame(ids, cfg(opts, teams), (m) => Math.floor(r() * m));
  let moves = 0;
  while (!g.over) {
    const id = g.turnId!;
    const m = decide(g, id, levels[ids.indexOf(id)], r, budgetMs);
    sikkaModule.move(g, id, m);
    moves++;
    if (moves > g.cells.length) throw new Error('too many moves');
  }
  return g;
}

describe('Sikka Line bots finish games', () => {
  it.each([
    ['2 players', 2, false],
    ['3 players', 3, false],
    ['4 players', 4, false],
    ['Jodi', 4, true],
  ] as const)('%s: 200 games end with a line or a full board', (_label, n, teams) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    let lines = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const opts = { line: seed % 4 === 0 ? 5 : 4, board: seed % 7 === 0 ? 'big' : 'auto' };
      const g = playOut(ids, levels, seed, opts, teams);
      expect(g.over).toBe(true);
      if (g.win) {
        lines++;
        expect(g.win.length).toBeGreaterThanOrEqual(g.line);
        expect(g.winners().length).toBe(teams ? 2 : 1);
      } else expect(g.full).toBe(true);
      expect(Object.keys(g.view().places)).toHaveLength(n);
    }
    // with 3–4 rivals blocking each other many boards fill up
    expect(lines).toBeGreaterThan(n === 2 || teams ? 150 : 60);
  }, 240_000);
});

describe('Sikka Line bot levels', () => {
  it('Expert beats Normal clearly over 100 games', () => {
    let expert = 0;
    let normal = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const ids = seed % 2 ? ['E', 'N'] : ['N', 'E'];
      const g = playOut(ids, ids.map((id) => (id === 'E' ? 'expert' : 'normal')), seed + 1000, {}, false, 15);
      if (g.winners()[0] === 'E') expert++;
      if (g.winners()[0] === 'N') normal++;
    }
    expect(expert).toBeGreaterThanOrEqual(80);
    expect(expert).toBeGreaterThan(normal * 4);
  }, 120_000);

  it('Hard beats Normal more often than not', () => {
    let hard = 0;
    let normal = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const ids = seed % 2 ? ['H', 'N'] : ['N', 'H'];
      const g = playOut(ids, ids.map((id) => (id === 'H' ? 'hard' : 'normal')), seed + 2000);
      if (g.winners()[0] === 'H') hard++;
      if (g.winners()[0] === 'N') normal++;
    }
    expect(hard).toBeGreaterThan(normal * 2);
  }, 60_000);

  it('Hard (the turn timer stand-in) is deterministic and fast on the biggest board', () => {
    const ids = ['A', 'B', 'C', 'D'];
    const g = new SikkaGame(ids, cfg({ line: 5, board: 'big' }, false), () => 0);
    expect([g.cols, g.rows]).toEqual([12, 10]);
    const r = seeded(7);
    let worst = 0;
    while (!g.over) {
      const id = g.turnId!;
      const t0 = performance.now();
      const a = decide(g, id, 'hard', r);
      worst = Math.max(worst, performance.now() - t0);
      expect(decide(g, id, 'hard', seeded(99))).toEqual(a);
      sikkaModule.move(g, id, a);
    }
    expect(worst).toBeLessThan(50);
  }, 60_000);

  it('Expert keeps to its time cap', () => {
    const g = new SikkaGame(['A', 'B', 'C'], cfg({ line: 5, board: 'big' }, false), () => 0);
    for (const col of [5, 6, 4]) g.drop(g.turnId!, col);
    const t0 = performance.now();
    decide(g, g.turnId!, 'expert', Math.random);
    expect(performance.now() - t0).toBeLessThan(400);
  });
});
