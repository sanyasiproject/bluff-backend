import type { RandomInt } from '../../rand.js';
import { RAAT_JUNCTIONS, RAAT_MAX_RATE, RAAT_MIN_RATE, RAAT_STALLS, raatDistances, type RaatNode, type RaatStall } from '../../types.js';

/** one market's layout */
export interface RaatMap {
  nodes: RaatNode[];
  lanes: [number, number][];
  stalls: RaatStall[];
  gates: number[];
}

/** a stall this rate or more is a big one: big stalls never sit next to each other or next to a gate */
export const RAAT_BIG = 7;

/** how the market splits into one identical sector per seat and a shared centre: k market junctions a sector (s with stalls), c centre junctions (cs with stalls) */
export function raatPlan(players: number): { k: number; s: number; c: number; cs: number } {
  const J = RAAT_JUNCTIONS[players] ?? 14;
  const S = RAAT_STALLS[players] ?? 10;
  for (let k = Math.floor((J - 1) / players); k >= 1; k--) {
    const c = J - players * k;
    for (let s = k; s >= 0; s--) {
      const cs = S - players * s;
      if (cs >= 0 && cs <= c) return { k, s, c, cs };
    }
  }
  return { k: 1, s: 1, c: J - players, cs: Math.max(0, S - players) };
}

const dist2 = (a: RaatNode, b: RaatNode) => Math.hypot(a.x - b.x, a.y - b.y);

/** do segments ab and cd cross (shared ends don't count) */
function crosses(a: RaatNode, b: RaatNode, c: RaatNode, d: RaatNode): boolean {
  const o = (p: RaatNode, q: RaatNode, r: RaatNode) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = o(a, b, c);
  const d2 = o(a, b, d);
  const d3 = o(c, d, a);
  const d4 = o(c, d, b);
  return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
}

/** distance from p to segment ab */
function segDist(p: RaatNode, a: RaatNode, b: RaatNode): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

const MIN_SEP = 0.115;
const GATE_R = 0.45;
const MAX_LANE = 0.34;
const roundTo = (v: number) => Math.round(v * 1000) / 1000;

/**
 * A new market: one sector per seat, each a rotated copy of the first (same junctions, lanes, stalls and rates as seen from its
 * gate), around a shared centre reached only through the middle junction, so every gate has the same walks to every stall
 */
export function raatMap(players: number, advanced: boolean, rand: RandomInt): RaatMap {
  for (let tries = 0; ; tries++) {
    const m = tryMap(players, advanced, rand);
    if (m || tries > 400) return m ?? tryMap(players, advanced, rand, true)!;
  }
}

