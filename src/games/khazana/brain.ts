// Khazana Khoj bots: they reason only from their own view (their tip, every mark, the public tips).
import { KHAZANA_DRIVE, KHAZANA_REACH, type BotLevel, type KhazanaMoveInput, type KhazanaView } from '../../types.js';
import { CELLS, around, dist } from './map.js';
import { openMask, optionsOf, possibleOf, rivalsOf, seenOf, type Seen } from './reason.js';
import { andMask, countMask, hasCell, tipMask, type Mask } from './tips.js';

type Rand = () => number;

/** by level: when to dig (the best cell's odds), how many worlds to weigh asks on, the leak cost and the pull toward likely cells */
export const KHAZANA_BOT = {
  hard: { dig: 0.4, sample: 600, leakCost: 0, pull: 0.15 },
  expert: { dig: 0.5, sample: 2500, leakCost: 0.2, pull: 0.3 },
} as const;

/** Normal digs once this few cells are left by the helper's reckoning */
export const NORMAL_DIG_AT = 3;

const pickOf = <T>(xs: T[], rand: Rand): T => xs[Math.floor(rand() * xs.length)];

/** the ways the hidden tips could be (one tip per rival, all different, fitting every mark); every (world, meeting cell) pair counts alike. The "exactly one cell" rule is left out on purpose: it gives 2-player games away at once */
export interface Worlds {
  rivals: string[];
  /** each pool tip's cells */
  masks: Mask[];
  /** world w's tip for rivals[k] (a pool index) at w * rivals.length + k */
  picks: number[];
  /** world w's meeting cells */
  meet: Mask[];
  /** each cell's odds of holding the treasure */
  odds: Float64Array;
}

/** calls f for every cell in a mask */
function forCells(m: Mask, f: (cell: number) => void): void {
  for (let i = 0; i < 3; i++) {
    let x = m[i];
    while (x !== 0) {
      const low = x & -x;
      f(i * 32 + 31 - Math.clz32(low));
      x = (x ^ low) >>> 0;
    }
  }
}

/** every world that fits what this hunter sees (cut short after a node budget; options shuffled so the cut is fair) */
export function worldsOf(s: Seen, rand: Rand, budget = 60_000): Worlds {
  const rivals = rivalsOf(s);
  const opts = rivals.map((r) => {
    const o = optionsOf(s, r);
    for (let i = o.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [o[i], o[j]] = [o[j], o[i]];
    }
    return o;
  });
  // fewest options first: the search cuts dead ends sooner
  const byFew = rivals.map((_, k) => k).sort((a, b) => opts[a].length - opts[b].length);
  const masks = s.pool.map((id) => tipMask(s.map, id));
  const picks: number[] = [];
  const meet: Mask[] = [];
  const chosen = new Array<number>(rivals.length).fill(-1);
  let nodes = 0;
  const walk = (depth: number, acc: Mask): void => {
    if (depth === byFew.length) {
      for (const k of rivals.keys()) picks.push(chosen[k]);
      meet.push(acc);
      return;
    }
    const k = byFew[depth];
    for (const o of opts[k]) {
      if (nodes++ > budget) return;
      if (chosen.includes(o)) continue;
      const next = andMask(acc, masks[o]);
      if (countMask(next) === 0) continue;
      chosen[k] = o;
      walk(depth + 1, next);
      chosen[k] = -1;
    }
  };
  walk(0, andMask(tipMask(s.map, s.myTip), openMask(s.marks)));
  const odds = new Float64Array(CELLS);
  let total = 0;
  for (const m of meet) {
    total += countMask(m);
    forCells(m, (c) => odds[c]++);
  }
  if (total > 0) for (let c = 0; c < CELLS; c++) odds[c] /= total;
  return { rivals, masks, picks, meet, odds };
}

const entropy = (counts: Float64Array, total: number): number => {
  if (total <= 0) return 0;
  let h = 0;
  for (const n of counts) if (n > 0) h -= (n / total) * Math.log2(n / total);
  return h;
};

/** one rival's possible tips, each with its (world, cell) pairs per cell, over a sample of worlds */
export interface RivalShares {
  n: number;
  all: Float64Array;
  h: number;
  byTip: Map<number, { n: number; odds: Float64Array }>;
}

export function sharesOf(w: Worlds, k: number, sample: number[]): RivalShares {
  const R = w.rivals.length;
  const byTip = new Map<number, { n: number; odds: Float64Array }>();
  const all = new Float64Array(CELLS);
  let n = 0;
  for (const i of sample) {
    const t = w.picks[i * R + k];
    let e = byTip.get(t);
    if (!e) byTip.set(t, (e = { n: 0, odds: new Float64Array(CELLS) }));
    const size = countMask(w.meet[i]);
    e.n += size;
    n += size;
    const odds = e.odds;
    forCells(w.meet[i], (c) => {
      odds[c]++;
      all[c]++;
    });
  }
  return { n, all, h: entropy(all, n), byTip };
}

