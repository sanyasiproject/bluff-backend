// Mirchi Maidan bots: read the field like Minesweeper (normal: gold and plain density, hard: single-number deductions,
// expert: weighted counts over each frontier group, its sniff and spare-chilli trap runs), then route each digger by BFS
import {
  gridKing, gridNear8, mirchiReach, MIRCHI_BURNT, MIRCHI_CARRY, MIRCHI_CLOSED, MIRCHI_GOLD_YIELD, MIRCHI_NEUTRAL, MIRCHI_PLANT, MIRCHI_SPARES,
  type BotLevel, type MirchiDigger, type MirchiMoveInput, type MirchiOrder, type MirchiView,
} from '../../types.js';
import type { MirchiGame } from './game.js';

/** the biggest frontier group the expert counts exactly */
const MAX_GROUP = 20;
/** expert: odds a digger on the home row picks up a spare chilli */
const TRAP_ODDS = 0.6;

/** chance of a chilli per cell (-1 for cells that aren't closed) as one seat can tell from its own view */
export function chilliOdds(v: MirchiView, level: BotLevel): number[] {
  const s = v.size;
  const cells = s * s;
  const p: number[] = new Array(cells).fill(-1);
  const mine = new Set(v.myChillies);
  // 2v2: my partner's chillies are as good as known
  const mates = new Set(v.partnerChillies ?? []);
  const sniff = new Map(v.mySniffed.map((x) => [x.cell, x.chilli]));
  const known = (i: number) => mine.has(i) || mates.has(i) || sniff.get(i) === true;
  const unknown: number[] = [];
  for (let i = 0; i < cells; i++) {
    if (v.open[i] !== MIRCHI_CLOSED) continue;
    if (v.gold[i]) p[i] = 0;
    else if (known(i)) p[i] = 1;
    else if (sniff.get(i) === false) p[i] = 0.03;
    else unknown.push(i);
  }
  const n = v.seats.length;
  const total = n * (MIRCHI_PLANT[n] ?? 4) + (MIRCHI_NEUTRAL[n] ?? 4);
  const left = Math.max(1, total - v.burnt.length - mine.size - mates.size);
  const dens = Math.min(0.9, Math.max(0.02, left / Math.max(1, unknown.length)));
  for (const i of unknown) p[i] = dens;
  if (level === 'normal') return p;
  // the numbers: chillies still to place around each open cell among the cells nobody knows
  const isUnknown = new Set(unknown);
  const spared = MIRCHI_SPARES - v.mySpares - v.myHolding.filter(Boolean).length;
  const burntBy = new Map(v.burnt.map((b) => [b.cell, b.planter]));
  const late = (j: number): boolean => {
    if (v.open[j] === MIRCHI_BURNT) return (burntBy.get(j) ?? -1) >= 0;
    if (mine.has(j)) return spared > 0;
    // a partner's spare may have gone in after the number opened
    if (mates.has(j)) return true;
    return sniff.get(j) === true;
  };
  // lo..hi chillies still to find round each number (expert: a number never counts a chilli planted after it opened,
  // so chillies that may be late — a rival's burnt one, a sniffed one, my own once I planted a spare — widen hi)
  const cons: { cells: number[]; lo: number; hi: number }[] = [];
  for (let o = 0; o < cells; o++) {
    if (v.open[o] < 0) continue;
    const near = gridNear8(s, o);
    const set = near.filter((j) => isUnknown.has(j));
    if (set.length === 0) continue;
    const fixed = near.filter((j) => v.open[j] === MIRCHI_BURNT || (v.open[j] === MIRCHI_CLOSED && known(j)));
    const lo = Math.max(0, v.open[o] - fixed.length);
    const hi = level === 'expert' ? Math.min(set.length, lo + fixed.filter(late).length) : lo;
    cons.push({ cells: set, lo: Math.min(lo, set.length), hi });
  }
  // single-number deductions until nothing changes
  const sure = new Map<number, 0 | 1>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of cons) {
      const open = c.cells.filter((j) => !sure.has(j));
      if (open.length === 0) continue;
      const ones = c.cells.filter((j) => sure.get(j) === 1).length;
      if (c.hi - ones <= 0 || c.lo - ones >= open.length) {
        for (const j of open) sure.set(j, c.hi - ones <= 0 ? 0 : 1);
        changed = true;
      }
    }
  }
  const est = new Map<number, number>();
  for (const c of cons) {
    const open = c.cells.filter((j) => !sure.has(j));
    if (open.length === 0) continue;
    const q = Math.max(0, (c.lo + c.hi) / 2 - c.cells.filter((j) => sure.get(j) === 1).length) / open.length;
    for (const j of open) est.set(j, Math.max(est.get(j) ?? 0, q));
  }
  for (const [j, q] of est) p[j] = q;
  for (const [j, k] of sure) p[j] = k === 1 ? 0.97 : 0.02;
  if (level === 'hard') return p;
  // expert: weighted counts over each group of linked frontier cells
  const frontier = [...new Set(cons.flatMap((c) => c.cells))];
  const seen = new Set<number>();
  const ratio = dens / (1 - dens);
  for (const start of frontier) {
    if (seen.has(start)) continue;
    const group: number[] = [];
    const q = [start];
    seen.add(start);
    while (q.length) {
      const j = q.pop()!;
      group.push(j);
      for (const c of cons) {
        if (!c.cells.includes(j)) continue;
        for (const x of c.cells) if (!seen.has(x)) {
          seen.add(x);
          q.push(x);
        }
      }
    }
    if (group.length > MAX_GROUP) continue;
    const odds = countGroup(group, cons.filter((c) => c.cells.some((x) => group.includes(x))), ratio);
    if (odds) group.forEach((j, k) => (p[j] = odds[k]));
  }
  return p;
}

