import type { BotLevel, FibNimMoveInput } from '../../types.js';
import { think, type MindRules } from '../mindkit/think.js';
import type { FibNimGame } from './game.js';

/** coins left and the most the player to move may take */
export type FibNimPos = { coins: number; max: number };

/** the smallest term of n's Zeckendorf sum (non-consecutive Fibonacci numbers 1, 2, 3, 5, ...) */
export function zeckendorfMin(n: number): number {
  const fib = [1, 2];
  while (fib[fib.length - 1] <= n) fib.push(fib[fib.length - 1] + fib[fib.length - 2]);
  let left = n;
  let min = n;
  for (let i = fib.length - 1; i >= 0 && left > 0; i--) {
    if (fib[i] <= left) {
      left -= fib[i];
      min = fib[i];
    }
  }
  return min;
}

/** the player to move loses: no coins, or the smallest Zeckendorf term is more than they may take */
export const fibnimLost = (p: FibNimPos): boolean => p.coins === 0 || zeckendorfMin(p.coins) > p.max;

/** the bots' view of Fibonacci Nim */
export const fibnimRules: MindRules<FibNimPos, FibNimMoveInput> = {
  moves(p) {
    const out: FibNimMoveInput[] = [];
    for (let count = 1; count <= Math.min(p.coins, p.max); count++) out.push({ type: 'take', count });
    return out;
  },
  play: (p, m) => ({ coins: p.coins - m.count, max: Math.min(p.coins - m.count, 2 * m.count) }),
  lost: fibnimLost,
  done: (p) => p.coins === 0,
  size: (p) => p.coins,
  // the smallest Zeckendorf term is the classic winning take
  prefer(p, wins) {
    const z = zeckendorfMin(p.coins);
    const best = wins.filter((m) => m.count === z);
    return best.length > 0 ? best : wins;
  },
};

/** a bot's (or a timed-out person's) take */
export function decide(g: FibNimGame, _botId: string, level: BotLevel, rand: () => number): FibNimMoveInput {
  return think(fibnimRules, { coins: g.coins, max: g.maxTake() }, level, rand);
}
