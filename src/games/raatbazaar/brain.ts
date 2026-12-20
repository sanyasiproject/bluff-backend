import { RAAT_MINUTES, RAAT_RUNNERS, RAAT_SETUP_MINUTES, contestMate, raatDistances, raatNextHop, raatPay, type BotLevel, type RaatBazaarView, type RaatRunner, type RaatStall } from '../../types.js';

/** what a policy reads: open stalls, runners and the minute (from the bot's own view; rivals' orders are secret) */
interface Read {
  dist: number[][];
  minute: number;
  open: RaatStall[];
  mine: RaatRunner[];
  rivals: RaatRunner[];
  /** 2v2: my partner's runners (their orders are secret too); [] in solo play */
  mates: RaatRunner[];
  /** 2v2: my seat comes after my partner's, so they get a stall we would reach together */
  second: boolean;
}

/** mate: 2v2 the partner's seat index (their runners are not rivals), -1 in solo play */
const readOf = (dist: number[][], minute: number, stalls: readonly RaatStall[], runners: readonly RaatRunner[], seat: number, mate = -1): Read => ({
  dist,
  minute,
  open: stalls.filter((s) => s.openedBy.length === 0),
  mine: runners.filter((r) => r.seat === seat).sort((a, b) => a.k - b.k),
  rivals: runners.filter((r) => r.seat !== seat && r.seat !== mate),
  mates: runners.filter((r) => r.seat === mate),
  second: mate >= 0 && mate < seat,
});

/** the minute a runner standing at `from` (with `work` done there) would open stall s, starting after minute t */
export function openMinute(dist: number[][], from: number, work: number, s: RaatStall, t: number): number {
  const need = s.setup ? RAAT_SETUP_MINUTES - (from === s.node ? work : 0) : 1;
  return t + dist[from][s.node] + Math.max(1, need);
}

const payAt = (s: RaatStall, m: number) => (m > RAAT_MINUTES ? 0 : raatPay(s.rate, m, s.setup));

/** Normal: each runner on its own heads for the best rate per lane; both may chase one stall */
function greedy(r: Read): (number | null)[] {
  return r.mine.map((run) => {
    let best: RaatStall | null = null;
    let bv = 0;
    for (const s of r.open) {
      if (payAt(s, openMinute(r.dist, run.node, run.work, s, r.minute)) <= 0) continue;
      const val = (s.rate * (s.setup ? 2 : 1)) / (r.dist[run.node][s.node] + 1);
      if (val > bv) {
        bv = val;
        best = s;
      }
    }
    return best ? best.node : run.node;
  });
}

type Plan = { first: RaatStall; value: number };

/** Hard's worth of every stall for one runner: pay on arrival, cut when a rival could open it first or with us; 2v2: left to a partner who gets there first */
function values(r: Read, run: RaatRunner, rand: () => number): Plan[] {
  return r.open.map((s) => {
    const m = openMinute(r.dist, run.node, run.work, s, r.minute);
    let rt = Infinity;
    for (const o of r.rivals) rt = Math.min(rt, openMinute(r.dist, o.node, o.work, s, r.minute));
    let pt = Infinity;
    for (const o of r.mates) pt = Math.min(pt, openMinute(r.dist, o.node, o.work, s, r.minute));
    // the team gains nothing from a second runner on a stall the partner takes first (a tie goes to the earlier seat)
    const mate = pt < m || (pt === m && r.second) ? 0.3 : 1;
    return { first: s, value: payAt(s, m) * (m < rt ? 1 : m === rt ? 0.5 : 0.3) * mate * (0.92 + rand() * 0.16) };
  });
}

/** the best pair of different stalls for my two runners (one may wait) */
function bestPair(r: Read, lists: Plan[][]): (number | null)[] {
  const sorted = lists.map((l) => l.filter((p) => p.value > 0).sort((a, b) => b.value - a.value));
  if (r.mine.length < RAAT_RUNNERS) return r.mine.map((run, i) => sorted[i][0]?.first.node ?? run.node);
  const [a, b] = sorted;
  let best: (number | null)[] = [a[0]?.first.node ?? r.mine[0].node, r.mine[1].node];
  let bv = a[0]?.value ?? 0;
  if ((b[0]?.value ?? 0) > bv) {
    best = [r.mine[0].node, b[0].first.node];
    bv = b[0].value;
  }
  for (const p of a) {
    for (const q of b) {
      if (p.value + q.value <= bv) break;
      if (p.first === q.first) continue;
      bv = p.value + q.value;
      best = [p.first.node, q.first.node];
    }
  }
  return best;
}

/** Hard: the two runners split the stalls worth most on arrival */
const paired = (r: Read, rand: () => number) => bestPair(r, r.mine.map((run) => values(r, run, rand)));