/** exact weighted chance per cell of one frontier group (each chilli weighs `ratio`); null when the numbers can't all fit */
function countGroup(group: number[], cons: { cells: number[]; lo: number; hi: number }[], ratio: number): number[] | null {
  const idx = new Map(group.map((j, k) => [j, k]));
  const cs = cons.map((c) => ({ cells: c.cells.map((j) => idx.get(j)!), lo: c.lo, hi: c.hi }));
  const byCell: number[][] = group.map(() => []);
  cs.forEach((c, ci) => c.cells.forEach((k) => byCell[k].push(ci)));
  const val: number[] = new Array(group.length).fill(-1);
  const ones = new Array(cs.length).fill(0);
  const free = cs.map((c) => c.cells.length);
  const hit = new Array(group.length).fill(0);
  let total = 0;
  const walk = (k: number, w: number): void => {
    if (k === group.length) {
      total += w;
      for (let j = 0; j < group.length; j++) if (val[j] === 1) hit[j] += w;
      return;
    }
    for (const x of [0, 1]) {
      let ok = true;
      for (const ci of byCell[k]) {
        const o = ones[ci] + x;
        const f = free[ci] - 1;
        if (o > cs[ci].hi || o + f < cs[ci].lo) ok = false;
      }
      if (!ok) continue;
      val[k] = x;
      for (const ci of byCell[k]) {
        ones[ci] += x;
        free[ci]--;
      }
      walk(k + 1, x ? w * ratio : w);
      for (const ci of byCell[k]) {
        ones[ci] -= x;
        free[ci]++;
      }
      val[k] = -1;
    }
  };
  walk(0, 1);
  if (total <= 0) return null;
  return hit.map((h) => Math.min(0.99, Math.max(0.01, h / total)));
}

/** king steps over open cells from `from` to every cell it can reach (closed and burnt cells block) */
function stepsFrom(v: MirchiView, from: number[]): number[] {
  const dist: number[] = new Array(v.size * v.size).fill(Infinity);
  const q = [...from];
  for (const f of from) dist[f] = 0;
  for (let k = 0; k < q.length; k++) {
    for (const j of gridNear8(v.size, q[k])) {
      if (v.open[j] < 0 || dist[j] !== Infinity) continue;
      dist[j] = dist[q[k]] + 1;
      q.push(j);
    }
  }
  return dist;
}

interface Plan {
  v: MirchiView;
  me: number;
  /** 2v2: my partner's seat (-1 none); their diggers are no rivals */
  mate: number;
  level: BotLevel;
  rand: () => number;
  odds: number[];
  home: number[];
  left: number;
  /** cells already chosen to dig this round by my other diggers */
  digs: Set<number>;
  sniffing: boolean;
  /** the odds from the public numbers alone (for trap spots) */
  naive?: number[];
}

