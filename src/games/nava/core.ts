import { NAVA_ADJ, NAVA_MILLS, NAVA_POINTS } from '../../types.js';

/** seat 0 or 1 */
export type Side = 0 | 1;

/** a search move: a place (from -1), a slide or fly, or only the takes still due (to -1); takes in a legal order */
export interface NavaSearchMove {
  from: number;
  to: number;
  takes: number[];
}

// the two lines through each point (indexes into NAVA_MILLS)
const MILLS_OF: number[][] = Array.from({ length: NAVA_POINTS }, (_, p) => NAVA_MILLS.flatMap((m, i) => (m.includes(p) ? [i] : [])));
const ADJ: number[][] = NAVA_ADJ.map((a) => [...a]);
const MILLS: number[][] = NAVA_MILLS.map((m) => [...m]);
// a local copy of the point count (no module binding lookups in hot loops)
const N = NAVA_POINTS;

interface Undo {
  m: NavaSearchMove;
  side: Side;
  pending: number;
}

/** a fast copy of the board for the bots' search (tables built from NAVA_MILLS / NAVA_ADJ; checked against the shared helpers in tests) */
export class NavaCore {
  readonly cells: Int8Array;
  readonly hand: [number, number];
  readonly board: [number, number];
  side: Side;
  /** takes still due by the side to move before its turn ends (a remove step) */
  pending: number;
  private readonly stack: Undo[] = [];

  constructor(cells: ArrayLike<number>, hand: [number, number], side: Side, readonly flying: boolean, readonly double: number, pending = 0) {
    this.cells = Int8Array.from(cells);
    this.hand = [hand[0], hand[1]];
    this.board = [0, 0];
    for (const v of this.cells) if (v === 0 || v === 1) this.board[v]++;
    this.side = side;
    this.pending = pending;
  }

  clone(): NavaCore {
    return new NavaCore(this.cells, this.hand, this.side, this.flying, this.double, this.pending);
  }

  total(s: Side): number {
    return this.hand[s] + this.board[s];
  }

  /** both hands empty: sliding */
  moving(): boolean {
    return this.hand[0] === 0 && this.hand[1] === 0;
  }

  canFly(s: Side): boolean {
    return this.flying && this.hand[s] === 0 && this.board[s] === 3;
  }

  /** is the goti at p in a full line of its owner's */
  inMill(p: number): boolean {
    const s = this.cells[p];
    if (s < 0) return false;
    for (const i of MILLS_OF[p]) {
      const m = MILLS[i];
      if (this.cells[m[0]] === s && this.cells[m[1]] === s && this.cells[m[2]] === s) return true;
    }
    return false;
  }

  /** full lines through p of p's owner */
  millsAt(p: number): number {
    const s = this.cells[p];
    if (s < 0) return 0;
    let n = 0;
    for (const i of MILLS_OF[p]) {
      const m = MILLS[i];
      if (this.cells[m[0]] === s && this.cells[m[1]] === s && this.cells[m[2]] === s) n++;
    }
    return n;
  }

  /** victim's gotis that may be taken (same rule as navaRemovable) */
  removable(victim: Side): number[] {
    const own: number[] = [];
    const free: number[] = [];
    for (let p = 0; p < N; p++) {
      if (this.cells[p] !== victim) continue;
      own.push(p);
      if (!this.inMill(p)) free.push(p);
    }
    return free.length > 0 ? free : own;
  }

  /** takes owed for a line count: 1, or 2 for two lines with doubleMill 2 */
  takesFor(mills: number): number {
    return mills === 0 ? 0 : mills >= 2 && this.double === 2 ? 2 : 1;
  }

  /** every way to take k of victim's gotis, one at a time (stops once they are down to 2) */
  takeLists(victim: Side, k: number): number[][] {
    const first = this.removable(victim);
    if (first.length === 0 || k <= 0) return [[]];
    if (k === 1 || this.total(victim) - 1 < 3) return first.map((r) => [r]);
    const out: number[][] = [];
    const seen = new Set<number>();
    for (const r of first) {
      this.cells[r] = -1;
      this.board[victim]--;
      const next = this.removable(victim);
      if (next.length === 0) out.push([r]);
      for (const r2 of next) {
        const key = r < r2 ? r * 32 + r2 : r2 * 32 + r;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([r, r2]);
      }
      this.cells[r] = victim;
      this.board[victim]++;
    }
    return out;
  }

  /** places or slides for side s, without takes: [from, to] (from -1 for a place) */
  bases(s: Side): [number, number][] {
    const out: [number, number][] = [];
    if (this.hand[s] > 0) {
      for (let p = 0; p < N; p++) if (this.cells[p] === -1) out.push([-1, p]);
      return out;
    }
    const fly = this.canFly(s);
    for (let p = 0; p < N; p++) {
      if (this.cells[p] !== s) continue;
      if (fly) {
        for (let q = 0; q < N; q++) if (this.cells[q] === -1) out.push([p, q]);
      } else for (const q of ADJ[p]) if (this.cells[q] === -1) out.push([p, q]);
    }
    return out;
  }

