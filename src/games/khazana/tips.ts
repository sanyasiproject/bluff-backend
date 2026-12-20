// Khazana Khoj's tips: ids, plain words, which cells each one allows (as bit masks) and the deal.
import type { RandomInt } from '../../rand.js';
import { KHAZANA_TERRAINS, khazanaTipAllows } from '../../types.js';
import { CELLS, shuffle, type KhazanaMap } from './map.js';

/** a dealt tip allows between 15% and 65% of the map */
export const TIP_MIN = 12;
export const TIP_MAX = 52;

/** the cells a tip allows: bits 0-31, 32-63 and 64-79 */
export type Mask = [number, number, number];

export const hasCell = (m: Mask, cell: number): boolean => ((m[cell >> 5] >>> (cell & 31)) & 1) === 1;
export const andMask = (a: Mask, b: Mask): Mask => [(a[0] & b[0]) >>> 0, (a[1] & b[1]) >>> 0, (a[2] & b[2]) >>> 0];

function bits32(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

export const countMask = (m: Mask): number => bits32(m[0]) + bits32(m[1]) + bits32(m[2]);

export function maskOf(allowed: (cell: number) => boolean): Mask {
  const m: Mask = [0, 0, 0];
  for (let c = 0; c < CELLS; c++) if (allowed(c)) m[c >> 5] = (m[c >> 5] | (1 << (c & 31))) >>> 0;
  return m;
}

/** every cell */
export const FULL: Mask = maskOf(() => true);

export const cellsOf = (m: Mask): number[] => Array.from({ length: CELLS }, (_, c) => c).filter((c) => hasCell(m, c));

/** every tip id of a mode, in a fixed order: terrains, near a terrain, forts, halts, the rail, map halves; hard adds each one's opposite */
export function allTips(hard: boolean): string[] {
  const base: string[] = [];
  KHAZANA_TERRAINS.forEach((a, i) => KHAZANA_TERRAINS.slice(i + 1).forEach((b) => base.push(`on:${a}:${b}`)));
  for (const t of KHAZANA_TERRAINS) base.push(`on:${t}`);
  for (const d of [1, 2]) for (const t of KHAZANA_TERRAINS) base.push(`near:${t}:${d}`);
  base.push('fort:1', 'fort:2', 'fort:3', 'halt:1', 'halt:2', 'rail:0', 'rail:1', 'rail:2');
  // a half's opposite is the other half, so halves get no "not-" twin
  const halves = ['half:north', 'half:south', 'half:west', 'half:east'];
  return hard ? [...base, ...halves, ...base.map((id) => `not-${id}`)] : [...base, ...halves];
}

const steps = (d: number): string => `${d} step${d === 1 ? '' : 's'}`;

/** what players read */
export function tipText(id: string): string {
  const not = id.startsWith('not-');
  const [kind, a, b] = (not ? id.slice(4) : id).split(':');
  const d = Number(kind === 'near' ? b : a);
  if (kind === 'on') return `${not ? 'Not on' : 'On'} ${b ? `${a} or ${b}` : a}`;
  if (kind === 'near') return `${not ? 'Not within' : 'Within'} ${steps(d)} of ${a}`;
  if (kind === 'fort') return not ? `More than ${steps(d)} from any fort` : `Within ${steps(d)} of a fort`;
  if (kind === 'halt') return not ? `More than ${steps(d)} from any rail halt` : `Within ${steps(d)} of a rail halt`;
  if (kind === 'rail' && d === 0) return not ? 'Off the rail line' : 'On the rail line';
  if (kind === 'rail') return not ? `More than ${steps(d)} from the rail line` : `Within ${steps(d)} of the rail line`;
  return `In the ${a} half of the map`;
}

/** whether a tip allows the treasure on a cell (the shared rule in types.ts, so the apps check the same way) */
function allows(map: KhazanaMap, id: string, cell: number): boolean {
  return khazanaTipAllows(map, id, cell);
}

/** a few maps' masks, so views and bots don't work them out again */
const CACHE = new Map<string, Map<string, Mask>>();
const keyOf = (map: KhazanaMap): string => `${map.terrain.map((t) => t[0]).join('')}|${map.forts.join(',')}|${map.halts.join(',')}|${map.rail.join(',')}`;

/** the same map object finds its masks without building the key */
const BY_MAP = new WeakMap<KhazanaMap, Map<string, Mask>>();

function masksFor(map: KhazanaMap): Map<string, Mask> {
  let masks = BY_MAP.get(map);
  if (masks) return masks;
  const key = keyOf(map);
  masks = CACHE.get(key);
  if (!masks) {
    if (CACHE.size >= 64) CACHE.delete(CACHE.keys().next().value!);
    masks = new Map();
    CACHE.set(key, masks);
  }
  BY_MAP.set(map, masks);
  return masks;
}

export function tipMask(map: KhazanaMap, id: string): Mask {
  const masks = masksFor(map);
  let m = masks.get(id);
  if (!m) {
    m = maskOf((c) => allows(map, id, c));
    masks.set(id, m);
  }
  return m;
}

export const tipAllows = (map: KhazanaMap, id: string, cell: number): boolean => hasCell(tipMask(map, id), cell);

/** the tips this map can deal: those allowing 15% to 65% of the cells, no two alike */
export function poolOf(map: KhazanaMap, hard: boolean): string[] {
  const seen = new Set<string>();
  return allTips(hard).filter((id) => {
    const m = tipMask(map, id);
    const n = countMask(m);
    // two tips allowing the same cells on this map: only the first is dealt
    const key = m.join(',');
    if (n < TIP_MIN || n > TIP_MAX || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** a deal: the treasure, one tip per player, and how broad its narrowest tip is (broader tips make a longer hunt) */
export interface Deal {
  treasure: number;
  tips: string[];
  score: number;
}

/** up to this many players every tip is needed; 7 or 8 tips that are all needed almost never meet at one cell */
export const ALL_NEEDED_UPTO = 6;
/** tips that must be needed at bigger tables (the rest are still true at the treasure) */
export const TIPS_NEEDED_BIG = 5;

/** one tip per player, all true at the treasure, meeting only there, none of them spare (7 or 8 players: at least TIPS_NEEDED_BIG needed); the broadest such deal found, or null */
export function dealTips(map: KhazanaMap, pool: string[], players: number, rand: RandomInt): Deal | null {
  const strict = players <= ALL_NEEDED_UPTO;
  const masks = pool.map((id) => tipMask(map, id));
  const sizes = masks.map(countMask);
  const cells = shuffle(Array.from({ length: CELLS }, (_, c) => c), rand);
  let best: Deal | null = null;
  for (const cell of cells.slice(0, 30)) {
    // broad tips first, with a little shuffle among similar sizes
    const jitter = pool.map(() => rand(8));
    const opts = pool
      .map((_, i) => i)
      .filter((i) => hasCell(masks[i], cell))
      .sort((a, b) => sizes[b] + jitter[b] - (sizes[a] + jitter[a]));
    if (opts.length < players) continue;
    const chosen: number[] = [];
    let budget = 3000;
    // every tip is needed: without any one of them more than one cell fits
    const needed = (): boolean =>
      chosen.every((_, j) => countMask(chosen.filter((__, k) => k !== j).reduce<Mask>((m, i) => andMask(m, masks[i]), FULL)) >= 2);
    // bigger tables: how many tips are needed
    const neededCount = (): number =>
      chosen.filter((_, j) => countMask(chosen.filter((__, k) => k !== j).reduce<Mask>((m, i) => andMask(m, masks[i]), FULL)) >= 2).length;
    const search = (from: number, acc: Mask): boolean => {
      if (chosen.length === players) return countMask(acc) === 1 && (strict ? needed() : neededCount() >= TIPS_NEEDED_BIG);
      for (let i = from; i < opts.length && budget > 0; i++) {
        budget--;
        const next = andMask(acc, masks[opts[i]]);
        // down to the one cell with tips still to deal: the rest would be spare
        if (strict && countMask(next) === 1 && chosen.length + 1 < players) continue;
        chosen.push(opts[i]);
        if (search(i + 1, next)) return true;
        chosen.pop();
      }
      return false;
    };
    if (!search(0, FULL)) continue;
    const score = Math.min(...chosen.map((i) => sizes[i]));
    if (!best || score > best.score) best = { treasure: cell, tips: shuffle(chosen.map((i) => pool[i]), rand), score };
  }
  return best;
}