/** a quick market played out from here: every seat follows Hard (no jitter), mine first keep `fixed` until those stalls open; my earnings less a share of the best rival's (2v2: my team's pool against the other team's) */
function rollout(dist: number[][], v: RaatBazaarView, seat: number, fixed: (number | null)[]): number {
  const stalls = v.stalls.map((s) => ({ ...s, openedBy: [...s.openedBy] }));
  const runners = v.runners.map((r) => ({ ...r }));
  const seats = [...new Set(runners.map((r) => r.seat))];
  // who shares a purse: 2v2 the team (seat % 2), else each seat
  const purse = (s: number) => (v.teams ? s % 2 : s);
  const mateOf = (s: number) => (v.teams ? contestMate(s) : -1);
  const gain = new Map<number, number>(seats.map((s) => [purse(s), 0]));
  const keep = [...fixed];
  const half = () => 0.5;
  for (let t = v.minute + 1; t <= RAAT_MINUTES && stalls.some((s) => s.openedBy.length === 0); t++) {
    const orders = new Map<RaatRunner, number | null>();
    for (const s of seats) {
      const r = readOf(dist, t - 1, stalls, runners, s, mateOf(s));
      const pick = paired(r, half);
      r.mine.forEach((run, i) => {
        const own = s === seat && keep[run.k] !== null && stalls.some((x) => x.node === keep[run.k] && x.openedBy.length === 0);
        if (s === seat && !own) keep[run.k] = null;
        orders.set(run, own ? keep[run.k] : pick[i]);
      });
    }
    const openers = new Map<RaatStall, Set<number>>();
    for (const run of runners) {
      const to = orders.get(run) ?? null;
      if (to === null) continue;
      if (run.node === to) {
        const st = stalls.find((x) => x.node === to && x.openedBy.length === 0);
        if (!st) continue;
        if (st.setup) run.work++;
        if (!st.setup || run.work >= RAAT_SETUP_MINUTES) openers.set(st, (openers.get(st) ?? new Set()).add(purse(run.seat)));
      } else {
        run.node = raatNextHop(dist, v.lanes, run.node, to);
        run.work = 0;
      }
    }
    for (const [st, by] of openers) {
      st.openedBy = [...by];
      const each = Math.floor(raatPay(st.rate, t, st.setup) / by.size);
      for (const s of by) gain.set(s, gain.get(s)! + each);
    }
    for (const run of runners) if (stalls.some((x) => x.node === run.node && x.openedBy.length > 0)) run.work = 0;
  }
  const rival = Math.max(0, ...[...gain.keys()].filter((p) => p !== purse(seat)).map((p) => gain.get(p)!));
  return gain.get(purse(seat))! - 0.3 * rival;
}

/** Expert: Hard's few best first stalls for each runner, each pair played out to the market's end against Hard rivals */
function planner(v: RaatBazaarView, r: Read, seat: number): (number | null)[] {
  const base = paired(r, () => 0.5);
  if (r.open.length === 0) return base;
  const tops = r.mine.map((run) => values(r, run, () => 0.5).filter((p) => p.value > 0).sort((a, b) => b.value - a.value).slice(0, 4).map((p) => p.first.node as number | null));
  const pairs: (number | null)[][] = [base];
  if (r.mine.length === RAAT_RUNNERS) {
    for (const a of tops[0]) for (const b of tops[1]) if (a !== b) pairs.push([a, b]);
  } else for (const a of tops[0] ?? []) pairs.push([a]);
  let best = base;
  let bv = -Infinity;
  for (const p of pairs) {
    const fixed = new Array<number | null>(RAAT_RUNNERS).fill(null);
    r.mine.forEach((run, i) => (fixed[run.k] = p[i]));
    const val = rollout(r.dist, v, seat, fixed);
    if (val > bv + 1e-9) {
      bv = val;
      best = p;
    }
  }
  return best;
}

/** a bot's standing orders for its runners (by k), from its own view: normal greedy, hard paired, expert played-out plans */
export function decide(v: RaatBazaarView, meId: string, level: BotLevel, rand: () => number = Math.random): (number | null)[] {
  const seat = v.seats.indexOf(meId);
  // 2v2: the partner's runners are on my side, not rivals
  const r = readOf(raatDistances(v.nodes.length, v.lanes), v.minute, v.stalls, v.runners, seat, v.teams ? contestMate(seat) : -1);
  const picks = level === 'normal' ? greedy(r) : level === 'hard' ? paired(r, rand) : planner(v, r, seat);
  const out = new Array<number | null>(RAAT_RUNNERS).fill(null);
  // nothing worth walking to: wait where it stands (no order on an opened stall)
  const shut = (node: number) => v.stalls.some((s) => s.node === node && s.openedBy.length > 0);
  r.mine.forEach((run, i) => {
    const to = picks[i] ?? run.node;
    out[run.k] = to === run.node && shut(to) ? null : to;
  });
  return out;
}