/** what asking a rival about a cell is worth: the treasure's entropy it removes, the chance of a no, and how evenly it splits the worlds */
export function askWorth(r: RivalShares, masks: Mask[], cell: number): { gain: number; pNo: number; balance: number } {
  if (r.n === 0) return { gain: 0, pNo: 0.5, balance: 0 };
  const yes = new Float64Array(CELLS);
  let y = 0;
  for (const [t, e] of r.byTip) {
    if (!hasCell(masks[t], cell)) continue;
    y += e.n;
    for (let c = 0; c < CELLS; c++) yes[c] += e.odds[c];
  }
  const no = r.all.map((x, c) => Math.max(0, x - yes[c]));
  const gain = r.h - (y / r.n) * entropy(yes, y) - ((r.n - y) / r.n) * entropy(no, r.n - y);
  return { gain, pNo: (r.n - y) / r.n, balance: (2 * Math.min(y, r.n - y)) / r.n };
}

/** where to drive so the cell is within reach: stay if it already is, else the drive spot nearest the likely cells */
export function driveFor(jeep: number, cell: number, odds?: Float64Array): number | undefined {
  if (dist(jeep, cell) <= KHAZANA_REACH) return jeep;
  const spots = around(jeep, KHAZANA_DRIVE).filter((d) => dist(d, cell) <= KHAZANA_REACH);
  if (spots.length === 0) return undefined;
  if (!odds) return spots[0];
  return spots.reduce((a, b) => (spread(b, odds) < spread(a, odds) ? b : a));
}

/** the odds-weighted distance from a spot to the treasure */
function spread(d: number, odds: Float64Array): number {
  let e = 0;
  for (let c = 0; c < CELLS; c++) if (odds[c] > 0) e += odds[c] * dist(d, c);
  return e;
}

type Marked = Set<string>;
const key = (p: string, c: number): string => `${p}|${c}`;

const diggable = (s: Seen, c: number): boolean =>
  !s.marks.some((m) => m.cell === c && m.kind === 'no') && hasCell(tipMask(s.map, s.myTip), c);

const askMove = (cell: number, of: string, d: number, jeep: number): KhazanaMoveInput =>
  d === jeep ? { type: 'ask', cell, of } : { type: 'ask', cell, of, jeep: d };

const digMove = (cell: number, d: number, jeep: number): KhazanaMoveInput => (d === jeep ? { type: 'dig', cell } : { type: 'dig', cell, jeep: d });

/** a bot's move (or a timed-out person's), from that player's own view only */
export function decide(v: KhazanaView, me: string, level: BotLevel, rand: Rand): KhazanaMoveInput {
  const s = seenOf(v, me);
  const jeep = v.jeeps[me];
  // not hunting: nothing is legal
  if (!s || jeep === undefined) return { type: 'leak', cell: 0 };
  const marked: Marked = new Set(s.marks.map((m) => key(m.playerId, m.cell)));
  if (v.step === 'leak') return leakMove(s, marked, level, rand);
  const move = level === 'normal' ? normalMove(s, jeep, marked, rand) : smartMove(s, jeep, marked, level, rand);
  return move ?? anyMove(s, jeep, marked, rand) ?? { type: 'dig', cell: jeep };
}

/** Normal: digs once the helper's cells are few, else asks fairly randomly near its jeep */
function normalMove(s: Seen, jeep: number, marked: Marked, rand: Rand): KhazanaMoveInput | null {
  const poss = possibleOf(s);
  if (poss.length > 0 && poss.length <= NORMAL_DIG_AT) {
    const near = poss.filter((c) => driveFor(jeep, c) !== undefined && diggable(s, c));
    if (near.length > 0) {
      const c = pickOf(near, rand);
      return digMove(c, driveFor(jeep, c)!, jeep);
    }
  }
  // half the time toward the possible cells, a quarter anywhere near, else stay
  const spots = around(jeep, KHAZANA_DRIVE);
  let d = jeep;
  const r = rand();
  if (r < 0.5 && poss.length > 0) {
    const far = (x: number) => poss.reduce((a, c) => a + dist(x, c), 0);
    d = spots.reduce((a, b) => (far(b) < far(a) ? b : a));
  } else if (r < 0.75) d = pickOf(spots, rand);
  const rivals = s.active.filter((p) => p !== s.me);
  const reach = around(d, KHAZANA_REACH);
  const likely = reach.filter((c) => poss.includes(c));
  const cells = rand() < 0.7 && likely.length > 0 ? likely : reach;
  const asks = cells.flatMap((c) => rivals.filter((p) => !marked.has(key(p, c))).map((p) => ({ c, p })));
  if (asks.length === 0) return null;
  const a = pickOf(asks, rand);
  return askMove(a.c, a.p, d, jeep);
}

