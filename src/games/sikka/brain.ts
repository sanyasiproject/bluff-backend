import type { BotLevel, SikkaMoveInput } from '../../types.js';
import { SikkaBoard, windowsOf } from './core.js';
import type { SikkaGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';

const WIN = 100_000;

/** by level: Expert's search depth (2 colours / 3–4 colours) and time cap on the event loop */
export const SIKKA_BOT = { expert: { depth2: 20, depthMany: 8, ms: 150 } } as const;

/** what a bot knows: the board, its colour and every colour's turn from its own onwards */
interface Seen {
  board: SikkaBoard;
  me: number;
  /** colours in turn order starting with the bot's own (Jodi: partners repeat theirs) */
  seq: number[];
  /** rival colours, nearest turn first */
  rivals: number[];
}

function seen(g: SikkaGame, botId: string): Seen {
  const me = g.colorOf(botId);
  const seq = [me, ...g.othersAfter(botId).map((id) => g.colorOf(id))];
  const rivals: number[] = [];
  for (const c of seq) if (c !== me && !rivals.includes(c)) rivals.push(c);
  return { board: new SikkaBoard(g.cols, g.rows, g.line, g.cells), me, seq, rivals };
}

const legalCols = (b: SikkaBoard): number[] => {
  const out: number[] = [];
  for (let col = 0; col < b.cols; col++) if (b.cellOf(col) >= 0) out.push(col);
  return out;
};

// how close a column is to the middle (higher is closer)
const centre = (b: SikkaBoard, col: number): number => b.cols / 2 - Math.abs(col + 0.5 - b.cols / 2);

/** the column nearest the middle (ties: the left one) */
const middleOf = (b: SikkaBoard, cols: number[]): number => cols.reduce((best, c) => (centre(b, c) > centre(b, best) ? c : best), cols[0]);

/** a drop here leaves the cell above as a rival's winning cell */
function givesAway(s: Seen, col: number): boolean {
  const b = s.board;
  b.play(col, s.me);
  const above = b.cellOf(col);
  const bad = above >= 0 && s.rivals.some((r) => b.winsAt(above, r));
  b.undo(col);
  return bad;
}

/** a win to take or a rival's line to stop (the nearest rival first), else null */
function mustPlay(s: Seen): number | null {
  const wins = s.board.winningCols(s.me);
  if (wins.length > 0) return middleOf(s.board, wins);
  for (const r of s.rivals) {
    const theirs = s.board.winningCols(r);
    if (theirs.length > 0) return middleOf(s.board, theirs);
  }
  return null;
}

/** Normal: win, block, don't hand over a line, else a centre-weighted random safe column */
function normal(s: Seen, rand: () => number): number {
  const forced = mustPlay(s);
  if (forced !== null) return forced;
  const legal = legalCols(s.board);
  const safe = legal.filter((c) => !givesAway(s, c));
  const pool = safe.length > 0 ? safe : legal;
  const weights = pool.map((c) => 1 + centre(s.board, c) ** 2);
  let r = rand() * weights.reduce((a, w) => a + w, 0);
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r <= 0) return pool[i];
  }
  return pool[pool.length - 1];
}

/** empty cells where colour c would line up: playable now, and all of them */
function threats(b: SikkaBoard, c: number): { now: number; all: number; stacked: number } {
  let now = 0;
  let all = 0;
  let stacked = 0;
  for (let col = 0; col < b.cols; col++) {
    const top = b.cellOf(col);
    if (top < 0) continue;
    let prev = false;
    for (let at = top; at >= 0; at -= b.cols) {
      const w = b.winsAt(at, c);
      if (w) {
        all++;
        if (at === top) now++;
        if (prev) stacked++;
      }
      prev = w;
    }
  }
  return { now, all, stacked };
}

/** Hard (deterministic): Normal's checks, then threat counting and a 2-ply look at the next rival's answers */
function hard(s: Seen): number {
  const forced = mustPlay(s);
  if (forced !== null) return forced;
  const b = s.board;
  const legal = legalCols(b);
  const safe = legal.filter((c) => !givesAway(s, c));
  const pool = safe.length > 0 ? safe : legal;
  const next = s.rivals[0];
  let best = pool[0];
  let bestScore = -Infinity;
  for (const col of pool) {
    b.play(col, s.me);
    let score = centre(b, col) * 3 + evaluate(b, s.me) * 0.2;
    const mine = threats(b, s.me);
    score += mine.all * 25 + mine.stacked * 150 + (mine.now >= 2 ? 1000 : 0);
    for (const r of s.rivals) score -= threats(b, r).all * 20;
    // my own winning cell right above: the next player just takes it away
    const above = b.cellOf(col);
    if (above >= 0 && b.winsAt(above, s.me)) score -= 30;
    // 2-ply: an answer that gives the next rival two lines at once
    if (next !== undefined && mine.now === 0) {
      for (const reply of legalCols(b)) {
        b.play(reply, next);
        const bad = b.winningCols(next).length >= 2;
        b.undo(reply);
        if (bad) {
          score -= 800;
          break;
        }
      }
    }
    b.undo(col);
    if (score > bestScore || (score === bestScore && centre(b, col) > centre(b, best))) {
      bestScore = score;
      best = col;
    }
  }
  return best;
}

