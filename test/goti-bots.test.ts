import { describe, expect, it } from 'vitest';
import { decide, evaluate, searchBest } from '../src/games/goti/brain.js';
import { GotiGame } from '../src/games/goti/game.js';
import { gotiModule } from '../src/games/goti/module.js';
import type { BotLevel, GotiPiece, GotiStyle } from '../src/types.js';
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

const STYLES: GotiStyle[] = ['classic', 'russian', 'international'];
const cfg = (style: GotiStyle, force = true) => parseConfig({ decks: 1, bluffRule: 'one', game: 'goti', opts: { style, force } });
function board(size: number, pieces: [number, number, GotiPiece][]): (GotiPiece | null)[] {
  const cells: (GotiPiece | null)[] = Array(size * size).fill(null);
  for (const [r, c, p] of pieces) cells[r * size + c] = p;
  return cells;
}

/** one bot game: A plays level a, B level b; the winner's id, or null for a draw */
function play(style: GotiStyle, a: BotLevel, b: BotLevel, seed: number, expertMs?: number, force = true): GotiGame {
  const rand = seeded(seed);
  const g = new GotiGame(['A', 'B'], cfg(style, force), () => seed % 2, ['A', 'B']);
  while (!g.over) {
    const id = g.turnId!;
    const lv = id === 'A' ? a : b;
    const m = decide(g, id, lv, rand, lv === 'expert' ? expertMs : undefined);
    expect(m.auto).toBeUndefined();
    gotiModule.move(g, id, m);
    expect(g.moves).toBeLessThan(1000);
  }
  return g;
}

describe('Goti Kood bots', () => {
  it('Normal and Hard finish 200+ games across every style and both capture rules, legal moves only', () => {
    let games = 0;
    for (let k = 0; k < 210; k++) {
      const g = play(STYLES[k % 3], 'normal', 'normal', k, undefined, k % 4 !== 3);
      expect(g.end).not.toBeNull();
      games++;
    }
    for (let k = 0; k < 12; k++) {
      const g = play(STYLES[k % 3], 'hard', 'normal', 1000 + k);
      expect(g.end).not.toBeNull();
      games++;
    }
    expect(games).toBeGreaterThanOrEqual(200);
  }, 120_000);

  it('Expert beats Normal clearly over 100 games', () => {
    let expert = 0;
    let normal = 0;
    for (let k = 0; k < 100; k++) {
      // Expert plays white and black in turn
      const g = play(STYLES[k % 3], 'expert', 'normal', k, 2);
      if (g.winner === 'A') expert++;
      else if (g.winner === 'B') normal++;
    }
    expect(expert).toBeGreaterThanOrEqual(80);
    expect(normal).toBeLessThanOrEqual(5);
  }, 120_000);

  it('Hard beats Normal, and Expert is at least as good as Hard', () => {
    let hard = 0;
    let normal = 0;
    for (let k = 0; k < 30; k++) {
      const g = play(STYLES[k % 3], 'hard', 'normal', 500 + k);
      if (g.winner === 'A') hard++;
      else if (g.winner === 'B') normal++;
    }
    expect(hard).toBeGreaterThanOrEqual(20);
    expect(hard).toBeGreaterThan(normal * 4);
    let expert = 0;
    let hardWins = 0;
    for (let k = 0; k < 6; k++) {
      const g = play(STYLES[k % 3], 'expert', 'hard', 700 + k, 10);
      if (g.winner === 'A') expert++;
      else if (g.winner === 'B') hardWins++;
    }
    expect(expert).toBeGreaterThanOrEqual(hardWins);
  }, 120_000);

  it('Hard is deterministic and quick; Expert keeps to its time cap', () => {
    for (const style of STYLES) {
      const g = play(style, 'normal', 'normal', 3);
      // replay the first 20 plies of a fresh game and ask Hard at each
      const h = new GotiGame(['A', 'B'], cfg(style), () => 0, ['A', 'B']);
      const rand = seeded(9);
      for (let i = 0; i < 20 && !h.over; i++) {
        const t = performance.now();
        const one = decide(h, h.turnId!, 'hard', rand);
        const ms = performance.now() - t;
        expect(decide(h, h.turnId!, 'hard', () => 0.99)).toEqual(one);
        expect(ms).toBeLessThan(150);
        gotiModule.move(h, h.turnId!, decide(h, h.turnId!, 'normal', rand));
      }
      expect(g.over).toBe(true);
    }
    const e = new GotiGame(['A', 'B'], cfg('international'), () => 0, ['A', 'B']);
    const t = performance.now();
    decide(e, 'A', 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(400);
  });

  it('the timer stand-in for a person marks the move automatic', () => {
    const g = new GotiGame(['A', 'B'], cfg('classic'), () => 0, ['B']);
    const m = gotiModule.botMove(g, 'A', 'hard', Math.random) as { auto?: boolean };
    expect(m.auto).toBe(true);
    const ev = gotiModule.move(g, 'A', m);
    expect(ev[0]).toMatchObject({ ev: { auto: true } });
    expect(g.view().last!.auto).toBe(true);
  });

  it('the search takes a double jump and Normal avoids hanging a piece', () => {
    const g = new GotiGame(['A', 'B'], cfg('classic', false), () => 0, ['A', 'B']);
    g.setPosition(board(8, [[7, 0, 'w'], [6, 1, 'b'], [4, 3, 'b'], [7, 6, 'w'], [0, 1, 'b']]));
    const best = searchBest(g.cells, 1, g.rules, 4, 1000);
    expect(best.move.captured.length).toBe(2);
    for (let i = 0; i < 20; i++) expect(decide(g, 'A', 'normal', Math.random).path.length).toBe(3);
    // white (5,2) next to black (3,4)... moving to (4,3) or (4,1): (4,3) hangs to (3,4)
    const h = new GotiGame(['A', 'B'], cfg('classic'), () => 0, ['A', 'B']);
    h.setPosition(board(8, [[5, 2, 'w'], [3, 4, 'b'], [2, 5, 'b'], [0, 7, 'b']]));
    for (let i = 0; i < 20; i++) expect(decide(h, 'A', 'normal', Math.random).path).toEqual([5 * 8 + 2, 4 * 8 + 1]);
  });

  it('evaluate is symmetric', () => {
    const g = new GotiGame(['A', 'B'], cfg('russian'), () => 0);
    expect(evaluate(g.cells, 1, g.rules)).toBe(0);
    expect(evaluate(g.cells, -1, g.rules)).toBe(0);
  });
});
