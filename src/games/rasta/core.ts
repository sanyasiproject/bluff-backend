import { RASTA_SIZE, rastaAtGoal, type RastaWall } from '../../types.js';

// a fast mirror of the shared Rasta Rok helpers in types.ts, for the bots' search only (test/rasta-bots checks they agree)
const N = RASTA_SIZE;
const G = N - 1;
const CELLS = N * N;
// blocked-side bits per cell
const UP = 1;
const DOWN = 2;
const LEFT = 4;
const RIGHT = 8;
const DIRS = [UP, DOWN, LEFT, RIGHT] as const;
const DELTA = [-N, N, -1, 1] as const;

/** a wall as one number: 0..63 'h' (r * 8 + c), 64..127 'v' */
export const wallCode = (w: RastaWall): number => (w.o === 'h' ? 0 : 64) + w.r * G + w.c;
export const wallOf = (code: number): RastaWall => ({ r: Math.floor((code & 63) / G), c: (code & 63) % G, o: code >= 64 ? 'v' : 'h' });

// each side's goal cells, and as a lookup per side
const GOALS: number[][] = [0, 1, 2, 3].map((s) => Array.from({ length: CELLS }, (_, i) => i).filter((i) => rastaAtGoal(s, i)));
const AT_GOAL: Uint8Array[] = GOALS.map((g) => {
  const m = new Uint8Array(CELLS);
  for (const c of g) m[c] = 1;
  return m;
});
// board-edge sides per cell, in the same bits as walls
const EDGE = Uint8Array.from({ length: CELLS }, (_, i) => {
  const r = Math.floor(i / N);
  const c = i % N;
  return (r === 0 ? UP : 0) | (r === G ? DOWN : 0) | (c === 0 ? LEFT : 0) | (c === G ? RIGHT : 0);
});

interface Undo {
  seat: number;
  /** -1 for a wall */
  from: number;
  code: number;
  winner: number;
  turn: number;
}

/** pawns, walls and turn, with play/undo and typed-array BFS for the bots */
export class RastaBoard {
  readonly block = new Uint8Array(CELLS);
  /** groove crossings used by a wall, per orientation */
  readonly hw = new Uint8Array(G * G);
  readonly vw = new Uint8Array(G * G);
  pawns: number[];
  sides: number[];
  wallsLeft: number[];
  turn: number;
  /** seat that reached its goal, -1 while playing */
  winner = -1;
  wallCount = 0;
  private readonly stack: Undo[] = [];
  private readonly queue = new Int16Array(CELLS);
  private readonly seen = new Int32Array(CELLS);
  private readonly depth = new Int16Array(CELLS);
  private stamp = 0;

  constructor(pawns: number[], sides: number[], wallsLeft: number[], turn: number, walls: readonly RastaWall[] = []) {
    this.pawns = [...pawns];
    this.sides = [...sides];
    this.wallsLeft = [...wallsLeft];
    this.turn = turn;
    for (const w of walls) this.setWall(wallCode(w), true);
  }

  clone(): RastaBoard {
    const b = new RastaBoard(this.pawns, this.sides, this.wallsLeft, this.turn);
    b.block.set(this.block);
    b.hw.set(this.hw);
    b.vw.set(this.vw);
    b.winner = this.winner;
    b.wallCount = this.wallCount;
    return b;
  }

  /** the wall fits: in the board, not on, over or across another */
  fits(code: number): boolean {
    const i = code & 63;
    if (this.hw[i] || this.vw[i]) return false;
    const r = Math.floor(i / G);
    const c = i % G;
    if (code < 64) return !(c > 0 && this.hw[i - 1]) && !(c < G - 1 && this.hw[i + 1]);
    return !(r > 0 && this.vw[i - G]) && !(r < G - 1 && this.vw[i + G]);
  }

  setWall(code: number, on: boolean): void {
    const i = code & 63;
    const r = Math.floor(i / G);
    const c = i % G;
    const a = r * N + c;
    const flip = (cell: number, bit: number) => {
      if (on) this.block[cell] |= bit;
      else this.block[cell] &= ~bit;
    };
    if (code < 64) {
      this.hw[i] = on ? 1 : 0;
      flip(a, DOWN);
      flip(a + N, UP);
      flip(a + 1, DOWN);
      flip(a + N + 1, UP);
    } else {
      this.vw[i] = on ? 1 : 0;
      flip(a, RIGHT);
      flip(a + 1, LEFT);
      flip(a + N, RIGHT);
      flip(a + N + 1, LEFT);
    }
    this.wallCount += on ? 1 : -1;
  }

