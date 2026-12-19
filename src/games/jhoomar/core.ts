// Jhoomar helpers shared by the rules and the bots: the fair chandelier layout and a fast position for search
import type { RandomInt } from '../../rand.js';
import { JHOOMAR_GOLD, JHOOMAR_GRID, type JhoomarBead, type JhoomarThread } from '../../types.js';

/** layouts tried per game; the fairest one is hung */
const TRIES = 40;
/** thread chances: ceiling to a top bead, down to the bead below, across to the right */
const P_CEIL = 0.7;
const P_DOWN = 0.7;
const P_ACROSS = 0.45;

/** a fast copy of the board for rules checks and bot search: threads as typed arrays, beads' threads listed */
export interface JPos {
  /** per bead: seat index, -1 gold */
  owner: Int8Array;
  alive: Uint8Array;
  ta: Int16Array;
  tb: Int16Array;
  tAlive: Uint8Array;
  /** per bead: the threads touching it */
  touch: number[][];
}

export function posOf(beads: readonly JhoomarBead[], threads: readonly JhoomarThread[]): JPos {
  const touch: number[][] = beads.map(() => []);
  threads.forEach((t, k) => {
    if (t.a >= 0) touch[t.a].push(k);
    touch[t.b].push(k);
  });
  return {
    owner: Int8Array.from(beads.map((b) => b.owner)),
    alive: Uint8Array.from(beads.map((b) => (b.alive ? 1 : 0))),
    ta: Int16Array.from(threads.map((t) => t.a)),
    tb: Int16Array.from(threads.map((t) => t.b)),
    tAlive: Uint8Array.from(threads.map((t) => (t.alive ? 1 : 0))),
    touch,
  };
}

export const copyPos = (p: JPos): JPos => ({ owner: p.owner, alive: p.alive.slice(), ta: p.ta, tb: p.tb, tAlive: p.tAlive.slice(), touch: p.touch });

/** alive beads that fall if thread `cut` is snipped (same answer as jhoomarFalls) */
export function fallsOf(p: JPos, cut: number): number[] {
  const n = p.alive.length;
  const hang = new Uint8Array(n);
  const q: number[] = [];
  for (let k = 0; k < p.ta.length; k++) {
    if (p.ta[k] >= 0 || !p.tAlive[k] || k === cut) continue;
    const b = p.tb[k];
    if (p.alive[b] && !hang[b]) {
      hang[b] = 1;
      q.push(b);
    }
  }
  for (let i = 0; i < q.length; i++) {
    const x = q[i];
    for (const k of p.touch[x]) {
      if (!p.tAlive[k] || k === cut) continue;
      const y = p.ta[k] === x ? p.tb[k] : p.ta[k];
      if (y >= 0 && p.alive[y] && !hang[y]) {
        hang[y] = 1;
        q.push(y);
      }
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (p.alive[i] && !hang[i]) out.push(i);
  return out;
}

/** threads a seat may snip: alive threads touching one of its alive beads (same as jhoomarLegal) */
export function legalOf(p: JPos, seat: number): number[] {
  const out: number[] = [];
  for (let k = 0; k < p.ta.length; k++) {
    if (!p.tAlive[k]) continue;
    const a = p.ta[k];
    const b = p.tb[k];
    if ((a >= 0 && p.alive[a] && p.owner[a] === seat) || (p.alive[b] && p.owner[b] === seat)) out.push(k);
  }
  return out;
}

/** snips thread `cut` in place: the fallen beads die, and the snipped thread with every thread touching them */
export function snipPos(p: JPos, cut: number, fell: readonly number[]): void {
  p.tAlive[cut] = 0;
  for (const i of fell) {
    p.alive[i] = 0;
    for (const k of p.touch[i]) p.tAlive[k] = 0;
  }
}

/** what a snip by `seat` scores in the basket game: rival beads +1, gold +2; own beads lost */
export function tallyFell(p: JPos, seat: number, fell: readonly number[]): { gained: number; lost: number; rival: number; gold: number } {
  let rival = 0;
  let gold = 0;
  let lost = 0;
  for (const i of fell) {
    const o = p.owner[i];
    if (o === seat) lost++;
    else if (o < 0) gold++;
    else rival++;
  }
  return { gained: rival + 2 * gold, lost, rival, gold };
}

/** a lattice cell's mirror across the middle column */
const mirror = (cols: number, cell: number): number => {
  const r = Math.floor(cell / cols);
  return r * cols + (cols - 1 - (cell % cols));
};

/** the threads: mirror-symmetric, then repaired so every bead hangs */
function hangThreads(cols: number, rows: number, chance: () => number): JhoomarThread[] {
  const threads: JhoomarThread[] = [];
  const seen = new Set<string>();
  const add = (a: number, b: number) => {
    const [x, y] = a < 0 ? [a, b] : [Math.min(a, b), Math.max(a, b)];
    const key = `${x}:${y}`;
    if (seen.has(key)) return;
    seen.add(key);
    threads.push({ a: x, b: y, alive: true });
  };
  const both = (a: number, b: number) => {
    add(a, b);
    add(a < 0 ? a : mirror(cols, a), mirror(cols, b));
  };
  const half = Math.ceil(cols / 2);
  for (let c = 0; c < half; c++) if (chance() < P_CEIL) both(-1, c);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < half; c++) {
      const i = r * cols + c;
      if (r < rows - 1 && chance() < P_DOWN) both(i, i + cols);
      // across: the pair (c, c+1) mirrors onto (cols-2-c, cols-1-c)
      if (c < cols - 1 && c <= cols - 2 - c && chance() < P_ACROSS) both(i, i + 1);
    }
  }
  // repair: a loose bead gets the thread above it (the ceiling for the top row), top rows first
  for (let guard = 0; guard < cols * rows; guard++) {
    const beads = Array.from({ length: cols * rows }, (_, cell) => ({ cell, owner: 0, alive: true }));
    const p = posOf(beads, threads);
    const fell = fallsOf(p, -1);
    if (fell.length === 0) break;
    const i = fell[0];
    both(i < cols ? -1 : i - cols, i);
  }
  return threads;
}

