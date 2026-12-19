import { describe, expect, it } from 'vitest';
import { HissaGame } from '../src/games/hissa/game.js';
import { hissaModule } from '../src/games/hissa/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (split: string) => parseConfig({ decks: 1, bluffRule: 'one', game: 'hissa', opts: { split } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** a whole bot game through the module (an illegal move throws); returns each seat's score */
function play(levels: BotLevel[], seed: number, split = 'strip') {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new HissaGame(ids, cfg(split), (m) => Math.floor(r() * m), ids);
  let steps = 0;
  while (!g.over) {
    const a = hissaModule.auto(g);
    if (a) a.run();
    else hissaModule.move(g, g.turnId!, hissaModule.botMove(g, g.turnId!, levels[ids.indexOf(g.turnId!)], r));
    if (++steps > 500) throw new Error('game did not end');
  }
  const sc = g.view().scores;
  return { g, scores: ids.map((id) => sc[id]) };
}

/** a level against copies of another, seated in turn round the table: share of games the first level wins outright or shares */
function versus(a: BotLevel, b: BotLevel, players: number, games: number, split = 'strip'): number {
  let won = 0;
  for (let i = 0; i < games; i++) {
    const seat = i % players;
    const levels = Array.from({ length: players }, (_, k) => (k === seat ? a : b));
    const { scores } = play(levels, 9000 + i * 13 + players, split);
    if (scores[seat] >= Math.max(...scores)) won++;
  }
  return won / games;
}

describe('Hissa bots', () => {
  it('hundreds of seeded games (2-5 players, every level, both cuts) finish with legal moves', () => {
    const t = Date.now();
    for (let seed = 1; seed <= 200; seed++) {
      const r = mulberry32(seed * 7);
      const n = 2 + (seed % 4);
      const levels = Array.from({ length: n }, () => LEVELS[Math.floor(r() * 3)]);
      const { g } = play(levels, seed, seed % 3 === 0 ? 'free' : 'strip');
      expect(g.over).toBe(true);
      expect(Object.keys(g.view().places)).toHaveLength(n);
    }
    expect(Date.now() - t).toBeLessThan(60_000);
  }, 120_000);

  it('stronger levels win more often than weaker ones (duels and full tables)', () => {
    const r = {
      hardNormal2: versus('hard', 'normal', 2, 120),
      expertNormal2: versus('expert', 'normal', 2, 120),
      expertHard2: versus('expert', 'hard', 2, 120),
      hardNormal4: versus('hard', 'normal', 4, 80),
      expertHard4: versus('expert', 'hard', 4, 80),
      expertHardFree3: versus('expert', 'hard', 3, 60, 'free'),
    };
    console.log('hissa levels', r);
    expect(r.hardNormal2).toBeGreaterThan(0.6);
    expect(r.expertNormal2).toBeGreaterThan(0.75);
    expect(r.expertHard2).toBeGreaterThan(0.65);
    // with 4 seats an even share is 25%
    expect(r.hardNormal4).toBeGreaterThan(0.3);
    expect(r.expertHard4).toBeGreaterThan(0.4);
    expect(r.expertHardFree3).toBeGreaterThan(0.6);
  }, 240_000);

  it('a bot decision is quick even for the biggest free split', () => {
    const r = mulberry32(5);
    const ids = ['A', 'B', 'C', 'D', 'E'];
    const g = new HissaGame(ids, cfg('free'), (m) => Math.floor(r() * m), ids);
    const t = Date.now();
    const m = hissaModule.botMove(g, g.turnId!, 'expert', r) as { type: string; pieces: number[][] };
    expect(Date.now() - t).toBeLessThan(1500);
    expect(m.type).toBe('split');
    expect(m.pieces).toHaveLength(5);
    expect(m.pieces.flat().sort((x, y) => x - y)).toEqual(Array.from({ length: 15 }, (_, i) => i));
  });
});
