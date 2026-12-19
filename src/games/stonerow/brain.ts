import type { BotLevel, StoneRowMoveInput } from '../../types.js';
import type { StoneRowGame } from './game.js';

/**
 * max-n over the row from pile `start` with M = m: k players in turn from `mover`, each maximising their own gain (ties: the smallest best rival gain).
 * With 2 players the sum is fixed, so this is exact minimax on the margin. Memoised on (start, M, mover): at most 12 piles.
 */
export function solvePiles(row: readonly number[], m: number, k: number, mover: number): { gains: number[]; count: number } {
  const n = row.length;
  const pre = [0];
  for (const v of row) pre.push(pre[pre.length - 1] + v);
  const memo = new Map<number, { gains: number[]; count: number }>();
  const go = (i: number, mm: number, p: number): { gains: number[]; count: number } => {
    if (i >= n) return { gains: new Array<number>(k).fill(0), count: 0 };
    const key = (i * (n + 1) + Math.min(mm, n)) * k + p;
    const hit = memo.get(key);
    if (hit) return hit;
    let best: { gains: number[]; count: number } | null = null;
    let bestRival = Infinity;
    for (let x = 1; x <= Math.min(2 * mm, n - i); x++) {
      const gains = [...go(i + x, Math.max(mm, x), (p + 1) % k).gains];
      gains[p] += pre[i + x] - pre[i];
      const rival = Math.max(...gains.filter((_, q) => q !== p));
      if (!best || gains[p] > best.gains[p] || (gains[p] === best.gains[p] && rival < bestRival)) {
        best = { gains, count: x };
        bestRival = rival;
      }
    }
    memo.set(key, best!);
    return best!;
  };
  return go(0, m, mover);
}

const sumOf = (row: readonly number[], from: number, count: number): number => row.slice(from, from + count).reduce((a, b) => a + b, 0);

/** one-step lookahead: my take minus the most the next player can take right after */
function lookahead(row: readonly number[], m: number, rand: () => number): number {
  const max = Math.min(2 * m, row.length);
  let best: number[] = [];
  let bestV = -Infinity;
  for (let x = 1; x <= max; x++) {
    const v = sumOf(row, 0, x) - sumOf(row, x, 2 * Math.max(m, x));
    if (v > bestV) [best, bestV] = [[x], v];
    else if (v === bestV) best.push(x);
  }
  return best[Math.floor(rand() * best.length)];
}

/** Normal: half random, half the biggest take; Hard: the exact move about 70% of the time, else a one-step lookahead; Expert: max-n (exact with 2) */
export function pickCount(row: readonly number[], m: number, k: number, mover: number, level: BotLevel, rand: () => number): number {
  const max = Math.min(2 * m, row.length);
  if (max <= 1) return 1;
  if (level === 'normal') return rand() < 0.5 ? 1 + Math.floor(rand() * max) : max;
  if (level === 'hard' && rand() >= 0.7) return lookahead(row, m, rand);
  return solvePiles(row, m, k, mover).count || 1;
}

/** a bot's (or a timed-out person's) take, from what everyone sees */
export function decide(g: StoneRowGame, botId: string, level: BotLevel, rand: () => number): StoneRowMoveInput {
  const still = g.alive();
  const mover = Math.max(0, still.indexOf(botId));
  return { type: 'take', count: pickCount(g.row, g.m, Math.max(1, still.length), mover, level, rand) };
}
