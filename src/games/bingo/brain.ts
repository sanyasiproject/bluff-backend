import { BINGO_GOAL, BINGO_LINES, BINGO_MAX, type BingoMoveInput, type BingoView, type BotLevel } from '../../types.js';

/** the lines through each cell (indexes into BINGO_LINES) */
const LINES_AT: number[][] = Array.from({ length: BINGO_MAX }, (_, c) => BINGO_LINES.flatMap((l, i) => (l.includes(c) ? [i] : [])));

/** Normal calls a random number this often */
const NORMAL_RANDOM = 0.4;

/** marked cells per line of my grid with these numbers called */
function markedPerLine(grid: readonly number[], called: ReadonlySet<number>): number[] {
  return BINGO_LINES.map((l) => l.reduce((s, c) => s + (called.has(grid[c]) ? 1 : 0), 0));
}

/** a number's worth to my grid: +100 per line it completes, plus the square of each of its lines' marks */
export function bingoScore(grid: readonly number[], marked: readonly number[], num: number): number {
  const at = grid.indexOf(num);
  if (at < 0) return 0;
  let s = 0;
  for (const li of LINES_AT[at]) {
    const m = marked[li];
    if (m === 4) s += 100;
    s += m * m;
  }
  return s;
}

/** each line as a bitmask of grid cells */
const LINE_MASKS = BINGO_LINES.map((l) => l.reduce((m, c) => m | (1 << c), 0));

/** every set of BINGO_GOAL lines, as a cell bitmask */
const GOAL_SETS: number[] = (() => {
  const out: number[] = [];
  const pick = (from: number, left: number, mask: number) => {
    if (left === 0) return void out.push(mask);
    for (let i = from; i <= LINE_MASKS.length - left; i++) pick(i + 1, left - 1, mask | LINE_MASKS[i]);
  };
  pick(0, BINGO_GOAL, 0);
  return out;
})();

const bits = (x: number): number => {
  let n = 0;
  for (let v = x; v; v &= v - 1) n++;
  return n;
};

/** Expert: fewest numbers still needed for 5 lines, then how many ways reach it, then the plain score */
function expertKey(grid: readonly number[], marked: readonly number[], hit: number, num: number): [number, number, number] {
  const at = grid.indexOf(num);
  const after = hit | (1 << at);
  let need = Infinity;
  let ways = 0;
  for (const set of GOAL_SETS) {
    const d = bits(set & ~after);
    if (d < need) {
      need = d;
      ways = 1;
    } else if (d === need) ways++;
  }
  return [-need, ways, bingoScore(grid, marked, num)];
}

/** a strictly higher key, compared left to right */
function better(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== (b[i] ?? -Infinity)) return a[i] > (b[i] ?? -Infinity);
  }
  return false;
}

/** the number a bot calls from its own grid and the called numbers only */
export function pickCall(view: BingoView, level: BotLevel, rand: () => number): number {
  const grid = view.mine ?? [];
  const called = new Set(view.called);
  const open = Array.from({ length: BINGO_MAX }, (_, i) => i + 1).filter((n) => !called.has(n));
  if (open.length === 0 || grid.length !== BINGO_MAX) return open[0] ?? 1;
  if (level === 'normal' && rand() < NORMAL_RANDOM) return open[Math.floor(rand() * open.length)];
  const marked = markedPerLine(grid, called);
  const hit = grid.reduce((m, v, c) => (called.has(v) ? m | (1 << c) : m), 0);
  let best = open[0];
  let bestKey: number[] = [-Infinity];
  for (const n of open) {
    // ties go to the lower number (open is ascending, so only a strictly better key wins)
    const key = level === 'expert' ? expertKey(grid, marked, hit, n) : [bingoScore(grid, marked, n)];
    if (better(key, bestKey)) {
      best = n;
      bestKey = key;
    }
  }
  return best;
}

/** a bot's move from its own view: get ready during setup, else call a number */
export function decide(view: BingoView, botId: string, level: BotLevel, rand: () => number): BingoMoveInput {
  if (view.phase === 'setup') return { type: 'ready' };
  if (view.turnId !== botId) return { type: 'ready' };
  return { type: 'call', num: pickCall(view, level, rand) };
}