  /** the cell next door in direction k (0 up, 1 down, 2 left, 3 right) with no wall between; -1 if none */
  next(cell: number, k: number): number {
    return (this.block[cell] | EDGE[cell]) & DIRS[k] ? -1 : cell + DELTA[k];
  }

  /** steps to the side's goal, pawns ignored; -1 when walled off */
  dist(from: number, side: number): number {
    if (from < 0) return -1;
    const st = ++this.stamp;
    const q = this.queue;
    const goal = AT_GOAL[side];
    this.seen[from] = st;
    this.depth[from] = 0;
    q[0] = from;
    for (let h = 0, t = 1; h < t; h++) {
      const at = q[h];
      if (goal[at]) return this.depth[at];
      for (let k = 0; k < 4; k++) {
        const n = this.next(at, k);
        if (n >= 0 && this.seen[n] !== st) {
          this.seen[n] = st;
          this.depth[n] = this.depth[at] + 1;
          q[t++] = n;
        }
      }
    }
    return -1;
  }

  /** every cell's distance to the side's goal (-1 unreachable), into out */
  distMap(side: number, out: Int16Array): Int16Array {
    out.fill(-1);
    const q = this.queue;
    let t = 0;
    for (const g of GOALS[side]) {
      out[g] = 0;
      q[t++] = g;
    }
    for (let h = 0; h < t; h++) {
      const at = q[h];
      for (let k = 0; k < 4; k++) {
        const n = this.next(at, k);
        if (n >= 0 && out[n] < 0) {
          out[n] = out[at] + 1;
          q[t++] = n;
        }
      }
    }
    return out;
  }

  /** a wall may go there: it fits and every pawn on the board keeps a way through */
  canWall(code: number): boolean {
    if (!this.fits(code)) return false;
    this.setWall(code, true);
    let ok = true;
    for (let s = 0; s < this.pawns.length && ok; s++) if (this.pawns[s] >= 0 && this.dist(this.pawns[s], this.sides[s]) < 0) ok = false;
    this.setWall(code, false);
    return ok;
  }

  private taken(cell: number): boolean {
    return this.pawns.includes(cell);
  }

  /** where the seat's pawn may step (jumps and side steps included), sorted */
  steps(seat: number): number[] {
    const at = this.pawns[seat];
    if (at < 0) return [];
    const out: number[] = [];
    const add = (c: number) => {
      if (!out.includes(c)) out.push(c);
    };
    for (let k = 0; k < 4; k++) {
      const n = this.next(at, k);
      if (n < 0) continue;
      if (!this.taken(n)) {
        add(n);
        continue;
      }
      const over = this.next(n, k);
      if (over >= 0 && !this.taken(over)) {
        add(over);
        continue;
      }
      for (let j = 0; j < 4; j++) {
        if (j === k) continue;
        const d = this.next(n, j);
        if (d >= 0 && d !== at && !this.taken(d)) add(d);
      }
    }
    return out.sort((a, b) => a - b);
  }

  /** the next seat after s still on the board */
  after(s: number): number {
    const n = this.pawns.length;
    for (let k = 1; k <= n; k++) {
      const t = (s + k) % n;
      if (this.pawns[t] >= 0) return t;
    }
    return s;
  }

  playStep(to: number): void {
    const seat = this.turn;
    this.stack.push({ seat, from: this.pawns[seat], code: -1, winner: this.winner, turn: this.turn });
    this.pawns[seat] = to;
    if (rastaAtGoal(this.sides[seat], to)) this.winner = seat;
    this.turn = this.after(seat);
  }

  playWall(code: number): void {
    const seat = this.turn;
    this.stack.push({ seat, from: -1, code, winner: this.winner, turn: this.turn });
    this.setWall(code, true);
    this.wallsLeft[seat]--;
    this.turn = this.after(seat);
  }

  /** a turn with no legal move: the next seat plays */
  playPass(): void {
    this.stack.push({ seat: this.turn, from: -2, code: -1, winner: this.winner, turn: this.turn });
    this.turn = this.after(this.turn);
  }

  undo(): void {
    const u = this.stack.pop();
    if (!u) return;
    if (u.from >= 0) this.pawns[u.seat] = u.from;
    else if (u.code >= 0) {
      this.setWall(u.code, false);
      this.wallsLeft[u.seat]++;
    }
    this.winner = u.winner;
    this.turn = u.turn;
  }
}
