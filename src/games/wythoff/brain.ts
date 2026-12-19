import type { BotLevel, WythoffMoveInput } from '../../types.js';
import { think, type MindRules } from '../mindkit/think.js';
import type { WythoffGame } from './game.js';

const PHI = (1 + Math.sqrt(5)) / 2;

/** a cold position (the player to move loses): (floor(k * phi), floor(k * phi^2)) in either order */
export function wythoffCold(a: number, b: number): boolean {
  const x = Math.min(a, b);
  const k = Math.max(a, b) - x;
  return x === Math.floor(k * PHI);
}

/** the bots' view of Wythoff: the two piles with the player to move */
export const wythoffRules: MindRules<[number, number], WythoffMoveInput> = {
  moves([a, b]) {
    const out: WythoffMoveInput[] = [];
    for (let count = 1; count <= a; count++) out.push({ type: 'take', from: 'a', count });
    for (let count = 1; count <= b; count++) out.push({ type: 'take', from: 'b', count });
    for (let count = 1; count <= Math.min(a, b); count++) out.push({ type: 'take', from: 'both', count });
    return out;
  },
  play([a, b], m) {
    return [m.from === 'b' ? a : a - m.count, m.from === 'a' ? b : b - m.count];
  },
  lost: ([a, b]) => wythoffCold(a, b),
  done: ([a, b]) => a === 0 && b === 0,
  size: ([a, b]) => a + b,
};

/** a bot's (or a timed-out person's) take */
export function decide(g: WythoffGame, _botId: string, level: BotLevel, rand: () => number): WythoffMoveInput {
  return think(wythoffRules, [g.piles[0], g.piles[1]], level, rand);
}
