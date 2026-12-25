import { TAPU_MANY, type BotLevel, type TapuMoveInput, type TapuView } from '../../types.js';
import { TapuCore } from './core.js';
import type { TapuGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';

const WIN = 100_000;

/** by level: Normal looks at its own turn with noise, Hard 3 turns (deterministic: a node cap, not the clock), Expert deepens for up to ms */
export const TAPU_BOT = {
  normal: { depth: 1, ms: 30, noise: 3, nodes: 20_000 },
  hard: { depth: 3, ms: 60, noise: 0, nodes: 12_000 },
  expert: { depth: 10, ms: 200, noise: 0, nodes: Infinity },
} as const;

/** 3–4 players: Expert's paranoid search (me against everyone) is shallower */
export const TAPU_PARANOID = { depth: 4, ms: 250 } as const;

/** 6 or more seats: what each of my free neighbour tiles that a rival also touches costs */
export const TAPU_CROWD = 1.5;

/** one turn: the step and the tile sunk (-1: none left) */
export type TapuCand = { to: number; sink: number; key: number };

class Timeout extends Error {}

type Ctx = { me: number; nodes: number; maxNodes: number; deadline: number; sinks: number };

/** how good the board is for player me: my steps against theirs, plus the tiles I reach first late in the game */
export function evaluate(c: TapuCore, me: number): number {
  const my = c.mobility(me);
  let opp = 0;
  let k = 0;
  let outs = 0;
  for (let q = 0; q < c.n; q++) {
    if (q === me) continue;
    if (c.alive(q)) {
      opp += c.mobility(q);
      k++;
    } else outs++;
  }
  if (k === 0) return WIN;
  let score = my - (1.5 * opp) / k + 25 * outs;
  if (my === 0) score -= 40;
  // 6 or more seats: stay out of crowds, where everyone sinks first
  if (c.n >= TAPU_MANY) score -= TAPU_CROWD * crowd(c, me);
  let left = 0;
  for (let i = 0; i < c.tiles.length; i++) left += c.tiles[i];
  if (left <= c.tiles.length * 0.6) {
    // late game: the tiles each side gets to first
    const r = c.reach();
    let theirs = 0;
    for (let q = 0; q < c.n; q++) if (q !== me && c.alive(q)) theirs += r[q];
    score += r[me] - theirs / k;
  }
  return score;
}

/** my free neighbour tiles that another piece also touches: the tiles everyone sinks first */
function crowd(c: TapuCore, me: number): number {
  const at = c.pos[me];
  if (at < 0) return 0;
  let k = 0;
  for (const x of c.nb[at]) {
    if (!c.tiles[x] || c.occ[x]) continue;
    for (const y of c.nb[x]) {
      if (y !== at && c.occ[y]) {
        k++;
        break;
      }
    }
  }
  return k;
}

const cheb = (size: number, a: number, b: number) => Math.max(Math.abs(Math.floor(a / size) - Math.floor(b / size)), Math.abs((a % size) - (b % size)));

/** p's turns: each step with the sinks that cut the rivals' steps most (top `cap`) plus the tile farthest from me; best first */
export function candidates(c: TapuCore, p: number, cap: number, fixedTo = -1): TapuCand[] {
  const from = c.pos[p];
  const tos = fixedTo >= 0 ? [fixedTo] : c.moves(p);
  const out: TapuCand[] = [];
  const cnt = new Int8Array(c.tiles.length);
  const touched: number[] = [];
  for (const to of tos) {
    c.occ[from] = 0;
    c.occ[to] = 1;
    c.pos[p] = to;
    const myMob = c.mobility(p);
    let oppMob = 0;
    touched.length = 0;
    for (let q = 0; q < c.n; q++) {
      if (q === p || c.pos[q] < 0) continue;
      for (const x of c.nb[c.pos[q]]) {
        if (!c.tiles[x] || c.occ[x]) continue;
        oppMob++;
        if (cnt[x]++ === 0) touched.push(x);
      }
    }
    // rank: rivals' steps removed, then away from me, then the lower cell
    const rank = (x: number) => cnt[x] * 1024 - (cheb(c.size, x, to) === 1 ? 512 : 0) - x;
    touched.sort((x, y) => rank(y) - rank(x));
    const k = Math.min(cap, touched.length);
    for (let i = 0; i < k; i++) {
      const x = touched[i];
      out.push({ to, sink: x, key: myMob - (cheb(c.size, x, to) === 1 ? 1 : 0) - 1.5 * (oppMob - cnt[x]) });
    }
    // the move's own best: the empty tile farthest from my new spot
    let far = -1;
    let farD = -1;
    for (let x = 0; x < c.tiles.length; x++) {
      if (!c.tiles[x] || c.occ[x] || cnt[x]) continue;
      const d = cheb(c.size, x, to);
      if (d > farD) {
        farD = d;
        far = x;
      }
    }
    if (far >= 0) out.push({ to, sink: far, key: myMob - (farD === 1 ? 1 : 0) - 1.5 * oppMob });
    else if (k === 0) out.push({ to, sink: -1, key: myMob - 1.5 * oppMob });
    for (const x of touched) cnt[x] = 0;
    c.occ[to] = 0;
    c.occ[from] = 1;
    c.pos[p] = from;
  }
  return out.sort((a, b) => b.key - a.key || a.to - b.to || a.sink - b.sink);
}

/** paranoid alpha-beta: me maximises, every rival minimises my score; a stuck rival goes out without using depth */
function search(c: TapuCore, p: number, depth: number, alpha: number, beta: number, ply: number, ctx: Ctx): number {
  if (++ctx.nodes > ctx.maxNodes || ((ctx.nodes & 15) === 0 && Date.now() > ctx.deadline)) throw new Timeout();
  const me = ctx.me;
  if (c.mobility(p) === 0) {
    if (p === me) return -(WIN - ply);
    c.knockOut(p);
    const nx = c.next(p);
    const v = nx === me && c.next(me) === me ? WIN - ply : search(c, nx, depth, alpha, beta, ply, ctx);
    c.undo();
    return v;
  }
  if (depth === 0) return evaluate(c, me);
  const max = p === me;
  let best = max ? -Infinity : Infinity;
  for (const m of candidates(c, p, ctx.sinks)) {
    c.play(p, m.to, m.sink);
    const v = search(c, c.next(p), depth - 1, alpha, beta, ply + 1, ctx);
    c.undo();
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

/** the best turn for player 0 by iterative deepening within budgetMs / maxNodes; fixedTo: already stepped, only the sink is left */
export function searchBest(root: TapuCore, maxDepth: number, budgetMs: number, maxNodes = Infinity, fixedTo = -1): { best: TapuCand; scores: Map<TapuCand, number> } {
  const ctx: Ctx = { me: 0, nodes: 0, maxNodes, deadline: Date.now() + budgetMs, sinks: 4 };
  const mark = root.played;
  let cands = candidates(root, 0, 8, fixedTo);
  let best = cands[0];
  let scores = new Map<TapuCand, number>();
  for (let depth = 1; depth <= maxDepth; depth++) {
    const now = new Map<TapuCand, number>();
    let alpha = -Infinity;
    let pick = best;
    try {
      for (const m of cands) {
        root.play(0, m.to, m.sink);
        const v = search(root, root.next(0), depth - 1, alpha, Infinity, 1, ctx);
        root.undo();
        now.set(m, v);
        if (v > alpha) {
          alpha = v;
          pick = m;
        }
      }
    } catch (err) {
      // a timeout leaves the core mid-line: take those moves back
      while (root.played > mark) root.undo();
      if (err instanceof Timeout) break;
      throw err;
    }
    best = pick;
    scores = now;
    // a sure result either way: no need to look deeper
    if (Math.abs(alpha) >= WIN - 100) break;
    cands = [best, ...cands.filter((m) => m !== best)];
  }
  return { best, scores };
}

/** a bot's turn from its own view only: { type: 'turn', to, sink }, or { type: 'sink', at } once it has stepped */
export function decideView(v: TapuView, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): TapuMoveInput {
  const n = v.seats.length;
  const s = v.seats.indexOf(botId);
  // search order: the bot first, then the seats after it
  const pos = Array.from({ length: n }, (_, k) => v.pieces[(s + k) % n]);
  const core = new TapuCore(v.size, v.tiles, pos);
  const lv = TAPU_BOT[level] ?? TAPU_BOT.hard;
  const rivals = pos.filter((p, k) => k > 0 && p >= 0).length;
  const paranoid = level === 'expert' && rivals > 1;
  const depth = paranoid ? TAPU_PARANOID.depth : lv.depth;
  const ms = thinkMs(budgetMs ?? (paranoid ? TAPU_PARANOID.ms : lv.ms));
  const sinkStep = v.step === 'sink' && v.turnId === botId;
  const { best, scores } = searchBest(core, depth, ms, lv.nodes, sinkStep ? pos[0] : -1);
  let pick = best;
  if (lv.noise > 0 && scores.size > 1) {
    // noisy levels pick among close turns, never throwing away a win
    let bestV = -Infinity;
    for (const [m, val] of scores) {
      const nv = val >= WIN - 100 ? val + WIN : val + (rand() * 2 - 1) * lv.noise;
      if (nv > bestV) {
        bestV = nv;
        pick = m;
      }
    }
  }
  if (sinkStep) return { type: 'sink', at: pick.sink };
  return { type: 'turn', to: pick.to, sink: pick.sink };
}

export function decide(g: TapuGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): TapuMoveInput {
  return decideView(g.view(), botId, level, rand, budgetMs);
}
