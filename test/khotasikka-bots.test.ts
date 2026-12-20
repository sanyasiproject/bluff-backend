import { describe, expect, it } from 'vitest';
import { believe, bestGuess, decide } from '../src/games/khotasikka/brain.js';
import { KhotaSikkaGame } from '../src/games/khotasikka/game.js';
import { botLock, khotaInfo, khotasikkaModule } from '../src/games/khotasikka/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (expert = 'off') => parseConfig({ decks: 1, bluffRule: 'one', game: 'khotasikka', opts: { expert } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const EXPERTS = ['off', 'jugaad', 'scales', 'both'];

/** plays one all-bot game to the end */
function playOut(ids: string[], levels: BotLevel[], seed: number, expert = 'off'): { g: KhotaSikkaGame; worst: number } {
  const r = mulberry32(seed);
  const g = new KhotaSikkaGame(ids, cfg(expert), (m) => Math.floor(r() * m), ids);
  let worst = 0;
  let steps = 0;
  while (!g.over) {
    if (++steps > 500) throw new Error('too many steps');
    const t0 = performance.now();
    if (g.locking) {
      const id = g.waiting()[0];
      botLock(g, id, levels[ids.indexOf(id)], r);
    } else {
      const id = g.turnId!;
      khotasikkaModule.move(g, id, decide(khotaInfo(g, id), levels[ids.indexOf(id)], r));
    }
    worst = Math.max(worst, performance.now() - t0);
  }
  return { g, worst };
}

describe('Khota Sikka bots finish games', () => {
  it.each([2, 3, 4, 5])('%i players: every level mix and expert option ends with places for all', (n) => {
    const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
    let slowest = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const { g, worst } = playOut(ids, levels, seed, EXPERTS[seed % 4]);
      slowest = Math.max(slowest, worst);
      const v = g.view('A', true);
      expect(v.over).toBe(true);
      expect(Object.keys(v.places).sort()).toEqual(ids);
      expect(Math.min(...Object.values(v.places))).toBe(1);
      const top = Math.max(...Object.values(v.scores));
      expect(g.winners().every((id) => v.scores[id] === top)).toBe(true);
    }
    expect(slowest).toBeLessThan(1500);
  }, 120_000);

  it('claims only coins a bot may claim (never its own fake, never a caught coin)', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const ids = ['A', 'B', 'C'];
      const r = mulberry32(seed);
      const g = new KhotaSikkaGame(ids, cfg(), (m) => Math.floor(r() * m), ids);
      while (!g.over) {
        if (g.locking) {
          const id = g.waiting()[0];
          // botLock falls back to a pass on a refused claim; a decide that throws in move would show here
          const m = decide(khotaInfo(g, id), 'expert', r);
          if (m.type === 'claim') {
            expect(m.coin).not.toBe(g.forgery[id]?.coin);
            expect(g.isCaught(m.coin)).toBe(false);
          }
          khotasikkaModule.move(g, id, m);
        } else khotasikkaModule.move(g, g.turnId!, decide(khotaInfo(g, g.turnId!), 'hard', r));
      }
    }
  });

  it('the belief always holds the true forgeries when nobody flips', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const ids = ['A', 'B', 'C', 'D'];
      const { g } = playOut(ids, ['hard', 'hard', 'hard', 'hard'], seed);
      const info = khotaInfo(g, 'A');
      const b = believe({ ...info, view: { ...info.view, myForgery: g.forgery.A } }, true, mulberry32(seed));
      expect(b.total).toBeGreaterThan(0);
      for (const id of ['B', 'C', 'D']) {
        const f = g.forgery[id]!;
        if (g.isCaught(f.coin)) continue;
        expect(b.marg.get(f.coin * 2 + (f.dir > 0 ? 1 : 0)) ?? 0).toBeGreaterThan(0);
      }
      if (['B', 'C', 'D'].some((id) => !g.isCaught(g.forgery[id]!.coin))) expect(bestGuess(b)).not.toBeNull();
    }
  });
});

describe('Khota Sikka bot levels', () => {
  /** average score of each level when all three sit at one table, seats rotated */
  function table(games: number, expert: string, seed0: number): Record<BotLevel, number> {
    const sum: Record<BotLevel, number> = { normal: 0, hard: 0, expert: 0 };
    for (let s = 0; s < games; s++) {
      const levels = [0, 1, 2].map((i) => LEVELS[(s + i) % 3]);
      const ids = ['X', 'Y', 'Z'];
      const { g } = playOut(ids, levels, seed0 + s, expert);
      ids.forEach((id, i) => (sum[levels[i]] += g.scores[id]));
    }
    return { normal: sum.normal / games, hard: sum.hard / games, expert: sum.expert / games };
  }

  it.each(EXPERTS)('expert option %s: Expert scores more than Hard, Hard more than Normal', (expert) => {
    const avg = table(90, expert, 1000);
    console.log(`khotasikka levels (${expert}):`, avg);
    expect(avg.expert).toBeGreaterThan(avg.hard);
    expect(avg.hard).toBeGreaterThan(avg.normal);
  }, 120_000);
});

describe('Khota Sikka bots in 2v2', () => {
  const teamCfg = (expert = 'off') => parseConfig({ decks: 1, bluffRule: 'one', game: 'khotasikka', teams: true, opts: { expert } });

  it('play whole games for the team: never claim the partner’s coin, the belief holds the rivals’ true forgeries', () => {
    for (let seed = 1; seed <= 24; seed++) {
      const ids = ['A', 'B', 'C', 'D'];
      const r = mulberry32(seed);
      const g = new KhotaSikkaGame(ids, teamCfg(EXPERTS[seed % 4]), (m) => Math.floor(r() * m), ids);
      let steps = 0;
      while (!g.over) {
        if (++steps > 500) throw new Error('too many steps');
        if (g.locking) {
          const id = g.waiting()[0];
          if (g.phase === 'claim') {
            const m = decide(khotaInfo(g, id), LEVELS[(seed + ids.indexOf(id)) % 3], r);
            if (m.type === 'claim') {
              expect(m.coin).not.toBe(g.forgery[g.mateOf(id)!]?.coin);
              expect(m.coin).not.toBe(g.forgery[id]?.coin);
            }
          }
          botLock(g, id, LEVELS[(seed + ids.indexOf(id)) % 3], r);
        } else khotasikkaModule.move(g, g.turnId!, decide(khotaInfo(g, g.turnId!), 'hard', r));
      }
      const v = g.view('A', true);
      expect(Object.values(v.places).sort()).toEqual(v.teamScores![0] === v.teamScores![1] ? [1, 1, 1, 1] : [1, 1, 2, 2]);
      expect(g.winners().length === 2 || g.winners().length === 4).toBe(true);
      if (EXPERTS[seed % 4] === 'off' || EXPERTS[seed % 4] === 'scales') {
        // with no flips, A's belief (its own and its partner's coin known) keeps every hidden rival forgery
        const info = khotaInfo(g, 'A');
        const b = believe({ ...info, view: { ...info.view, myForgery: g.forgery.A, partnerForgery: g.forgery.C } }, true, mulberry32(seed));
        expect(b.cands).not.toContain(g.forgery.C!.coin);
        for (const id of ['B', 'D']) {
          const f = g.forgery[id]!;
          if (g.isCaught(f.coin)) continue;
          expect(b.marg.get(f.coin * 2 + (f.dir > 0 ? 1 : 0)) ?? 0).toBeGreaterThan(0);
        }
      }
    }
  }, 120_000);
});
