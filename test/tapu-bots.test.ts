import { describe, expect, it } from 'vitest';
import { decide, decideView, TAPU_BOT } from '../src/games/tapu/brain.js';
import { TapuGame } from '../src/games/tapu/game.js';
import { tapuModule } from '../src/games/tapu/module.js';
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

const cfg = (size: number) => parseConfig({ decks: 1, bluffRule: 'one', game: 'tapu', opts: { size } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plays one game to the end; Expert (and Hard) think for at most budgetMs */
function playOut(ids: string[], levels: BotLevel[], seed: number, size = 7, budgetMs: number | undefined = 3): TapuGame {
  const r = seeded(seed);
  const g = new TapuGame(ids, cfg(size), (m) => Math.floor(r() * m));
  let turns = 0;
  while (!g.over) {
    const id = g.turnId!;
    const lv = levels[ids.indexOf(id)];
    tapuModule.move(g, id, decide(g, id, lv, r, lv === 'normal' ? undefined : budgetMs));
    turns++;
    if (turns > size * size) throw new Error('too many turns');
  }
  return g;
}

describe('Tapu bots finish games', () => {
  it.each([2, 3, 4])('%i players: 200 games end with one player left', (n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    for (let seed = 1; seed <= 200; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const g = playOut(ids, levels, seed, seed % 3 === 0 ? 8 : 7);
      const v = g.view();
      expect(g.winners()).toHaveLength(1);
      expect(v.out).toHaveLength(n - 1);
      expect(v.out).not.toContain(v.winner);
      expect(Object.values(v.places).sort()).toEqual(ids.map((_, i) => i + 1));
      expect(v.pieces.filter((p) => p >= 0)).toHaveLength(1);
    }
  }, 240_000);
});

describe('Tapu bot levels', () => {
  it('Expert beats Normal in at least 75 of 100 two-player games', () => {
    let expert = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const ids = seed % 2 ? ['E', 'N'] : ['N', 'E'];
      const g = playOut(ids, ids.map((id) => (id === 'E' ? 'expert' : 'normal')), seed + 1000, seed % 4 === 0 ? 8 : 7, 10);
      if (g.winners()[0] === 'E') expert++;
    }
    expect(expert).toBeGreaterThanOrEqual(75);
  }, 120_000);

  it('Hard beats Normal more often than not', () => {
    let hard = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const ids = seed % 2 ? ['H', 'N'] : ['N', 'H'];
      const g = playOut(ids, ids.map((id) => (id === 'H' ? 'hard' : 'normal')), seed + 2000, 7, undefined);
      if (g.winners()[0] === 'H') hard++;
    }
    expect(hard).toBeGreaterThan(36);
  }, 60_000);

  it('Hard (the turn timer stand-in) is deterministic and under 50 ms, 2 to 4 players on 8 × 8', () => {
    // warm the search up once
    decide(new TapuGame(['A', 'B'], cfg(8), () => 0), 'A', 'hard', Math.random);
    let worst = 0;
    for (const ids of [['A', 'B'], ['A', 'B', 'C'], ['A', 'B', 'C', 'D']]) {
      const g = new TapuGame(ids, cfg(8), () => 0);
      while (!g.over) {
        const id = g.turnId!;
        const t0 = performance.now();
        const a = decide(g, id, 'hard', seeded(1));
        worst = Math.max(worst, performance.now() - t0);
        expect(decide(g, id, 'hard', seeded(99))).toEqual(a);
        tapuModule.move(g, id, a);
      }
    }
    expect(worst).toBeLessThan(50);
    expect(TAPU_BOT.hard.noise).toBe(0);
  }, 60_000);

  it('Expert keeps to its time cap (200 ms with 2, 250 ms with 3–4)', () => {
    const two = new TapuGame(['A', 'B'], cfg(8), () => 0);
    let t0 = performance.now();
    decide(two, 'A', 'expert', Math.random);
    expect(performance.now() - t0).toBeLessThan(300);
    const four = new TapuGame(['A', 'B', 'C', 'D'], cfg(8), () => 0);
    t0 = performance.now();
    decide(four, 'A', 'expert', Math.random);
    expect(performance.now() - t0).toBeLessThan(350);
  });
});

describe('Tapu bots see only their own view', () => {
  it('the same turn from the view alone; the game is not touched', () => {
    const g = new TapuGame(['A', 'B', 'C'], cfg(7), () => 0);
    tapuModule.move(g, 'A', decide(g, 'A', 'hard', seeded(3)));
    const before = JSON.stringify(g.view());
    const v = tapuModule.view(g, 'B', true);
    if (v.kind !== 'tapu') throw new Error('not tapu');
    expect(decideView(v.tapu, 'B', 'hard', seeded(4))).toEqual(decide(g, 'B', 'hard', seeded(4)));
    expect(JSON.stringify(g.view())).toBe(before);
  });

  it('a person timed out after stepping gets only a sink, on a tile that may be sunk', () => {
    const g = new TapuGame(['A', 'B'], cfg(7), () => 0);
    g.move('A', 10);
    for (const lv of LEVELS) {
      const m = decide(g, 'A', lv, seeded(5)) as { type: string; at: number };
      expect(m.type).toBe('sink');
      expect(g.tiles[m.at] && !g.pieces.includes(m.at)).toBe(true);
    }
  });
});
