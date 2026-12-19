import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/barsaat/brain.js';
import { BarsaatGame } from '../src/games/barsaat/game.js';
import { barsaatModule } from '../src/games/barsaat/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BarsaatMode, BarsaatView, BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (mode: BarsaatMode) => parseConfig({ decks: 1, bluffRule: 'one', game: 'barsaat', opts: { mode } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const view = (g: BarsaatGame, id: string): BarsaatView => (barsaatModule.view(g, id, true) as { barsaat: BarsaatView }).barsaat;

/** a whole game: draft picks on turns, then every seat locks its level's choice through the module (an illegal one throws) */
function play(levels: BotLevel[], seed: number, mode: BarsaatMode) {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new BarsaatGame(ids, cfg(mode), (m) => Math.floor(r() * m), [], r, () => 0);
  let steps = 0;
  while (!g.over) {
    if (g.phase === 'draft') barsaatModule.move(g, g.turnId!, barsaatModule.botMove(g, g.turnId!, levels[ids.indexOf(g.turnId!)], r));
    else for (const id of ids) if (g.inPlay(id) && g.phase === 'build') barsaatModule.move(g, id, barsaatModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++steps > 80) throw new Error('game did not end');
  }
  return { g, scores: ids.map((id) => g.scores[id]) };
}

/** a sits in one seat (rotated), b in the others: [games a won, games b won] */
function duel(a: BotLevel, b: BotLevel, games: number, mode: BarsaatMode, players = 2): [number, number] {
  let wa = 0;
  let wb = 0;
  for (let i = 0; i < games; i++) {
    const at = i % players;
    const { scores } = play(Array.from({ length: players }, (_, s) => (s === at ? a : b)), 3000 + i, mode);
    const sa = scores[at];
    const sb = Math.max(...scores.filter((_, s) => s !== at));
    if (sa > sb) wa++;
    else if (sb > sa) wb++;
  }
  return [wa, wb];
}

describe('Barsaat bots', () => {
  it.each(['nadi', 'baandh'] as BarsaatMode[])('%s: seeded games (2-5 players, every level) finish with legal choices', (mode) => {
    for (let seed = 1; seed <= 16; seed++) {
      const r = mulberry32(seed * 17);
      const n = 2 + (seed % 4);
      const levels = Array.from({ length: n }, () => LEVELS[Math.floor(r() * 3)]);
      const { g } = play(levels, seed, mode);
      expect(g.over).toBe(true);
      expect(g.moves).toBeGreaterThanOrEqual(g.rounds);
      expect(Object.keys(g.placeRec)).toHaveLength(n);
      expect(g.winnerIds.length).toBeGreaterThan(0);
    }
  }, 240_000);

  it.each(['nadi', 'baandh'] as BarsaatMode[])('%s: a decision stays quick on the biggest island (5 players, expert)', (mode) => {
    const r = mulberry32(3);
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const g = new BarsaatGame(ids, cfg(mode), (m) => Math.floor(r() * m), [], r, () => 0);
    while (g.phase === 'draft') g.field(g.turnId!, (decide(view(g, g.turnId!), g.turnId!, 'hard', r) as { cell: number }).cell);
    const t = Date.now();
    for (let i = 0; i < 3; i++) decide(view(g, 'a'), 'a', 'expert', r);
    const ms = (Date.now() - t) / 3;
    console.log(`${mode}: expert decision ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(250);
  }, 60_000);

  it.each(['nadi', 'baandh'] as BarsaatMode[])('%s: stronger levels beat weaker ones head to head', (mode) => {
    const [hn, nh] = duel('hard', 'normal', 40, mode);
    const [eh, he] = duel('expert', 'hard', 40, mode);
    const [en, ne] = duel('expert', 'normal', 30, mode, 3);
    console.log(`${mode}: hard-normal ${hn}:${nh}, expert-hard ${eh}:${he}, expert vs 2 normal ${en}:${ne}`);
    expect(hn).toBeGreaterThan(nh);
    expect(eh).toBeGreaterThan(he);
    expect(en / 30).toBeGreaterThan(1 / 3);
  }, 600_000);
});
