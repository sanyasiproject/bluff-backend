import { RASTA_SIZE, type BotLevel, type RastaMoveInput, type RastaView } from '../../types.js';
import { RastaBoard, wallOf } from './core.js';
import { thinkMs } from '../thinkBudget.js';

const WIN = 10_000;
const WALL_W = 0.3;
/** root bonus per step of progress (search only) */
const PROGRESS = 1;
/** a move: a cell 0..80 for a step, WALL + code for a wall, PASS when boxed in */
const WALL = 1000;
const PASS = -1;

/** by level: walls considered at the root and inside the search, Expert's time cap */
export const RASTA_BOT = {
  normal: { wallChance: 0.3, noise: 0.1 },
  hard: { root: 12, inner: 8 },
  expert: { root: 30, inner: 8, ms: 250, depth: 8 },
} as const;

/** the bot's board from its own view (the game hides nothing, the view is all it reads) */
export function boardOf(v: RastaView, me: string): { b: RastaBoard; seat: number } {
  const seat = v.seats.indexOf(me);
  const turn = v.turnId ? v.seats.indexOf(v.turnId) : seat;
  const b = new RastaBoard(v.pawns, v.sides, v.seats.map((id) => v.wallsLeft[id] ?? 0), turn, v.walls);
  return { b, seat };
}

const alive = (b: RastaBoard): number[] => b.pawns.map((p, s) => (p >= 0 ? s : -1)).filter((s) => s >= 0);
const distOf = (b: RastaBoard, s: number): number => b.dist(b.pawns[s], b.sides[s]);

/** the opponent closest to their goal (ties: seat order after me) */
export function leaderOf(b: RastaBoard, me: number): number {
  const n = b.pawns.length;
  let best = -1;
  let bestD = Infinity;
  for (let k = 1; k < n; k++) {
    const s = (me + k) % n;
    if (b.pawns[s] < 0) continue;
    const d = distOf(b, s);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

/** how good the board is for seat s: the opponents' path (2p) or the leader's (3–4p) minus mine, plus walls in hand */
export function evaluate(b: RastaBoard, s: number): number {
  if (b.winner >= 0) return b.winner === s ? WIN : -WIN;
  const mine = distOf(b, s);
  let opp = Infinity;
  let oppWalls = 0;
  for (const o of alive(b)) {
    if (o === s) continue;
    const d = distOf(b, o);
    if (d < opp) opp = d;
    oppWalls += b.wallsLeft[o];
  }
  if (opp === Infinity) return WIN;
  const two = b.pawns.length === 2;
  return opp - mine + WALL_W * (b.wallsLeft[s] - (two ? oppWalls : 0));
}

const scratch = new Int16Array(RASTA_SIZE * RASTA_SIZE);

/** the target's current shortest path as cells, pawn first */
function pathOf(b: RastaBoard, target: number): number[] {
  const map = b.distMap(b.sides[target], scratch);
  let at = b.pawns[target];
  const path = [at];
  while (at >= 0 && map[at] > 0) {
    let nxt = -1;
    for (let k = 0; k < 4 && nxt < 0; k++) {
      const n = b.next(at, k);
      if (n >= 0 && map[n] === map[at] - 1) nxt = n;
    }
    if (nxt < 0) break;
    path.push(nxt);
    at = nxt;
  }
  return path;
}

/** walls for `mover` that lengthen `target`'s path (blocking an edge of it), legal, best net gain first */
export function candidates(b: RastaBoard, mover: number, target: number, limit: number): { code: number; gain: number }[] {
  if (target < 0 || b.wallsLeft[mover] <= 0 || limit <= 0) return [];
  const path = pathOf(b, target);
  const G = RASTA_SIZE - 1;
  const codes = new Set<number>();
  const add = (r: number, c: number, v: boolean) => {
    if (r >= 0 && c >= 0 && r < G && c < G) codes.add((v ? 64 : 0) + r * G + c);
  };
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i];
    const z = path[i + 1];
    const ra = Math.floor(a / RASTA_SIZE);
    const ca = a % RASTA_SIZE;
    if (ca === z % RASTA_SIZE) {
      const r = Math.min(ra, Math.floor(z / RASTA_SIZE));
      add(r, ca - 1, false);
      add(r, ca, false);
    } else {
      const c = Math.min(ca, z % RASTA_SIZE);
      add(ra - 1, c, true);
      add(ra, c, true);
    }
  }
  const dT = distOf(b, target);
  const dMe = distOf(b, mover);
  const out: { code: number; gain: number }[] = [];
  for (const code of codes) {
    if (!b.fits(code)) continue;
    b.setWall(code, true);
    const t = distOf(b, target);
    let ok = t >= 0;
    let me = dMe;
    for (const s of alive(b)) {
      if (!ok) break;
      if (s === target) continue;
      const d = distOf(b, s);
      if (d < 0) ok = false;
      if (s === mover) me = d;
    }
    b.setWall(code, false);
    if (!ok || t - dT < 1) continue;
    out.push({ code, gain: t - dT - (me - dMe) });
  }
  out.sort((x, y) => y.gain - x.gain || x.code - y.code);
  return out.slice(0, limit);
}

