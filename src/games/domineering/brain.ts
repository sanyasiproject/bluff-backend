import { mulberry32 } from '../../rand.js';
import type { BotLevel, DomineeringMoveInput } from '../../types.js';
import type { DomineeringGame } from './game.js';

const WIN = 100_000;
/** 0: down (vertical) to move, 1: across */
type Side = 0 | 1;

// Zobrist keys: two 26-bit halves per cell, so a key is one exact number below 2^52 (seeded: the same every run)
const zr = mulberry32(0x5eed_d0e);
const ZA = Array.from({ length: 64 }, () => Math.floor(zr() * 2 ** 26));
const ZB = Array.from({ length: 64 }, () => Math.floor(zr() * 2 ** 26));
const SIDE_A = Math.floor(zr() * 2 ** 26);
const SIDE_B = Math.floor(zr() * 2 ** 26);

/** the bots' play/undo board: 1 where a domino lies */
export class DomBoard {
  readonly occ: Uint8Array;
  ha = 0;
  hb = 0;

  constructor(readonly n: number, cells: ArrayLike<number>, public side: Side) {
    this.occ = new Uint8Array(n * n);
    for (let i = 0; i < n * n; i++) {
      if (cells[i] === -1) continue;
      this.occ[i] = 1;
      this.ha ^= ZA[i];
      this.hb ^= ZB[i];
    }
  }

  key(): number {
    return (this.ha ^ (this.side ? SIDE_A : 0)) * 67108864 + (this.hb ^ (this.side ? SIDE_B : 0));
  }

  /** cells side d could lay a domino from */
  moves(d: Side): number[] {
    const { n, occ } = this;
    const out: number[] = [];
    if (d === 0) {
      for (let i = 0; i < n * (n - 1); i++) if (!occ[i] && !occ[i + n]) out.push(i);
    } else {
      for (let r = 0; r < n; r++) for (let c = 0, i = r * n; c < n - 1; c++, i++) if (!occ[i] && !occ[i + 1]) out.push(i);
    }
    return out;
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
    const p = d === 0 ? cell + this.n : cell + 1;
    this.occ[cell] = v;
    this.occ[p] = v;
    this.ha ^= ZA[cell] ^ ZA[p];
    this.hb ^= ZB[cell] ^ ZB[p];
    this.side = (1 - this.side) as Side;
  }

  play(cell: number, d: Side): void {
    this.flip(cell, d, 1);
  }

  undo(cell: number, d: Side): void {
    this.flip(cell, d, 0);
  }

  /** how good the board is for the side to move: safe dominoes count most, then all options */
  evaluate(): number {
    const s = this.side;
    const o = (1 - s) as Side;
    return 3 * (this.safe(s) - this.safe(o)) + (this.count(s) - this.count(o));
  }

  /** ordering score of a move: the other side's options it kills, less my own it wastes */
  score(cell: number, d: Side): number {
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
}

class Timeout extends Error {}

interface Search {
  deadline: number;
  maxNodes: number;
  nodes: number;
  tt: Map<number, { depth: number; value: number; flag: 0 | 1 | 2; best: number }>;
}

function tick(s: Search): void {
  s.nodes++;
  if (s.nodes > s.maxNodes || ((s.nodes & 1023) === 0 && Date.now() > s.deadline)) throw new Timeout();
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
  const s: Search = { deadline: Date.now() + budgetMs, maxNodes, nodes: 0, tt: new Map() };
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

/** Normal: half random, half one move deep; Hard: 2 plies on a node cap (deterministic, fast); Expert: iterative alpha-beta ~150 ms */
export function pickCell(b: DomBoard, level: BotLevel, rand: () => number, budgetMs = DOM_EXPERT_MS): number {
  const moves = b.moves(b.side);
  if (moves.length <= 1) return moves[0] ?? 0;
  if (level === 'normal') return rand() < 0.5 ? moves[Math.floor(rand() * moves.length)] : greedy(b, rand);
  if (level === 'hard') return searchMove(b, 2, 1000, 40_000, () => 0);
  return searchMove(b, 64, budgetMs, 3_000_000, rand);
}

/** a bot's (or a timed-out person's) domino, from the board everyone sees; 2 vs 2: the team's direction (the side to move still alternates every move, so the search stays exact) */
export function decide(g: DomineeringGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): DomineeringMoveInput {
  const b = new DomBoard(g.size, g.cells, g.roles()[botId] === 'down' ? 0 : 1);
  return { type: 'place', cell: pickCell(b, level, rand, budgetMs) };
}
