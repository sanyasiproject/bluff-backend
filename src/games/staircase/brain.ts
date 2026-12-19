import type { BotLevel, StaircaseMoveInput } from '../../types.js';
import { think, type MindRules } from '../mindkit/think.js';
import type { StaircaseGame } from './game.js';

/** the player to move loses: the coins on the odd steps (1, 3, 5) XOR to 0 */
export const staircaseLost = (steps: number[]): boolean => steps.reduce((x, n, i) => (i % 2 === 0 ? x ^ n : x), 0) === 0;

/** the bots' view of Staircase Nim: the steps (steps[0] is step 1) with the player to move */
export const staircaseRules: MindRules<number[], StaircaseMoveInput> = {
  moves(p) {
    const out: StaircaseMoveInput[] = [];
    p.forEach((n, i) => {
      for (let count = 1; count <= n; count++) out.push({ type: 'move', step: i + 1, count });
    });
    return out;
  },
  play(p, m) {
    const q = p.slice();
    q[m.step - 1] -= m.count;
    if (m.step > 1) q[m.step - 2] += m.count;
    return q;
  },
  lost: staircaseLost,
  done: (p) => p.every((n) => n === 0),
  // coin-steps still to walk: the longest the game can last
  size: (p) => p.reduce((a, n, i) => a + n * (i + 1), 0),
};

/** a bot's (or a timed-out person's) move */
export function decide(g: StaircaseGame, _botId: string, level: BotLevel, rand: () => number): StaircaseMoveInput {
  return think(staircaseRules, [...g.steps], level, rand);
}
