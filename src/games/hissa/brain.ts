import { hissaAdd, hissaPieces, hissaPool, hissaScores, type BotLevel, type HissaMoveInput, type HissaTile, type HissaView } from '../../types.js';

// Hissa bots. Normal: piles by size and picks by raw baskets. Hard: greedy majority gain, cuts against greedy rivals.
// Expert: simulates the rest of the round (rivals greedy), scores itself against the best rival, and searches free splits.
// 2v2: every level above Normal scores the team's pooled baskets (hissaPool), so a bot never takes from its partner's majorities.

type Have = number[][];

const baskets = (tiles: readonly HissaTile[]) => tiles.reduce((s, t) => s + (t.good >= 0 ? t.baskets : 0), 0);
const spoiled = (tiles: readonly HissaTile[]) => tiles.filter((t) => t.good < 0).length;

/** the round as a bot sees it */
interface Ctx {
  tiles: HissaTile[];
  seats: string[];
  have: Have;
  /** seat indexes still in */
  alive: number[];
  cutter: number;
  /** rounds still to come after this one */
  later: number;
  /** 2v2: seats 0 & 2 against 1 & 3, scored on pooled baskets */
  teams: boolean;
}

function ctxOf(v: HissaView): Ctx {
  const alive = v.seats.flatMap((id, i) => (v.out.includes(id) ? [] : [i]));
  return { tiles: v.tiles, seats: v.seats, have: v.seats.map((id) => [...v.have[id]]), alive, cutter: v.seats.indexOf(v.cutter), later: v.rounds - v.round, teams: !!v.teams };
}

/** seat p's score: its own, or 2v2 its team's on the pooled baskets */
const scoreOf = (have: Have, p: number, teams: boolean): number => (teams ? hissaScores(hissaPool(have))[p % 2] : hissaScores(have)[p]);

/** what a piece adds to seat p now: its score change (2v2: the team's) plus a little per basket (baskets help later majorities) */
function gain(have: Have, p: number, tiles: readonly HissaTile[], w = 0.25, teams = false): number {
  const before = scoreOf(have, p, teams);
  const h2 = have.map((h, i) => (i === p ? hissaAdd(h, tiles) : h));
  return scoreOf(h2, p, teams) - before + w * baskets(tiles);
}

/** baskets count for more while rounds remain (they build later majorities) */
const bw = (c: Ctx) => (c.later > 0 ? 0.6 : 0.15);

/** how Expert judges a table for seat p: its score against the best rival, with baskets counting while rounds remain (2v2: team against team) */
function standing(have: Have, p: number, alive: readonly number[], later: number, teams = false): number {
  if (teams) {
    const pool = hissaPool(have);
    const ts = hissaScores(pool);
    const mine = p % 2;
    const bk = (t: number) => pool[t].slice(0, 5).reduce((a, b) => a + b, 0);
    return ts[mine] - ts[1 - mine] + (later > 0 ? 0.3 * (bk(mine) - bk(1 - mine)) : 0);
  }
  const sc = hissaScores(have);
  const rivals = alive.filter((i) => i !== p);
  const best = rivals.length ? Math.max(...rivals.map((i) => sc[i])) : 0;
  const avg = rivals.length ? rivals.reduce((s, i) => s + sc[i], 0) / rivals.length : 0;
  const bask = (i: number) => have[i].slice(0, 5).reduce((a, b) => a + b, 0);
  const avgBask = rivals.length ? rivals.reduce((s, i) => s + bask(i), 0) / rivals.length : 0;
  return sc[p] - 0.7 * best - 0.3 * avg + (later > 0 ? 0.3 * (bask(p) - avgBask) : 0);
}

/** choosers after the cutter: seats still in from the cutter's left */
function choosers(c: Ctx): number[] {
  const n = c.seats.length;
  const out: number[] = [];
  for (let k = 1; k < n; k++) {
    const p = (c.cutter + k) % n;
    if (c.alive.includes(p)) out.push(p);
  }
  return out;
}

