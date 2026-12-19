import { imliSow, type BotLevel, type ImliMoveInput, type ImliView } from '../../types.js';

/** per level: the weakest is greedy with noise, the middle looks one reply ahead, the strongest plays three of its own sows ahead with rivals playing their best (two players: solved exactly) */
export const IMLI_BOT = {
  normal: { noise: 1.5, random: 0.25 },
  hard: { reply: 0.8 },
  expert: { depth: 3, ms: 100 },
} as const;

const nonEmpty = (pits: readonly number[]): number[] => pits.flatMap((v, i) => (v > 0 ? [i] : []));

/** two players: a sow's net for the mover (what it banks minus the stray seed it hands the rival) */
const net2 = (pits: readonly number[], pit: number): { net: number; next: number[] } => {
  const r = imliSow(pits, pit, 2, 0);
  return { net: r.toMover - r.toRival, next: r.pits };
};

// two players: the mover's best net from here to the empty ring, by ring (base 6: no pit ever holds more than 5)
const SOLVED = new Map<number, Float32Array>();
function solvedTable(pits: number): Float32Array {
  let t = SOLVED.get(pits);
  if (!t) {
    t = new Float32Array(6 ** pits).fill(NaN);
    SOLVED.set(pits, t);
  }
  return t;
}
const keyOf = (pits: readonly number[]): number => pits.reduce((k, v) => k * 6 + v, 0);

/** two players, perfect play: the mover's best (own future seeds minus the rival's) */
export function imliSolve(pits: readonly number[]): number {
  const t = solvedTable(pits.length);
  const k = keyOf(pits);
  if (!Number.isNaN(t[k])) return t[k];
  let best = 0;
  let any = false;
  for (const i of nonEmpty(pits)) {
    const { net, next } = net2(pits, i);
    const v = net - imliSolve(next);
    if (!any || v > best) best = v;
    any = true;
  }
  t[k] = best;
  return best;
}

interface Node {
  pits: number[];
  kitty: number;
}

/** what a sow gives each seat (by index in `seats`) */
function sowGains(s: Node, pit: number, mover: number, players: number): { node: Node; gains: Map<number, number> } {
  const r = imliSow(s.pits, pit, players, s.kitty);
  const gains = new Map<number, number>([[mover, r.toMover]]);
  if (r.toRival > 0) gains.set(1 - mover, r.toRival);
  return { node: { pits: r.pits, kitty: r.kitty }, gains };
}

/** the seat indexes still sowing, in turn order from `from` (the one on turn first) */
function turnOrder(v: ImliView, from: string): number[] {
  const n = v.seats.length;
  const at = v.seats.indexOf(from);
  const out: number[] = [];
  for (let k = 0; k < n; k++) {
    const i = (at + k) % n;
    if (!v.out.includes(v.seats[i])) out.push(i);
  }
  return out;
}

/** a rival's sow under my model of them: the most they bank now, less what the next seat could then bank */
function rivalSow(s: Node, mover: number, next: number, players: number): number {
  let best = -1;
  let bestV = -Infinity;
  for (const pit of nonEmpty(s.pits)) {
    const a = sowGains(s, pit, mover, players);
    let v = 0;
    for (const [i, g] of a.gains) v += i === mover ? g : -g;
    let reply = 0;
    for (const q of nonEmpty(a.node.pits)) reply = Math.max(reply, sowGains(a.node, q, next, players).gains.get(next) ?? 0);
    v -= 0.5 * reply;
    if (v > bestV) {
      bestV = v;
      best = pit;
    }
  }
  return best;
}

/** my best over `mine` more sows of mine, rivals playing their own best between (value: my seeds minus the rivals' average) */
function lookahead(s: Node, turns: number[], me: number, players: number, mine: number): number {
  const rivals = Math.max(1, turns.length - 1);
  // the rivals' sows up to my next turn
  let node = s;
  let d = 0;
  for (let k = 1; k < turns.length; k++) {
    const pit = rivalSow(node, turns[k], turns[(k + 1) % turns.length], players);
    if (pit < 0) return d;
    const a = sowGains(node, pit, turns[k], players);
    for (const [i, g] of a.gains) d += i === me ? g : -g / rivals;
    node = a.node;
  }
  if (mine <= 0) return d;
  const moves = nonEmpty(node.pits);
  if (moves.length === 0) return d;
  let best = -Infinity;
  for (const pit of moves) {
    const a = sowGains(node, pit, me, players);
    let v = 0;
    for (const [i, g] of a.gains) v += i === me ? g : -g / rivals;
    best = Math.max(best, v + lookahead(a.node, turns, me, players, mine - 1));
  }
  return d + best;
}

const pickBest = (scored: { pit: number; v: number }[], rand: () => number): number => {
  const top = Math.max(...scored.map((x) => x.v));
  const ties = scored.filter((x) => x.v >= top - 1e-9);
  return ties[Math.floor(rand() * ties.length)].pit;
};

/** the pit this bot sows, from the public view */
export function decide(v: ImliView, me: string, level: BotLevel, rand: () => number): ImliMoveInput {
  const moves = nonEmpty(v.pits);
  if (moves.length <= 1) return { type: 'sow', pit: moves[0] ?? 0 };
  const players = v.seats.length;
  const seat = v.seats.indexOf(me);
  const turns = turnOrder(v, me);
  const start: Node = { pits: v.pits, kitty: v.kitty };
  const gainOf = (pit: number, mover: number, s: Node = start) => {
    const { node, gains } = sowGains(s, pit, mover, players);
    let mine = 0;
    let theirs = 0;
    for (const [i, g] of gains) {
      if (i === mover) mine += g;
      else theirs += g;
    }
    return { node, net: mine - theirs };
  };
  if (level === 'normal') {
    if (rand() < IMLI_BOT.normal.random) return { type: 'sow', pit: moves[Math.floor(rand() * moves.length)] };
    return { type: 'sow', pit: pickBest(moves.map((pit) => ({ pit, v: gainOf(pit, seat).net + rand() * IMLI_BOT.normal.noise })), rand) };
  }
  if (level === 'hard') {
    const next = turns[1 % turns.length];
    return {
      type: 'sow',
      pit: pickBest(
        moves.map((pit) => {
          const a = gainOf(pit, seat);
          const replies = nonEmpty(a.node.pits).map((q) => gainOf(q, next, a.node).net);
          return { pit, v: a.net - IMLI_BOT.hard.reply * (replies.length ? Math.max(...replies) : 0) };
        }),
        rand,
      ),
    };
  }
  // two at the table, two-player rules: solved exactly
  if (players === 2 && turns.length === 2 && v.pits.length <= 8) {
    return { type: 'sow', pit: pickBest(moves.map((pit) => { const { net, next } = net2(v.pits, pit); return { pit, v: net - imliSolve(next) }; }), rand) };
  }
  // my sow, then whole rounds of rivals playing their own best and my best reply
  const rivals = Math.max(1, turns.length - 1);
  return { type: 'sow', pit: pickBest(moves.map((pit) => {
    const { node, gains } = sowGains(start, pit, seat, players);
    let d = 0;
    for (const [i, g] of gains) d += i === seat ? g : -g / rivals;
    return { pit, v: d + lookahead(node, turns, seat, players, IMLI_BOT.expert.depth - 1) };
  }), rand) };
}
