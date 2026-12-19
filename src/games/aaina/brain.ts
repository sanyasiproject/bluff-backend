import { aainaOpposite, aainaPush, type AainaMoveInput, type AainaSlot, type AainaTile, type BotLevel } from '../../types.js';
import { aainaMoves, litValue, muralTable, type AainaPushMove } from './core.js';
import type { AainaGame } from './game.js';

/** by level: Normal plays a random push now and then and adds noise to its own gain; Expert searches for up to ms */
export const AAINA_BOT = {
  normal: { random: 0.2, noise: 1.5 },
  expert: { ms: 100 },
} as const;

/** Expert: what a beam lit after the reply is worth while pushes are still to come */
export const AAINA_LIT_WEIGHT = 0.6;

/** the final result: winning outright is worth far more than any margin */
const WIN = 1000;

/** what the bots read from the table: players in turn order from the bot (index 0) */
export type AainaPos = {
  tiles: readonly number[];
  spare: AainaTile;
  blocked: AainaSlot | null;
  lanterns: AainaSlot[];
  scores: number[];
  table: Uint8Array;
  /** pushes still to come in the game, the bot's own included */
  left: number;
};

/** the bot's position: itself first, then everyone still in, in turn order */
export function aainaPos(g: AainaGame, botId: string): AainaPos {
  const n = g.order.length;
  const s = g.order.indexOf(botId);
  const ids = Array.from({ length: n }, (_, k) => g.order[(s + k) % n]).filter((id, k) => k === 0 || !g.isOut(id));
  return {
    tiles: g.tiles,
    spare: g.spare,
    blocked: g.blocked,
    lanterns: ids.map((id) => g.lanterns[id]),
    scores: ids.map((id) => g.scores[id]),
    table: muralTable(g.murals),
    left: Math.max(1, g.pushesLeft()),
  };
}

/** what each player's beam lights on these tiles */
const litAll = (tiles: readonly number[], p: AainaPos): number[] => p.lanterns.map((l) => litValue(tiles, l, p.table));

/** mine minus the best rival's */
const lead = (v: readonly number[]): number => {
  let best = -Infinity;
  for (let i = 1; i < v.length; i++) if (v[i] > best) best = v[i];
  return v.length > 1 ? v[0] - best : v[0];
};

/** the end of the game: the margin, plus a big bonus for first (half for a shared first) */
const final = (scores: readonly number[]): number => {
  const m = lead(scores);
  return m + (m > 0 ? WIN : m === 0 ? WIN / 2 : 0);
};

const plus = (a: readonly number[], b: readonly number[]) => a.map((x, i) => x + b[i]);

type Scored = { m: AainaPushMove; lit: number[] };

function scoredMoves(p: AainaPos): Scored[] {
  return aainaMoves(p.spare, p.blocked).map((m) => ({ m, lit: litAll(aainaPush(p.tiles, m, m.tile).tiles, p) }));
}

/** picks one of the best by value, ties at random */
function pickBest(list: Scored[], value: (s: Scored) => number, rand: () => number): AainaPushMove {
  let best = -Infinity;
  let picks: AainaPushMove[] = [];
  for (const s of list) {
    const v = value(s);
    if (v > best + 1e-9) {
      best = v;
      picks = [s.m];
    } else if (Math.abs(v - best) <= 1e-9) picks.push(s.m);
  }
  return picks[Math.floor(rand() * picks.length)] ?? list[0].m;
}

/** Normal: its own gain with noise, and now and then any push */
export function normalMove(p: AainaPos, rand: () => number): AainaPushMove {
  const list = scoredMoves(p);
  if (rand() < AAINA_BOT.normal.random) return list[Math.floor(rand() * list.length)].m;
  return pickBest(list, (s) => s.lit[0] + rand() * AAINA_BOT.normal.noise, rand);
}

/** Hard: its own gain minus the best rival's gain from the same push */
export function hardMove(p: AainaPos, rand: () => number): AainaPushMove {
  return pickBest(scoredMoves(p), (s) => lead(s.lit), rand);
}

/** Expert: two plies, paranoid: each push of mine against the next player's best reply against me; scores at the end, lit beams while the game goes on */
export function expertMove(p: AainaPos, rand: () => number, budgetMs: number = AAINA_BOT.expert.ms): AainaPushMove {
  const deadline = Date.now() + budgetMs;
  // the best by Hard first, so a timeout still leaves a good push
  const list = scoredMoves(p).map((s) => ({ ...s, key: lead(s.lit) })).sort((a, b) => b.key - a.key);
  let best = -Infinity;
  let picks: AainaPushMove[] = [];
  for (const s of list) {
    const after = plus(p.scores, s.lit);
    let v: number;
    // the game's last push: no reply to fear
    if (p.left <= 1) v = final(after);
    else {
      const next = aainaPush(p.tiles, s.m, s.m.tile);
      v = Infinity;
      for (const r of aainaMoves(next.out, aainaOpposite(s.m))) {
        const lit = litAll(aainaPush(next.tiles, r, r.tile).tiles, p);
        const total = plus(after, lit);
        const vr = p.left <= 2 ? final(total) : lead(total) + AAINA_LIT_WEIGHT * lead(lit);
        if (vr < v) v = vr;
        // already no better than the best push: stop looking
        if (v < best - 1e-9) break;
      }
    }
    if (v > best + 1e-9) {
      best = v;
      picks = [s.m];
    } else if (Math.abs(v - best) <= 1e-9) picks.push(s.m);
    if (Date.now() > deadline) break;
  }
  return picks[Math.floor(rand() * picks.length)] ?? list[0].m;
}

/** a bot's push (also the turn timer's stand-in for a person) */
export function decide(g: AainaGame, botId: string, level: BotLevel, rand: () => number, budgetMs?: number): AainaMoveInput {
  const p = aainaPos(g, botId);
  const m = level === 'normal' ? normalMove(p, rand) : level === 'expert' ? expertMove(p, rand, budgetMs) : hardMove(p, rand);
  return { type: 'push', side: m.side, index: m.index, tile: m.tile };
}