  /** every full move for the side to move, takes included */
  moves(): NavaSearchMove[] {
    const s = this.side;
    const o = (1 - s) as Side;
    if (this.pending > 0) return this.takeLists(o, this.pending).map((takes) => ({ from: -1, to: -1, takes }));
    const out: NavaSearchMove[] = [];
    for (const [from, to] of this.bases(s)) {
      if (from >= 0) this.cells[from] = -1;
      this.cells[to] = s;
      const k = this.takesFor(this.millsAt(to));
      const lists = k > 0 ? this.takeLists(o, k) : [[]];
      this.cells[to] = -1;
      if (from >= 0) this.cells[from] = s;
      for (const takes of lists) out.push({ from, to, takes });
    }
    return out;
  }

  play(m: NavaSearchMove): void {
    const s = this.side;
    const o = (1 - s) as Side;
    this.stack.push({ m, side: s, pending: this.pending });
    if (m.to >= 0) {
      if (m.from < 0) {
        this.hand[s]--;
        this.board[s]++;
      } else this.cells[m.from] = -1;
      this.cells[m.to] = s;
    }
    for (const t of m.takes) {
      this.cells[t] = -1;
      this.board[o]--;
    }
    this.side = o;
    this.pending = 0;
  }

  undo(): void {
    const u = this.stack.pop()!;
    const s = u.side;
    const o = (1 - s) as Side;
    const m = u.m;
    for (const t of m.takes) {
      this.cells[t] = o;
      this.board[o]++;
    }
    if (m.to >= 0) {
      this.cells[m.to] = -1;
      if (m.from < 0) {
        this.hand[s]++;
        this.board[s]--;
      } else this.cells[m.from] = s;
    }
    this.side = s;
    this.pending = u.pending;
  }

  /** both sides' open twos and full lines in one pass: [twos0, twos1, mills0, mills1] */
  lineCounts(): [number, number, number, number] {
    const c = this.cells;
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (const m of MILLS) {
      const a = c[m[0]];
      const b = c[m[1]];
      const d = c[m[2]];
      const n0 = (a === 0 ? 1 : 0) + (b === 0 ? 1 : 0) + (d === 0 ? 1 : 0);
      const n1 = (a === 1 ? 1 : 0) + (b === 1 ? 1 : 0) + (d === 1 ? 1 : 0);
      if (n0 === 3) out[2]++;
      else if (n1 === 3) out[3]++;
      else if (n0 + n1 === 2) {
        if (n0 === 2) out[0]++;
        else if (n1 === 2) out[1]++;
      }
    }
    return out;
  }

  /** lines with two of s and one empty point */
  openTwos(s: Side): number {
    let n = 0;
    for (const m of MILLS) {
      let mine = 0;
      let empty = 0;
      for (const q of m) {
        if (this.cells[q] === s) mine++;
        else if (this.cells[q] === -1) empty++;
      }
      if (mine === 2 && empty === 1) n++;
    }
    return n;
  }

  /** full lines of s */
  mills(s: Side): number {
    let n = 0;
    for (const m of MILLS) if (this.cells[m[0]] === s && this.cells[m[1]] === s && this.cells[m[2]] === s) n++;
    return n;
  }

  /** both sides' slides and gotis with no empty neighbour: [moves0, moves1, blocked0, blocked1] */
  mobilities(): [number, number, number, number] {
    const c = this.cells;
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (let p = 0; p < N; p++) {
      const s = c[p];
      if (s < 0) continue;
      let k = 0;
      for (const q of ADJ[p]) if (c[q] === -1) k++;
      out[s] += k;
      if (k === 0) out[2 + s]++;
    }
    return out;
  }

  /** the position as a string with the side to move (the game's repetition key) */
  key(): string {
    return navaKey(this.cells, this.side);
  }
}

/** lines through the empty point p whose other two points are side s's */
export function twosThrough(cells: Int8Array, p: number, s: number): number {
  let n = 0;
  for (const i of MILLS_OF[p]) {
    const m = MILLS[i];
    let k = 0;
    for (const q of m) if (q !== p && cells[q] === s) k++;
    if (k === 2) n++;
  }
  return n;
}

/** a position key: the 24 points and the side to move */
export function navaKey(cells: ArrayLike<number>, side: number): string {
  let k = '';
  for (let i = 0; i < cells.length; i++) k += cells[i] < 0 ? '.' : String(cells[i]);
  return `${k}|${side}`;
}
