import type { BotLevel, JhoomarMoveInput } from '../../types.js';
import { copyPos, fallsOf, legalOf, snipPos, tallyFell, type JPos } from './core.js';
import type { JhoomarGame } from './game.js';
import { thinkMs } from '../thinkBudget.js';

/** by level: Normal snips at random now and then and adds noise to its haul; Hard looks one reply ahead; Expert two (searching up to ms) */
export const JHOOMAR_BOT = {
  normal: { random: 0.25, noise: 1.5 },
  expert: { ms: 120, depth: 3, duelDepth: 5 },
} as const;

/** the end of the game: finishing first is worth far more than any margin */
const WIN = 1000;

/** what the bots read from the table (seat indexes); snips: Infinity in Last cut */
export interface JhoomarPos {
  p: JPos;
  me: number;
  /** seats still in, in turn order from the bot */
  seats: number[];
  snips: number[];
  basket: number[];
  lastcut: boolean;
  /** each seat's bead colour (2v2: its team's, seat % 2); missing: the seat index */
  colour?: number[];
  /** 2v2: seats 0 & 2 play seats 1 & 3 */
  teams?: boolean;
}

export function jhoomarPos(g: JhoomarGame, botId: string): JhoomarPos {
  const n = g.order.length;
  const me = g.order.indexOf(botId);
  const seats = Array.from({ length: n }, (_, k) => (me + k) % n).filter((s, k) => k === 0 || !g.isOut(g.order[s]));
  return {
    p: g.pos(),
    me,
    seats,
    snips: g.order.map((id) => (g.duel === 'lastcut' ? Infinity : g.snips[id])),
    basket: g.order.map((id) => g.basket[id]),
    lastcut: g.duel === 'lastcut',
    colour: g.order.map((_, s) => g.colourOf(s)),
    teams: g.teams !== null,
  };
}

/** the bead colour a seat snips by and loses (2v2: its team's, so a partner's beads count as its own) */
const colourOf = (s: JhoomarPos, seat: number): number => s.colour?.[seat] ?? seat;

const movesOf = (s: JhoomarPos, seat: number): number[] => (s.snips[seat] > 0 ? legalOf(s.p, colourOf(s, seat)) : []);

/** the position after `seat` snips thread k, and what it gained net (rival and gold beads minus its own) */
function play(s: JhoomarPos, seat: number, k: number): { next: JhoomarPos; net: number } {
  const fell = fallsOf(s.p, k);
  const t = tallyFell(s.p, colourOf(s, seat), fell);
  const p = copyPos(s.p);
  snipPos(p, k, fell);
  const basket = s.basket.slice();
  basket[seat] += s.lastcut ? 1 : t.gained;
  const snips = s.snips.slice();
  snips[seat]--;
  return { next: { ...s, p, basket, snips }, net: t.gained - t.lost };
}

/** each seat's points now: basket plus own beads still hanging */
function scoresOf(s: JhoomarPos): number[] {
  const out = s.basket.slice();
  for (let i = 0; i < s.p.alive.length; i++) {
    const o = s.p.owner[i];
    if (s.p.alive[i] && o >= 0) out[o]++;
  }
  return out;
}

/** my points minus the best rival's; a finished game adds the win */
function lead(s: JhoomarPos, done: boolean): number {
  const v = scoresOf(s);
  let best = -Infinity;
  for (const x of s.seats) if (x !== s.me && v[x] > best) best = v[x];
  const m = v[s.me] - (best === -Infinity ? 0 : best);
  return done ? m + (m > 0 ? WIN : m === 0 ? WIN / 2 : 0) : m;
}

const rivalsOf = (s: JhoomarPos) => s.seats.filter((x) => x !== s.me);

/** moves ordered by their immediate haul, best first */
function ordered(s: JhoomarPos, seat: number): { k: number; next: JhoomarPos; net: number }[] {
  return movesOf(s, seat)
    .map((k) => ({ k, ...play(s, seat, k) }))
    .sort((a, b) => b.net - a.net);
}

/** Best-Reply Search: my layers maximise, one merged layer of every rival's moves minimises; a side with no snip passes */
function brs(s: JhoomarPos, depth: number, mine: boolean, alpha: number, beta: number, deadline: number): number {
  const rivals = rivalsOf(s);
  const myMoves = movesOf(s, s.me);
  const theirs = rivals.some((r) => s.snips[r] > 0 && legalOf(s.p, r).length > 0);
  if (myMoves.length === 0 && !theirs) return lead(s, true);
  if (depth === 0 || Date.now() > deadline) return lead(s, false);
  if (mine) {
    if (myMoves.length === 0) return brs(s, depth - 1, false, alpha, beta, deadline);
    let best = -Infinity;
    for (const m of ordered(s, s.me)) {
      best = Math.max(best, brs(m.next, depth - 1, false, alpha, beta, deadline));
      alpha = Math.max(alpha, best);
      if (alpha >= beta) break;
    }
    return best;
  }
  if (!theirs) return brs(s, depth - 1, true, alpha, beta, deadline);
  let worst = Infinity;
  for (const r of rivals) {
    for (const m of ordered(s, r)) {
      worst = Math.min(worst, brs(m.next, depth - 1, true, alpha, beta, deadline));
      beta = Math.min(beta, worst);
      if (alpha >= beta) return worst;
    }
  }
  return worst;
}

