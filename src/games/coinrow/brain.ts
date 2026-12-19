import type { BotLevel, CoinRowMoveInput } from '../../types.js';
import type { CoinRowGame } from './game.js';

export type CoinTake = { end: 'left' | 'right'; count: number };

/** every take from a row of `len` coins (taking the whole row counts once, from the left) */
export function coinTakes(len: number, takeMax: number): CoinTake[] {
  const out: CoinTake[] = [];
  for (let c = 1; c <= Math.min(takeMax, len); c++) {
    out.push({ end: 'left', count: c });
    if (c < len) out.push({ end: 'right', count: c });
  }
  return out;
}

const gainOf = (row: readonly number[], m: CoinTake): number => {
  const vs = m.end === 'left' ? row.slice(0, m.count) : row.slice(row.length - m.count);
  return vs.reduce((a, b) => a + b, 0);
};

const after = (row: readonly number[], m: CoinTake): number[] => (m.end === 'left' ? row.slice(m.count) : row.slice(0, row.length - m.count));

/**
 * max-n over the row: k players in turn from `mover`, each maximising their own gain (ties: the smallest best rival gain).
 * With 2 players the sum is fixed, so this is exact minimax on the margin. Memoised on (left, right, mover): at most 18 coins.
 */
export function solveRow(row: readonly number[], takeMax: number, k: number, mover: number): { gains: number[]; move: CoinTake | null } {
  const n = row.length;
  const pre = [0];
  for (const v of row) pre.push(pre[pre.length - 1] + v);
  const memo = new Map<number, { gains: number[]; move: CoinTake | null }>();
  const go = (i: number, j: number, m: number): { gains: number[]; move: CoinTake | null } => {
    if (i >= j) return { gains: new Array<number>(k).fill(0), move: null };
    const key = (i * (n + 1) + j) * k + m;
    const hit = memo.get(key);
    if (hit) return hit;
    let best: { gains: number[]; move: CoinTake | null } | null = null;
    let bestRival = Infinity;
    for (const mv of coinTakes(j - i, takeMax)) {
      const [ni, nj, got] = mv.end === 'left' ? [i + mv.count, j, pre[i + mv.count] - pre[i]] : [i, j - mv.count, pre[j] - pre[j - mv.count]];
      const gains = [...go(ni, nj, (m + 1) % k).gains];
      gains[m] += got;
      const rival = Math.max(...gains.filter((_, p) => p !== m));
      if (!best || gains[m] > best.gains[m] || (gains[m] === best.gains[m] && rival < bestRival)) {
        best = { gains, move: mv };
        bestRival = rival;
      }
    }
    memo.set(key, best!);
    return best!;
  };
  return go(0, n, mover);
}

/** one-step lookahead: my take minus the next player's best take after it */
function lookahead(row: readonly number[], takeMax: number, rand: () => number): CoinTake {
  let best: CoinTake[] = [];
  let bestV = -Infinity;
  for (const m of coinTakes(row.length, takeMax)) {
    const rest = after(row, m);
    const reply = Math.max(0, ...coinTakes(rest.length, takeMax).map((r) => gainOf(rest, r)));
    const v = gainOf(row, m) - reply;
    if (v > bestV) [best, bestV] = [[m], v];
    else if (v === bestV) best.push(m);
  }
  return best[Math.floor(rand() * best.length)];
}

/** the biggest take now (ties at random) */
function greedy(row: readonly number[], takeMax: number, rand: () => number): CoinTake {
  const ms = coinTakes(row.length, takeMax);
  const top = Math.max(...ms.map((m) => gainOf(row, m)));
  const best = ms.filter((m) => gainOf(row, m) === top);
  return best[Math.floor(rand() * best.length)];
}

/** Normal: half random, half greedy; Hard: the exact move about 70% of the time, else a one-step lookahead; Expert: max-n (exact with 2) */
export function pickTake(row: readonly number[], takeMax: number, k: number, mover: number, level: BotLevel, rand: () => number): CoinTake {
  const ms = coinTakes(row.length, takeMax);
  if (ms.length === 1) return ms[0];
  if (level === 'normal') return rand() < 0.5 ? ms[Math.floor(rand() * ms.length)] : greedy(row, takeMax, rand);
  if (level === 'hard' && rand() >= 0.7) return lookahead(row, takeMax, rand);
  return solveRow(row, takeMax, k, mover).move ?? ms[0];
}

/** a bot's (or a timed-out person's) take, from what everyone sees */
export function decide(g: CoinRowGame, botId: string, level: BotLevel, rand: () => number): CoinRowMoveInput {
  const still = g.alive();
  const mover = Math.max(0, still.indexOf(botId));
  const m = pickTake(g.row, g.takeMax, Math.max(1, still.length), mover, level, rand);
  return { type: 'take', end: m.end, count: m.count as 1 | 2 };
}
