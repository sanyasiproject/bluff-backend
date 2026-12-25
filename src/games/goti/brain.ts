import { gotiQuietLimit, type BotLevel, type GotiMoveInput } from '../../types.js';
import type { GotiGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';
import { captureMoves, legalMoves, play, positionKey, unplay, type GotiMove, type GotiRules, type Side } from './rules.js';

const WIN = 1_000_000;
const MAN = 100;
const KING = 260;

/** how good the cells are for side s: material (kings 2.6×), men moving up, the centre, a guarded back row */
export function evaluate(cells: Int8Array, s: Side, r: GotiRules): number {
  const n = r.size;
  const step = n === 10 ? 3 : 4;
  let score = 0;
  let mine = 0;
  let theirs = 0;
  for (let i = 0; i < cells.length; i++) {
    const v = cells[i];
    if (v === 0) continue;
    const side: Side = v > 0 ? 1 : -1;
    const row = Math.floor(i / n);
    const col = i % n;
    let val = v === 2 || v === -2 ? KING : MAN;
    if (v === 1 || v === -1) {
      // rows moved towards the crown row
      const adv = side === 1 ? n - 1 - row : row;
      val += adv * step;
      // men left on the back row keep kings out
      if (adv === 0) val += 6;
    }
    // the middle columns are worth a little more
    if (col >= 2 && col <= n - 3) val += 4;
    if (side === s) {
      score += val;
      mine++;
    } else {
      score -= val;
      theirs++;
    }
  }
  // ahead in pieces: trading down helps
  if (mine !== theirs && mine + theirs > 0) score += ((mine - theirs) * 120) / (mine + theirs);
  return score;
}

// captures first (the most pieces), then crownings
function ordered(moves: GotiMove[], first: GotiMove | null): GotiMove[] {
  const k = (m: GotiMove) => (m === first ? 1e6 : 0) + m.captured.length * 100 + (m.crowned ? 50 : 0);
  return [...moves].sort((a, b) => k(b) - k(a));
}

class Timeout extends Error {}

interface Search {
  r: GotiRules;
  deadline: number;
  /** a node cap keeps Hard deterministic and quick */
  maxNodes: number;
  nodes: number;
}

function tick(s: Search): void {
  s.nodes++;
  if (s.nodes > s.maxNodes || ((s.nodes & 1023) === 0 && Date.now() > s.deadline)) throw new Timeout();
}

// captures only, until the board is quiet (force off: standing still is allowed)
function quiesce(cells: Int8Array, side: Side, alpha: number, beta: number, ply: number, qd: number, s: Search): number {
  tick(s);
  const caps = captureMoves(cells, side, s.r);
  const legal = caps.length && s.r.force ? legalMoves(cells, side, s.r) : null;
  if (!legal) {
    const stand = evaluate(cells, side, s.r);
    if (caps.length === 0 || qd <= 0) return stand;
    if (stand >= beta) return stand;
    if (stand > alpha) alpha = stand;
  }
  let best = legal ? -Infinity : alpha;
  for (const m of ordered(legal ?? caps, null)) {
    const u = play(cells, m);
    const v = -quiesce(cells, side === 1 ? -1 : 1, -beta, -alpha, ply + 1, qd - 1, s);
    unplay(cells, m, u);
    if (v > best) best = v;
    if (v > alpha) alpha = v;
    if (alpha >= beta) break;
  }
  return best;
}

function negamax(cells: Int8Array, side: Side, depth: number, alpha: number, beta: number, ply: number, s: Search): number {
  tick(s);
  const moves = legalMoves(cells, side, s.r);
  if (moves.length === 0) return -(WIN - ply);
  if (depth <= 0) return quiesce(cells, side, alpha, beta, ply, 6, s);
  let best = -Infinity;
  for (const m of ordered(moves, null)) {
    const u = play(cells, m);
    const v = -negamax(cells, side === 1 ? -1 : 1, depth - 1, -beta, -alpha, ply + 1, s);
    unplay(cells, m, u);
    if (v > best) best = v;
    if (v > alpha) alpha = v;
    if (alpha >= beta) break;
  }
  return best;
}

/** the best move by iterative deepening up to maxDepth, within budgetMs and maxNodes; scores of the root moves at the last full depth */
export function searchBest(cells0: Int8Array, side: Side, r: GotiRules, maxDepth: number, budgetMs: number, maxNodes = Infinity, drawn: (m: GotiMove) => boolean = () => false): { move: GotiMove; scores: Map<GotiMove, number> } {
  const cells = Int8Array.from(cells0);
  const roots = legalMoves(cells, side, r);
  const s: Search = { r, deadline: Date.now() + budgetMs, maxNodes, nodes: 0 };
  let best = ordered(roots, null)[0];
  let scores = new Map<GotiMove, number>();
  if (roots.length === 1) return { move: best, scores: new Map([[best, 0]]) };
  for (let depth = 1; depth <= maxDepth; depth++) {
    const now = new Map<GotiMove, number>();
    let alpha = -Infinity;
    let pick = best;
    try {
      for (const m of ordered(roots, best)) {
        // a move that ends the game in a draw (repetition, quiet rule) scores 0
        let v = 0;
        if (!drawn(m)) {
          const u = play(cells, m);
          v = -negamax(cells, side === 1 ? -1 : 1, depth - 1, -Infinity, -alpha, 1, s);
          unplay(cells, m, u);
        }
        now.set(m, v);
        if (v > alpha) {
          alpha = v;
          pick = m;
        }
      }
    } catch (err) {
      if (err instanceof Timeout) break;
      throw err;
    }
    best = pick;
    scores = now;
    // a forced win found: no need to look deeper
    if (alpha >= WIN - 1000) break;
  }
  return { move: best, scores };
}

/** does the other side have a capture after this move */
function hangs(cells: Int8Array, side: Side, r: GotiRules, m: GotiMove): boolean {
  const u = play(cells, m);
  const bad = captureMoves(cells, side === 1 ? -1 : 1, r).length > 0;
  unplay(cells, m, u);
  return bad;
}

/** Normal: captures first (the most pieces), never hangs a piece when it can help it, else random */
function normalMove(g: GotiGame, side: Side, rand: () => number): GotiMove {
  const moves = g.legal;
  const pickOf = (list: GotiMove[]) => list[Math.floor(rand() * list.length)];
  const caps = moves.filter((m) => m.captured.length > 0);
  if (caps.length) {
    const most = Math.max(...caps.map((m) => m.captured.length));
    return pickOf(caps.filter((m) => m.captured.length === most));
  }
  const cells = Int8Array.from(g.cells);
  const safe = moves.filter((m) => !hangs(cells, side, g.rules, m));
  return pickOf(safe.length ? safe : moves);
}

/** by level: Hard searches a fixed depth (no clock: the same move every time), Expert deepens for up to budgetMs */
export const GOTI_BOT = {
  hard: { depth: 4, ms: Infinity, nodes: 12_000 },
  expert: { depth: 30, ms: 200, nodes: Infinity },
} as const;

/** this move makes the same position a third time, or reaches the quiet limit */
function drawsNow(g: GotiGame, side: Side, m: GotiMove): boolean {
  if (m.captured.length > 0 || m.man) return false;
  if (g.quiet + 1 >= gotiQuietLimit(g.rules.style)) return true;
  const cells = Int8Array.from(g.cells);
  play(cells, m);
  return (g.seen.get(positionKey(cells, side === 1 ? -1 : 1)) ?? 0) >= 2;
}

/** the bot's move as a game:move payload */
export function decide(g: GotiGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): Extract<GotiMoveInput, { type: 'move' }> & { auto?: boolean } {
  const side = g.sideOf(botId) ?? g.toMove;
  let m: GotiMove;
  if (g.legal.length === 1) m = g.legal[0];
  else if (level === 'normal') m = normalMove(g, side, rand);
  else {
    const lv = level === 'expert' ? GOTI_BOT.expert : GOTI_BOT.hard;
    m = searchBest(g.cells, side, g.rules, lv.depth, thinkMs(budgetMs ?? lv.ms), lv.nodes, (x) => drawsNow(g, side, x)).move;
  }
  // a person's turn played by the timer shows as automatic
  return g.bots.has(botId) ? { type: 'move', path: [...m.path] } : { type: 'move', path: [...m.path], auto: true };
}

/** a bot's answer to a draw offer: yes when it isn't ahead and the game has gone on a while */
export function acceptsDraw(g: GotiGame, botId: string): boolean {
  const side = g.sideOf(botId);
  if (!side) return false;
  return g.moves >= 30 && evaluate(g.cells, side, g.rules) <= 0;
}