/** the seat's steps, closest to its goal first (ties: lower cell) */
function stepsByDist(b: RastaBoard, s: number): number[] {
  const map = b.distMap(b.sides[s], scratch);
  const big = 999;
  const key = (c: number) => (map[c] < 0 ? big : map[c]);
  return b.steps(s).sort((x, y) => key(x) - key(y) || x - y);
}

/** any legal wall at all (a boxed-in pawn must place one) */
function anyWall(b: RastaBoard): number {
  if (b.wallsLeft[b.turn] <= 0) return -1;
  for (let code = 0; code < 128; code++) if (b.canWall(code)) return code;
  return -1;
}

/** moves for the side to move: the best step, walls by gain, the other steps */
function movesOf(b: RastaBoard, target: number, walls: number): number[] {
  const s = b.turn;
  const steps = stepsByDist(b, s);
  const ws = candidates(b, s, target, walls).map((w) => WALL + w.code);
  const out = steps.length > 0 ? [steps[0], ...ws, ...steps.slice(1)] : ws;
  if (out.length === 0) {
    const w = anyWall(b);
    return w >= 0 ? [WALL + w] : [PASS];
  }
  return out;
}

function play(b: RastaBoard, m: number): void {
  if (m === PASS) b.playPass();
  else if (m >= WALL) b.playWall(m - WALL);
  else b.playStep(m);
}

const toInput = (m: number): RastaMoveInput => {
  if (m >= WALL) return { type: 'wall', ...wallOf(m - WALL) };
  return { type: 'step', to: m };
};

class Timeout extends Error {}

interface Ctx {
  deadline: number;
  nodes: number;
  inner: number;
}

/** alpha-beta (negamax) to a depth for 2 players; throws Timeout past the deadline */
function negamax(b: RastaBoard, depth: number, alpha: number, beta: number, ply: number, ctx: Ctx): number {
  if ((++ctx.nodes & 15) === 0 && Date.now() > ctx.deadline) throw new Timeout();
  if (b.winner >= 0) return b.winner === b.turn ? WIN - ply : -(WIN - ply);
  if (depth === 0) return evaluate(b, b.turn);
  let best = -Infinity;
  for (const m of movesOf(b, leaderOf(b, b.turn), ctx.inner)) {
    play(b, m);
    const v = -negamax(b, depth - 1, -beta, -alpha, ply + 1, ctx);
    b.undo();
    if (v > best) best = v;
    if (v > alpha) alpha = v;
    if (alpha >= beta) break;
  }
  return best;
}

