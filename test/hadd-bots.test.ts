import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/hadd/brain.js';
import { HaddGame } from '../src/games/hadd/game.js';
import { haddModule } from '../src/games/hadd/module.js';
import { mulberry32 } from '../src/rand.js';
import { HADD_TURNS, type BotLevel, type HaddView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'hadd' });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const view = (g: HaddGame, id: string): HaddView => (haddModule.view(g, id, true) as { hadd: HaddView }).hadd;

/** a whole game where every seat locks its level's cell through the module (an illegal one throws) */
function play(levels: BotLevel[], seed: number) {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new HaddGame(ids, cfg(), (m) => Math.floor(r() * m), [], r, () => 0);
  let turns = 0;
  while (!g.over) {
    for (const id of ids) if (g.inPlay(id)) haddModule.move(g, id, haddModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++turns > 60) throw new Error('game did not end');
  }
  const { score } = g.tally();
  return { g, scores: ids.map((id) => score[id]), turns };
}

/** a sits in one seat (rotated), b in the others: [games a won, games b won, a - best b over all games] */
function duel(a: BotLevel, b: BotLevel, games: number, players = 2): [number, number, number] {
  let wa = 0;
  let wb = 0;
  let diff = 0;
  for (let i = 0; i < games; i++) {
    const at = i % players;
    const { scores } = play(Array.from({ length: players }, (_, s) => (s === at ? a : b)), 5000 + i);
    const sa = scores[at];
    const sb = Math.max(...scores.filter((_, s) => s !== at));
    if (sa > sb) wa++;
    else if (sb > sa) wb++;
    diff += sa - sb;
  }
  return [wa, wb, diff];
}

describe('Hadd bots', () => {
  it('hundreds of seeded games (2-5 players, every level) finish on time with legal picks', () => {
    const t = Date.now();
    for (let seed = 1; seed <= 150; seed++) {
      const r = mulberry32(seed * 11);
      const n = 2 + (seed % 4);
      const levels = Array.from({ length: n }, () => LEVELS[Math.floor(r() * 3)]);
      const { g, turns } = play(levels, seed);
      expect(g.over).toBe(true);
      expect(turns).toBe(HADD_TURNS[n]);
      expect(Object.keys(g.placeRec)).toHaveLength(n);
      expect(g.winnerIds.length).toBeGreaterThan(0);
    }
    expect(Date.now() - t).toBeLessThan(80_000);
  }, 120_000);

  it('a decision stays quick on the biggest table (5 players, expert)', () => {
    const r = mulberry32(3);
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const g = new HaddGame(ids, cfg(), (m) => Math.floor(r() * m), [], r, () => 0);
    for (let k = 0; k < 10; k++) for (const id of ids) g.lock(id, decide(view(g, id), id, 'hard', r).cell);
    const t = Date.now();
    for (let i = 0; i < 20; i++) decide(view(g, 'a'), 'a', 'expert', r);
    expect((Date.now() - t) / 20).toBeLessThan(50);
  });

  it('stronger levels beat weaker ones head to head', () => {
    const [hn, nh, d1] = duel('hard', 'normal', 100);
    const [eh, he, d2] = duel('expert', 'hard', 100);
    const [en, ne] = duel('expert', 'normal', 100);
    console.log(`hard-normal ${hn}:${nh} (${d1}), expert-hard ${eh}:${he} (${d2}), expert-normal ${en}:${ne}`);
    expect(hn).toBeGreaterThan(nh);
    expect(eh).toBeGreaterThan(he);
    expect(en).toBeGreaterThan(ne);
  }, 180_000);

  it('an expert beats two hard bots more than its fair share at three players', () => {
    const [w, l] = duel('expert', 'hard', 60, 3);
    console.log(`expert vs 2 hard: ${w} won, ${l} lost`);
    expect(w / 60).toBeGreaterThan(1 / 3);
  }, 180_000);
});