/** 2v2: my team's points minus the other team's (both partners' baskets plus the team's beads still hanging); a finished game adds the win */
function teamLead(s: JhoomarPos, done: boolean): number {
  const t = [0, 0];
  s.basket.forEach((b, seat) => (t[seat % 2] += b));
  for (let i = 0; i < s.p.alive.length; i++) if (s.p.alive[i] && s.p.owner[i] >= 0) t[s.p.owner[i]]++;
  const m = t[s.me % 2] - t[1 - (s.me % 2)];
  return done ? m + (m > 0 ? WIN : m === 0 ? WIN / 2 : 0) : m;
}

/** 2v2: alpha-beta in the real turn order (it alternates the teams); my team's seats maximise, the other team's minimise; a seat with no snip passes, everyone passing ends it */
function teamSearch(s: JhoomarPos, at: number, depth: number, alpha: number, beta: number, deadline: number, passes = 0): number {
  if (passes >= s.seats.length) return teamLead(s, true);
  if (depth === 0 || Date.now() > deadline) return teamLead(s, false);
  const seat = s.seats[at % s.seats.length];
  const moves = ordered(s, seat);
  if (moves.length === 0) return teamSearch(s, at + 1, depth, alpha, beta, deadline, passes + 1);
  const ours = seat % 2 === s.me % 2;
  let best = ours ? -Infinity : Infinity;
  for (const m of moves) {
    const v = teamSearch(m.next, at + 1, depth - 1, alpha, beta, deadline);
    if (ours) {
      best = Math.max(best, v);
      alpha = Math.max(alpha, best);
    } else {
      best = Math.min(best, v);
      beta = Math.min(beta, best);
    }
    if (alpha >= beta) break;
  }
  return best;
}

/** Last cut: snips left to me minus snips left to the rival, searched with negamax; no snip on your turn loses */
function duel(s: JhoomarPos, seat: number, other: number, depth: number, alpha: number, beta: number, deadline: number): number {
  const mine = legalOf(s.p, seat);
  if (mine.length === 0) return -WIN - depth;
  if (depth === 0 || Date.now() > deadline) return mine.length - legalOf(s.p, other).length;
  let best = -Infinity;
  for (const k of mine) {
    const v = -duel(play(s, seat, k).next, other, seat, depth - 1, -beta, -alpha, deadline);
    if (v > best) best = v;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

const pickBest = (moves: number[], value: (k: number) => number, rand: () => number): number => {
  let best = moves[0];
  let bv = -Infinity;
  for (const k of moves) {
    // a hair of noise breaks ties
    const v = value(k) + rand() * 1e-3;
    if (v > bv) {
      bv = v;
      best = k;
    }
  }
  return best;
};

export function normalMove(s: JhoomarPos, rand: () => number): number {
  const moves = movesOf(s, s.me);
  if (rand() < JHOOMAR_BOT.normal.random) return moves[Math.floor(rand() * moves.length)];
  if (s.lastcut) return pickBest(moves, (k) => -legalOf(play(s, s.me, k).next.p, rivalsOf(s)[0]).length + rand() * 2, rand);
  return pickBest(moves, (k) => play(s, s.me, k).net + rand() * JHOOMAR_BOT.normal.noise, rand);
}

/** Hard: the snip whose worst reply leaves the best lead (one reply ahead) */
export function hardMove(s: JhoomarPos, rand: () => number): number {
  const moves = movesOf(s, s.me);
  const deadline = Date.now() + 1000;
  if (s.teams) return pickBest(moves, (k) => teamSearch(play(s, s.me, k).next, 1, 1, -Infinity, Infinity, deadline), rand);
  if (s.lastcut) {
    const other = rivalsOf(s)[0];
    return pickBest(moves, (k) => -duel(play(s, s.me, k).next, other, s.me, 1, -Infinity, Infinity, deadline), rand);
  }
  return pickBest(moves, (k) => brs(play(s, s.me, k).next, 1, false, -Infinity, Infinity, deadline), rand);
}

/** Expert: two replies ahead (Best-Reply Search with pruning), deeper in Last cut, within its time */
export function expertMove(s: JhoomarPos, rand: () => number): number {
  const moves = movesOf(s, s.me);
  const deadline = Date.now() + thinkMs(JHOOMAR_BOT.expert.ms);
  if (s.teams) return pickBest(moves, (k) => teamSearch(play(s, s.me, k).next, 1, JHOOMAR_BOT.expert.depth - 1, -Infinity, Infinity, deadline), rand);
  if (s.lastcut) {
    const other = rivalsOf(s)[0];
    return pickBest(moves, (k) => -duel(play(s, s.me, k).next, other, s.me, JHOOMAR_BOT.expert.duelDepth - 1, -Infinity, Infinity, deadline), rand);
  }
  return pickBest(moves, (k) => brs(play(s, s.me, k).next, JHOOMAR_BOT.expert.depth - 1, false, -Infinity, Infinity, deadline), rand);
}

/** a bot's snip by level */
export function decide(g: JhoomarGame, botId: string, level: BotLevel, rand: () => number): JhoomarMoveInput {
  const s = jhoomarPos(g, botId);
  const moves = movesOf(s, s.me);
  if (moves.length <= 1) return { type: 'snip', thread: moves[0] ?? -1 };
  const thread = level === 'expert' ? expertMove(s, rand) : level === 'hard' ? hardMove(s, rand) : normalMove(s, rand);
  return { type: 'snip', thread };
}
