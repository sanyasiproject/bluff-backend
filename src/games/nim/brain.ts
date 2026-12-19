import type { BotLevel, NimMoveInput } from '../../types.js';
import { think, type MindRules } from '../mindkit/think.js';
import type { NimGame } from './game.js';

/** a search ran past its node budget */
class OutOfBudget extends Error {}

/** misère with a take limit: whether the player to move wins, by sorted pile tuple (shared across games, capped) */
const MISERE = new Map<number | string, boolean>();
const MISERE_CAP = 400_000;
/** new positions one decision may search */
export const MISERE_BUDGET = 60_000;

const xor = (xs: number[]): number => xs.reduce((a, b) => a ^ b, 0);

/** normal play: the player to move loses (Grundy n mod (k + 1) with a limit, plain XOR without) */
export function normalLost(piles: number[], k: number | null): boolean {
  return xor(k ? piles.map((n) => n % (k + 1)) : piles) === 0;
}

/** misère without a limit: Bouton's rule (all piles 0 or 1: an odd count loses) */
export function misereLost(piles: number[]): boolean {
  if (piles.every((n) => n <= 1)) return piles.filter((n) => n === 1).length % 2 === 1;
  return xor(piles) === 0;
}

// piles largest first, empties dropped
const norm = (piles: number[]): number[] => piles.filter((n) => n > 0).sort((a, b) => b - a);

// base-64 digits with k in front (small games), else a string
function keyOf(piles: number[], k: number): number | string {
  if (k >= 64 || piles.length > 7 || piles[0] >= 64) return `${k}|${piles.join(',')}`;
  let x = k;
  for (const n of piles) x = x * 64 + n;
  return x;
}

// piles (sorted, no empties) after taking c from pile i, still sorted
function after(piles: number[], i: number, c: number): number[] {
  const q = piles.slice();
  q[i] -= c;
  if (q[i] === 0) q.splice(i, 1);
  else for (let j = i; j + 1 < q.length && q[j] < q[j + 1]; j++) [q[j], q[j + 1]] = [q[j + 1], q[j]];
  return q;
}

function misereWins(piles: number[], k: number, budget: { left: number }): boolean {
  // the other player took the last coin
  if (piles.length === 0) return true;
  const key = keyOf(piles, k);
  const hit = MISERE.get(key);
  if (hit !== undefined) return hit;
  if (budget.left-- <= 0) throw new OutOfBudget();
  let win = false;
  for (let i = 0; i < piles.length && !win; i++) {
    if (i > 0 && piles[i] === piles[i - 1]) continue;
    for (let c = 1; c <= Math.min(piles[i], k) && !win; c++) if (!misereWins(after(piles, i, c), k, budget)) win = true;
  }
  if (MISERE.size >= MISERE_CAP) MISERE.clear();
  MISERE.set(key, win);
  return win;
}

/** the bots' view of Nim: piles with the player to move */
export function nimRules(k: number | null, lastWins: boolean, budget = { left: MISERE_BUDGET }): MindRules<number[], NimMoveInput> {
  const lost = (p: number[]): boolean | null => {
    if (lastWins) return normalLost(p, k);
    if (!k) return misereLost(p);
    try {
      return !misereWins(norm(p), k, budget);
    } catch (err) {
      if (err instanceof OutOfBudget) return null;
      throw err;
    }
  };
  return {
    moves(p) {
      const out: NimMoveInput[] = [];
      p.forEach((n, pile) => {
        for (let count = 1; count <= Math.min(n, k ?? n); count++) out.push({ type: 'take', pile, count });
      });
      return out;
    },
    play(p, m) {
      const q = p.slice();
      q[m.pile] -= m.count;
      return q;
    },
    lost,
    done: (p) => p.every((n) => n === 0),
    size: (p) => p.reduce((a, b) => a + b, 0),
    // the search ran out: play the normal-play move while piles are big
    guess(p, ms) {
      return ms.find((m) => {
        const q = p.slice();
        q[m.pile] -= m.count;
        return q.some((n) => n > 1) && normalLost(q, k);
      }) ?? null;
    },
  };
}

/** a bot's (or a timed-out person's) take */
export function decide(g: NimGame, _botId: string, level: BotLevel, rand: () => number): NimMoveInput {
  return think(nimRules(g.maxTake, g.lastWins), [...g.piles], level, rand);
}
