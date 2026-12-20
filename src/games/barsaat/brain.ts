import {
  BARSAAT_BAANDH_BLOCKS, BARSAAT_DELTA, BARSAAT_MAX_HEIGHT, BARSAAT_ROCK_AFTER,
  barsaatDrain, barsaatFieldWater, gridNear4, type BarsaatAction, type BarsaatView, type BotLevel,
} from '../../types.js';

export type BarsaatBotMove = { type: 'lock'; action?: BarsaatAction; blocks?: number[] } | { type: 'field'; cell: number };

/** how much rivals' totals count against mine, by level (normal only looks at itself much) */
const RIVAL_W: Record<BotLevel, number> = { normal: 0.25, hard: 0.5, expert: 0.6 };

const bump = (h: readonly number[], cells: readonly number[], d: number): number[] => {
  const out = h.slice();
  for (const c of cells) out[c] = Math.max(0, Math.min(BARSAAT_MAX_HEIGHT, out[c] + d));
  return out;
};

/** 2v2: seats a and b are partners (or the same seat) */
const sameSide = (v: BarsaatView, a: number, b: number): boolean => a === b || (!!v.teams && a % 2 === b % 2);

/** mine against the rivals still in: mine - w * (best rival + average rival) / 2; 2v2: my team's against the other team's */
function margin(v: BarsaatView, per: readonly number[], seat: number, w: number): number {
  if (v.teams) {
    // a leaver's coast or fields score nothing, so only seats still in count
    let mine = 0;
    let theirs = 0;
    v.seats.forEach((id, s) => {
      if (v.out.includes(id)) return;
      if (sameSide(v, s, seat)) mine += per[s];
      else theirs += per[s];
    });
    return mine - w * theirs;
  }
  let top = 0;
  let sum = 0;
  let n = 0;
  v.seats.forEach((id, s) => {
    if (s === seat || v.out.includes(id)) return;
    top = Math.max(top, per[s]);
    sum += per[s];
    n++;
  });
  return per[seat] - (w * (top + (n > 0 ? sum / n : 0))) / 2;
}

/** every Nadi Chor action a seat may take, with what its coast would drain after it alone */
function nadiOptions(v: BarsaatView, seat: number, dam: boolean, w: number, only?: ReadonlySet<number>): { a: BarsaatAction; val: number; h: number[] }[] {
  const n = v.seats.length;
  const out: { a: BarsaatAction; val: number; h: number[] }[] = [];
  for (let i = 0; i < v.height.length; i++) {
    if (v.height[i] < 0 || v.changes[i] >= BARSAAT_ROCK_AFTER || (only && !only.has(i))) continue;
    for (const act of (dam ? ['dig', 'pile', 'dam'] : ['dig', 'pile']) as BarsaatAction['act'][]) {
      const nh = v.height[i] + BARSAAT_DELTA[act];
      if (nh < 0 || nh > BARSAAT_MAX_HEIGHT) continue;
      const h = bump(v.height, [i], BARSAAT_DELTA[act]);
      out.push({ a: { cell: i, act }, val: margin(v, barsaatDrain(h, v.coast, v.size, n).drained, seat, w), h });
    }
  }
  return out;
}

function nadi(v: BarsaatView, id: string, level: BotLevel, rand: () => number): BarsaatBotMove {
  const seat = v.seats.indexOf(id);
  const n = v.seats.length;
  const dam = v.damLeft.includes(id);
  const w = RIVAL_W[level] ?? 0.5;
  const opts = nadiOptions(v, seat, dam && level !== 'normal', w);
  if (opts.length === 0) {
    const any = v.height.findIndex((h, i) => h >= 0 && v.changes[i] < BARSAAT_ROCK_AFTER);
    return { type: 'lock', action: { cell: Math.max(0, any), act: v.height[any] > 0 ? 'dig' : 'pile' } };
  }
  if (level === 'normal') {
    if (rand() < 0.12) return { type: 'lock', action: opts[Math.floor(rand() * opts.length)].a };
    let best = opts[0];
    let bv = -Infinity;
    for (const o of opts) {
      const val = o.val + rand() * 0.9;
      if (val > bv) [bv, best] = [val, o];
    }
    return { type: 'lock', action: best.a };
  }
  const left = v.rounds - v.round + 1;
  // a dam is kept for a big swing, or used before the game runs out
  const worth = (o: { a: BarsaatAction; val: number }) => o.val - (o.a.act === 'dam' && left > 2 ? 1.5 : 0);
  opts.sort((a, b) => worth(b) - worth(a));
  if (level === 'hard') return { type: 'lock', action: opts[0].a };
  // expert: the best few against rivals' likely replies (each rival's best few among the squares that matter most to me, and some others)
  const top = opts.slice(0, 8);
  const hot = new Set(opts.slice(0, 24).map((o) => o.a.cell));
  const land = v.height.flatMap((h, i) => (h >= 0 ? [i] : []));
  for (let k = 0; k < 16; k++) hot.add(land[Math.floor(rand() * land.length)]);
  const rivals: BarsaatAction[][] = v.seats.map((sid, s) => {
    if (s === seat || v.out.includes(sid)) return [];
    return nadiOptions(v, s, false, 0.5, hot)
      .sort((a, b) => b.val - a.val)
      .slice(0, 3)
      .map((o) => o.a);
  });
  let best = top[0];
  let bv = -Infinity;
  for (const o of top) {
    let total = 0;
    const samples = 6;
    for (let k = 0; k < samples; k++) {
      const sum = new Array<number>(v.height.length).fill(0);
      sum[o.a.cell] += BARSAAT_DELTA[o.a.act];
      for (const opts2 of rivals) {
        if (opts2.length === 0) continue;
        const r = rand();
        const a = opts2[Math.min(opts2.length - 1, r < 0.5 ? 0 : r < 0.8 ? 1 : 2)];
        sum[a.cell] += BARSAAT_DELTA[a.act];
      }
      const h = v.height.map((x, i) => (x < 0 || sum[i] === 0 ? x : Math.max(0, Math.min(BARSAAT_MAX_HEIGHT, x + sum[i]))));
      total += margin(v, barsaatDrain(h, v.coast, v.size, n).drained, seat, w);
    }
    const val = total / samples - (o.a.act === 'dam' && left > 2 ? 1.5 : 0);
    if (val > bv) [bv, best] = [val, o];
  }
  return { type: 'lock', action: best.a };
}

