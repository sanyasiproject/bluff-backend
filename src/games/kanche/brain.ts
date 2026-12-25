import {
  KANCHE_DIRS,
  KANCHE_EMPTY,
  kancheEdge,
  kancheFreeEdges,
  kancheKhatra,
  kancheLocks,
  kancheTilt,
  type BotLevel,
  type KancheDir,
  type KancheGrow,
  type KancheMoveInput,
} from '../../types.js';
import { biggestLocked, type KancheGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';

/** the tray as bots see it (plain copies, never the game's own arrays) */
export interface KState {
  cells: number[];
  locked: boolean[];
}

export interface KCtx {
  size: number;
  lockSize: number;
  grow: KancheGrow;
  /** colours still playing, in seat order */
  colours: number[];
  /** by colour: the place in turn order from the starter (the later seat wins a full tie) */
  turnPos?: number[];
}

/** one turn: the edge cell (null: already placed, or no edge free) and the tilt */
export interface KTurn {
  cell: number | null;
  dir: KancheDir;
}

/** Expert's time cap per turn on the event loop */
export const EXPERT_BUDGET_MS = 250;
/** Hard plays on at most this many turns in all (its few best, 2 rounds each) */
const HARD_WORK = 16;
const HARD_TOP = 4;
const EXPERT_TOP = 12;

const neighbours = (i: number, size: number): number[] => {
  const r = Math.floor(i / size);
  const c = i % size;
  const out: number[] = [];
  if (r > 0) out.push(i - size);
  if (r < size - 1) out.push(i + size);
  if (c > 0) out.push(i - 1);
  if (c < size - 1) out.push(i + 1);
  return out;
};

/** every turn a colour can take from here */
export function turnsOf(ctx: KCtx, s: KState, placedAlready: boolean): KTurn[] {
  const cells: (number | null)[] = placedAlready ? [null] : kancheFreeEdges(s.cells, ctx.size);
  if (cells.length === 0) cells.push(null);
  return cells.flatMap((cell) => KANCHE_DIRS.map((dir) => ({ cell, dir })));
}

/** the tray after a turn, with the cells that locked */
export function applyTurn(ctx: KCtx, s: KState, colour: number, t: KTurn): { s: KState; newly: number[] } {
  const start = t.cell === null ? s.cells : s.cells.slice();
  if (t.cell !== null) start[t.cell] = colour;
  const tilted = kancheTilt(start, s.locked, ctx.size, t.dir);
  const newly = kancheLocks(tilted.cells, s.locked, ctx.size, ctx.lockSize, ctx.grow);
  let locked = s.locked;
  if (newly.length > 0) {
    locked = s.locked.slice();
    for (const i of newly) locked[i] = true;
  }
  return { s: { cells: tilted.cells, locked }, newly };
}

/** loose groups one tilt would lock, by colour (0–3) */
export function khatraGroups(ctx: KCtx, s: KState): number[] {
  const out = [0, 0, 0, 0];
  const hot = new Set(kancheKhatra(s.cells, s.locked, ctx.size, ctx.lockSize, ctx.grow));
  const seen = new Set<number>();
  for (const h of hot) {
    if (seen.has(h)) continue;
    const c = s.cells[h];
    if (c < 0 || c > 3) continue;
    out[c]++;
    const stack = [h];
    seen.add(h);
    while (stack.length > 0) {
      const i = stack.pop()!;
      for (const j of neighbours(i, ctx.size)) {
        if (hot.has(j) && !seen.has(j) && s.cells[j] === c) {
          seen.add(j);
          stack.push(j);
        }
      }
    }
  }
  return out;
}

/** the leader among the others: the top score, ahead of me; -1 when none */
function leaderOf(ctx: KCtx, scores: number[], me: number): number {
  let lead = -1;
  for (const c of ctx.colours) {
    if (c === me) continue;
    if (scores[c] > scores[me] && (lead < 0 || scores[c] > scores[lead])) lead = c;
  }
  return lead;
}

/** the shared evaluation of a turn for colour me (scores before the turn) */
export function evalTurn(ctx: KCtx, after: KState, newly: number[], me: number, scores: number[]): number {
  const many = ctx.colours.length >= 3;
  const lead = leaderOf(ctx, scores, me);
  let v = 0;
  for (const i of newly) {
    const c = after.cells[i];
    if (c === me) v += 10;
    else if (c >= 0 && c <= 3) v -= many && c === lead ? 12 : 8;
  }
  const kh = khatraGroups(ctx, after);
  for (const c of ctx.colours) {
    if (c === me) v += 3 * kh[c];
    else v -= 3 * kh[c] * (c === lead ? 2 : 1);
  }
  const loose = (i: number) => after.cells[i] === me && !after.locked[i];
  for (let i = 0; i < after.cells.length; i++) {
    const v0 = after.cells[i];
    if (ctx.grow === 'pair' && loose(i) && neighbours(i, ctx.size).some((j) => after.cells[j] === me && after.locked[j])) v += 1;
    // an empty edge cell next to an own loose pair
    if (v0 === KANCHE_EMPTY && kancheEdge(i, ctx.size) && neighbours(i, ctx.size).some((j) => loose(j) && neighbours(j, ctx.size).some(loose))) v += 1;
  }
  return v;
}

/** points a turn's locks are worth to its mover right away */
function gainOf(after: KState, newly: number[], me: number): number {
  let g = 0;
  for (const i of newly) g += after.cells[i] === me ? 10 : -8;
  return g;
}

const ownLocks = (after: KState, newly: number[], me: number) => newly.filter((i) => after.cells[i] === me).length;

interface Scored {
  t: KTurn;
  s: KState;
  newly: number[];
  v: number;
}

/** every turn scored by the shared evaluation, best first (stable: ties keep the candidate order) */
export function scoreTurns(ctx: KCtx, s: KState, me: number, scores: number[], placedAlready: boolean): Scored[] {
  const out = turnsOf(ctx, s, placedAlready).map((t) => {
    const r = applyTurn(ctx, s, me, t);
    return { t, s: r.s, newly: r.newly, v: evalTurn(ctx, r.s, r.newly, me, scores) };
  });
  return out.sort((a, b) => b.v - a.v);
}

/** the best immediate gain a colour can take from here */
export function bestGain(ctx: KCtx, s: KState, colour: number): number {
  let best = -Infinity;
  for (const t of turnsOf(ctx, s, false)) {
    const r = applyTurn(ctx, s, colour, t);
    best = Math.max(best, gainOf(r.s, r.newly, colour));
  }
  return best === -Infinity ? 0 : best;
}

/** Normal: the best by the evaluation, a quarter of the time any of the top 3; a clean lock of 3+ is always taken */
export function normalTurn(ctx: KCtx, s: KState, me: number, scores: number[], placedAlready: boolean, rand: () => number): KTurn {
  const all = scoreTurns(ctx, s, me, scores, placedAlready);
  const clean = all.find((x) => ownLocks(x.s, x.newly, me) >= 3 && x.newly.every((i) => x.s.cells[i] === me));
  if (clean) return clean.t;
  if (rand() < 0.25) return all[Math.floor(rand() * Math.min(3, all.length))].t;
  return all[0].t;
}

class OutOfTime extends Error {}

/** a position in a played-out line: the tray, and by colour the score, self-locked marbles and marbles left */
interface Node {
  s: KState;
  scores: number[];
  self: number[];
  left: number[];
}

/** the next colour after c (seat order) with marbles left; null once nobody has any */
function nextOf(ctx: KCtx, left: number[], c: number): number | null {
  const n = ctx.colours.length;
  const at = ctx.colours.indexOf(c);
  for (let k = 1; k <= n; k++) {
    const o = ctx.colours[(at + k) % n];
    if (left[o] > 0) return o;
  }
  return null;
}

/** the position after colour c's turn */
function child(ctx: KCtx, node: Node, c: number, after: KState, newly: number[], placedAlready: boolean): Node {
  const left = node.left.slice();
  if (!placedAlready) left[c]--;
  if (newly.length === 0) return { s: after, scores: node.scores, self: node.self, left };
  const scores = node.scores.slice();
  const self = node.self.slice();
  for (const i of newly) {
    const o = after.cells[i];
    if (!ctx.colours.includes(o)) continue;
    scores[o]++;
    if (o === c) self[o]++;
  }
  return { s: after, scores, self, left };
}

/** a position's worth to each colour: at the end the finish order (score, biggest group, self-locked, later seat), else locked marbles and threats */
function worthOf(ctx: KCtx, node: Node, done: boolean): number[] {
  const kh = done ? [0, 0, 0, 0] : khatraGroups(ctx, node.s);
  return [0, 1, 2, 3].map((c) => {
    const big = ctx.colours.includes(c) ? biggestLocked(node.s.cells, node.s.locked, ctx.size, c) : 0;
    if (done) return 10_000 * node.scores[c] + 100 * big + node.self[c] + 0.01 * (ctx.turnPos?.[c] ?? 0);
    return 10 * node.scores[c] + 3 * kh[c] + 0.3 * big + 0.2 * node.self[c];
  });
}

/** my lead over the best of the rest */
function marginOf(ctx: KCtx, vec: number[], me: number): number {
  let best = -Infinity;
  for (const c of ctx.colours) if (c !== me) best = Math.max(best, vec[c]);
  return vec[me] - (best === -Infinity ? 0 : best);
}

/** plays a line on: every player takes the shared evaluation's best turn, for plies turns or to the end; my margin then (the next mover's best gain counted) */
function playOut(ctx: KCtx, node: Node, mover: number | null, plies: number, me: number, deadline: number): number {
  let n = node;
  let who = mover;
  for (let k = 0; k < plies && who !== null; k++) {
    if (Date.now() > deadline) throw new OutOfTime();
    const best = scoreTurns(ctx, n.s, who, n.scores, false)[0];
    n = child(ctx, n, who, best.s, best.newly, false);
    who = nextOf(ctx, n.left, who);
  }
  const vec = worthOf(ctx, n, who === null);
  if (who !== null) vec[who] += 0.8 * Math.max(0, bestGain(ctx, n.s, who));
  return marginOf(ctx, vec, me);
}

/** the top k turns by the shared evaluation, each played on plies turns in all; the best margin wins (cut short by the deadline: the best of those looked at) */
function lookAhead(ctx: KCtx, root: Node, me: number, placedAlready: boolean, k: number, plies: number, deadline: number): KTurn {
  const top = scoreTurns(ctx, root.s, me, root.scores, placedAlready).slice(0, k);
  let pick = top[0].t;
  let bestM = -Infinity;
  try {
    for (const x of top) {
      const next = child(ctx, root, me, x.s, x.newly, placedAlready);
      const m = playOut(ctx, next, nextOf(ctx, next.left, me), plies - 1, me, deadline);
      if (m > bestM) [bestM, pick] = [m, x.t];
    }
  } catch (err) {
    if (!(err instanceof OutOfTime)) throw err;
  }
  return pick;
}

/** turns still to play, mine included */
const turnsLeft = (ctx: KCtx, root: Node, placedAlready: boolean) => ctx.colours.reduce((n, c) => n + root.left[c], 0) + (placedAlready ? 1 : 0);

/** Hard: deterministic; its best few turns each played on 2 rounds (at most 6 turns, to stay quick) */
export function hardTurn(ctx: KCtx, root: Node, me: number, placedAlready: boolean): KTurn {
  const plies = Math.min(2 * ctx.colours.length, 6, turnsLeft(ctx, root, placedAlready));
  return lookAhead(ctx, root, me, placedAlready, Math.max(2, Math.min(HARD_TOP, Math.floor(HARD_WORK / plies))), plies, Infinity);
}

/** Expert: its top 12 turns each played on 2 rounds (to the end in the last 2 rounds) within the time cap */
export function expertTurn(ctx: KCtx, root: Node, me: number, placedAlready: boolean, lastRounds: boolean, budgetMs = EXPERT_BUDGET_MS): KTurn {
  const deadline = Date.now() + budgetMs;
  const left = turnsLeft(ctx, root, placedAlready);
  return lookAhead(ctx, root, me, placedAlready, EXPERT_TOP, lastRounds ? left : Math.min(2 * ctx.colours.length, left), deadline);
}

/** the bots' view of a game */
export function ctxOf(g: KancheGame): KCtx {
  const n = g.order.length;
  const from = g.order.indexOf(g.starter);
  const turnPos = [0, 0, 0, 0];
  for (const id of g.order) turnPos[g.colourOf(id)] = (g.colourOf(id) - from + n) % n;
  return { size: g.size, lockSize: g.lockSize, grow: g.grow, colours: g.active().map((id) => g.colourOf(id)), turnPos };
}

const byColour = (g: KancheGame, m: Map<string, number>): number[] => {
  const out = [0, 0, 0, 0];
  for (const id of g.order) out[g.colourOf(id)] = m.get(id) ?? 0;
  return out;
};

/** a bot's (or a timed-out person's) turn; once a marble is placed only the tilt is left */
export function decide(g: KancheGame, botId: string, level: BotLevel, rand: () => number, budgetMs = EXPERT_BUDGET_MS): KancheMoveInput {
  const ctx = ctxOf(g);
  const s: KState = { cells: [...g.cells], locked: [...g.locked] };
  const me = g.colourOf(botId);
  const scores = byColour(g, g.score);
  const left = byColour(g, g.left);
  for (const id of g.order) if (g.isOut(id)) left[g.colourOf(id)] = 0;
  const placedAlready = g.placed !== null;
  const root: Node = { s, scores, self: byColour(g, g.selfLocked), left };
  const t =
    level === 'normal'
      ? normalTurn(ctx, s, me, scores, placedAlready, rand)
      : level === 'hard'
        ? hardTurn(ctx, root, me, placedAlready)
        : expertTurn(ctx, root, me, placedAlready, g.round >= g.supply - 1, thinkMs(budgetMs));
  if (placedAlready) return { type: 'tilt', dir: t.dir };
  return { type: 'turn', cell: t.cell, dir: t.dir };
}
