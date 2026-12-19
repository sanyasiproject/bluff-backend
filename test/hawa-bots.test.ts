import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/hawa/brain.js';
import { HawaGame } from '../src/games/hawa/game.js';
import { hawaModule } from '../src/games/hawa/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel, HawaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'hawa' });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const view = (g: HawaGame, id: string): HawaView => (hawaModule.view(g, id, true) as { hawa: HawaView }).hawa;

/** a whole game where every seat locks its level's choice through the module (an illegal one throws) */
function play(levels: BotLevel[], seed: number) {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new HawaGame(ids, cfg(), (m) => Math.floor(r() * m), [], r, () => 0);
  let rounds = 0;
  while (!g.over) {
    for (const id of ids) if (g.inPlay(id)) hawaModule.move(g, id, hawaModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++rounds > 50) throw new Error('game did not end');
  }
  return { g, scores: ids.map((id) => g.scores.get(id)!), rounds };
}

/** head to head, seats swapped every other game: [games won by a, games won by b, total score a - b] */
function duel(a: BotLevel, b: BotLevel, games: number, players = 2): [number, number, number] {
  let wa = 0;
  let wb = 0;
  let diff = 0;
  for (let i = 0; i < games; i++) {
    // a sits in one seat, b in all the others (rotated so seats even out)
    const levels = Array.from({ length: players }, (_, s) => (s === i % players ? a : b));
    const { scores } = play(levels, 9000 + i);
    const sa = scores[i % players];
    const sb = Math.max(...scores.filter((_, s) => s !== i % players));
    if (sa > sb) wa++;
    else if (sb > sa) wb++;
    diff += sa - sb;
  }
  return [wa, wb, diff];
}

describe('Hawa Ka Rukh bots', () => {
  it('hundreds of seeded games (2-5 players, every level) finish in 12 rounds with legal choices, quickly', () => {
    const t = Date.now();
    for (let seed = 1; seed <= 200; seed++) {
      const r = mulberry32(seed * 7);
      const n = 2 + (seed % 4);
      const levels = Array.from({ length: n }, () => LEVELS[Math.floor(r() * 3)]);
      const { g, rounds } = play(levels, seed);
      expect(g.over).toBe(true);
      expect(rounds).toBe(12);
      expect(Object.keys(g.placeRec)).toHaveLength(n);
      expect(g.winnerIds.length).toBeGreaterThan(0);
    }
    expect(Date.now() - t).toBeLessThan(60_000);
  }, 90_000);

  it('a decision stays quick on the biggest table (5 players, expert)', () => {
    const r = mulberry32(3);
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const g = new HawaGame(ids, cfg(), (m) => Math.floor(r() * m), [], r, () => 0);
    const t = Date.now();
    for (let i = 0; i < 20; i++) decide(view(g, 'a'), 'a', 'expert', r);
    expect((Date.now() - t) / 20).toBeLessThan(50);
  });

  it('stronger levels beat weaker ones head to head', () => {
    const [hn, nh, d1] = duel('hard', 'normal', 120);
    const [eh, he, d2] = duel('expert', 'hard', 120);
    const [en, ne, d3] = duel('expert', 'normal', 120);
    console.log(`hard-normal ${hn}:${nh} (${d1}), expert-hard ${eh}:${he} (${d2}), expert-normal ${en}:${ne} (${d3})`);
    expect(hn).toBeGreaterThan(nh);
    expect(eh).toBeGreaterThan(he);
    expect(en).toBeGreaterThan(ne);
    expect(d2).toBeGreaterThan(0);
  }, 120_000);

  it('an expert beats two hard bots more than its fair share at three players', () => {
    const [w, l] = duel('expert', 'hard', 90, 3);
    console.log(`expert vs 2 hard: ${w} won, ${l} lost`);
    expect(w / 90).toBeGreaterThan(1 / 3);
  }, 120_000);
});