function tryMap(P: number, advanced: boolean, rand: RandomInt, loose = false): RaatMap | null {
  const { k, s, c, cs } = raatPlan(P);
  const u = () => rand(10_000) / 10_000;
  const per = k + 1;
  const ringR = c > 1 ? (c > 4 ? 0.15 : 0.12) : 0;
  const at = (r: number, a: number, sector: number): RaatNode => {
    const th = Math.PI / 2 + (2 * Math.PI * (sector + a)) / P;
    return { x: roundTo(0.5 + r * Math.cos(th)), y: roundTo(0.5 + r * Math.sin(th)) };
  };
  // sector slots (polar, a in sector widths from the gate), picked so every rotated copy stays apart
  const centre: RaatNode = { x: 0.5, y: 0.5 };
  const slots: { r: number; a: number }[] = [{ r: GATE_R, a: 0 }];
  const placed = (): RaatNode[] => [centre, ...slots.flatMap((sl) => Array.from({ length: P }, (_, i) => at(sl.r, sl.a, i)))];
  const rMin = ringR ? ringR + 0.1 : 0.15;
  for (let j = 0; j < k; j++) {
    let ok = false;
    for (let t = 0; t < 300 && !ok; t++) {
      const cand = { r: rMin + u() * (0.42 - rMin), a: u() - 0.5 };
      const copies = Array.from({ length: P }, (_, i) => at(cand.r, cand.a, i));
      const others = placed();
      if (copies.some((p, i) => others.some((q) => dist2(p, q) < MIN_SEP) || copies.some((q, i2) => i2 !== i && dist2(p, q) < MIN_SEP))) continue;
      slots.push(cand);
      ok = true;
    }
    if (!ok) return null;
  }
  // node indexes: sector by sector (gate first), then the middle junction, then the spots hanging off it
  const nodes: RaatNode[] = [];
  for (let i = 0; i < P; i++) for (const sl of slots) nodes.push(at(sl.r, sl.a, i));
  const C0 = nodes.length;
  nodes.push(centre);
  const sectorOf = (v: number) => (v < C0 ? Math.floor(v / per) : -1);
  const slotOf = (v: number) => (v < C0 ? v % per : -1);
  const rot = (v: number) => (v < C0 ? ((sectorOf(v) + 1) % P) * per + slotOf(v) : v);
  const isGate = (v: number) => v < C0 && slotOf(v) === 0;
  const lanes: [number, number][] = [];
  const clear = (a: number, b: number, extra: [number, number][] = []) =>
    !nodes.some((p, v) => v !== a && v !== b && segDist(p, nodes[a], nodes[b]) < 0.045) &&
    ![...lanes, ...extra].some(([c1, d1]) => c1 !== a && c1 !== b && d1 !== a && d1 !== b && crosses(nodes[a], nodes[b], nodes[c1], nodes[d1]));
  // lane orbits (a lane and its rotated copies), shortest first; gates join only their own sector
  const orbits: { len: number; edges: [number, number][] }[] = [];
  const seen = new Set<string>();
  for (let a = 0; a <= C0; a++) {
    for (let b = a + 1; b <= C0; b++) {
      if (seen.has(`${a},${b}`)) continue;
      const len = dist2(nodes[a], nodes[b]);
      const edges: [number, number][] = [];
      let x = a;
      let y = b;
      for (let i = 0; i < P; i++) {
        const key = x < y ? `${x},${y}` : `${y},${x}`;
        if (!seen.has(key)) {
          seen.add(key);
          edges.push(x < y ? [x, y] : [y, x]);
        }
        x = rot(x);
        y = rot(y);
      }
      if (len > MAX_LANE + (loose ? 0.1 : 0)) continue;
      if ((isGate(a) || isGate(b)) && (b === C0 || isGate(a) === isGate(b) || sectorOf(a) !== sectorOf(b))) continue;
      orbits.push({ len: len + u() * 0.04, edges });
    }
  }
  orbits.sort((p, q) => p.len - q.len);
  const parent = Array.from({ length: C0 + 1 }, (_, i) => i);
  const find = (v: number): number => (parent[v] === v ? v : (parent[v] = find(parent[v])));
  const deg = new Array<number>(C0 + c).fill(0);
  const cap = (v: number) => (isGate(v) ? 1 : v === C0 ? P + 1 : 4);
  for (const orb of orbits) {
    const fits = orb.edges.every(([a, b], i) => deg[a] < cap(a) && deg[b] < cap(b) && clear(a, b, orb.edges.slice(0, i)));
    if (!fits) continue;
    const joins = orb.edges.some(([a, b]) => find(a) !== find(b));
    if (!joins && (orb.len > 0.3 || u() > 0.7)) continue;
    for (const [a, b] of orb.edges) {
      lanes.push([a, b]);
      deg[a]++;
      deg[b]++;
      parent[find(a)] = find(b);
    }
  }
  if (nodes.some((_, v) => find(v) !== find(0))) return null;
  // the centre's other spots hang off the middle junction in the widest gaps between its lanes (same walk from every gate)
  for (let j = 1; j < c; j++) {
    const angles = lanes.filter(([a, b]) => a === C0 || b === C0).map(([a, b]) => {
      const o = nodes[a === C0 ? b : a];
      return Math.atan2(o.y - 0.5, o.x - 0.5);
    });
    let best: RaatNode | null = null;
    let gap = -1;
    for (let t = 0; t < 72; t++) {
      const th = (2 * Math.PI * (t + u())) / 72;
      const g = Math.min(...angles.map((x) => Math.abs(Math.atan2(Math.sin(th - x), Math.cos(th - x)))), Math.PI);
      const cand = { x: roundTo(0.5 + ringR * Math.cos(th)), y: roundTo(0.5 + ringR * Math.sin(th)) };
      if (g <= gap || nodes.some((q) => q !== centre && dist2(q, cand) < 0.09)) continue;
      nodes.push(cand);
      const ok = clear(C0, nodes.length - 1);
      nodes.pop();
      if (ok) {
        best = cand;
        gap = g;
      }
    }
    if (!best) return null;
    nodes.push(best);
    lanes.push([C0, nodes.length - 1]);
  }
  const n = nodes.length;
  const dist = raatDistances(n, lanes);
  const gates = Array.from({ length: P }, (_, i) => i * per);
  // no corner of the market more than 9 lanes from a gate
  if (!loose && nodes.some((_, v) => dist[gates[0]][v] > 9)) return null;
  // stalls: the same slots and rates in every sector, plus a few in the centre
  const free = Array.from({ length: k }, (_, j) => j + 1);
  const picked: number[] = [];
  for (let j = 0; j < s; j++) picked.push(free.splice(rand(free.length), 1)[0]);
  const near = (slot: number) => dist[gates[0]][slot];
  const rates = new Map<number, number>();
  const bigOk = picked.filter((sl) => near(sl) >= 2);
  const bigSlot = bigOk.length ? bigOk[rand(bigOk.length)] : -1;
  for (const sl of picked) rates.set(sl, sl === bigSlot ? RAAT_BIG + rand(RAAT_MAX_RATE - RAAT_BIG + 1) : RAAT_MIN_RATE + rand(RAAT_BIG - RAAT_MIN_RATE));
  const cfree = Array.from({ length: c }, (_, j) => C0 + j);
  const cPicked: number[] = [];
  for (let j = 0; j < cs; j++) cPicked.push(cfree.splice(rand(cfree.length), 1)[0]);
  const cRates = new Map<number, number>();
  for (const v of cPicked) cRates.set(v, 3 + rand(5));
  const setupSlots = new Set<number>();
  const setupCentre = new Set<number>();
  if (advanced) {
    const sp = [...picked];
    for (let j = 0; j < Math.round(s / 3); j++) setupSlots.add(sp.splice(rand(sp.length), 1)[0]);
    const cp = [...cPicked];
    for (let j = 0; j < Math.round(cs / 3); j++) setupCentre.add(cp.splice(rand(cp.length), 1)[0]);
  }
  const stalls: RaatStall[] = [];
  for (let i = 0; i < P; i++) for (const sl of picked) stalls.push({ node: i * per + sl, rate: rates.get(sl)!, setup: setupSlots.has(sl), openedBy: [], minute: null, paid: 0 });
  for (const v of cPicked) stalls.push({ node: v, rate: cRates.get(v)!, setup: setupCentre.has(v), openedBy: [], minute: null, paid: 0 });
  // big stalls kept apart: none next to another big one (a centre stall steps down instead)
  const bigs = () => stalls.filter((st) => st.rate >= RAAT_BIG);
  for (const st of stalls.filter((x) => x.node >= C0 && x.rate >= RAAT_BIG)) if (bigs().some((o) => o !== st && dist[o.node][st.node] <= 1)) st.rate = RAAT_BIG - 1;
  if (!loose && bigs().some((a) => bigs().some((b) => a !== b && dist[a.node][b.node] <= 1))) return null;
  stalls.sort((a, b) => a.node - b.node);
  return { nodes, lanes, stalls, gates };
}
