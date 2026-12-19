import { describe, expect, it } from 'vitest';
import { decide, IMLI_BOT, imliSolve } from '../src/games/imli/brain.js';
import { ImliGame } from '../src/games/imli/game.js';
import { imliModule } from '../src/games/imli/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (games = 'single') => parseConfig({ decks: 1, bluffRule: 'one', game: 'imli', opts: { games } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plays one game (or match) to the end, the next deal run at once; every sow checked legal */
function playOut(ids: string[], levels: BotLevel[], seed: number, games = 'single'): { g: ImliGame; worst: number } {
  const r = mulberry32(seed);
  const g = new ImliGame(ids, cfg(games), (m) => Math.floor(r() * m));
  let worst = 0;
  let steps = 0;
  while (!g.over) {
    const auto = imliModule.auto(g);
    if (auto) {
      auto.run();
      continue;
    }
    const id = g.turnId!;
    const t0 = performance.now();
    const m = decide(g.view(), id, levels[ids.indexOf(id)], r);
    worst = Math.max(worst, performance.now() - t0);
    expect(g.pits[m.pit]).toBeGreaterThan(0);
    imliModule.move(g, id, m);
    if (++steps > 500) throw new Error('too many sows');
  }
  return { g, worst };
}

/** a's share of wins (a shared first counts as a fraction) in games where seat X plays a and the rest play b; seats rotate */
function share(a: BotLevel, b: BotLevel, n: number, games: number, seed0: number): number {
  let wins = 0;
  for (let seed = 1; seed <= games; seed++) {
    const base = ['X', 'Y', 'Z', 'W', 'V'].slice(0, n);
    const k = seed % n;
    const ids = [...base.slice(k), ...base.slice(0, k)];
    const { g } = playOut(ids, ids.map((id) => (id === 'X' ? a : b)), seed + seed0);
    const won = g.winners();
    if (won.includes('X')) wins += 1 / won.length;
  }
  return wins / games;
}

describe('Imli bots finish games', () => {
  it.each([2, 3, 4, 5])('%i players: matches of every level mix end with places for all', (n) => {
    const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
    for (let seed = 1; seed <= 20; seed++) {
      const { g } = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed, 'match');
      const v = g.view();
      expect([v.over, v.game, v.games, v.turnId]).toEqual([true, n, n, null]);
      expect(Object.keys(v.places).sort()).toEqual(ids);
      const top = Math.max(...Object.values(v.scores));
      expect(v.winnerIds.length).toBeGreaterThanOrEqual(1);
      expect(v.winnerIds.every((id) => v.scores[id] === top)).toBe(true);
    }
  }, 120_000);
});

describe('Imli bot levels', () => {
  it('two players: the solver is exact on tiny rings', () => {
    // one seed: sowing it strays to the rival
    expect(imliSolve([0, 0, 0, 0, 0, 0, 1])).toBe(-1);
    // the last seed lands on a pit of 1 and captures 2
    expect(imliSolve([0, 0, 0, 0, 0, 1, 1])).toBe(2);
  });

  it('two players: Expert beats Hard, Hard beats Normal', () => {
    const eh = share('expert', 'hard', 2, 120, 1000);
    const hn = share('hard', 'normal', 2, 120, 2000);
    const en = share('expert', 'normal', 2, 120, 3000);
    console.log('imli 2p', { eh, hn, en });
    expect(hn).toBeGreaterThan(0.6);
    expect(eh).toBeGreaterThan(0.6);
    expect(en).toBeGreaterThan(0.8);
  }, 120_000);

  it('three players: one stronger bot beats two weaker ones more than its fair third', () => {
    const eh = share('expert', 'hard', 3, 120, 4000);
    const hn = share('hard', 'normal', 3, 120, 5000);
    console.log('imli 3p', { eh, hn });
    expect(hn).toBeGreaterThan(0.4);
    expect(eh).toBeGreaterThan(0.5);
  }, 120_000);

  it('Expert thinks well under 100 ms at every table size', () => {
    let worst = 0;
    for (const n of [2, 3, 4, 5]) {
      for (let seed = 1; seed <= 3; seed++) {
        const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
        worst = Math.max(worst, playOut(ids, ids.map(() => 'expert' as BotLevel), seed).worst);
      }
    }
    console.log('imli expert worst ms', worst);
    expect(worst).toBeLessThan(IMLI_BOT.expert.ms);
  }, 60_000);
});