/** seat owners: with an even count, mirror pairs (0-1, 2-3) swap across the middle; the middle column is gold */
function ownersMirrored(n: number, cols: number, rows: number, rand: RandomInt): number[] | null {
  const gold = JHOOMAR_GOLD[n];
  const midCells = cols % 2 ? rows : 0;
  if ((gold - midCells) % 2 !== 0 || gold < midCells) return null;
  const each = (cols * rows - gold) / n;
  const left: number[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < Math.floor(cols / 2); c++) left.push(r * cols + c);
  const tags: number[] = Array.from({ length: (gold - midCells) / 2 }, () => -1);
  for (let pair = 0; pair < n / 2; pair++) {
    // seat 2p's beads = its own on the left plus its partner's mirrored ones
    const a = Math.floor(each / 2) + (each % 2 ? rand(2) : 0);
    for (let k = 0; k < each; k++) tags.push(k < a ? 2 * pair : 2 * pair + 1);
  }
  if (tags.length !== left.length) return null;
  shuffle(tags, rand);
  const owner = new Array<number>(cols * rows).fill(-1);
  left.forEach((cell, k) => {
    owner[cell] = tags[k];
    owner[mirror(cols, cell)] = tags[k] < 0 ? -1 : tags[k] ^ 1;
  });
  return owner;
}

/** seat owners for an odd count: shuffled (the fairness check picks among the tries) */
function ownersMixed(n: number, cols: number, rows: number, rand: RandomInt): number[] {
  const gold = JHOOMAR_GOLD[n];
  const each = (cols * rows - gold) / n;
  const tags: number[] = Array.from({ length: gold }, () => -1);
  for (let s = 0; s < n; s++) for (let k = 0; k < each; k++) tags.push(s);
  shuffle(tags, rand);
  return tags;
}

function shuffle<T>(a: T[], rand: RandomInt): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
}

/** how uneven a layout is for the seats: opening snips, best opening haul, how much rivals can drop, how deep the beads hang */
export function unfairness(n: number, beads: readonly JhoomarBead[], threads: readonly JhoomarThread[]): number {
  const p = posOf(beads, threads);
  const legal = new Array<number>(n).fill(0);
  const best = new Array<number>(n).fill(0);
  const exposed = new Array<number>(n).fill(0);
  const depth = new Array<number>(n).fill(0);
  const cols = (JHOOMAR_GRID[n] ?? JHOOMAR_GRID[2])[0];
  beads.forEach((b) => {
    if (b.owner >= 0) depth[b.owner] += Math.floor(b.cell / cols);
  });
  for (let s = 0; s < n; s++) {
    const mine = legalOf(p, s);
    legal[s] = mine.length;
    for (const k of mine) {
      const t = tallyFell(p, s, fallsOf(p, k));
      best[s] = Math.max(best[s], t.gained - t.lost);
    }
  }
  for (let k = 0; k < threads.length; k++) {
    const fell = fallsOf(p, k);
    for (const i of fell) if (p.owner[i] >= 0) exposed[p.owner[i]]++;
  }
  const spread = (v: number[], scale: number) => (Math.max(...v) - Math.min(...v)) / scale;
  return spread(legal, 2) + spread(best, 1) + spread(exposed, 4) + spread(depth, 6);
}

/** the chandelier for n seats: the fairest of a few mirror-symmetric tries; every bead hangs at the start */
export function jhoomarLayout(n: number, rand: RandomInt): { cols: number; rows: number; beads: JhoomarBead[]; threads: JhoomarThread[] } {
  const [cols, rows] = JHOOMAR_GRID[n] ?? JHOOMAR_GRID[2];
  const chance = () => rand(1_000_000) / 1_000_000;
  let pick: { beads: JhoomarBead[]; threads: JhoomarThread[]; bad: number } | null = null;
  for (let t = 0; t < TRIES; t++) {
    const threads = hangThreads(cols, rows, chance);
    const owner = (n % 2 === 0 ? ownersMirrored(n, cols, rows, rand) : null) ?? ownersMixed(n, cols, rows, rand);
    const beads = owner.map((o, cell) => ({ cell, owner: o, alive: true }));
    const bad = unfairness(n, beads, threads);
    if (!pick || bad < pick.bad) pick = { beads, threads, bad };
  }
  return { cols, rows, beads: pick!.beads, threads: pick!.threads };
}
