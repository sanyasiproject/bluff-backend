// Domineering both ways (anyone lays down or across) is impartial: the empty regions add up by their Grundy values (pure).
import { domineeringCornerCells } from '../../types.js';

/** regions up to this many squares are solved exactly (Grundy values cached by shape) */
export const CRAM_EXACT = 12;
const MEMO_CAP = 50_000;
// [dominoes only, with corners]: a region's shape key → its Grundy value
const memo = [new Map<string, number>(), new Map<string, number>()];

// a region: its squares on an 8-wide local grid (top row and left column used), as two 32-bit halves
type Mask = [number, number];

/** new regions one decision may solve (the rest count as unsolved) */
export interface CramBudget {
  left: number;
}
class OutOfBudget extends Error {}

const has = (m: Mask, i: number): boolean => ((i < 32 ? m[0] >>> i : m[1] >>> (i - 32)) & 1) === 1;
const without = (m: Mask, cells: number[]): Mask => {
  let [lo, hi] = m;
  for (const i of cells) {
    if (i < 32) lo &= ~(1 << i);
    else hi &= ~(1 << (i - 32));
  }
  return [lo >>> 0, hi >>> 0];
};

// every L corner of the local grid: its 3 squares (from the shared domineeringCornerCells)
const LOCAL_CORNERS: number[][] = [];
for (let cell = 0; cell < 64; cell++) {
  for (const k of [0, 1, 2, 3] as const) {
    const sq = domineeringCornerCells(8, cell, k);
    if (sq) LOCAL_CORNERS.push(sq);
  }
}

/** squares (row, col) moved to the top-left corner of an 8-wide grid */
function normal(cells: [number, number][]): Mask {
  let r0 = 8;
  let c0 = 8;
  for (const [r, c] of cells) {
    if (r < r0) r0 = r;
    if (c < c0) c0 = c;
  }
  let lo = 0;
  let hi = 0;
  for (const [r, c] of cells) {
    const i = (r - r0) * 8 + (c - c0);
    if (i < 32) lo |= 1 << i;
    else hi |= 1 << (i - 32);
  }
  return [lo >>> 0, hi >>> 0];
}

// the connected parts of a local region, each moved to the corner
function parts(m: Mask): Mask[] {
  const seen = new Set<number>();
  const out: Mask[] = [];
  for (let s = 0; s < 64; s++) {
    if (!has(m, s) || seen.has(s)) continue;
    const cells: [number, number][] = [];
    const stack = [s];
    seen.add(s);
    while (stack.length > 0) {
      const i = stack.pop()!;
      cells.push([i >> 3, i & 7]);
      for (const j of [i - 8, i + 8, (i & 7) > 0 ? i - 1 : -1, (i & 7) < 7 ? i + 1 : -1]) {
        if (j >= 0 && j < 64 && has(m, j) && !seen.has(j)) {
          seen.add(j);
          stack.push(j);
        }
      }
    }
    if (cells.length > 1) out.push(normal(cells));
  }
  return out;
}

/** a connected region's Grundy value (mex over every domino either way, and every corner when on); throws OutOfBudget */
export function grundyOf(m: Mask, corners: boolean, budget: CramBudget = { left: Infinity }): number {
  const cache = memo[corners ? 1 : 0];
  const key = `${m[0]}:${m[1]}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (budget.left-- <= 0) throw new OutOfBudget();
  const seen = new Set<number>();
  const after = (cells: number[]) => {
    let x = 0;
    for (const p of parts(without(m, cells))) x ^= grundyOf(p, corners, budget);
    seen.add(x);
  };
  for (let i = 0; i < 64; i++) {
    if (!has(m, i)) continue;
    if (i + 8 < 64 && has(m, i + 8)) after([i, i + 8]);
    if ((i & 7) < 7 && has(m, i + 1)) after([i, i + 1]);
  }
  if (corners) for (const sq of LOCAL_CORNERS) if (has(m, sq[0]) && has(m, sq[1]) && has(m, sq[2])) after(sq);
  let g = 0;
  while (seen.has(g)) g++;
  if (cache.size >= MEMO_CAP) cache.clear();
  cache.set(key, g);
  return g;
}

/** the board's empty regions: XOR of the small ones' Grundy values, and how many are too big (or new past the budget) to solve */
export function cramValue(occ: ArrayLike<number>, n: number, corners: boolean, budget: CramBudget = { left: Infinity }): { x: number; open: number } {
  const seen = new Uint8Array(n * n);
  let x = 0;
  let open = 0;
  for (let s = 0; s < n * n; s++) {
    if (occ[s] || seen[s]) continue;
    const cells: [number, number][] = [];
    const stack = [s];
    seen[s] = 1;
    while (stack.length > 0) {
      const i = stack.pop()!;
      const c = i % n;
      cells.push([(i - c) / n, c]);
      for (const j of [i - n, i + n, c > 0 ? i - 1 : -1, c < n - 1 ? i + 1 : -1]) {
        if (j >= 0 && j < n * n && !occ[j] && !seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    if (cells.length < 2) continue;
    if (cells.length > CRAM_EXACT) open++;
    else {
      try {
        x ^= grundyOf(normal(cells), corners, budget);
      } catch (e) {
        if (!(e instanceof OutOfBudget)) throw e;
        open++;
      }
    }
  }
  return { x, open };
}