/** squares next to my fields that are not fields, lowest first (raising them is how a basin starts to hold water) */
function rims(v: BarsaatView, seat: number): number[] {
  const set = new Set<number>();
  v.fields.forEach((f, i) => {
    // 2v2: the partner's fields are ours too
    if (f < 0 || !sameSide(v, f, seat)) return;
    for (const j of gridNear4(v.size, i)) if (v.fields[j] < 0) set.add(j);
  });
  return [...set].sort((a, b) => v.height[a] - v.height[b]);
}

/** Baandh's draft: low squares away from the edge, ringed by higher ones; stronger bots also keep their fields together */
function draft(v: BarsaatView, id: string, level: BotLevel, rand: () => number): BarsaatBotMove {
  const seat = v.seats.indexOf(id);
  const s = v.size;
  const opts = v.fields.flatMap((f, i) => {
    if (f >= 0) return [];
    const r = Math.floor(i / s);
    const c = i % s;
    const depth = Math.min(r, c, s - 1 - r, s - 1 - c);
    const nb = gridNear4(s, i);
    const ring = Math.min(...nb.map((j) => v.height[j])) - v.height[i];
    let val = (v.level[i] - v.height[i]) * 2 + Math.max(0, ring) + Math.min(depth, 2) * 1.2 - v.height[i] * 0.6;
    if (depth === 0) val -= 3;
    if (level !== 'normal') val += nb.filter((j) => v.fields[j] >= 0 && sameSide(v, v.fields[j], seat)).length * (level === 'expert' ? 1.2 : 0.6);
    return [{ i, val: val + rand() * (level === 'normal' ? 3 : 0.3) }];
  });
  opts.sort((a, b) => b.val - a.val);
  return { type: 'field', cell: opts[0].i };
}

/** Baandh's mud: field water (mine against rivals) after each block, chosen one at a time; expert also tries pairs */
function baandh(v: BarsaatView, id: string, level: BotLevel, rand: () => number): BarsaatBotMove {
  const seat = v.seats.indexOf(id);
  const n = v.seats.length;
  const k = v.blocks[id] ?? BARSAAT_BAANDH_BLOCKS;
  const w = RIVAL_W[level] ?? 0.5;
  const score = (h: number[]) => margin(v, barsaatFieldWater(h, v.fields, v.size, n), seat, w);
  const cells = v.height.map((_, i) => i);
  const picks: number[] = [];
  let h = v.height.slice();
  const best1 = (from: number[], hh: number[]): { c: number; val: number }[] =>
    from
      .filter((c) => hh[c] < BARSAAT_MAX_HEIGHT)
      .map((c) => ({ c, val: score(bump(hh, [c], 1)) + rand() * (level === 'normal' ? 0.8 : 0.01) }))
      .sort((a, b) => b.val - a.val);
  if (level === 'expert' && k >= 2) {
    // pairs among the best singles and my lowest rim squares
    const base = score(h);
    const pool = [...new Set([...best1(cells, h).slice(0, 10).map((x) => x.c), ...rims(v, seat).slice(0, 6)])];
    let bp: [number, number] = [pool[0], pool[Math.min(1, pool.length - 1)]];
    let bv = -Infinity;
    for (let a = 0; a < pool.length; a++) {
      for (let b = a; b < pool.length; b++) {
        const val = score(bump(bump(h, [pool[a]], 1), [pool[b]], 1));
        if (val > bv + 1e-9) [bv, bp] = [val, [pool[a], pool[b]]];
      }
    }
    if (bv > base) {
      picks.push(...bp);
      h = bump(bump(h, [bp[0]], 1), [bp[1]], 1);
    }
  }
  while (picks.length < k) {
    const now = score(h);
    const opts = best1(cells, h);
    let c = opts[0]?.c ?? 0;
    // nothing helps yet: build up the lowest rim round my fields
    if (!opts[0] || opts[0].val <= now + (level === 'normal' ? 0.8 : 0.01)) {
      const r = rims(v, seat).filter((x) => h[x] < BARSAAT_MAX_HEIGHT);
      if (r.length > 0) c = level === 'normal' ? r[Math.floor(rand() * r.length)] : r.sort((a, b) => h[a] - h[b])[0];
    }
    picks.push(c);
    h = bump(h, [c], 1);
  }
  return { type: 'lock', blocks: picks.slice(0, k) };
}

/** a bot's (or a stand-in's) move from its own view */
export function decide(v: BarsaatView, id: string, level: BotLevel, rand: () => number): BarsaatBotMove {
  if (v.phase === 'draft') return draft(v, id, level, rand);
  return v.mode === 'nadi' ? nadi(v, id, level, rand) : baandh(v, id, level, rand);
}

