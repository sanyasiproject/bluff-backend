import type { BotLevel, ChompMoveInput } from '../../types.js';
import { bite, onlyPoison, type ChompGame } from './game.js';

export type Bite = { row: number; col: number };

/** the widths without empty rows at the bottom: one key for the same bar on any board */
const keyOf = (w: readonly number[]): string => {
  let n = w.length;
  while (n > 0 && w[n - 1] === 0) n--;
  return w.slice(0, n).join(',');
};

/** every bite but the poison */
export function bites(w: readonly number[]): Bite[] {
  const out: Bite[] = [];
  w.forEach((width, row) => {
    for (let col = 0; col < width; col++) if (row > 0 || col > 0) out.push({ row, col });
  });
  return out;
}

const after = (w: readonly number[], b: Bite): number[] => bite(w, b.row, b.col).widths;

// two players: the mover wins (memo shared by every game; at most 6435 bars fit in 7 x 8)
const WINS = new Map<string, boolean>();

/** two players, both perfect: does the player to move win? (only the poison left: no, they must eat it) */
export function chompWins(w: readonly number[]): boolean {
  if (onlyPoison(w)) return false;
  const key = keyOf(w);
  const hit = WINS.get(key);
  if (hit !== undefined) return hit;
  let win = false;
  for (const b of bites(w)) {
    if (!chompWins(after(w, b))) {
      win = true;
      break;
    }
  }
  WINS.set(key, win);
  return win;
}

/** replies that win for the player to move here (two-player sense) */
const winningReplies = (w: readonly number[]): number => bites(w).filter((b) => !chompWins(after(w, b))).length;

const pick = <T>(xs: T[], rand: () => number): T => xs[Math.floor(rand() * xs.length)];

/** two-player best: a winning bite if there is one, else the bite that leaves the next player the fewest winning replies */
function best(w: readonly number[], rand: () => number): Bite {
  const all = bites(w);
  const wins = all.filter((b) => !chompWins(after(w, b)));
  if (wins.length > 0) return pick(wins, rand);
  let top: Bite[] = [];
  let fewest = Infinity;
  for (const b of all) {
    const n = winningReplies(after(w, b));
    if (n < fewest) [top, fewest] = [[b], n];
    else if (n === fewest) top.push(b);
  }
  return pick(top, rand);
}

/** one bite deep: leave only the poison if possible, else avoid letting the next player do that, else anything */
function shallow(w: readonly number[], rand: () => number): Bite {
  const all = bites(w);
  const kill = all.filter((b) => onlyPoison(after(w, b)));
  if (kill.length > 0) return pick(kill, rand);
  const safe = all.filter((b) => !bites(after(w, b)).some((r) => onlyPoison(after(after(w, b), r))));
  return pick(safe.length > 0 ? safe : all, rand);
}

/** Normal: half random, half one bite deep; Hard: the best bite about 70% of the time, else one bite deep; Expert: exact with 2 players, the two-player best with more */
export function pickBite(w: readonly number[], level: BotLevel, rand: () => number): Bite {
  if (onlyPoison(w)) return { row: 0, col: 0 };
  const all = bites(w);
  if (all.length === 1) return all[0];
  if (level === 'normal') return rand() < 0.5 ? pick(all, rand) : shallow(w, rand);
  if (level === 'hard' && rand() >= 0.7) return shallow(w, rand);
  return best(w, rand);
}

/** a bot's (or a timed-out person's) bite, from what everyone sees */
export function decide(g: ChompGame, _botId: string, level: BotLevel, rand: () => number): ChompMoveInput {
  const b = pickBite(g.widths, level, rand);
  return { type: 'eat', row: b.row, col: b.col };
}
