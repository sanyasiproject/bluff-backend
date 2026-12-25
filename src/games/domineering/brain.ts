import { mulberry32 } from '../../rand.js';
import { domineeringCornerCells, type BotLevel, type DomineeringCorner, type DomineeringMoveInput } from '../../types.js';
import { cramValue, type CramBudget } from './cram.js';
import type { DomineeringGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';

const WIN = 100_000;
/** 0: down (vertical) to move, 1: across */
type Side = 0 | 1;

// Zobrist keys: two 26-bit halves per cell, so a key is one exact number below 2^52 (seeded: the same every run)
const zr = mulberry32(0x5eed_d0e);
const ZA = Array.from({ length: 64 }, () => Math.floor(zr() * 2 ** 26));
const ZB = Array.from({ length: 64 }, () => Math.floor(zr() * 2 ** 26));
const SIDE_A = Math.floor(zr() * 2 ** 26);
const SIDE_B = Math.floor(zr() * 2 ** 26);

/** a move as one number: a domino is its cell, an L corner DOM_CORNER + cell * 4 + corner (cell: its 2x2 box's top-left square) */
export const DOM_CORNER = 64;
/** both ways: a domino across is DOM_ACROSS + cell (a plain cell is then always down) */
export const DOM_ACROSS = 512;
/** both ways: a position whose regions are all solved, won or lost for the side to move */
const EXACT = WIN / 2 + 1000;

// per board size: the 3 squares of every corner (from the shared domineeringCornerCells) and the corners that stay on the board
const cornerTables = new Map<number, { sq: Int16Array; on: number[] }>();
function cornerTable(n: number): { sq: Int16Array; on: number[] } {
  let t = cornerTables.get(n);
  if (!t) {
    t = { sq: new Int16Array(n * n * 12), on: [] };
    for (let cell = 0; cell < n * n; cell++) {
      for (const k of [0, 1, 2, 3] as const) {
        const sq = domineeringCornerCells(n, cell, k);
        if (!sq) continue;
        t.sq.set(sq, (cell * 4 + k) * 3);
        t.on.push(cell * 4 + k);
      }
    }
    cornerTables.set(n, t);
  }
  return t;
}

/** the bots' play/undo board: 1 where a domino (or corner) lies; corners: L corners may be laid by either side */
// both: every side may lay down or across (impartial: the side to move doesn't change the moves)
export class DomBoard {
  readonly occ: Uint8Array;
  ha = 0;
  hb = 0;
  private readonly ct: { sq: Int16Array; on: number[] } | null;
  /** both ways: new regions this decision may still solve */
  solve: CramBudget = { left: Infinity };

  constructor(readonly n: number, cells: ArrayLike<number>, public side: Side, readonly corners = false, readonly both = false) {
    this.ct = corners ? cornerTable(n) : null;
    this.occ = new Uint8Array(n * n);
    for (let i = 0; i < n * n; i++) {
      if (cells[i] === -1) continue;
      this.occ[i] = 1;
      this.ha ^= ZA[i];
      this.hb ^= ZB[i];
    }
  }

  key(): number {
    // both ways: the same board is the same position whoever moves
    if (this.both) return this.ha * 67108864 + this.hb;
    return (this.ha ^ (this.side ? SIDE_A : 0)) * 67108864 + (this.hb ^ (this.side ? SIDE_B : 0));
  }

  /** cells side d could lay a domino from */
  // both ways: every domino down (its cell) and across (DOM_ACROSS + cell), whichever side
  moves(d: Side): number[] {
    const { n, occ } = this;
    const out: number[] = [];
    if (this.both) {
      for (let i = 0; i < n * (n - 1); i++) if (!occ[i] && !occ[i + n]) out.push(i);
      for (let r = 0; r < n; r++) for (let c = 0, i = r * n; c < n - 1; c++, i++) if (!occ[i] && !occ[i + 1]) out.push(DOM_ACROSS + i);
    } else if (d === 0) {
      for (let i = 0; i < n * (n - 1); i++) if (!occ[i] && !occ[i + n]) out.push(i);
    } else {
      for (let r = 0; r < n; r++) for (let c = 0, i = r * n; c < n - 1; c++, i++) if (!occ[i] && !occ[i + 1]) out.push(i);
    }
    if (this.ct) {
      const { sq, on } = this.ct;
      for (const j of on) if (!occ[sq[j * 3]] && !occ[sq[j * 3 + 1]] && !occ[sq[j * 3 + 2]]) out.push(DOM_CORNER + j);
    }
    return out;
  }

  /** L corners that fit now (0 with corners off; the same for both sides) */
  cornerCount(): number {
    if (!this.ct) return 0;
    const { occ } = this;
    const { sq, on } = this.ct;
    let k = 0;
    for (const j of on) if (!occ[sq[j * 3]] && !occ[sq[j * 3 + 1]] && !occ[sq[j * 3 + 2]]) k++;
    return k;
  }

  count(d: Side): number {
    const { n, occ } = this;
    let k = 0;
    if (d === 0) {
      for (let i = 0; i < n * (n - 1); i++) if (!occ[i] && !occ[i + n]) k++;
    } else {
      for (let r = 0; r < n; r++) for (let c = 0, i = r * n; c < n - 1; c++, i++) if (!occ[i] && !occ[i + 1]) k++;
    }
    return k;
  }

  /** dominoes side d can surely still lay: runs of its own squares the other side can never touch, two squares each */
  safe(d: Side): number {
    const { n, occ } = this;
    let k = 0;
    // down runs along a column (its cells guarded left and right), across along a row (guarded above and below)
    const along = d === 0 ? n : 1;
    const across = d === 0 ? 1 : n;
    for (let line = 0; line < n; line++) {
      let run = 0;
      const start = d === 0 ? line : line * n;
      // the line's place across the board: the first and last lines are guarded on their outer side
      const lo = line === 0;
      const hi = line === n - 1;
      for (let step = 0, i = start; step < n; step++, i += along) {
        if (!occ[i] && (lo || occ[i - across]) && (hi || occ[i + across])) run++;
        else {
          k += run >> 1;
          run = 0;
        }
      }
      k += run >> 1;
    }
    return k;
  }

  private flip(cell: number, d: Side, v: 0 | 1): void {
    // both ways: the move says its way
    if (cell >= DOM_ACROSS) return this.flipDomino(cell - DOM_ACROSS, 1, v);
    if (cell >= DOM_CORNER) return this.flipCorner(cell - DOM_CORNER, v);
    this.flipDomino(cell, this.both ? 0 : d, v);
  }

  private flipDomino(cell: number, d: Side, v: 0 | 1): void {
    const p = d === 0 ? cell + this.n : cell + 1;
    this.occ[cell] = v;
    this.occ[p] = v;
    this.ha ^= ZA[cell] ^ ZA[p];
    this.hb ^= ZB[cell] ^ ZB[p];
    this.side = (1 - this.side) as Side;
  }

  private flipCorner(j: number, v: 0 | 1): void {
    const sq = this.ct!.sq;
    for (let x = j * 3; x < j * 3 + 3; x++) {
      const i = sq[x];
      this.occ[i] = v;
      this.ha ^= ZA[i];
      this.hb ^= ZB[i];
    }
    this.side = (1 - this.side) as Side;
  }

  play(cell: number, d: Side): void {
    this.flip(cell, d, 1);
  }

  undo(cell: number, d: Side): void {
    this.flip(cell, d, 0);
  }

  /** how good the board is for the side to move: safe dominoes count most, then all options */
  // both ways: won or lost once every region is solved, else even (the search decides)
  evaluate(): number {
    if (this.both) return this.exact() ?? 0;
    const s = this.side;
    const o = (1 - s) as Side;
    return 3 * (this.safe(s) - this.safe(o)) + (this.count(s) - this.count(o));
  }

  /** both ways: +-EXACT when every empty region is small enough to solve (Grundy XOR), else null */
  exact(): number | null {
    const { x, open } = cramValue(this.occ, this.n, this.corners, this.solve);
    if (open > 0) return null;
    return x !== 0 ? EXACT : -EXACT;
  }

  /** ordering score of a move: the other side's options it kills, less my own it wastes */
  // both ways: a domino scored by its own way
  score(cell: number, d: Side): number {
    if (cell >= DOM_ACROSS) return this.score(cell - DOM_ACROSS, 1);
    if (cell >= DOM_CORNER) return this.cornerScore(cell - DOM_CORNER, d);
    if (this.both) d = 0;
    const { n, occ } = this;
    const free = (i: number) => i >= 0 && i < n * n && !occ[i];
    let v = 0;
    const p = d === 0 ? cell + n : cell + 1;
    for (const i of [cell, p]) {
      const c = i % n;
      const r = (i - c) / n;
      if (d === 0) {
        v += 2 * (+(c > 0 && free(i - 1)) + +(c < n - 1 && free(i + 1)));
      } else {
        v += 2 * (+(r > 0 && free(i - n)) + +(r < n - 1 && free(i + n)));
      }
    }
    if (d === 0) v -= +(cell - n >= 0 && free(cell - n)) + +(p + n < n * n && free(p + n));
    else v -= +(cell % n > 0 && free(cell - 1)) + +(p % n < n - 1 && free(p + 1));
    return v;
  }

  // a corner: the other side's dominoes it blocks count double, less my own it blocks (corners it blocks hit both sides alike)
  private cornerScore(j: number, d: Side): number {
    const sq = this.ct!.sq;
    const [a, b, c] = [sq[j * 3], sq[j * 3 + 1], sq[j * 3 + 2]];
    return 2 * this.blocks(a, b, c, (1 - d) as Side) - this.blocks(a, b, c, d);
  }

  // side d's dominoes that would lose a square to the free squares a, b, c (each domino counted once)
  private blocks(a: number, b: number, c: number, d: Side): number {
    const { n, occ } = this;
    const step = d === 0 ? n : 1;
    let k = 0;
    for (const x of [a, b, c]) {
      const col = x % n;
      const row = (x - col) / n;
      // x as the domino's top or left square
      if ((d === 0 ? row < n - 1 : col < n - 1) && !occ[x + step]) k++;
      // x as its bottom or right square, unless the other square is in the corner too (counted above)
      const y = x - step;
      if ((d === 0 ? row > 0 : col > 0) && !occ[y] && y !== a && y !== b && y !== c) k++;
    }
    return k;
  }
}

class Timeout extends Error {}

interface Search {
  deadline: number;
  maxNodes: number;
  nodes: number;
  /** the clock is read every mask + 1 nodes (both ways: nodes cost more) */
  mask: number;
  tt: Map<number, { depth: number; value: number; flag: 0 | 1 | 2; best: number }>;
}

function tick(s: Search): void {
  s.nodes++;
  if (s.nodes > s.maxNodes || ((s.nodes & s.mask) === 0 && Date.now() > s.deadline)) throw new Timeout();
}

function ordered(b: DomBoard, moves: number[], first: number): number[] {
  const d = b.side;
  return moves.map((m) => ({ m, v: m === first ? 1e6 : b.score(m, d) })).sort((x, y) => y.v - x.v).map((x) => x.m);
}

function negamax(b: DomBoard, depth: number, alpha: number, beta: number, ply: number, s: Search): number {
  tick(s);
  const d = b.side;
  const moves = b.moves(d);
  if (moves.length === 0) return -(WIN - ply);
  // both ways: a solved board needs no search
  if (b.both) {
    const e = b.exact();
    if (e !== null) return e;
    // unsolved: even, as evaluate() says
    if (depth <= 0) return 0;
  }
  if (depth <= 0) return b.evaluate();
  const key = b.key();
  const hit = s.tt.get(key);
  if (hit && hit.depth >= depth) {
    if (hit.flag === 0) return hit.value;
    if (hit.flag === 1 && hit.value >= beta) return hit.value;
    if (hit.flag === 2 && hit.value <= alpha) return hit.value;
  }
  const a0 = alpha;
  let best = -Infinity;
  let bestMove = moves[0];
  for (const m of ordered(b, moves, hit ? hit.best : -1)) {
    // a timeout leaves the board half played: searchMove's board is thrown away then
    b.play(m, d);
    const v = -negamax(b, depth - 1, -beta, -alpha, ply + 1, s);
    b.undo(m, d);
    if (v > best) {
      best = v;
      bestMove = m;
    }
    if (v > alpha) alpha = v;
    if (alpha >= beta) break;
  }
  s.tt.set(key, { depth, value: best, flag: best <= a0 ? 2 : best >= beta ? 1 : 0, best: bestMove });
  return best;
}

/** iterative deepening alpha-beta from the root; root ties broken by `rand` (a shuffle before the stable ordering); a timeout leaves `b` spoiled */
export function searchMove(b: DomBoard, maxDepth: number, budgetMs: number, maxNodes: number, rand: () => number): number {
  const s: Search = { deadline: Date.now() + budgetMs, maxNodes, nodes: 0, mask: b.both ? 63 : 1023, tt: new Map() };
  const roots = b.moves(b.side);
  for (let i = roots.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [roots[i], roots[j]] = [roots[j], roots[i]];
  }
  let chosen = ordered(b, roots, -1)[0];
  const d = b.side;
  for (let depth = 1; depth <= maxDepth; depth++) {
    try {
      let alpha = -Infinity;
      let bestMove = chosen;
      for (const m of ordered(b, roots, chosen)) {
        b.play(m, d);
        const v = -negamax(b, depth - 1, -Infinity, -alpha, 1, s);
        b.undo(m, d);
        if (v > alpha) {
          alpha = v;
          bestMove = m;
        }
      }
      chosen = bestMove;
      // a forced win or loss is settled
      if (Math.abs(alpha) > WIN / 2) break;
    } catch (e) {
      if (e instanceof Timeout) break;
      throw e;
    }
  }
  return chosen;
}

/** one move deep: the best board right after my move (ties at random) */
function greedy(b: DomBoard, rand: () => number): number {
  const d = b.side;
  let top: number[] = [];
  let bestV = -Infinity;
  for (const m of b.moves(d)) {
    b.play(m, d);
    const v = b.moves(b.side).length === 0 ? WIN : -b.evaluate();
    b.undo(m, d);
    if (v > bestV) [top, bestV] = [[m], v];
    else if (v === bestV) top.push(m);
  }
  return top[Math.floor(rand() * top.length)];
}

/** Expert's think time (ms) */
export const DOM_EXPERT_MS = 150;
/** both ways: new regions one decision may solve, by level (each takes ~20-40 µs the first time; then cached) */
export const DOM_SOLVE: Record<BotLevel, number> = { normal: 300, hard: 600, expert: 2500 };

/** both ways, even board: the move that makes the board point-symmetric, after which copying wins (corners: once the middle 2x2 has 2 or fewer empty squares) */
export function mirrorMove(b: DomBoard): number | null {
  const { n, occ } = b;
  if (!b.both || n % 2 === 1) return null;
  const d = b.side;
  const mid = [(n / 2 - 1) * n + n / 2 - 1, (n / 2 - 1) * n + n / 2, (n / 2) * n + n / 2 - 1, (n / 2) * n + n / 2];
  for (const m of b.moves(d)) {
    b.play(m, d);
    let same = true;
    for (let i = 0; i < (n * n) / 2 && same; i++) same = occ[i] === occ[n * n - 1 - i];
    const safe = !b.corners || mid.filter((i) => !occ[i]).length <= 2;
    b.undo(m, d);
    if (same && safe) return m;
  }
  return null;
}

/** Normal: half random, half one move deep; Hard: 2 plies on a node cap (deterministic, fast); Expert: iterative alpha-beta ~150 ms; the move as a cell (or DOM_CORNER code) */
export function pickCell(b: DomBoard, level: BotLevel, rand: () => number, budgetMs = DOM_EXPERT_MS): number {
  if (b.both) b.solve = { left: DOM_SOLVE[level] };
  const moves = b.moves(b.side);
  if (moves.length <= 1) return moves[0] ?? 0;
  if (level === 'normal') return rand() < 0.5 ? moves[Math.floor(rand() * moves.length)] : greedy(b, rand);
  // both ways: dearer nodes, a smaller cap
  if (level === 'hard') return searchMove(b, 2, 1000, b.both ? 25_000 : 40_000, () => 0);
  // both ways: Expert copies the other's move when that wins for sure
  const twin = mirrorMove(b);
  if (twin !== null) return twin;
  return searchMove(b, 64, thinkMs(budgetMs), 3_000_000, rand);
}

/** a bot's (or a timed-out person's) domino, from the board everyone sees; 2 vs 2: the team's direction (the side to move still alternates every move, so the search stays exact) */
// with corners on, the search weighs every corner too and may lay one
// both ways: any domino either way, sent with its dir
export function decide(g: DomineeringGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): DomineeringMoveInput {
  const both = g.lay === 'both';
  const b = new DomBoard(g.size, g.cells, g.roles()[botId] === 'down' ? 0 : 1, g.pieces === 'corners', both);
  const m = pickCell(b, level, rand, budgetMs);
  if (m >= DOM_ACROSS) return { type: 'place', cell: m - DOM_ACROSS, dir: 'across' };
  if (m < DOM_CORNER) return both ? { type: 'place', cell: m, dir: 'down' } : { type: 'place', cell: m };
  return { type: 'corner', cell: (m - DOM_CORNER) >> 2, corner: ((m - DOM_CORNER) & 3) as DomineeringCorner };
}
