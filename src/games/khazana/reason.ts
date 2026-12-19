// What one hunter can work out from what they see: each rival's possible tips and the cells still possible.
import type { KhazanaMark, KhazanaView } from '../../types.js';
import type { KhazanaMap } from './map.js';
import { FULL, andMask, cellsOf, hasCell, tipMask, type Mask } from './tips.js';

/** everything one hunter may see */
export interface Seen {
  map: KhazanaMap;
  /** the tips the game can deal */
  pool: string[];
  me: string;
  myTip: string;
  seats: string[];
  /** players still hunting */
  active: string[];
  marks: KhazanaMark[];
  /** tips everyone can see (players who left) */
  known: Record<string, string>;
}

/** a seated player's Seen from their own view */
export function seenOf(v: KhazanaView, me: string): Seen | null {
  if (!v.myTip) return null;
  const known: Record<string, string> = {};
  if (v.tips) for (const [id, t] of Object.entries(v.tips)) if (id !== me) known[id] = t.id;
  return {
    map: { terrain: v.terrain, forts: v.forts, halts: v.halts, rail: v.rail },
    pool: v.tipPool.map((t) => t.id),
    me,
    myTip: v.myTip.id,
    seats: v.seats,
    active: v.seats.filter((id) => v.jeeps[id] !== undefined),
    marks: v.marks,
    known,
  };
}

export const rivalsOf = (s: Seen): string[] => s.seats.filter((id) => id !== s.me);

/** a rival's possible tips (pool indexes): their tip once public, else every pool tip that fits all their marks and isn't mine or public */
export function optionsOf(s: Seen, rival: string): number[] {
  const known = s.known[rival];
  if (known !== undefined) {
    const i = s.pool.indexOf(known);
    return i >= 0 ? [i] : [];
  }
  const taken = new Set([s.myTip, ...Object.values(s.known)]);
  const theirs = s.marks.filter((m) => m.playerId === rival);
  const out: number[] = [];
  s.pool.forEach((id, i) => {
    if (taken.has(id)) return;
    const m = tipMask(s.map, id);
    if (theirs.every((k) => hasCell(m, k.cell) === (k.kind === 'yes'))) out.push(i);
  });
  return out;
}

const orMask = (a: Mask, b: Mask): Mask => [(a[0] | b[0]) >>> 0, (a[1] | b[1]) >>> 0, (a[2] | b[2]) >>> 0];

/** cells where nobody has placed a no mark */
export function openMask(marks: KhazanaMark[]): Mask {
  const m: Mask = [...FULL];
  for (const k of marks) if (k.kind === 'no') m[k.cell >> 5] = (m[k.cell >> 5] & ~(1 << (k.cell & 31))) >>> 0;
  return m;
}

/** the helper: cells my tip allows, with no "no" mark, where every rival has some possible tip allowing it */
export function possibleOf(s: Seen): number[] {
  let acc = andMask(tipMask(s.map, s.myTip), openMask(s.marks));
  for (const r of rivalsOf(s)) {
    let any: Mask = [0, 0, 0];
    for (const i of optionsOf(s, r)) any = orMask(any, tipMask(s.map, s.pool[i]));
    acc = andMask(acc, any);
  }
  return cellsOf(acc);
}
