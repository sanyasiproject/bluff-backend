import { describe, expect, it } from 'vitest';
import { AAINA_BOT, aainaPos, decide, expertMove, hardMove } from '../src/games/aaina/brain.js';
import { aainaMoves, litValue, muralTable } from '../src/games/aaina/core.js';
import { AainaGame } from '../src/games/aaina/game.js';
import { aainaModule } from '../src/games/aaina/module.js';
import { mulberry32 } from '../src/rand.js';
import { aainaPush, sameAainaSlot, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'aaina', opts });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const MIRRORS = ['few', 'normal', 'many'];

/** plays one game to the end; every push is checked legal before it is played */
function playOut(ids: string[], levels: BotLevel[], seed: number, opts: Record<string, string | number> = {}): { g: AainaGame; worst: number } {
  const r = mulberry32(seed);
  const g = new AainaGame(ids, cfg(opts), (m) => Math.floor(r() * m));
  let worst = 0;
  while (!g.over) {
    const id = g.turnId!;
    const t0 = performance.now();
    const m = decide(g, id, levels[ids.indexOf(id)], r);
    worst = Math.max(worst, performance.now() - t0);
    expect(aainaMoves(g.spare, g.blocked)).toContainEqual({ side: m.side, index: m.index, tile: m.tile });
    aainaModule.move(g, id, m);
    if (g.moves > 4 * 10) throw new Error('too many pushes');
  }
  return { g, worst };
}

describe('Aaina bots finish games', () => {
  it.each([2, 3, 4])('%i players: 150 games of every level mix, rounds and mirrors end with places for all', (n) => {
    const ids = ['A', 'B', 'C', 'D'].slice(0, n);
    for (let seed = 1; seed <= 150; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const rounds = [6, 8, 10][seed % 3];
      const { g } = playOut(ids, levels, seed, { rounds, mirrors: MIRRORS[(seed >> 1) % 3] });
      const v = g.view();
      expect([v.over, v.moves, v.round, v.turnId]).toEqual([true, rounds * n, rounds, null]);
      expect(Object.keys(v.places).sort()).toEqual(ids);
      expect(g.winners().length).toBeGreaterThanOrEqual(1);
      expect(Math.min(...Object.values(v.places))).toBe(1);
      const top = Math.max(...Object.values(v.scores));
      expect(g.winners().every((id) => v.scores[id] === top)).toBe(true);
    }
  }, 120_000);
});

describe('Aaina bot levels', () => {
  /** wins (a shared first counts half) for `a` against `b` in two-player games, seats swapped every game */
  function duel(a: BotLevel, b: BotLevel, games: number, seed0: number): number {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = seed % 2 ? ['X', 'Y'] : ['Y', 'X'];
      const { g } = playOut(ids, ids.map((id) => (id === 'X' ? a : b)), seed + seed0, { mirrors: MIRRORS[seed % 3] });
      const won = g.winners();
      if (won.includes('X')) wins += 1 / won.length;
    }
    return wins;
  }

  it('Expert beats Normal in at least 80 of 100 games', () => {
    expect(duel('expert', 'normal', 100, 1000)).toBeGreaterThanOrEqual(80);
  }, 60_000);

  it('Hard beats Normal, and Expert beats Hard, more often than not', () => {
    expect(duel('hard', 'normal', 100, 2000)).toBeGreaterThanOrEqual(65);
    expect(duel('expert', 'hard', 100, 3000)).toBeGreaterThanOrEqual(60);
  }, 60_000);

  it('Expert thinks well under 100 ms, 2 to 4 players, many mirrors', () => {
    let worst = 0;
    for (const n of [2, 3, 4]) {
      for (let seed = 1; seed <= 3; seed++) {
        const ids = ['A', 'B', 'C', 'D'].slice(0, n);
        worst = Math.max(worst, playOut(ids, ids.map(() => 'expert' as BotLevel), seed, { mirrors: 'many' }).worst);
      }
    }
    expect(worst).toBeLessThan(AAINA_BOT.expert.ms);
  }, 60_000);

  it('Hard takes the push with the best gain over the best rival; Normal still lights its beam most of the time', () => {
    let normalLit = 0;
    let chances = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = mulberry32(seed);
      const g = new AainaGame(['A', 'B', 'C'], cfg(), (m) => Math.floor(r() * m));
      const p = aainaPos(g, 'A');
      const lead = (m: { side: 'T' | 'R' | 'B' | 'L'; index: number; tile: 0 | 1 | 2 }) => {
        const t = aainaPush(p.tiles, m, m.tile).tiles;
        const v = p.lanterns.map((l) => litValue(t, l, p.table));
        return v[0] - Math.max(...v.slice(1));
      };
      const all = aainaMoves(p.spare, p.blocked);
      const best = Math.max(...all.map(lead));
      expect(lead(hardMove(p, r))).toBe(best);
      if (all.some((m) => litValue(aainaPush(p.tiles, m, m.tile).tiles, p.lanterns[0], p.table) > 0)) {
        chances++;
        const m = decide(g, 'A', 'normal', r);
        if (litValue(aainaPush(p.tiles, m, m.tile).tiles, p.lanterns[0], p.table) > 0) normalLit++;
      }
    }
    expect(normalLit / chances).toBeGreaterThan(0.6);
  });
});

describe('Aaina Expert at the end', () => {
  /** the final standing a push leaves: a clear first beats a shared first beats the margin to the leader */
  const finalOf = (g: AainaGame, id: string, m: { side: 'T' | 'R' | 'B' | 'L'; index: number; tile: 0 | 1 | 2 }) => {
    const t = aainaPush(g.tiles, m, m.tile).tiles;
    const table = muralTable(g.murals);
    const total = (p: string) => g.scores[p] + litValue(t, g.lanterns[p], table);
    const margin = total(id) - Math.max(...g.alive().filter((p) => p !== id).map(total));
    return [margin > 0 ? 2 : margin === 0 ? 1 : 0, margin];
  };
  const better = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1];

  it('on the last push of the game Expert takes the best final standing, also where Hard does not', () => {
    let differs = 0;
    for (let seed = 1; seed <= 120; seed++) {
      const n = 2 + (seed % 3);
      const ids = ['A', 'B', 'C', 'D'].slice(0, n);
      const r = mulberry32(seed + 7000);
      const g = new AainaGame(ids, cfg({ rounds: 6, mirrors: MIRRORS[seed % 3] }), (m) => Math.floor(r() * m));
      while (g.pushesLeft() > 1) aainaModule.move(g, g.turnId!, decide(g, g.turnId!, 'normal', r));
      const id = g.turnId!;
      const all = aainaMoves(g.spare, g.blocked).map((m) => finalOf(g, id, m));
      const best = all.reduce((a, b) => (better(a, b) >= 0 ? a : b));
      const e = expertMove(aainaPos(g, id), r);
      expect(better(finalOf(g, id, e), best)).toBe(0);
      if (better(finalOf(g, id, hardMove(aainaPos(g, id), r)), best) < 0) differs++;
      // and the push is open
      expect(sameAainaSlot(e, g.blocked)).toBe(false);
    }
    expect(differs).toBeGreaterThan(0);
  });
});
