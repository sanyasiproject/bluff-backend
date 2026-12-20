// Dhoop Chhaon bots: Normal plays loose random moves, Hard follows the contest's heuristics, Expert plays each good pair out to the end
import {
  DHOOP_CENTRE_BONUS, DHOOP_MAX_HEIGHT, DHOOP_PHASES, DHOOP_SUN_PER_POINT, contestTeamIndex, dhoopApply, dhoopCentre, dhoopCost,
  type BotLevel, type DhoopAction, type DhoopMoveInput, type DhoopView,
} from '../../types.js';
import { dhoopResolve, type DhoopBoard, type DhoopPaid } from './rules.js';

/** one seat's affordable single actions on a board */
export function dhoopSingles(b: DhoopBoard, seat: number, sun: number, skip: ReadonlySet<number> = new Set()): DhoopPaid[] {
  const out: DhoopPaid[] = [];
  for (let cell = 0; cell < b.owner.length; cell++) {
    if (skip.has(cell)) continue;
    const o = b.owner[cell];
    if (o !== -1 && o !== seat) continue;
    const kinds: DhoopAction['kind'][] = o === -1 ? ['plant'] : b.height[cell] === DHOOP_MAX_HEIGHT ? ['sell'] : ['grow'];
    for (const kind of kinds) {
      const cost = dhoopCost(b.owner, b.height, b.size, seat, { kind, cell });
      if (cost !== null && cost <= sun) out.push({ kind, cell, cost });
    }
  }
  return out;
}

const apply = (b: DhoopBoard, seat: number, a: DhoopAction): DhoopBoard => ({ size: b.size, ...dhoopApply(b.owner, b.height, seat, a) });

/** own pieces in line with a cell (same row or column, next to it): they shade each other some time of day */
function selfShade(b: DhoopBoard, seat: number, cell: number): number {
  const r = Math.floor(cell / b.size);
  const c = cell % b.size;
  let k = 0;
  for (const [dr, dc] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
    const rr = r + dr;
    const cc = c + dc;
    if (rr >= 0 && cc >= 0 && rr < b.size && cc < b.size && b.owner[rr * b.size + cc] === seat) k++;
  }
  return k;
}

/** Hard's worth of one action now (<= 0: not worth it): sell from day 3, finish towers that can still be sold, plant early */
function worth(b: DhoopBoard, seat: number, a: DhoopPaid, phase: number, tariff: number): number {
  const left = DHOOP_PHASES - 1 - phase;
  if (a.kind === 'sell') return phase >= 6 ? 40 + tariff + (dhoopCentre(b.size, a.cell) ? DHOOP_CENTRE_BONUS : 0) : -1;
  if (a.kind === 'grow') {
    const to = b.height[a.cell] + 1;
    if (left < DHOOP_MAX_HEIGHT - to + 1) return -1;
    return 10 + 4 * to - a.cost;
  }
  const poles = b.owner.reduce((s, o, i) => s + (o === seat && b.height[i] === 0 ? 1 : 0), 0);
  if (left < 5 || poles >= 2) return -1;
  return 6 - 2 * a.cost - 2 * selfShade(b, seat, a.cell) + (dhoopCentre(b.size, a.cell) ? 1 : 0);
}

/** Hard: the best action by worth, then the best second on the board after it */
export function dhoopHard(b: DhoopBoard, seat: number, sun: number, phase: number, tariff: number): DhoopPaid[] {
  const picks: DhoopPaid[] = [];
  let board = b;
  let left = sun;
  const used = new Set<number>();
  for (let k = 0; k < 2; k++) {
    let best: DhoopPaid | null = null;
    let bv = 0;
    for (const a of dhoopSingles(board, seat, left, used)) {
      const v = worth(board, seat, a, phase, tariff);
      if (v > bv) {
        bv = v;
        best = a;
      }
    }
    if (!best) break;
    picks.push(best);
    used.add(best.cell);
    left -= best.cost;
    board = apply(board, seat, best);
  }
  return picks;
}

/** Normal: a loose random move (sometimes a wait, sometimes two actions, sells whenever it can) */
function normal(b: DhoopBoard, seat: number, sun: number, rand: () => number): DhoopPaid[] {
  if (rand() < 0.25) return [];
  const picks: DhoopPaid[] = [];
  let board = b;
  let left = sun;
  const used = new Set<number>();
  for (let k = 0; k < 2; k++) {
    const opts = dhoopSingles(board, seat, left, used);
    if (opts.length === 0 || (k === 1 && rand() < 0.5)) break;
    const grows = opts.filter((a) => a.kind !== 'plant');
    const pool = grows.length > 0 && rand() < 0.5 ? grows : opts;
    const a = pool[Math.floor(rand() * pool.length)];
    picks.push(a);
    used.add(a.cell);
    left -= a.cost;
    board = apply(board, seat, a);
  }
  return picks;
}

