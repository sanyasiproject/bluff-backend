import type { BotLevel } from '../../types.js';

/** one game's rules as the bots see them; a position P always has the player to move */
export interface MindRules<P, M> {
  moves(p: P): M[];
  play(p: P, m: M): P;
  /** the player to move loses with perfect play; null: not known (a capped search ran out) */
  lost(p: P): boolean | null;
  /** no move left: the game ended at p */
  done(p: P): boolean;
  /** how much game is left (bigger: longer) */
  size(p: P): number;
  /** narrows several winning moves to the ones to play */
  prefer?(p: P, wins: M[]): M[];
  /** a decent move when the theory gave no answer */
  guess?(p: P, moves: M[]): M | null;
}

/** Hard plays perfectly this often; Normal plays a random move this often */
export const HARD_PERFECT = 0.7;
export const NORMAL_RANDOM = 0.5;

const pick = <T>(xs: T[], rand: () => number): T => xs[Math.min(xs.length - 1, Math.floor(rand() * xs.length))];

// the game just ended at q and the player to move there lost (so the mover won)
const wonAt = <P, M>(r: MindRules<P, M>, q: P) => r.done(q) && r.lost(q) === true;
// the game just ended at q and the player to move there won (misère: the mover took the last coin)
const lostAt = <P, M>(r: MindRules<P, M>, q: P) => r.done(q) && r.lost(q) === false;

/** the best move: one that leaves a lost position; from a lost position, one that keeps the game long and hard */
export function perfect<P, M>(r: MindRules<P, M>, p: P, rand: () => number): M {
  const ms = r.moves(p);
  // the last move itself first (knockout: it wins the round now)
  const now = ms.filter((m) => wonAt(r, r.play(p, m)));
  if (now.length > 0) return pick(now, rand);
  const wins: M[] = [];
  let unknown = false;
  for (const m of ms) {
    const v = r.lost(r.play(p, m));
    if (v === true) wins.push(m);
    else if (v === null) unknown = true;
  }
  if (wins.length > 0) return pick(r.prefer ? r.prefer(p, wins) : wins, rand);
  const g = unknown && r.guess ? r.guess(p, ms) : null;
  return g ?? stall(r, p, ms, rand);
}

/** a lost position: never end it badly at once, leave the fewest winning replies, keep the most game */
export function stall<P, M>(r: MindRules<P, M>, p: P, ms: M[], rand: () => number): M {
  let best: M[] = [];
  let bestKey: number[] | null = null;
  for (const m of ms) {
    const q = r.play(p, m);
    let quick = 0;
    let replies = 0;
    if (!r.done(q)) {
      for (const x of r.moves(q)) {
        const s = r.play(q, x);
        if (r.lost(s) === true) replies++;
        if (wonAt(r, s)) quick = 1;
      }
    }
    const key = [lostAt(r, q) ? 1 : 0, quick, replies, -r.size(q)];
    const cmp = bestKey ? compare(key, bestKey) : -1;
    if (cmp < 0) {
      best = [m];
      bestKey = key;
    } else if (cmp === 0) best.push(m);
  }
  return pick(best, rand);
}

const compare = (a: number[], b: number[]): number => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

/** a sensible move: win at once if possible, else any move that doesn't end it badly or hand over a win at once */
export function reasonable<P, M>(r: MindRules<P, M>, p: P, rand: () => number): M {
  const ms = r.moves(p);
  const now = ms.filter((m) => wonAt(r, r.play(p, m)));
  if (now.length > 0) return pick(now, rand);
  const safe = ms.filter((m) => {
    const q = r.play(p, m);
    return !lostAt(r, q) && !r.moves(q).some((x) => wonAt(r, r.play(q, x)));
  });
  return pick(safe.length > 0 ? safe : ms, rand);
}

/** a bot's move by level: Expert perfect, Hard mostly perfect else sensible, Normal half random */
export function think<P, M>(r: MindRules<P, M>, p: P, level: BotLevel, rand: () => number): M {
  if (level === 'normal') return rand() < NORMAL_RANDOM ? pick(r.moves(p), rand) : perfect(r, p, rand);
  if (level === 'expert') return perfect(r, p, rand);
  return rand() < HARD_PERFECT ? perfect(r, p, rand) : reasonable(r, p, rand);
}
