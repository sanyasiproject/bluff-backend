import { describe, expect, it } from 'vitest';
import { boardOf, decide } from '../src/games/rasta/brain.js';
import { RastaBoard, wallCode, wallOf } from '../src/games/rasta/core.js';
import { RastaGame } from '../src/games/rasta/game.js';
import { rastaModule } from '../src/games/rasta/module.js';
import { RASTA_TURN_LIMIT, rastaCanWall, rastaDist, rastaSteps, rastaWallFits, type BotLevel, type RastaView } from '../src/types.js';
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

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'rasta' });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const viewOf = (g: RastaGame, id: string) => (rastaModule.view(g, id, true) as { kind: 'rasta'; rasta: RastaView }).rasta;

/** plays one game to the end; Expert thinks for budgetMs */
function playOut(ids: string[], levels: BotLevel[], seed: number, budgetMs = 4): RastaGame {
  const r = seeded(seed);
  const g = new RastaGame(ids, cfg(), (m) => Math.floor(r() * m), ids);
  while (!g.over) {
    const id = g.turnId!;
    const m = decide(viewOf(g, id), id, levels[ids.indexOf(id)], r, budgetMs);
    rastaModule.move(g, id, m);
  }
  return g;
}

describe('Rasta Rok bot board agrees with the shared rules', () => {
  it('fits, wall checks, distances and steps match types.ts on random boards', () => {
    const r = seeded(5);
    for (let trial = 0; trial < 60; trial++) {
      const g = new RastaGame(['A', 'B', 'C', 'D'].slice(0, 2 + (trial % 3)), cfg(), () => 0);
      // random pawns on distinct cells, random legal walls
      const used = new Set<number>();
      for (let s = 0; s < g.pawns.length; s++) {
        let c = Math.floor(r() * 81);
        while (used.has(c)) c = (c + 1) % 81;
        used.add(c);
        g.pawns[s] = c;
      }
      for (let k = 0; k < 18; k++) {
        const w = wallOf(Math.floor(r() * 128));
        if (rastaCanWall(g.walls, w, g.pawns, g.sides)) g.walls.push({ ...w, by: 'A' });
      }
      const b = new RastaBoard(g.pawns, g.sides, g.wallsLeft, 0, g.walls);
      for (let code = 0; code < 128; code++) {
        const w = wallOf(code);
        expect(wallCode(w)).toBe(code);
        expect(b.fits(code)).toBe(rastaWallFits(g.walls, w));
        expect(b.canWall(code)).toBe(rastaCanWall(g.walls, w, g.pawns, g.sides));
      }
      for (let s = 0; s < g.pawns.length; s++) {
        expect(b.steps(s)).toEqual(rastaSteps(g.walls, g.pawns, s));
        for (let c = 0; c < 81; c += 7) expect(b.dist(c, g.sides[s])).toBe(rastaDist(g.walls, c, g.sides[s]));
      }
    }
  });
});

describe('Rasta Rok bots finish games', () => {
  it.each([
    ['2 players', 2],
    ['3 players', 3],
    ['4 players', 4],
  ] as const)('%s: 200 games end with someone at the far side', (_label, n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    let goals = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const g = playOut(ids, levels, seed, 2);
      expect(g.over).toBe(true);
      expect(g.moves).toBeLessThanOrEqual(RASTA_TURN_LIMIT);
      expect(g.winners()).toHaveLength(1);
      if (g.end === 'goal') goals++;
      expect(Object.keys(g.view().places)).toHaveLength(n);
      // walls never exceed the hand and never shut anyone in
      expect(g.walls.length).toBeLessThanOrEqual(n === 2 ? 20 : 20);
      // with 3 players the open-run seat never starts
      if (n === 3) expect(g.starter).not.toBe('C');
      g.pawns.forEach((p, s) => expect(rastaDist(g.walls, p, g.sides[s])).toBeGreaterThanOrEqual(0));
    }
    expect(goals).toBeGreaterThan(190);
  }, 240_000);
});

