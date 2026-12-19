import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/mela/brain.js';
import { MelaGame } from '../src/games/mela/game.js';
import { melaModule } from '../src/games/mela/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel, MelaRule, MelaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (rule: MelaRule = 'snort') => parseConfig({ decks: 1, bluffRule: 'one', game: 'mela', opts: { rule } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const RULES: MelaRule[] = ['snort', 'col', 'ekrang'];
const view = (g: MelaGame, id: string): MelaView => (melaModule.view(g, id, true) as { mela: MelaView }).mela;

/** a whole game: passes through auto(), every other move by the seat's level through the module (an illegal one throws) */
function play(levels: BotLevel[], seed: number, rule: MelaRule = 'snort') {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new MelaGame(ids, cfg(rule), (m) => Math.floor(r() * m), ids);
  let steps = 0;
  while (!g.over) {
    const a = melaModule.auto(g);
    if (a) a.run();
    else melaModule.move(g, g.turnId!, melaModule.botMove(g, g.turnId!, levels[ids.indexOf(g.turnId!)], r));
    if (++steps > 200) throw new Error('game did not end');
  }
  return { g, scores: ids.map((id) => g.scoreOf(id)) };
}

/** a sits in one seat (rotated), b in the others: [games a won, games b won] */
function duel(a: BotLevel, b: BotLevel, games: number, players = 2, rule: MelaRule = 'snort'): [number, number] {
  let wa = 0;
  let wb = 0;
  for (let i = 0; i < games; i++) {
    const at = i % players;
    const { scores } = play(Array.from({ length: players }, (_, s) => (s === at ? a : b)), 7000 + i, rule);
    const sa = scores[at];
    const sb = Math.max(...scores.filter((_, s) => s !== at));
    if (sa > sb) wa++;
    else if (sb > sa) wb++;
  }
  return [wa, wb];
}

describe('Mela Maidan bots', () => {
  it('hundreds of seeded games (2-5 players, every rule and level) end with every plot used up', () => {
    const t = Date.now();
    for (let seed = 1; seed <= 180; seed++) {
      const r = mulberry32(seed * 13);
      const n = 2 + (seed % 4);
      const levels = Array.from({ length: n }, () => LEVELS[Math.floor(r() * 3)]);
      const { g } = play(levels, seed, RULES[seed % 3]);
      expect(g.over).toBe(true);
      for (const id of g.order) expect(g.legalFor(id)).toEqual([]);
      expect(Object.keys(g.placeRec)).toHaveLength(n);
      expect(g.winnerIds.length).toBeGreaterThan(0);
    }
    expect(Date.now() - t).toBeLessThan(90_000);
  }, 120_000);

  it('a decision stays quick on the biggest fair (5 players, expert)', () => {
    const r = mulberry32(3);
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const g = new MelaGame(ids, cfg(), (m) => Math.floor(r() * m), []);
    const t = Date.now();
    for (let i = 0; i < 10; i++) decide(view(g, g.turnId!), g.turnId!, 'expert', r);
    expect((Date.now() - t) / 10).toBeLessThan(200);
  });

  it('stronger levels beat weaker ones head to head (every rule)', () => {
    for (const rule of RULES) {
      const [hn, nh] = duel('hard', 'normal', 80, 2, rule);
      const [eh, he] = duel('expert', 'hard', 80, 2, rule);
      const [en, ne] = duel('expert', 'normal', 80, 3, rule);
      console.log(`${rule}: hard-normal ${hn}:${nh}, expert-hard ${eh}:${he}, expert vs 2 normal ${en}:${ne}`);
      expect(hn).toBeGreaterThan(nh);
      expect(eh).toBeGreaterThan(he);
      expect(en / 80).toBeGreaterThan(1 / 3);
    }
  }, 240_000);
});