/** what a dig at `cell` is worth for a digger carrying `carry` */
function digValue(pl: Plan, cell: number, carry: number): number {
  const p = pl.odds[cell];
  if (p < 0) return -Infinity;
  const gain = Math.min(MIRCHI_CARRY - carry, pl.v.gold[cell] ? MIRCHI_GOLD_YIELD : 1);
  return (1 - p) * gain - p * (carry + (pl.level === 'expert' ? 3 : 2.5));
}

function bestDig(pl: Plan, d: MirchiDigger): { cell: number; value: number } | null {
  let best: { cell: number; value: number } | null = null;
  for (const c of gridNear8(pl.v.size, d.cell)) {
    if (pl.v.open[c] !== MIRCHI_CLOSED) continue;
    const noise = pl.level === 'normal' ? pl.rand() * 0.6 : pl.rand() * 0.05;
    const shared = pl.digs.has(c) && !(pl.level === 'expert' && pl.odds[c] <= 0.02);
    const value = digValue(pl, c, d.carry) + noise - (shared ? 0.2 : 0);
    if (!best || value > best.value) best = { cell: c, value };
  }
  return best;
}

/** the reach cell that gets closest to `target` (fewest steps left), ties to the first */
function stepToward(pl: Plan, d: MirchiDigger, target: number[]): number | null {
  const reach = mirchiReach(pl.v.size, pl.v.open, d.cell);
  if (reach.length === 0) return null;
  const dist = stepsFrom(pl.v, target);
  let best: number | null = null;
  for (const c of reach) if (best === null || dist[c] < dist[best]) best = c;
  return best !== null && dist[best] < (dist[d.cell] ?? Infinity) ? best : null;
}

/** one digger's order */
function orderFor(pl: Plan, d: MirchiDigger, k: number): MirchiOrder {
  const { v, level } = pl;
  const onHome = Math.floor(d.cell / v.size) === v.homeRow;
  const homeSteps = stepsFrom(v, pl.home)[d.cell];
  const needRounds = Math.ceil(homeSteps / 2);
  const holding = v.myHolding[k] ?? false;
  // carry the crop home when full, or when time runs short
  const late = d.carry > 0 && pl.left <= needRounds + (level === 'expert' ? 1 : 2);
  if (!onHome && (d.carry >= MIRCHI_CARRY || late || (level !== 'normal' && d.carry >= 2 && pl.left <= needRounds + 4))) {
    const to = stepToward(pl, d, pl.home);
    if (to !== null) return { kind: 'walk', to };
  }
  // expert: a spare chilli picked up on the home row, then planted beside a rival's path
  if (level === 'expert' && onHome && !holding && d.carry === 0 && v.mySpares > 0 && pl.left > 6 && pl.rand() < TRAP_ODDS) return { kind: 'pickup' };
  if (level === 'expert' && holding) {
    // where a reader of the numbers alone would dig without fear
    const naive = pl.naive ?? (pl.naive = chilliOdds({ ...v, myChillies: [], mySniffed: [], partnerChillies: null }, 'hard'));
    const rivals = v.diggers.filter((x) => x.seat !== pl.me && x.seat !== pl.mate);
    const spot = gridNear8(v.size, d.cell)
      .filter((c) => v.open[c] === MIRCHI_CLOSED && !v.gold[c] && Math.floor(c / v.size) !== v.homeRow && naive[c] <= 0.05 && pl.odds[c] < 0.5 && !pl.digs.has(c))
      .sort((a, b) => Math.min(...rivals.map((r) => gridKing(v.size, r.cell, a))) - Math.min(...rivals.map((r) => gridKing(v.size, r.cell, b))))[0];
    if (spot !== undefined) return { kind: 'plant', cell: spot };
  }
  const dig = bestDig(pl, d);
  const ok = level === 'normal' ? 0.1 : 0.25;
  // expert: sniff once when the ground around is unclear
  if (level === 'expert' && !pl.sniffing && v.sniffLeft.includes(v.seats[pl.me]) && dig) {
    const unclear = gridNear8(v.size, d.cell).filter((c) => pl.odds[c] > 0.12 && pl.odds[c] < 0.8).length;
    if (unclear >= 3 && pl.odds[dig.cell] > 0.1) {
      pl.sniffing = true;
      return { kind: 'sniff' };
    }
  }
  if (dig && dig.value >= ok) {
    pl.digs.add(dig.cell);
    return { kind: 'dig', cell: dig.cell };
  }
  // walk toward the open cell with the best dig next to it
  const dist = stepsFrom(v, [d.cell]);
  let best: { cell: number; score: number } | null = null;
  for (let o = 0; o < v.open.length; o++) {
    if (v.open[o] < 0 || dist[o] === Infinity || o === d.cell) continue;
    let top = -Infinity;
    for (const c of gridNear8(v.size, o)) if (v.open[c] === MIRCHI_CLOSED && !pl.digs.has(c)) top = Math.max(top, digValue(pl, c, d.carry));
    if (top === -Infinity) continue;
    const score = top - (level === 'normal' ? 0.15 : 0.35) * Math.ceil(dist[o] / 2) + (level === 'normal' ? pl.rand() * 0.8 : pl.rand() * 0.05);
    if (!best || score > best.score) best = { cell: o, score };
  }
  if (best && (!dig || best.score > dig.value)) {
    const to = stepToward(pl, d, [best.cell]);
    if (to !== null) return { kind: 'walk', to };
  }
  if (dig && dig.value > -0.5) {
    pl.digs.add(dig.cell);
    return { kind: 'dig', cell: dig.cell };
  }
  return { kind: 'wait' };
}

