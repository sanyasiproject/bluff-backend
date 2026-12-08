import type { AnkOp, AnkStep } from '../../types.js';

/** every value reachable from the numbers, and a way to build each */
export interface AnkSolved {
  nums: number[];
  /** value -> the group (bit mask over nums) of its shortest build */
  values: Map<number, number>;
}

/** per group of numbers (bit mask), every value it makes using all of them */
type Table = Set<number>[];

const bits = (m: number): number => {
  let c = 0;
  for (let x = m; x; x &= x - 1) c++;
  return c;
};

/** above this a value is further from any target (999 at most) than a plain number (1 at least) */
const TOP = 2_000;

// tables kept by solve() so stepsFor() can rebuild without solving again
const tables = new WeakMap<AnkSolved, Table>();

// the last solve, so a round's draw and its bots share one search
let last: AnkSolved | null = null;

/** every value reachable with + − × ÷ (whole numbers, never below zero), memoised over groups of numbers */
export function solve(nums: readonly number[]): AnkSolved {
  if (last && last.nums.length === nums.length && last.nums.every((x, i) => x === nums[i])) return last;
  last = search(nums);
  return last;
}

function search(nums: readonly number[]): AnkSolved {
  const n = nums.length;
  const full = (1 << n) - 1;
  const table: Table = Array.from({ length: full + 1 }, () => new Set<number>());
  for (let i = 0; i < n; i++) table[1 << i].add(nums[i]);
  const masks = Array.from({ length: full }, (_, k) => k + 1).sort((a, b) => bits(a) - bits(b) || a - b);
  for (const m of masks) {
    if (bits(m) < 2) continue;
    const out = table[m];
    // with every number used nothing builds further: values past TOP are never the closest to a target
    const cap = m === full ? TOP : Infinity;
    // each split of m into two groups, once
    for (let a = (m - 1) & m; a > 0; a = (a - 1) & m) {
      const b = m ^ a;
      if (a < b) continue;
      for (const x of table[a]) {
        for (const y of table[b]) {
          const hi = x >= y ? x : y;
          const lo = x >= y ? y : x;
          if (hi + lo <= cap) out.add(hi + lo);
          if (lo !== 1 && hi * lo <= cap) out.add(hi * lo);
          // 0 and a value the smaller group already makes never help
          if (hi !== lo && hi - lo !== lo) out.add(hi - lo);
          if (lo > 1 && hi % lo === 0 && hi / lo !== lo) out.add(hi / lo);
        }
      }
    }
  }
  const values = new Map<number, number>();
  for (const m of masks) for (const v of table[m]) if (!values.has(v)) values.set(v, m);
  const solved: AnkSolved = { nums: [...nums], values };
  tables.set(solved, table);
  return solved;
}

/** one way group m makes v from two smaller groups: [left group, left value, op, right group, right value] */
function split(table: Table, m: number, v: number): [number, number, AnkOp, number, number] | null {
  for (let a = (m - 1) & m; a > 0; a = (a - 1) & m) {
    const b = m ^ a;
    const right = table[b];
    for (const x of table[a]) {
      if (v - x >= 0 && right.has(v - x)) return [a, x, '+', b, v - x];
      if (x > 0 && v % x === 0 && right.has(v / x)) return [a, x, '*', b, v / x];
      if (x - v >= 0 && right.has(x - v)) return [a, x, '-', b, x - v];
      if (v > 0 && x % v === 0 && x / v > 0 && right.has(x / v)) return [a, x, '/', b, x / v];
    }
  }
  return null;
}

/** the steps that build value v and the index of the value to give, or null when v is out of reach */
export function stepsFor(s: AnkSolved, v: number): { steps: AnkStep[]; answer: number } | null {
  const table = tables.get(s);
  const mask = s.values.get(v);
  if (!table || mask === undefined) return null;
  const steps: AnkStep[] = [];
  const build = (m: number, x: number): number => {
    if (bits(m) === 1) return Math.log2(m);
    const [lm, lv, op, rm, rv] = split(table, m, x)!;
    const a = build(lm, lv);
    const b = build(rm, rv);
    steps.push({ a, op, b });
    return s.nums.length + steps.length - 1;
  };
  const answer = build(mask, v);
  return { steps, answer };
}

/** the reachable value nearest the target (the target itself when reachable; ties: the lower) */
export function closest(s: AnkSolved, target: number, skipExact = false): number | null {
  let best: number | null = null;
  for (const v of s.values.keys()) {
    const d = Math.abs(v - target);
    if (skipExact && d === 0) continue;
    if (best === null || d < Math.abs(best - target) || (d === Math.abs(best - target) && v < best)) best = v;
  }
  return best;
}

/** reachable values whose distance from the target is in [lo, hi], in a stable order */
export function within(s: AnkSolved, target: number, lo: number, hi: number): number[] {
  const out: number[] = [];
  for (const v of s.values.keys()) {
    const d = Math.abs(v - target);
    if (d >= lo && d <= hi) out.push(v);
  }
  return out.sort((a, b) => a - b);
}
