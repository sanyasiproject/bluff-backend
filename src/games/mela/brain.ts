import { contestMate, melaLegal, melaNeighbours, type BotLevel, type MelaRule, type MelaView } from '../../types.js';

/** playouts per expert decision, shared by its candidates */
const PLAYOUTS = 320;

type Move = { type: 'place'; plot: number } | { type: 'swap' };

interface Pos {
  owner: number[];
  coin: readonly number[];
  nb: readonly (readonly number[])[];
  rule: MelaRule;
  players: number;
  /** seats still playing */
  live: readonly boolean[];
  /** 2v2: partners (seats 0 & 2, 1 & 3) may touch and play for one score */
  duo?: boolean;
}

/** 2v2: a seat's partner seat index, -1 solo */
const mateOf = (p: Pos, seat: number): number => (p.duo ? contestMate(seat) : -1);
/** 2v2: seats a and b are partners (or the same seat) */
const sameSide = (p: Pos, a: number, b: number): boolean => a === b || (!!p.duo && a % 2 === b % 2);

const legal = (p: Pos, seat: number): number[] => {
  const plots = p.owner.map((o, i) => ({ x: 0, y: 0, coin: p.coin[i], owner: o }));
  return melaLegal(plots, p.nb, seat, p.rule, mateOf(p, seat));
};

/** coins under each seat's stalls */
function coinsOf(p: Pos): number[] {
  const out = new Array<number>(p.players).fill(0);
  p.owner.forEach((o, i) => {
    if (o >= 0) out[o] += p.coin[i];
  });
  return out;
}

/** territory: coins held, plus open plots only one seat can still use (most of their worth) and shared ones (a little) */
function heur(p: Pos, seat: number): number {
  const held = coinsOf(p);
  const can = Array.from({ length: p.players }, (_, s) => (p.live[s] ? new Set(legal(p, s)) : new Set<number>()));
  const val = held.slice();
  p.owner.forEach((o, i) => {
    if (o >= 0) return;
    const who = can.map((c, s) => (c.has(i) ? s : -1)).filter((s) => s >= 0);
    if (who.length === 1) val[who[0]] += 0.7 * p.coin[i];
    else for (const s of who) val[s] += (0.25 * p.coin[i]) / who.length;
  });
  if (p.duo) {
    // 2v2: my team's worth against the other team's
    let d = 0;
    for (let s = 0; s < p.players; s++) d += sameSide(p, s, seat) ? val[s] : -val[s];
    return d;
  }
  let top = 0;
  for (let s = 0; s < p.players; s++) if (s !== seat && p.live[s]) top = Math.max(top, val[s]);
  return val[seat] - top;
}

/** the mockup's bot: coins plus the open plots beside it, rivals' first */
function simple(p: Pos, seat: number, moves: number[], rand: () => number, noise: number): number {
  let best = moves[0];
  let bv = -Infinity;
  for (const i of moves) {
    let v = p.coin[i] + rand() * noise;
    for (const j of p.nb[i]) {
      if (p.owner[j] >= 0) continue;
      const rivalCan = !p.nb[j].some((k) => p.owner[k] >= 0 && sameSide(p, p.owner[k], seat));
      v += 0.2 + (rivalCan ? 0.45 * p.coin[j] : 0);
    }
    if (v > bv) {
      bv = v;
      best = i;
    }
  }
  return best;
}

/** a random game to the end from here (moves weighted by coins), seat to move first; final coins */
function playout(p: Pos, seat: number, rand: () => number): number[] {
  const q: Pos = { ...p, owner: p.owner.slice() };
  let s = seat;
  let idle = 0;
  while (idle < q.players) {
    if (!q.live[s]) {
      s = (s + 1) % q.players;
      idle++;
      continue;
    }
    const ms = legal(q, s);
    if (ms.length === 0) idle++;
    else {
      idle = 0;
      // the simple greedy with plenty of noise, so playouts look like real play
      q.owner[simple(q, s, ms, rand, 2.5)] = s;
    }
    s = (s + 1) % q.players;
  }
  return coinsOf(q);
}

/** a bot's move: normal plays the mockup's greedy, hard weighs territory a move ahead, expert runs Monte Carlo playouts */
export function decide(v: MelaView, id: string, level: BotLevel, rand: () => number): Move {
  const seat = v.seats.indexOf(id);
  const pos: Pos = {
    owner: v.plots.map((p) => p.owner),
    coin: v.plots.map((p) => p.coin),
    nb: melaNeighbours(v.plots.length, v.edges),
    rule: v.rule,
    players: v.seats.length,
    live: v.seats.map((s) => !v.out.includes(s)),
    duo: !!v.teams,
  };
  const moves = v.legal.length > 0 ? v.legal : legal(pos, seat);
  const first = pos.owner.findIndex((o) => o >= 0);
  if (level === 'normal') {
    if (v.canSwap && pos.coin[first] >= 4) return { type: 'swap' };
    return { type: 'place', plot: simple(pos, seat, moves, rand, 0.6) };
  }
  // the swap as a candidate: the first stall becomes mine and the rival moves next
  const swapped = (): Pos => {
    const q = { ...pos, owner: pos.owner.slice() };
    q.owner[first] = seat;
    return q;
  };
  if (level === 'hard') {
    let best: Move = { type: 'place', plot: moves[0] };
    let bv = -Infinity;
    for (const i of moves) {
      const q = { ...pos, owner: pos.owner.slice() };
      q.owner[i] = seat;
      const val = heur(q, seat) + rand() * 0.05;
      if (val > bv) {
        bv = val;
        best = { type: 'place', plot: i };
      }
    }
    if (v.canSwap && heur(swapped(), seat) > bv) return { type: 'swap' };
    return best;
  }
  // expert: the most promising moves by territory, each judged by playouts to the end
  const scored = moves.map((i) => {
    const q = { ...pos, owner: pos.owner.slice() };
    q.owner[i] = seat;
    return { m: { type: 'place', plot: i } as Move, q, h: heur(q, seat) };
  });
  if (v.canSwap) scored.push({ m: { type: 'swap' }, q: swapped(), h: heur(swapped(), seat) });
  scored.sort((a, b) => b.h - a.h);
  const top = scored.slice(0, 8);
  const runs = Math.max(16, Math.floor(PLAYOUTS / top.length));
  const bonus = v.seats.map((s) => v.bonus[s] ?? 0);
  let best = top[0];
  let bv = -Infinity;
  for (const c of top) {
    let total = 0;
    for (let k = 0; k < runs; k++) {
      const end = playout(c.q, (seat + 1) % pos.players, rand).map((x, s) => x + bonus[s]);
      let rival = -Infinity;
      if (pos.duo) {
        // 2v2: my team's coins against the other team's
        const t = [end[0] + end[2], end[1] + end[3]];
        end[seat] = t[seat % 2];
        rival = t[1 - (seat % 2)];
      } else for (let s = 0; s < pos.players; s++) if (s !== seat && pos.live[s]) rival = Math.max(rival, end[s]);
      // winning counts most, then the margin
      total += Math.sign(end[seat] - rival) * 4 + (end[seat] - rival);
    }
    const val = total / runs + 0.5 * c.h;
    if (val > bv) {
      bv = val;
      best = c;
    }
  }
  return best.m;
}
