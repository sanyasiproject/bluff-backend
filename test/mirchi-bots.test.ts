import { describe, expect, it } from 'vitest';
import { chilliOdds, decide } from '../src/games/mirchi/brain.js';
import { MirchiGame, NO_CHILLI } from '../src/games/mirchi/game.js';
import { mirchiModule } from '../src/games/mirchi/module.js';
import { mulberry32 } from '../src/rand.js';
import { parseConfig } from '../src/validate.js';
import { playOut } from './mirchi-play.js';
import { MIRCHI_CLOSED, MIRCHI_ROUNDS, type BotLevel } from '../src/types.js';
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

describe('Mirchi bots finish games', () => {
  it.each([2, 3, 4, 5])('%i players: 40 games of mixed levels end after every round with places for all', (n) => {
    const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
    for (let seed = 1; seed <= 40; seed++) {
      const { g } = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed);
      const v = g.view('A');
      expect([v.over, v.round, v.moves]).toEqual([true, MIRCHI_ROUNDS, MIRCHI_ROUNDS + 1]);
      expect(Object.keys(v.places).sort()).toEqual(ids);
      const top = Math.max(...Object.values(v.scores));
      expect(g.winners().every((id) => v.scores[id] === top)).toBe(true);
    }
  }, 120_000);
});

describe('Mirchi bot levels', () => {
  /** points share for `a` against `b`: wins (a shared first counts half), seats rotated */
  function duel(a: BotLevel, b: BotLevel, games: number, seed0: number, n = 2): number {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = ['X', 'Y', 'Z', 'W'].slice(0, n);
      const rot = seed % n;
      const seats = [...ids.slice(rot), ...ids.slice(0, rot)];
      const { g } = playOut(seats, seats.map((id) => (id === 'X' ? a : b)), seed + seed0);
      const won = g.winners();
      if (won.includes('X')) wins += 1 / won.length;
    }
    return wins;
  }

  it('Hard beats Normal and Expert beats Hard more often than not; Expert beats Normal clearly', () => {
    expect(duel('hard', 'normal', 100, 1000)).toBeGreaterThanOrEqual(60);
    expect(duel('expert', 'hard', 100, 2000)).toBeGreaterThanOrEqual(55);
    expect(duel('expert', 'normal', 100, 3000)).toBeGreaterThanOrEqual(70);
  }, 120_000);

  it('Expert thinks well under 50 ms on a 10 x 10 field', () => {
    let worst = 0;
    for (let seed = 1; seed <= 4; seed++) worst = Math.max(worst, playOut(['A', 'B', 'C', 'D', 'E'], ['expert', 'expert', 'expert', 'expert', 'expert'], seed).worst);
    expect(worst).toBeLessThan(50);
  }, 60_000);

  it('the odds never call a known chilli safe, and gold is always safe', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { g } = playOut(['A', 'B', 'C'], ['hard', 'expert', 'normal'], seed);
      const v = g.view('B');
      const p = chilliOdds(v, 'expert');
      for (const c of v.myChillies) if (v.open[c] === MIRCHI_CLOSED) expect(p[c]).toBe(1);
      v.gold.forEach((gold, c) => gold && v.open[c] === MIRCHI_CLOSED && expect(p[c]).toBe(0));
      expect(g.hidden.every((h) => h >= NO_CHILLI)).toBe(true);
    }
  });
});

describe('Mirchi bots in 2v2', () => {
  it('play for the team: never dig a partner’s chilli; places 1 and 2 (or a tie)', () => {
    const ids = ['A', 'B', 'C', 'D'];
    const cfg = parseConfig({ decks: 1, bluffRule: 'one', game: 'mirchi', teams: true });
    for (let seed = 1; seed <= 24; seed++) {
      const r = mulberry32(seed);
      const g = new MirchiGame(ids, cfg, (m) => Math.floor(r() * m));
      const burns: { seat: number; planter: number }[] = [];
      while (!g.over) {
        for (const id of g.waiting()) {
          if (g.over) break;
          if (g.phase === 'play') {
            // the partner's chillies read as certain
            const odds = chilliOdds(g.view(id), LEVELS[(seed + ids.indexOf(id)) % 3]);
            for (const c of g.view(id).partnerChillies ?? []) if (g.open[c] === MIRCHI_CLOSED) expect(odds[c]).toBe(1);
          }
          for (const e of mirchiModule.move(g, id, decide(g, id, LEVELS[(seed + ids.indexOf(id)) % 3], r))) if (e.kind === 'mirchi' && e.ev.type === 'reveal') burns.push(...e.ev.burns);
        }
      }
      expect(burns.filter((b) => b.planter >= 0 && b.planter !== b.seat && b.planter % 2 === b.seat % 2)).toEqual([]);
      const v = g.view('A');
      const tie = v.teamScores![0] === v.teamScores![1];
      expect(Object.values(v.places).sort()).toEqual(tie ? [1, 1, 1, 1] : [1, 1, 2, 2]);
      expect(v.teamScores![0] + v.teamScores![1]).toBe(Object.values(v.ownScores!).reduce((x, y) => x + y, 0));
    }
  }, 120_000);
});