/** the opening plant: normal at random; hard and expert where rivals dig first (near their diggers, gold and the centre), spread apart */
function plantFor(g: MirchiGame, id: string, level: BotLevel, rand: () => number): number[] {
  const need = MIRCHI_PLANT[g.order.length] ?? 4;
  const seat = g.order.indexOf(id);
  // 2v2: the partner's diggers count as my own (no trap for them)
  const mate = g.mateSeat(seat);
  const ok: number[] = [];
  for (let i = 0; i < g.open.length; i++) if (g.plantable(i)) ok.push(i);
  const weight = (c: number): number => {
    if (level === 'normal') return 1;
    let w = 1;
    const row = g.rowOf(c);
    if (row >= g.homeRow - 2) w += 2;
    if (gridNear8(g.size, c).some((j) => g.gold[j])) w += 3;
    if (g.centre.some((j) => gridKing(g.size, j, c) === 2)) w += 2;
    if (level === 'expert') {
      const rival = g.diggers.filter((d) => d.seat !== seat && d.seat !== mate).some((d) => gridKing(g.size, d.cell, c) <= 2);
      const own = g.diggers.filter((d) => d.seat === seat || d.seat === mate).some((d) => gridKing(g.size, d.cell, c) <= 1);
      if (rival) w += 3;
      if (own) w = Math.max(0.3, w - 3);
    }
    return w;
  };
  const picks: number[] = [];
  while (picks.length < need && ok.length > 0) {
    const ws = ok.map((c) => (level !== 'normal' && picks.some((p) => gridKing(g.size, p, c) <= 1) ? 0.05 : weight(c)));
    let r = rand() * ws.reduce((a, b) => a + b, 0);
    let k = 0;
    while (k < ok.length - 1 && r >= ws[k]) r -= ws[k++];
    picks.push(ok[k]);
    ok.splice(k, 1);
  }
  return picks;
}

/** a bot's move (or a timed-out person's stand-in), from its own view only */
export function decide(g: MirchiGame, id: string, level: BotLevel, rand: () => number): MirchiMoveInput {
  if (g.phase === 'plant') return { type: 'plant', cells: plantFor(g, id, level, rand) };
  const v = g.view(id);
  const me = g.order.indexOf(id);
  const home = Array.from({ length: v.size }, (_, c) => v.homeRow * v.size + c);
  const pl: Plan = { v, me, mate: g.mateSeat(me), level, rand, odds: chilliOdds(v, level), home, left: v.rounds - v.round + 1, digs: new Set(), sniffing: false };
  const orders = v.diggers.filter((d) => d.seat === me).map((d, k) => orderFor(pl, d, k));
  // anything the rules refuse becomes a wait
  let pickups = v.mySpares;
  return {
    type: 'lock',
    orders: orders.map((o, k) => {
      if (o.kind === 'pickup' && pickups-- <= 0) return { kind: 'wait' };
      return g.orderError(id, k, o) ? { kind: 'wait' } : o;
    }),
  };
}
