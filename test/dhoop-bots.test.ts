import { describe, expect, it } from 'vitest';
import { decide, dhoopHard } from '../src/games/dhoop/brain.js';
import { DhoopGame } from '../src/games/dhoop/game.js';
import { dhoopModule } from '../src/games/dhoop/module.js';
import { mulberry32 } from '../src/rand.js';
import { DHOOP_PHASES, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'dhoop' });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plays one game to the end; every lock goes through the game's own checks (a bad one throws) */
function playOut(ids: string[], levels: BotLevel[], seed: number): { g: DhoopGame; worst: number; acts: number } {
  const r = mulberry32(seed);
  const g = new DhoopGame(ids, cfg(), (m) => Math.floor(r() * m), [], () => 0);
  let worst = 0;
  let acts = 0;
  while (!g.over) {
    const phase = g.phase;
    for (const id of g.waiting()) {
      const t0 = performance.now();
      const m = decide(g.view(id, true), id, levels[ids.indexOf(id)], r);
      worst = Math.max(worst, performance.now() - t0);
      acts += m.actions.length;
      dhoopModule.move(g, id, m);
      if (g.phase !== phase) break;
    }
  }
  return { g, worst, acts };
}

describe('Dhoop Chhaon bots finish games', () => {
  it.each([2, 3, 4, 5])('%i players: 25 games of every level mix end with places for all', (n) => {
    const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
    for (let seed = 1; seed <= 25; seed++) {
      const { g, acts } = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed);
      const v = g.view('A', true);
      expect([v.over, v.moves]).toEqual([true, DHOOP_PHASES]);
      expect(acts).toBeGreaterThan(0);
      expect(Object.keys(v.places).sort()).toEqual(ids);
      const top = Math.max(...Object.values(v.scores));
      expect(v.winnerIds.length).toBeGreaterThanOrEqual(1);
      expect(v.winnerIds.every((id) => v.scores[id] === top)).toBe(true);
      expect(Object.values(v.sun).every((s) => s >= 0)).toBe(true);
    }
  }, 120_000);
});

describe('Dhoop Chhaon bot levels', () => {
  /** wins (a shared first counts half) for `a` against `b` in two-player games, seats swapped every game */
  function duel(a: BotLevel, b: BotLevel, games: number, seed0: number): number {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = seed % 2 ? ['X', 'Y'] : ['Y', 'X'];
      const { g } = playOut(ids, ids.map((id) => (id === 'X' ? a : b)), seed + seed0);
      const won = g.winners();
      if (won.includes('X')) wins += 1 / won.length;
    }
    return wins;
  }

  it('Hard beats Normal and Expert beats Normal nearly always', () => {
    expect(duel('hard', 'normal', 40, 100)).toBeGreaterThanOrEqual(36);
    expect(duel('expert', 'normal', 40, 200)).toBeGreaterThanOrEqual(36);
  }, 60_000);

  it('Expert beats Hard more often than not', () => {
    expect(duel('expert', 'hard', 40, 300)).toBeGreaterThanOrEqual(28);
  }, 60_000);

  it('at a full table the levels finish in order on total points', () => {
    const ids = ['A', 'B', 'C', 'D', 'E'];
    const tot: Record<string, number> = { normal: 0, hard: 0, expert: 0 };
    for (let seed = 1; seed <= 15; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const { g } = playOut(ids, levels, 400 + seed);
      ids.forEach((id, i) => (tot[levels[i]] += g.scores[id]));
    }
    expect(tot.hard).toBeGreaterThan(tot.normal);
    expect(tot.expert).toBeGreaterThan(tot.hard);
  }, 60_000);

  it('Expert thinks well under 500 ms at five players (about 60 ms; slack for a busy machine)', () => {
    const ids = ['A', 'B', 'C', 'D', 'E'];
    let worst = 0;
    for (let seed = 1; seed <= 3; seed++) worst = Math.max(worst, playOut(ids, ids.map(() => 'expert' as BotLevel), seed).worst);
    expect(worst).toBeLessThan(500);
  }, 60_000);

  it('Hard never sells before day 3 and never plants in the last phases', () => {
    const g = new DhoopGame(['A', 'B'], cfg(), () => 0, [], () => 0);
    g.owner = g.owner.map(() => -1);
    g.height = g.height.map(() => 0);
    g.owner[24] = 0;
    g.height[24] = 3;
    const b = { size: g.size, owner: g.owner, height: g.height };
    expect(dhoopHard(b, 0, 20, 2, 20).some((a) => a.kind === 'sell')).toBe(false);
    expect(dhoopHard(b, 0, 20, 6, 20)[0]).toMatchObject({ kind: 'sell', cell: 24 });
    expect(dhoopHard(b, 0, 20, 10, 20).some((a) => a.kind === 'plant')).toBe(false);
  });

  it('a decision depends only on the bot view (rivals\' locks stay hidden)', () => {
    const g = new DhoopGame(['A', 'B'], cfg(), () => 0, [], () => 0);
    const before = decide(g.view('B', true), 'B', 'expert', () => 0.5);
    g.lock('A', [{ kind: 'plant', cell: 3 * 7 + 2 }]);
    expect(decide(g.view('B', true), 'B', 'expert', () => 0.5)).toEqual(before);
  });
});

describe('Dhoop Chhaon 2v2 bots', () => {
  it('every level mix plays a whole 2v2 game through the checks; the higher team wins together', () => {
    const tcfg = parseConfig({ decks: 1, bluffRule: 'one', game: 'dhoop', teams: true });
    for (let seed = 1; seed <= 6; seed++) {
      const ids = ['A', 'B', 'C', 'D'];
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const r = mulberry32(seed);
      const g = new DhoopGame(ids, tcfg, (m) => Math.floor(r() * m), [], () => 0);
      while (!g.over) {
        const phase = g.phase;
        for (const id of g.waiting()) {
          dhoopModule.move(g, id, decide(g.view(id, true), id, levels[ids.indexOf(id)], r));
          if (g.phase !== phase) break;
        }
      }
      const [a, b] = g.view('A', true).teamScores!;
      expect(g.winners()).toEqual(a === b ? ['A', 'C', 'B', 'D'] : a > b ? ['A', 'C'] : ['B', 'D']);
    }
  }, 60_000);
});