/** 2 players: the best move by iterative deepening within budgetMs (depth 1 always finishes) */
export function searchBest(root: RastaBoard, maxDepth: number, budgetMs: number, rootWalls: number, innerWalls: number): number {
  const b = root.clone();
  const moves = movesOf(b, leaderOf(b, b.turn), rootWalls);
  if (moves.length === 1) return moves[0];
  // a step's progress counts at the root, so the search's horizon never makes the pawn shuffle back and forth
  const me = b.turn;
  const d0 = distOf(b, me);
  const biasOf = (m: number) => (m >= 0 && m < WALL ? PROGRESS * (d0 - b.dist(m, b.sides[me])) : 0);
  const ctx: Ctx = { deadline: Infinity, nodes: 0, inner: innerWalls };
  const end = Date.now() + budgetMs;
  let best = moves[0];
  for (let depth = 1; depth <= maxDepth; depth++) {
    let alpha = -Infinity;
    let pick = best;
    try {
      for (const m of [best, ...moves.filter((x) => x !== best)]) {
        const bias = biasOf(m);
        play(b, m);
        const v = -negamax(b, depth - 1, -Infinity, -(alpha - bias), 1, ctx) + bias;
        b.undo();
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
    // a forced win found: no need to look deeper
    if (alpha >= WIN - 100) break;
    ctx.deadline = end;
    if (Date.now() > end) break;
  }
  return best;
}

/** 3–4 players: my move, then the next player's reply: their own best (Hard), or blended with the one worst for me (Expert, paranoid) */
function twoPly(root: RastaBoard, me: number, rootWalls: number, innerWalls: number, paranoid: boolean, deadline: number): number {
  const b = root.clone();
  const moves = movesOf(b, leaderOf(b, me), rootWalls);
  let best = moves[0];
  let bestV = -Infinity;
  for (const m of moves) {
    if (bestV > -Infinity && Date.now() > deadline) break;
    play(b, m);
    let v = WIN;
    if (b.winner !== me) {
      const opp = b.turn;
      // their own best reply, judged by their evaluation
      let theirs = -Infinity;
      let own = evaluate(b, me);
      for (const r of movesOf(b, leaderOf(b, opp), innerWalls)) {
        play(b, r);
        const t = evaluate(b, opp);
        if (t > theirs) {
          theirs = t;
          own = evaluate(b, me);
        }
        b.undo();
      }
      v = own;
      if (paranoid) {
        // the reply that hurts me most, walls aimed at me included
        let worst = own;
        for (const r of movesOf(b, me, innerWalls)) {
          play(b, r);
          worst = Math.min(worst, evaluate(b, me));
          b.undo();
        }
        v = (own + worst) / 2;
      }
    }
    b.undo();
    if (v > bestV) {
      bestV = v;
      best = m;
    }
  }
  return best;
}

/** Normal: step along my shortest path; now and then a good wall, a little noise */
function normal(b: RastaBoard, me: number, rand: () => number): number {
  const steps = stepsByDist(b, me);
  if (steps.length > 1 && rand() < RASTA_BOT.normal.noise) return steps[Math.floor(rand() * steps.length)];
  if (b.wallsLeft[me] > 0 && rand() < RASTA_BOT.normal.wallChance) {
    const good = candidates(b, me, leaderOf(b, me), 30).filter((w) => w.gain >= 2);
    if (good.length > 0) return WALL + good[Math.floor(rand() * good.length)].code;
  }
  if (steps.length > 0) {
    const map = b.distMap(b.sides[me], scratch);
    const top = steps.filter((s) => map[s] === map[steps[0]]);
    return top[Math.floor(rand() * top.length)];
  }
  const w = anyWall(b);
  return w >= 0 ? WALL + w : PASS;
}

/** Expert: a won race (the rival has no walls and is no closer) just runs */
function expert(b: RastaBoard, me: number, budgetMs: number): number {
  const lv = RASTA_BOT.expert;
  if (b.pawns.length === 2 || alive(b).length === 2) {
    const opp = alive(b).find((s) => s !== me) ?? -1;
    const steps = stepsByDist(b, me);
    if (opp >= 0 && b.wallsLeft[opp] === 0 && steps.length > 0 && distOf(b, me) <= distOf(b, opp)) return steps[0];
    if (b.pawns.length === 2) return searchBest(b, lv.depth, budgetMs, lv.root, lv.inner);
  }
  return twoPly(b, me, lv.root, lv.inner, true, Date.now() + budgetMs);
}

/** a bot's (or a timed-out person's) move from its own view; 'hard' is deterministic */
export function decide(v: RastaView, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): RastaMoveInput {
  const { b, seat } = boardOf(v, botId);
  b.turn = seat;
  let m: number;
  if (level === 'normal') m = normal(b, seat, rand);
  else if (level === 'expert') m = expert(b, seat, thinkMs(budgetMs ?? RASTA_BOT.expert.ms));
  else {
    const lv = RASTA_BOT.hard;
    m = b.pawns.length === 2 ? searchBest(b, 2, Infinity, lv.root, lv.inner) : twoPly(b, seat, lv.root, lv.inner, false, Infinity);
  }
  // boxed in with nothing to place: the game skips such turns, so this never reaches it
  if (m === PASS) return { type: 'step', to: b.pawns[seat] };
  return toInput(m);
}
