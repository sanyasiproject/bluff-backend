import { HAWA_REACH, hawaStep, type BotLevel, type HawaBalloon, type HawaMoveInput, type HawaView } from '../../types.js';

type D = -1 | 0 | 1;
const DS: readonly D[] = [-1, 0, 1];
/** where a balloon is after each planned round (null: blown off that round) */
type Path = ({ row: number; col: number } | null)[];

/** a balloon's next spot: an out balloon relaunches at home (its choice ignored), else hawaStep */
function stepOf(v: HawaView, b: { row: number; col: number; layer: number; out: boolean; homeRow: number; homeCol: number }, d: number, round: number) {
  if (b.out) return { row: b.homeRow, col: b.homeCol, layer: 1, out: false, homeRow: b.homeRow, homeCol: b.homeCol };
  const s = hawaStep(b, d, v.wind, round, v.cols);
  return { row: s.lost ? Math.max(0, Math.min(v.rows - 1, s.row)) : s.row, col: s.col, layer: s.layer, out: s.lost, homeRow: b.homeRow, homeCol: b.homeCol };
}

/** the path of a balloon under a list of choices */
function pathOf(v: HawaView, b: HawaBalloon, ds: readonly number[]): Path {
  const out: Path = [];
  let cur: { row: number; col: number; layer: number; out: boolean; homeRow: number; homeCol: number } = { ...b };
  ds.forEach((d, t) => {
    cur = stepOf(v, cur, d, v.round + t);
    out.push(cur.out ? null : { row: cur.row, col: cur.col });
  });
  return out;
}

const d2Of = (v: HawaView, p: { row: number; col: number }, cell: number): number => {
  const vr = Math.floor(cell / v.cols);
  const vc = cell % v.cols;
  const dx = Math.min(Math.abs(p.col - vc), v.cols - Math.abs(p.col - vc));
  const dy = Math.abs(p.row - vr);
  return dx > HAWA_REACH || dy > HAWA_REACH ? Infinity : dx * dx + dy * dy;
};

/**
 * what one balloon's path earns: each round, every village it is strictly nearest to (rivals' spots from `rivals`, my other
 * balloons' already planned spots in `mine` take nothing extra); deny: a share of what a rival loses to my jam or take
 */
function valueOf(v: HawaView, path: Path, rivals: Path[], mine: Path[], deny: number, discount: number): number {
  let total = 0;
  let w = 1;
  path.forEach((p, t) => {
    if (p) {
      for (const vil of v.villages) {
        const d = d2Of(v, p, vil.cell);
        if (d === Infinity) continue;
        let best = Infinity;
        for (const r of rivals) if (r[t]) best = Math.min(best, d2Of(v, r[t]!, vil.cell));
        let own = Infinity;
        for (const m of mine) if (m[t]) own = Math.min(own, d2Of(v, m[t]!, vil.cell));
        // another of my balloons already holds it at least as well
        if (own <= d && own < best) continue;
        if (d < best) total += w * vil.value * (1 + (best < Infinity ? deny : 0));
        else if (d === best) total += w * vil.value * deny;
      }
    } else total -= w * 0.5;
    w *= discount;
  });
  return total;
}

/** every choice list of length h (3^h) */
function seqs(h: number): number[][] {
  let out: number[][] = [[]];
  for (let i = 0; i < h; i++) out = out.flatMap((s) => DS.map((d) => [...s, d]));
  return out;
}

/** a rival balloon's greedy one-round choice, as a careful rival would fly it (then it holds) */
function greedyRival(v: HawaView, b: HawaBalloon, others: Path[], h: number): Path {
  let best: Path = pathOf(v, b, new Array(h).fill(0));
  let bv = -Infinity;
  for (const d of DS) {
    const p = pathOf(v, b, [d, ...new Array(h - 1).fill(0)]);
    const val = valueOf(v, p.slice(0, 1), others, [], 0, 1);
    if (val > bv) {
      bv = val;
      best = p;
    }
  }
  return best;
}

const SETTINGS: Record<BotLevel, { depth: number; noise: number; deny: number; discount: number }> = {
  normal: { depth: 1, noise: 0.3, deny: 0, discount: 1 },
  hard: { depth: 2, noise: 0, deny: 0, discount: 0.8 },
  expert: { depth: 3, noise: 0, deny: 0.35, discount: 0.85 },
};

/** a bot's (or a stand-in's) choices for every balloon of its seat, from its own view; normal: one round, a little noise; hard: two rounds; expert: three rounds against rivals flying greedily and holding */
export function decide(v: HawaView, meId: string, level: BotLevel, rand: () => number): HawaMoveInput {
  const seat = v.seats.indexOf(meId);
  const mine = v.balloons.filter((b) => b.seat === seat).sort((a, b) => a.k - b.k);
  const d = new Array<-1 | 0 | 1>(mine.length).fill(0);
  if (mine.length === 0 || v.over) return { type: 'lock', d };
  const set = SETTINGS[level] ?? SETTINGS.hard;
  const h = Math.max(1, Math.min(set.depth, v.rounds - v.round + 1));
  // 2v2: the partner's balloons are friends, never rivals to beat or jam; a village they hold (as if holding) is already the team's
  const mateId = v.teams?.find((t) => t.includes(meId))?.find((id) => id !== meId);
  const mate = mateId === undefined ? -1 : v.seats.indexOf(mateId);
  const friends = v.balloons.filter((b) => b.seat === mate).map((b) => pathOf(v, b, new Array(h).fill(0)));
  const rivalsB = v.balloons.filter((b) => b.seat !== seat && b.seat !== mate);
  // rival scenarios: everyone holds; expert also weighs rivals flying greedily
  const hold = rivalsB.map((b) => pathOf(v, b, new Array(h).fill(0)));
  const scenarios: Path[][] = [hold];
  if (level === 'expert') scenarios.push(rivalsB.map((b) => greedyRival(v, b, [...hold, ...friends, ...mine.map((m) => pathOf(v, m, new Array(h).fill(0)))], h)));
  const all = seqs(h);
  const scoreOf = (p: Path, planned: Path[]) => scenarios.reduce((s, sc) => s + valueOf(v, p, sc, planned, set.deny, set.discount), 0) / scenarios.length;
  // each balloon's best path alone, then plan the strongest first so the others don't double up on its villages
  const solo = mine.map((b) => {
    let best = -Infinity;
    for (const s of all) best = Math.max(best, scoreOf(pathOf(v, b, s), friends));
    return best;
  });
  const orderK = mine.map((_, i) => i).sort((a, b) => solo[b] - solo[a]);
  const planned: Path[] = [...friends];
  for (const i of orderK) {
    const b = mine[i];
    if (b.out) {
      planned.push(pathOf(v, b, new Array(h).fill(0)));
      continue;
    }
    let best = 0;
    let bv = -Infinity;
    let bp: Path = [];
    for (const s of all) {
      const p = pathOf(v, b, s);
      // ties: prefer holding, then the gentler choice
      const val = scoreOf(p, planned) + set.noise * rand() * 3 - (s[0] === 0 ? 0 : 0.001);
      if (val > bv) {
        bv = val;
        best = s[0];
        bp = p;
      }
    }
    d[i] = best as D;
    planned.push(bp);
  }
  // normal: now and then a careless pick
  if (level === 'normal') for (let i = 0; i < d.length; i++) if (!mine[i].out && rand() < 0.15) d[i] = DS[Math.floor(rand() * 3)];
  return { type: 'lock', d };
}
