import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/kanche/brain.js';
import { KancheGame } from '../src/games/kanche/game.js';
import { kancheModule } from '../src/games/kanche/module.js';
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

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'kanche', opts });

/** one bot game; levels by seat; Expert gets a short time cap to keep the test quick */
function game(levels: BotLevel[], seed: number, opts: Record<string, string | number | boolean> = {}, budgetMs = 20): KancheGame {
  const rand = seeded(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new KancheGame(ids, cfg(opts), (n) => Math.floor(rand() * n));
  let turns = 0;
  while (!g.over) {
    const id = g.turnId!;
    kancheModule.move(g, id, decide(g, id, levels[ids.indexOf(id)], rand, budgetMs));
    if (++turns > 500) throw new Error('game never ended');
  }
  return g;
}

describe('Kanche Jhatka bots', () => {
  it.each([2, 3, 4])('%i Normal bots finish 200 games: every marble placed, places 1..n', (n) => {
    for (let s = 0; s < 200; s++) {
      const opts = { tray: [6, 7, 8][s % 3], grow: s % 2 ? 'pair' : 'touch', pillars: s % 5 !== 0 };
      const g = game(new Array<BotLevel>(n).fill('normal'), s * 31 + n, opts);
      const v = g.view();
      expect(Object.values(v.left).every((l) => l === 0)).toBe(true);
      expect(Object.values(v.places).sort()).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      expect(g.winners()).toEqual([g.places[0]]);
      // every marble is locked, loose, or lost
      const marbles = v.cells.filter((c) => c >= 0 && c <= 3).length;
      const lost = Object.values(v.lost).reduce((a, b) => a + b, 0);
      expect(marbles + lost).toBe(n * v.supply);
    }
  }, 120_000);

  it('Hard finishes games with 3 and 4 players and beats Normal over 200 games (2 players)', () => {
    for (let s = 0; s < 20; s++) game(s % 2 ? ['hard', 'normal', 'hard'] : ['hard', 'hard', 'normal', 'normal'], 700 + s);
    let hard = 0;
    for (let s = 0; s < 200; s++) {
      // seats swap every game
      const levels: BotLevel[] = s % 2 ? ['hard', 'normal'] : ['normal', 'hard'];
      const g = game(levels, 1000 + s, { tray: 6 });
      if (levels[g.order.indexOf(g.winners()[0])] === 'hard') hard++;
    }
    expect(hard).toBeGreaterThan(150);
  }, 120_000);

  it('Expert beats Normal clearly over 100 games', () => {
    let expert = 0;
    for (let s = 0; s < 100; s++) {
      const levels: BotLevel[] = s % 2 ? ['expert', 'normal'] : ['normal', 'expert'];
      const g = game(levels, 5000 + s, { tray: 6 });
      if (levels[g.order.indexOf(g.winners()[0])] === 'expert') expert++;
    }
    expect(expert).toBeGreaterThanOrEqual(75);
  }, 180_000);

  it('Expert beats Hard on the Classic tray', () => {
    let expert = 0;
    for (let s = 0; s < 20; s++) {
      const levels: BotLevel[] = s % 2 ? ['expert', 'hard'] : ['hard', 'expert'];
      const g = game(levels, 9000 + s, {}, 150);
      if (levels[g.order.indexOf(g.winners()[0])] === 'expert') expert++;
    }
    expect(expert).toBeGreaterThanOrEqual(14);
  }, 180_000);
});
