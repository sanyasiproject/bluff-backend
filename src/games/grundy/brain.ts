import type { BotLevel, GrundyMoveInput } from '../../types.js';
import { think, type MindRules } from '../mindkit/think.js';
import type { GrundyGame } from './game.js';

/** Grundy values by pile size, filled on demand */
const VALUES: number[] = [0, 0, 0];

/** a pile's Grundy value: the mex over every split into two unequal piles */
export function grundyValue(n: number): number {
  for (let s = VALUES.length; s <= n; s++) {
    const seen = new Set<number>();
    for (let a = 1; a * 2 < s; a++) seen.add(VALUES[a] ^ VALUES[s - a]);
    let mex = 0;
    while (seen.has(mex)) mex++;
    VALUES.push(mex);
  }
  return VALUES[n];
}

/** the bots' view of Grundy's game: the piles with the player to move */
export const grundyRules: MindRules<number[], GrundyMoveInput> = {
  moves(p) {
    const out: GrundyMoveInput[] = [];
    p.forEach((s, pile) => {
      // equal piles split the same way
      if (p.indexOf(s) !== pile) return;
      for (let take = 1; take * 2 < s; take++) out.push({ type: 'split', pile, take });
    });
    return out;
  },
  play(p, m) {
    const q = p.slice();
    q.splice(m.pile, 1, m.take, p[m.pile] - m.take);
    return q;
  },
  lost: (p) => p.reduce((x, s) => x ^ grundyValue(s), 0) === 0,
  done: (p) => p.every((s) => s < 3),
  size: (p) => p.reduce((a, s) => a + Math.max(0, s - 2), 0),
};

/** a bot's (or a timed-out person's) split */
export function decide(g: GrundyGame, _botId: string, level: BotLevel, rand: () => number): GrundyMoveInput {
  return think(grundyRules, [...g.piles], level, rand);
}