/** plays the rest of the round with greedy rivals: who takes which piece from here; returns the holdings after */
function playOut(c: Ctx, pieces: readonly HissaTile[][], free: boolean[], queue: readonly number[], have: Have): Have {
  const h = have.map((x) => [...x]);
  const left = [...free];
  for (const p of queue) {
    let best = -1;
    let bv = -Infinity;
    for (let i = 0; i < pieces.length; i++) {
      if (!left[i]) continue;
      const v = gain(h, p, pieces[i], bw(c), c.teams);
      if (v > bv) {
        bv = v;
        best = i;
      }
    }
    if (best < 0) break;
    left[best] = false;
    h[p] = hissaAdd(h[p], pieces[best]);
  }
  // the cutter keeps the last piece (the best of what is left after a leaver)
  if (c.alive.includes(c.cutter)) {
    let best = -1;
    let bv = -Infinity;
    for (let i = 0; i < pieces.length; i++) {
      if (!left[i]) continue;
      const v = gain(h, c.cutter, pieces[i], bw(c), c.teams);
      if (v > bv) {
        bv = v;
        best = i;
      }
    }
    if (best >= 0) h[c.cutter] = hissaAdd(h[c.cutter], pieces[best]);
  }
  return h;
}

/** a cut's worth to the cutter: Hard counts its own leftover gain, Expert its standing after the round */
function cutValue(c: Ctx, piles: readonly number[][], level: BotLevel): number {
  const pieces = piles.map((p) => p.map((t) => c.tiles[t]));
  const free = pieces.map(() => true);
  const after = playOut(c, pieces, free, choosers(c), c.have);
  // 2v2: the cut is judged by the team's standing after the round (the partner's pick counts)
  if (level === 'expert' || c.teams) return standing(after, c.cutter, c.alive, c.later, c.teams);
  const mine = after[c.cutter];
  // what the leftover gave me
  const gotTiles: HissaTile[] = [];
  const before = c.have[c.cutter];
  const diff = mine.map((v, i) => v - before[i]);
  for (let g = 0; g < 5; g++) if (diff[g] > 0) gotTiles.push({ good: g, baskets: diff[g] });
  for (let s = 0; s < diff[5]; s++) gotTiles.push({ good: -1, baskets: 0 });
  return gain(c.have, c.cutter, gotTiles, bw(c));
}

/** every way to put k knives in the gaps (lexicographic), capped */
function knifeSets(gaps: number, k: number, cap: number): number[][] {
  const out: number[][] = [];
  const cur: number[] = [];
  const rec = (start: number) => {
    if (out.length >= cap) return;
    if (cur.length === k) {
      out.push([...cur]);
      return;
    }
    for (let g = start; g < gaps; g++) {
      cur.push(g);
      rec(g + 1);
      cur.pop();
    }
  };
  rec(0);
  return out;
}

/** Normal's cut: pieces of about equal length, nudged at random */
function evenKnives(tiles: number, k: number, rand: () => number): number[] {
  const out = new Set<number>();
  for (let j = 1; j <= k; j++) {
    let g = Math.round((j * tiles) / (k + 1)) - 1 + Math.floor(rand() * 3) - 1;
    g = Math.max(0, Math.min(tiles - 2, g));
    while (out.has(g) && g < tiles - 2) g++;
    while (out.has(g) && g > 0) g--;
    out.add(g);
  }
  for (let g = 0; out.size < k && g < tiles - 1; g++) out.add(g);
  return [...out].sort((a, b) => a - b);
}

/** Normal's free split: tiles dealt round the piles in strip order */
function dealPiles(tiles: number, k: number): number[][] {
  const out: number[][] = Array.from({ length: k }, () => []);
  for (let t = 0; t < tiles; t++) out[t % k].push(t);
  return out;
}

