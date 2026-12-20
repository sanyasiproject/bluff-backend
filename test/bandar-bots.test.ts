import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/bandar/brain.js';
import { BandarGame } from '../src/games/bandar/game.js';
import { bandarModule } from '../src/games/bandar/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BandarView, BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'bandar', opts: {} });
const view = (g: BandarGame, id: string): BandarView => (bandarModule.view(g, id, true) as { bandar: BandarView }).bandar;

/** a whole game where every seat locks through the module each round; returns the scores by seat */
function play(levels: BotLevel[], seed: number) {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new BandarGame(ids, cfg(), (m) => Math.floor(r() * m), [], r, () => 0);
  let rounds = 0;
  while (!g.over) {
    for (const id of ids) if (g.inPlay(id) && !g.over) bandarModule.move(g, id, bandarModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++rounds > 100) throw new Error('game did not end');
  }
  return { g, scores: ids.map((id) => g.scoreOf(id)) };
}

describe('Bandar Aaya! bots', () => {
  it('finish hundreds of games at every size and level with legal moves only', () => {
    const levels: BotLevel[] = ['normal', 'hard', 'expert'];
    for (let s = 0; s < 200; s++) {
      const n = 2 + (s % 4);
      const { g } = play(Array.from({ length: n }, (_, i) => levels[(s + i) % 3]), 1000 + s);
      expect(g.over).toBe(true);
      expect(g.moves).toBe(20);
      expect(g.winnerIds.length).toBeGreaterThan(0);
    }
  }, 120_000);

  it('stronger levels gather more mangoes than weaker ones', () => {
    const total: Record<BotLevel, number> = { normal: 0, hard: 0, expert: 0 };
    const games = 120;
    for (let s = 0; s < games; s++) {
      // rotate seats so no level keeps the best gate
      const seats: BotLevel[] = [['normal', 'hard', 'expert'], ['hard', 'expert', 'normal'], ['expert', 'normal', 'hard']][s % 3] as BotLevel[];
      const { scores } = play(seats, 5000 + s);
      seats.forEach((lv, i) => (total[lv] += scores[i]));
    }
    const avg = { normal: total.normal / games, hard: total.hard / games, expert: total.expert / games };
    console.log('bandar 3-player average mangoes', avg);
    expect(avg.hard).toBeGreaterThan(avg.normal);
    expect(avg.expert).toBeGreaterThan(avg.hard);
  }, 120_000);

  it('head to head: expert beats hard, hard beats normal', () => {
    const duel = (a: BotLevel, b: BotLevel) => {
      let wa = 0;
      let wb = 0;
      for (let s = 0; s < 100; s++) {
        const seats: BotLevel[] = s % 2 ? [a, b] : [b, a];
        const { scores } = play(seats, 9000 + s);
        const sa = scores[seats.indexOf(a)];
        const sb = scores[seats.lastIndexOf(b)];
        if (sa > sb) wa++;
        else if (sb > sa) wb++;
      }
      return [wa, wb];
    };
    const eh = duel('expert', 'hard');
    const hn = duel('hard', 'normal');
    console.log('bandar duels: expert-hard', eh, 'hard-normal', hn);
    expect(eh[0]).toBeGreaterThan(eh[1]);
    expect(hn[0]).toBeGreaterThan(hn[1]);
  }, 120_000);

  it('decides from its own view only and fast', () => {
    const { g } = play(['expert', 'expert', 'expert', 'expert', 'expert'], 7);
    expect(g.over).toBe(true);
    const fresh = new BandarGame(['A', 'B', 'C', 'D', 'E'], cfg(), (m) => Math.floor(Math.random() * m), [], Math.random, () => 0);
    const t = performance.now();
    for (let i = 0; i < 20; i++) decide(view(fresh, 'A'), 'A', 'expert', Math.random);
    expect((performance.now() - t) / 20).toBeLessThan(20);
  });
});

describe('Bandar Aaya! bots in 2v2', () => {
  const teamCfg = (teams: boolean) => parseConfig({ decks: 1, bluffRule: 'one', game: 'bandar', teams, opts: {} });
  const a = (r: number, c: number) => r * 11 + c;

  it('finish 2v2 games for the team: places 1 and 2 (or a tie), both partners win', () => {
    const levels: BotLevel[] = ['normal', 'hard', 'expert'];
    for (let s = 0; s < 30; s++) {
      const r = mulberry32(3000 + s);
      const ids = ['P0', 'P1', 'P2', 'P3'];
      const g = new BandarGame(ids, teamCfg(true), (m) => Math.floor(r() * m), [], r, () => 0);
      while (!g.over) for (const id of ids) if (g.inPlay(id) && !g.over) bandarModule.move(g, id, bandarModule.botMove(g, id, levels[(s + ids.indexOf(id)) % 3], r));
      const v = view(g, 'P0');
      const tie = v.teamScores![0] === v.teamScores![1];
      expect(Object.values(v.places).sort()).toEqual(tie ? [1, 1, 1, 1] : [1, 1, 2, 2]);
      expect(g.winners()).toHaveLength(tie ? 4 : 2);
    }
  }, 120_000);

  it('a Hard bot throws its banana to save its partner from a monkey, never for a rival', () => {
    for (const teams of [true, false]) {
      const g = new BandarGame(['P0', 'P1', 'P2', 'P3'], teamCfg(teams), () => 0, [], () => 0.5, () => 0);
      g.kids[0].cell = a(6, 4);
      g.kids[1].cell = a(0, 10);
      g.kids[2].cell = a(3, 3);
      g.kids[3].cell = a(10, 10);
      g.kids[2].mangoes = 3;
      g.monkeys = [{ cell: a(3, 4), home: a(0, 0), pinned: 0 }];
      g.mango.fill(false);
      g.mango[a(10, 0)] = true;
      const m = decide(view(g, 'P0'), 'P0', 'hard', mulberry32(1));
      expect(m.banana).toBe(teams);
    }
  });
});