/** how good the board is for colour me: open runs of every length, rivals' counted against */
export function evaluate(b: SikkaBoard, me: number): number {
  const wins = windowsOf(b.cols, b.rows, b.line);
  const line = b.line;
  let score = 0;
  for (const w of wins) {
    let mine = 0;
    let theirs = 0;
    let rival = -1;
    let dead = false;
    for (let k = 0; k < line; k++) {
      const c = b.cells[w[k]];
      if (c === -1) continue;
      if (c === me) mine++;
      else {
        if (rival !== -1 && rival !== c) dead = true;
        rival = c;
        theirs++;
      }
    }
    if (dead || (mine > 0 && theirs > 0)) continue;
    if (mine > 0) score += weight(line - mine);
    else if (theirs > 0) score -= weight(line - theirs);
  }
  return score;
}

// a run missing 1 cell is worth most
const weight = (missing: number): number => (missing === 1 ? 50 : missing === 2 ? 7 : missing === 3 ? 2 : 1);

class Timeout extends Error {}

/** paranoid alpha-beta: the bot's colour maximises, every rival minimises; seq[t] moves */
function search(b: SikkaBoard, s: Seen, order: number[], depth: number, alpha: number, beta: number, t: number, ply: number, deadline: number, nodes: { n: number }): number {
  // the clock every 16 nodes: each node can evaluate a whole row of leaves, slow on the big 8-player boards
  if ((++nodes.n & 15) === 0 && Date.now() > deadline) throw new Timeout();
  if (b.full) return 0;
  const mover = s.seq[t % s.seq.length];
  const max = mover === s.me;
  let best = max ? -Infinity : Infinity;
  for (const col of order) {
    if (b.cellOf(col) < 0) continue;
    let v: number;
    if (b.play(col, mover)) v = max ? WIN - ply : -(WIN - ply);
    else if (depth <= 1) v = evaluate(b, s.me);
    else v = search(b, s, order, depth - 1, alpha, beta, t + 1, ply + 1, deadline, nodes);
    b.undo(col);
    if (max) {
      if (v > best) best = v;
      if (v > alpha) alpha = v;
    } else {
      if (v < best) best = v;
      if (v < beta) beta = v;
    }
    if (alpha >= beta) break;
  }
  return best;
}

/** Expert: iterative deepening within the time cap; equal best columns picked at random */
function expert(s: Seen, rand: () => number, budgetMs: number): number {
  const forced = mustPlay(s);
  if (forced !== null) return forced;
  const b = s.board;
  const deadline = Date.now() + budgetMs;
  const nodes = { n: 0 };
  // middle columns first
  const order = legalCols(b).sort((x, y) => centre(b, y) - centre(b, x) || x - y);
  const maxDepth = Math.min(s.rivals.length > 1 ? SIKKA_BOT.expert.depthMany : SIKKA_BOT.expert.depth2, b.cells.length - b.filled);
  let picks = [order[0]];
  let first = order[0];
  for (let depth = 1; depth <= maxDepth; depth++) {
    const now: { col: number; v: number }[] = [];
    let alpha = -Infinity;
    try {
      for (const col of [first, ...order.filter((c) => c !== first)]) {
        let v: number;
        if (b.play(col, s.me)) v = WIN;
        else v = depth <= 1 ? evaluate(b, s.me) : search(b, s, order, depth - 1, alpha - 1, Infinity, 1, 1, deadline, nodes);
        b.undo(col);
        now.push({ col, v });
        if (v > alpha) alpha = v;
      }
    } catch (err) {
      if (err instanceof Timeout) break;
      throw err;
    }
    picks = now.filter((x) => x.v === alpha).map((x) => x.col);
    first = picks[0];
    // a sure win or a sure loss: deeper looks change nothing
    if (Math.abs(alpha) >= WIN - 200) break;
  }
  return picks[Math.floor(rand() * picks.length)] ?? first;
}

export function decide(g: SikkaGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): SikkaMoveInput {
  const s = seen(g, botId);
  const col = level === 'normal' ? normal(s, rand) : level === 'expert' ? expert(s, rand, thinkMs(budgetMs ?? SIKKA_BOT.expert.ms)) : hard(s);
  return { type: 'drop', col };
}
