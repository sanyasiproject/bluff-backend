import { NAVA_QUIET_LIMIT, type BotLevel, type NavaMoveInput } from '../../types.js';
import { navaKey, NavaCore, twosThrough, type NavaSearchMove, type Side } from './core.js';
import type { NavaGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';

const WIN = 100_000;

/** how good the position is for side s: gotis, open twos, lines, mobility, blocked gotis, flying */
export function evaluate(core: NavaCore, s: Side): number {
  const o = (1 - s) as Side;
  if (core.total(o) < 3) return WIN;
  if (core.total(s) < 3) return -WIN;
  let score = (core.total(s) - core.total(o)) * 100;
  const lines = core.lineCounts();
  const mob = core.mobilities();
  for (const x of [s, o] as Side[]) {
    const sign = x === s ? 1 : -1;
    const fly = core.canFly(x);
    // a flier can close any open two from anywhere
    let v = lines[x] * (fly ? 30 : 12) + lines[2 + x] * 8;
    if (!fly) v += mob[x] * 2 - mob[2 + x] * 3;
    score += sign * v;
  }
  return score;
}

class Timeout extends Error {}

interface Search {
  deadline: number;
  /** a node cap keeps Hard deterministic and every level bounded when the clock stands still */
  maxNodes: number;
  nodes: number;
}

function tick(s: Search): void {
  s.nodes++;
  if (s.nodes > s.maxNodes || ((s.nodes & 1023) === 0 && Date.now() > s.deadline)) throw new Timeout();
}

// takes first, then blocks of their twos, then own twos; first (the last best) ahead of all
function ordered(core: NavaCore, moves: NavaSearchMove[], first: NavaSearchMove | null): NavaSearchMove[] {
  const s = core.side;
  const k = (m: NavaSearchMove) => {
    let v = m === first ? 1e6 : m.takes.length * 1000;
    if (m.to >= 0) v += twosThrough(core.cells, m.to, 1 - s) * 100 + twosThrough(core.cells, m.to, s) * 40;
    return v;
  };
  return moves.map((m) => ({ m, v: k(m) })).sort((a, b) => b.v - a.v).map((x) => x.m);
}

function negamax(core: NavaCore, depth: number, alpha: number, beta: number, ply: number, s: Search): number {
  tick(s);
  const side = core.side;
  if (core.total(side) < 3) return -(WIN - ply);
  if (depth <= 0) return evaluate(core, side);
  const moves = core.moves();
  // no move in the moving phase: lost
  if (moves.length === 0) return -(WIN - ply);
  // generating moves is work too: charge it against the node cap
  s.nodes += moves.length >> 2;
  let best = -Infinity;
  // just above the leaves ordering costs more than it saves
  for (const m of depth > 1 ? ordered(core, moves, null) : moves) {
    core.play(m);
    const v = -negamax(core, depth - 1, -beta, -alpha, ply + 1, s);
    core.undo();
    if (v > best) best = v;
    if (v > alpha) alpha = v;
    if (alpha >= beta) break;
  }
  return best;
}

/** the best move by iterative deepening up to maxDepth, within budgetMs and maxNodes; scores of the root moves at the last full depth */
export function searchBest(root: NavaCore, maxDepth: number, budgetMs: number, maxNodes = Infinity, drawn: (m: NavaSearchMove) => boolean = () => false): { move: NavaSearchMove; scores: Map<NavaSearchMove, number> } {
  const core = root.clone();
  const roots = core.moves();
  const s: Search = { deadline: Date.now() + budgetMs, maxNodes, nodes: 0 };
  let best = ordered(core, roots, null)[0];
  let scores = new Map<NavaSearchMove, number>();
  if (roots.length === 1) return { move: best, scores: new Map([[best, 0]]) };
  for (let depth = 1; depth <= maxDepth; depth++) {
    const now = new Map<NavaSearchMove, number>();
    let alpha = -Infinity;
    let pick = best;
    try {
      for (const m of ordered(core, roots, best)) {
        // a move that ends the game in a draw (repetition, quiet rule) scores 0
        let v = 0;
        if (!drawn(m)) {
          core.play(m);
          v = -negamax(core, depth - 1, -Infinity, -alpha, 1, s);
          core.undo();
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
    if (alpha >= WIN - 100) break;
  }
  return { move: best, scores };
}

/** by level: Normal looks 2 plies ahead with noise, Hard 4 (node cap, no clock: the same move every time), Expert deepens for up to ms */
export const NAVA_BOT = {
  normal: { depth: 2, ms: 40, noise: 60, nodes: 40_000 },
  hard: { depth: 4, ms: Infinity, noise: 0, nodes: 6_000 },
  expert: { depth: 12, ms: 200, noise: 0, nodes: 2_000_000 },
} as const;

/** the game's position as a search core (with the takes still due on a remove step) */
export function coreOf(g: NavaGame): NavaCore {
  const side = g.seatOf(g.turnId ?? g.order[0]);
  return new NavaCore(g.cells, g.inHand, side, g.flying, g.double, g.step === 'remove' ? g.removeLeft : 0);
}

/** this slide (with nothing taken) reaches the quiet limit or makes a position the third time */
function drawsNow(g: NavaGame, core: NavaCore, m: NavaSearchMove): boolean {
  if (!core.moving() || m.from < 0 || m.to < 0 || m.takes.length > 0) return false;
  if (g.quiet + 1 >= NAVA_QUIET_LIMIT) return true;
  core.play(m);
  const k = navaKey(core.cells, core.side);
  core.undo();
  return (g.seen.get(k) ?? 0) >= 2;
}

/** the step due now as a game:move payload: the place or slide, or the take on a remove step; auto for a person's timed-out turn */
export function decide(g: NavaGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): NavaMoveInput & { auto?: boolean } {
  const lv = NAVA_BOT[level] ?? NAVA_BOT.hard;
  const core = coreOf(g);
  const { move, scores } = searchBest(core, lv.depth, thinkMs(budgetMs ?? lv.ms), lv.nodes, (m) => drawsNow(g, core, m));
  let pick = move;
  if (lv.noise > 0 && scores.size > 1) {
    // noisy levels pick among close moves, never throwing away a win
    let bestV = -Infinity;
    for (const [m, v] of scores) {
      const nv = v >= WIN - 100 ? v + WIN : v + (rand() * 2 - 1) * lv.noise;
      if (nv > bestV) {
        bestV = nv;
        pick = m;
      }
    }
  }
  const out: NavaMoveInput = g.step === 'remove' ? { type: 'remove', at: pick.takes[0] } : pick.from < 0 ? { type: 'place', to: pick.to } : { type: 'move', from: pick.from, to: pick.to };
  // a person's turn played by the timer shows as automatic
  return g.bots.has(botId) ? out : { ...out, auto: true };
}