interface Sim {
  board: DhoopBoard;
  sun: number[];
  score: number[];
  tariff: number;
  phase: number;
  earning: boolean[];
  /** 2v2: each seat's team (partners never shade each other, and play for one score); missing: solo */
  team?: number[] | null;
}

/** every seat on Hard from here to the end (mine: my actions this phase); final points per seat */
function playOut(s: Sim, seat: number, mine: DhoopPaid[]): number[] {
  let { board, tariff } = s;
  const sun = s.sun.slice();
  const score = s.score.slice();
  for (let phase = s.phase; phase < DHOOP_PHASES; phase++) {
    const acts = sun.map((x, p) => (!s.earning[p] ? [] : phase === s.phase && p === seat ? mine : dhoopHard(board, p, x, phase, tariff)));
    const res = dhoopResolve(board, tariff, phase, acts, s.earning, s.team ?? null);
    board = { size: board.size, owner: res.owner, height: res.height };
    tariff = res.tariff;
    sun.forEach((_, p) => {
      sun[p] += res.income[p] - res.spent[p];
      score[p] += res.sold[p];
    });
  }
  return score.map((x, p) => x + Math.floor(sun[p] / DHOOP_SUN_PER_POINT));
}

/** Expert: every action pair ranked by Hard's worth; the best dozen (and Hard's own pick, and waiting) played out to the end */
function expert(s: Sim, seat: number): DhoopPaid[] {
  const sun = s.sun[seat];
  const cands: { acts: DhoopPaid[]; v: number }[] = [{ acts: [], v: 0 }];
  for (const a of dhoopSingles(s.board, seat, sun)) {
    const va = worth(s.board, seat, a, s.phase, s.tariff);
    cands.push({ acts: [a], v: va });
    const after = apply(s.board, seat, a);
    for (const b of dhoopSingles(after, seat, sun - a.cost, new Set([a.cell]))) {
      cands.push({ acts: [a, b], v: va + worth(after, seat, b, s.phase, s.tariff) });
    }
  }
  cands.sort((x, y) => y.v - x.v);
  const tries = [...cands.slice(0, 12), { acts: dhoopHard(s.board, seat, sun, s.phase, s.tariff), v: 0 }, { acts: [], v: 0 }];
  let best: DhoopPaid[] = [];
  let bv = -Infinity;
  for (const c of tries) {
    const fin = playOut(s, seat, c.acts);
    const rival = Math.max(...fin.filter((_, p) => p !== seat && s.earning[p]), 0);
    let v = fin[seat] - 0.5 * rival;
    // 2v2: my team's points (the partner's too) against the other team's
    if (s.team) {
      const t = s.team;
      const sum = (side: number) => fin.reduce((a, x, p) => a + (t[p] === side ? x : 0), 0);
      v = sum(t[seat]) - 0.5 * sum(1 - t[seat]);
    }
    if (v > bv) {
      bv = v;
      best = c.acts;
    }
  }
  return best;
}

/** a bot's lock (or a stand-in's) from its own view */
export function decide(v: DhoopView, me: string, level: BotLevel, rand: () => number): DhoopMoveInput {
  const seat = v.seats.indexOf(me);
  const board: DhoopBoard = { size: v.size, owner: v.owner, height: v.height };
  const sun = v.sun[me] ?? 0;
  let picks: DhoopPaid[];
  if (level === 'normal') picks = normal(board, seat, sun, rand);
  else if (level === 'hard') picks = dhoopHard(board, seat, sun, v.phase, v.tariff);
  else {
    const sim: Sim = {
      board,
      sun: v.seats.map((id) => v.sun[id] ?? 0),
      // 2v2: scores are pooled; the play-out adds up each seat's own
      score: v.seats.map((id) => v.ownScores?.[id] ?? v.scores[id] ?? 0),
      tariff: v.tariff,
      phase: v.phase,
      earning: v.seats.map((id) => !v.out.includes(id)),
      team: contestTeamIndex(!!v.teams, v.seats.length),
    };
    picks = expert(sim, seat);
  }
  return { type: 'lock', actions: picks.map((a) => ({ kind: a.kind, cell: a.cell })) };
}