/** Hard and Expert: weigh every world that fits; dig the likeliest cell when its odds are good, else the ask that tells the most */
function smartMove(s: Seen, jeep: number, marked: Marked, level: BotLevel, rand: Rand): KhazanaMoveInput | null {
  const cfg = KHAZANA_BOT[level === 'expert' ? 'expert' : 'hard'];
  const w = worldsOf(s, rand);
  if (w.meet.length === 0) return normalMove(s, jeep, marked, rand);
  let best = 0;
  for (let c = 0; c < CELLS; c++) if (w.odds[c] > w.odds[best]) best = c;
  if (w.odds[best] >= cfg.dig - 1e-9 && diggable(s, best)) {
    const d = driveFor(jeep, best, w.odds);
    if (d !== undefined) return digMove(best, d, jeep);
  }
  // the worlds the asks are weighed on (a random sample when there are many)
  let sample = w.meet.map((_, i) => i);
  if (sample.length > cfg.sample) {
    for (let i = 0; i < cfg.sample; i++) {
      const j = i + Math.floor(rand() * (sample.length - i));
      [sample[i], sample[j]] = [sample[j], sample[i]];
    }
    sample = sample.slice(0, cfg.sample);
  }
  const active = new Set(s.active);
  const shares = w.rivals.map((r, k) => (active.has(r) ? sharesOf(w, k, sample) : null));
  const worth = new Map<number, { score: number; of: string }>();
  for (const c of around(jeep, KHAZANA_DRIVE + KHAZANA_REACH)) {
    w.rivals.forEach((r, k) => {
      const sh = shares[k];
      if (!sh || marked.has(key(r, c))) return;
      const a = askWorth(sh, w.masks, c);
      // a hair of noise breaks ties at random
      const score = (level === 'expert' ? a.gain - cfg.leakCost * a.pNo : a.balance) + rand() * 1e-6;
      if (score > (worth.get(c)?.score ?? -Infinity)) worth.set(c, { score, of: r });
    });
  }
  // where to stand: the best ask in reach, pulled toward the likely cells for the next dig
  let pick: { d: number; c: number; of: string; total: number } | null = null;
  for (const d of around(jeep, KHAZANA_DRIVE)) {
    let mass = 0;
    for (const c of around(d, KHAZANA_DRIVE + KHAZANA_REACH)) mass += w.odds[c];
    const pos = cfg.pull * (mass - 0.1 * spread(d, w.odds));
    for (const c of around(d, KHAZANA_REACH)) {
      const a = worth.get(c);
      if (!a) continue;
      const total = a.score + pos + rand() * 1e-6;
      if (!pick || total > pick.total) pick = { d, c, of: a.of, total };
    }
  }
  return pick ? askMove(pick.c, pick.of, pick.d, jeep) : null;
}

/** after a "no": a cell my tip rules out; Hard and Expert pick the one that gives away the least about my tip */
function leakMove(s: Seen, marked: Marked, level: BotLevel, rand: Rand): KhazanaMoveInput {
  const mine = tipMask(s.map, s.myTip);
  const cells: number[] = [];
  for (let c = 0; c < CELLS; c++) if (!hasCell(mine, c) && !marked.has(key(s.me, c))) cells.push(c);
  if (cells.length === 0) return { type: 'leak', cell: 0 };
  if (level === 'normal') return { type: 'leak', cell: pickOf(cells, rand) };
  // my tip as the others can narrow it down: pool tips that fit my marks
  const taken = new Set(Object.values(s.known));
  const myMarks = s.marks.filter((m) => m.playerId === s.me);
  const masks = s.pool
    .filter((id) => !taken.has(id))
    .map((id) => tipMask(s.map, id))
    .filter((m) => myMarks.every((k) => hasCell(m, k.cell) === (k.kind === 'yes')));
  // Expert also prefers a cell already ruled out, which tells nobody anything about the treasure
  const closed = new Set(s.marks.filter((m) => m.kind === 'no').map((m) => m.cell));
  const cost = (c: number) => masks.filter((m) => hasCell(m, c)).length + (level === 'expert' && !closed.has(c) ? 0.5 : 0);
  const costs = cells.map(cost);
  const low = Math.min(...costs);
  return { type: 'leak', cell: pickOf(cells.filter((_, i) => costs[i] <= low + 1e-9), rand) };
}

/** any legal ask or dig (the last resort) */
function anyMove(s: Seen, jeep: number, marked: Marked, rand: Rand): KhazanaMoveInput | null {
  const rivals = s.active.filter((p) => p !== s.me);
  const moves: KhazanaMoveInput[] = [];
  for (const d of around(jeep, KHAZANA_DRIVE)) {
    for (const c of around(d, KHAZANA_REACH)) {
      for (const p of rivals) if (!marked.has(key(p, c))) moves.push(askMove(c, p, d, jeep));
      if (diggable(s, c)) moves.push(digMove(c, d, jeep));
    }
  }
  return moves.length > 0 ? pickOf(moves, rand) : null;
}