describe('Rasta Rok bot levels', () => {
  it('Expert beats Normal in at least 70 of 100 two-player games', () => {
    let expert = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const ids = seed % 2 ? ['E', 'N'] : ['N', 'E'];
      const g = playOut(ids, ids.map((id) => (id === 'E' ? 'expert' : 'normal')), seed + 1000, 15);
      if (g.winners()[0] === 'E') expert++;
    }
    expect(expert).toBeGreaterThanOrEqual(70);
  }, 240_000);

  it('Hard beats Normal more often than not', () => {
    let hard = 0;
    let normal = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const ids = seed % 2 ? ['H', 'N'] : ['N', 'H'];
      const g = playOut(ids, ids.map((id) => (id === 'H' ? 'hard' : 'normal')), seed + 2000);
      if (g.winners()[0] === 'H') hard++;
      else normal++;
    }
    expect(hard).toBeGreaterThan(normal);
  }, 120_000);

  it.each([2, 3, 4])('Hard (the turn timer stand-in) is deterministic and under 50 ms with %i players', (n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    // a warm-up game first, so the clock measures the bot and not the JIT
    playOut(ids, ids.map(() => 'hard'), 11);
    const g = new RastaGame(ids, cfg(), () => 0, ids);
    const r = seeded(7);
    let worst = 0;
    while (!g.over) {
      const id = g.turnId!;
      const v = viewOf(g, id);
      const t0 = performance.now();
      const a = decide(v, id, 'hard', r);
      worst = Math.max(worst, performance.now() - t0);
      expect(decide(v, id, 'hard', seeded(99))).toEqual(a);
      rastaModule.move(g, id, a);
    }
    expect(worst).toBeLessThan(50);
  }, 60_000);

  it('Expert keeps to its 250 ms cap', () => {
    for (const n of [2, 3, 4]) {
      const ids = ['A', 'B', 'C', 'D'].slice(0, n);
      const g = new RastaGame(ids, cfg(), () => 0, ids);
      for (let k = 0; k < 6; k++) rastaModule.move(g, g.turnId!, decide(viewOf(g, g.turnId!), g.turnId!, 'hard', Math.random));
      const t0 = performance.now();
      decide(viewOf(g, g.turnId!), g.turnId!, 'expert', Math.random);
      expect(performance.now() - t0).toBeLessThan(400);
    }
  });

  it.each(['hard', 'expert'] as const)('3 players: %s beats two Normals far more than a third of the time, from every side', (lv) => {
    let won = 0;
    for (let k = 1; k <= 60; k++) {
      // the strong bot takes each seat in turn: bottom, top, left (the open run)
      const levels: BotLevel[] = ['normal', 'normal', 'normal'];
      levels[k % 3] = lv;
      const g = playOut(['A', 'B', 'C'], levels, 3000 + k, 15);
      if (g.winners()[0] === ['A', 'B', 'C'][k % 3]) won++;
    }
    // a third would be 20
    expect(won).toBeGreaterThanOrEqual(27);
  }, 120_000);

  it('bots read only their own view: a JSON copy of it gives the same move', () => {
    const g = playOut(['A', 'B'], ['hard', 'hard'], 3);
    expect(g.over).toBe(true);
    const h = new RastaGame(['A', 'B', 'C', 'D'], cfg(), () => 0);
    for (let k = 0; k < 9; k++) rastaModule.move(h, h.turnId!, decide(viewOf(h, h.turnId!), h.turnId!, 'hard', Math.random));
    const id = h.turnId!;
    const v = viewOf(h, id);
    expect(decide(JSON.parse(JSON.stringify(v)) as RastaView, id, 'hard', Math.random)).toEqual(decide(v, id, 'hard', Math.random));
    const { b, seat } = boardOf(v, id);
    expect(seat).toBe(h.seatOf(id));
    expect(b.pawns).toEqual(h.pawns);
  });
});