/** the best free split found: strip cuts and dealt piles as seeds, then single-tile moves and swaps while they help */
function searchPiles(c: Ctx, k: number, level: BotLevel, rand: () => number): number[][] {
  const n = c.tiles.length;
  let best: number[][] = dealPiles(n, k);
  let bv = cutValue(c, best, level);
  const seeds = knifeSets(n - 1, k - 1, 400).map((ks) => hissaPieces(n, ks));
  for (const s of seeds) {
    const v = cutValue(c, s, level) + rand() * 0.01;
    if (v > bv) {
      bv = v;
      best = s;
    }
  }
  const budget = level === 'expert' ? 1500 : 500;
  let tries = 0;
  let improved = true;
  while (improved && tries < budget) {
    improved = false;
    // move one tile to another pile
    for (let a = 0; a < k && tries < budget; a++) {
      for (let i = 0; i < best[a].length && tries < budget; i++) {
        if (best[a].length === 1) break;
        for (let b = 0; b < k && tries < budget; b++) {
          if (a === b) continue;
          // an earlier move this pass may have shortened the pile
          if (i >= best[a].length || best[a].length === 1) break;
          tries++;
          const next = best.map((p) => [...p]);
          const [t] = next[a].splice(i, 1);
          next[b].push(t);
          const v = cutValue(c, next, level);
          if (v > bv + 1e-9) {
            bv = v;
            best = next;
            improved = true;
          }
        }
      }
    }
    // swap two tiles between piles
    for (let a = 0; a < k && tries < budget; a++) {
      for (let b = a + 1; b < k && tries < budget; b++) {
        for (let i = 0; i < best[a].length && tries < budget; i++) {
          for (let j = 0; j < best[b].length && tries < budget; j++) {
            if (i >= best[a].length || j >= best[b].length) break;
            tries++;
            const next = best.map((p) => [...p]);
            [next[a][i], next[b][j]] = [next[b][j], next[a][i]];
            const v = cutValue(c, next, level);
            if (v > bv + 1e-9) {
              bv = v;
              best = next;
              improved = true;
            }
          }
        }
      }
    }
  }
  return best.map((p) => [...p].sort((x, y) => x - y));
}

function cutMove(v: HissaView, c: Ctx, level: BotLevel, rand: () => number): HissaMoveInput {
  const k = c.alive.length;
  const n = c.tiles.length;
  if (v.split === 'free') {
    if (level === 'normal') return { type: 'split', pieces: dealPiles(n, k) };
    return { type: 'split', pieces: searchPiles(c, k, level, rand) };
  }
  if (level === 'normal') return { type: 'cut', knives: evenKnives(n, k - 1, rand) };
  let best: number[] = [];
  let bv = -Infinity;
  for (const ks of knifeSets(n - 1, k - 1, 5000)) {
    const val = cutValue(c, hissaPieces(n, ks), level) + rand() * 0.05;
    if (val > bv) {
      bv = val;
      best = ks;
    }
  }
  return { type: 'cut', knives: best };
}

function takeMove(v: HissaView, me: number, c: Ctx, level: BotLevel, rand: () => number): HissaMoveInput {
  const pieces = (v.pieces ?? []).map((p) => p.map((t) => c.tiles[t]));
  const free = v.taken.map((t) => t === null);
  let best = free.indexOf(true);
  let bv = -Infinity;
  // still to choose after me this round
  const after = choosers(c).filter((p) => p !== me && v.taken.every((t) => t !== c.seats[p]));
  for (let i = 0; i < pieces.length; i++) {
    if (!free[i]) continue;
    let val: number;
    if (level === 'normal') val = baskets(pieces[i]) - 2 * spoiled(pieces[i]) + rand() * 3;
    else if (level === 'hard') val = gain(c.have, me, pieces[i], bw(c), c.teams) + rand() * 0.1;
    else {
      const h = c.have.map((x, j) => (j === me ? hissaAdd(x, pieces[i]) : [...x]));
      const left = free.map((f, j) => f && j !== i);
      // I am the cutter picking among leftovers: nobody takes after me
      const out = me === c.cutter ? h : playOut({ ...c }, pieces, left, after, h);
      val = standing(out, me, c.alive, c.later, c.teams) + rand() * 0.01;
    }
    if (val > bv) {
      bv = val;
      best = i;
    }
  }
  return { type: 'take', piece: best };
}

/** a bot's move from its own view */
export function decide(v: HissaView, meId: string, level: BotLevel, rand: () => number): HissaMoveInput {
  const c = ctxOf(v);
  const me = v.seats.indexOf(meId);
  if (v.phase === 'cut') return cutMove(v, c, level, rand);
  return takeMove(v, me, c, level, rand);
}
