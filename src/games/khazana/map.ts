// Khazana Khoj's map: seeded terrain clusters (a river, a lake, patches), the rail line with halts, forts and jeep starts.
import type { RandomInt } from '../../rand.js';
import { KHAZANA_COLS, KHAZANA_ROWS, khazanaDist, type KhazanaTerrain } from '../../types.js';

export const CELLS = KHAZANA_COLS * KHAZANA_ROWS;

export interface KhazanaMap {
  terrain: KhazanaTerrain[];
  forts: number[];
  halts: number[];
  /** the rail line's cells in order, left edge to right edge */
  rail: number[];
}

export const rowOf = (cell: number): number => Math.floor(cell / KHAZANA_COLS);
export const colOf = (cell: number): number => cell % KHAZANA_COLS;
const at = (row: number, col: number): number => row * KHAZANA_COLS + col;
/** a cell's left-to-right position (odd rows sit half a hex right) */
const xOf = (cell: number): number => colOf(cell) + (rowOf(cell) & 1 ? 0.5 : 0);

/** every pair's hex distance, worked out once */
const DIST = new Uint8Array(CELLS * CELLS);
for (let a = 0; a < CELLS; a++) for (let b = 0; b < CELLS; b++) DIST[a * CELLS + b] = khazanaDist(a, b);

export const dist = (a: number, b: number): number => DIST[a * CELLS + b];

/** AROUND[d][cell]: cells within d steps (itself included), d up to 4 */
const AROUND: number[][][] = [0, 1, 2, 3, 4].map((d) =>
  Array.from({ length: CELLS }, (_, c) => Array.from({ length: CELLS }, (_, x) => x).filter((x) => dist(c, x) <= d)),
);

export function around(cell: number, d: number): number[] {
  return AROUND[Math.min(4, Math.max(0, d))][cell];
}

export const onEdge = (cell: number): boolean =>
  rowOf(cell) === 0 || rowOf(cell) === KHAZANA_ROWS - 1 || colOf(cell) === 0 || colOf(cell) === KHAZANA_COLS - 1;

export const inMap = (cell: unknown): cell is number => Number.isInteger(cell) && (cell as number) >= 0 && (cell as number) < CELLS;

const pick = <T>(xs: readonly T[], rand: RandomInt): T => xs[rand(xs.length)];

export function shuffle<T>(xs: T[], rand: RandomInt): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
  return xs;
}

/** a winding river from the top edge to the bottom edge */
function river(rand: RandomInt): number[] {
  let row = 0;
  let col = 2 + rand(6);
  const cells = [at(row, col)];
  let bent = false;
  while (row < KHAZANA_ROWS - 1) {
    // now and then a bend along the same row
    if (!bent && rand(4) === 0) {
      const nc = col + (rand(2) ? 1 : -1);
      if (nc >= 1 && nc <= KHAZANA_COLS - 2) {
        col = nc;
        cells.push(at(row, col));
        bent = true;
        continue;
      }
    }
    bent = false;
    const cur = at(row, col);
    const downs = around(cur, 1).filter((c) => rowOf(c) === row + 1 && colOf(c) >= 1 && colOf(c) <= KHAZANA_COLS - 2);
    const next = pick(downs, rand);
    row++;
    col = colOf(next);
    cells.push(next);
  }
  return cells;
}

/** grows a patch of one terrain over grass from a seed; compact, since cells touching the patch twice are picked twice as often */
function grow(terrain: KhazanaTerrain[], seed: number, size: number, t: KhazanaTerrain, rand: RandomInt): number[] {
  const got = [seed];
  terrain[seed] = t;
  while (got.length < size) {
    const edge = got.flatMap((g) => around(g, 1).filter((c) => terrain[c] === 'grass'));
    if (edge.length === 0) break;
    const c = pick(edge, rand);
    terrain[c] = t;
    got.push(c);
  }
  return got;
}

/** a grass seed away from other patches (any grass cell when none is free) */
function seedOf(terrain: KhazanaTerrain[], rand: RandomInt, ok: (c: number) => boolean = () => true): number | null {
  const grass = terrain.map((t, c) => (t === 'grass' && ok(c) ? c : -1)).filter((c) => c >= 0);
  const free = grass.filter((c) => around(c, 1).every((x) => terrain[x] === 'grass'));
  if (free.length > 0) return pick(free, rand);
  return grass.length > 0 ? pick(grass, rand) : null;
}

function terrainOf(rand: RandomInt): { terrain: KhazanaTerrain[]; lake: Set<number> } | null {
  const terrain = new Array<KhazanaTerrain>(CELLS).fill('grass');
  const flow = river(rand);
  for (const c of flow) terrain[c] = 'water';
  // one small lake away from the river
  const lakeSeed = seedOf(terrain, rand, (c) => !onEdge(c) && flow.every((r) => dist(r, c) >= 3));
  if (lakeSeed === null) return null;
  const lake = new Set(grow(terrain, lakeSeed, 3 + rand(2), 'water', rand));
  const patches: [KhazanaTerrain, number, number, number][] = [
    // terrain, patches, smallest, spread
    ['forest', 3, 4, 3],
    ['desert', 2, 5, 3],
    ['hills', 2, 4, 3],
  ];
  for (const [t, count, min, spread] of patches) {
    for (let i = 0; i < count; i++) {
      const s = seedOf(terrain, rand);
      if (s === null) return null;
      grow(terrain, s, min + rand(spread), t, rand);
    }
  }
  const n = (t: KhazanaTerrain) => terrain.filter((x) => x === t).length;
  if (n('water') < 10 || n('forest') < 9 || n('desert') < 8 || n('hills') < 7 || n('grass') < 16) return null;
  return { terrain, lake };
}

/** the rail line: left edge to right edge, always moving right, crossing the river but never the lake */
function railOf(terrain: KhazanaTerrain[], lake: Set<number>, rand: RandomInt): number[] | null {
  let cur = at(2 + rand(4), 0);
  if (lake.has(cur)) return null;
  const path = [cur];
  // the last step's slant (-1 up, 0 straight, 1 down); never straight back the other way (no saw teeth)
  let slant = 0;
  while (colOf(cur) < KHAZANA_COLS - 1) {
    const x = xOf(cur);
    const next = around(cur, 1).filter(
      (c) => xOf(c) > x && rowOf(c) >= 1 && rowOf(c) <= KHAZANA_ROWS - 2 && !lake.has(c) && rowOf(c) - rowOf(cur) !== -slant,
    );
    if (next.length === 0) return null;
    // straight on twice as often as a slant; water (a bridge) less often
    const weights = next.map((c) => (rowOf(c) === rowOf(cur) ? 2 : 1) * (terrain[c] === 'water' ? 0.4 : 1));
    let r = (rand(1000) / 1000) * weights.reduce((a, b) => a + b, 0);
    let k = 0;
    while (k < next.length - 1 && r >= weights[k]) r -= weights[k++];
    slant = rowOf(next[k]) - rowOf(cur);
    cur = next[k];
    path.push(cur);
  }
  return path;
}

/** 2 or 3 halts spread along the rail, off the water and the ends */
function haltsOf(terrain: KhazanaTerrain[], rail: number[], rand: RandomInt): number[] | null {
  const k = 2 + rand(2);
  const halts: number[] = [];
  for (let i = 0; i < k; i++) {
    const aim = Math.round(((i + 1) * (rail.length - 1)) / (k + 1)) + rand(3) - 1;
    const idx = [aim, aim + 1, aim - 1, aim + 2, aim - 2].find(
      (j) => j >= 1 && j <= rail.length - 2 && terrain[rail[j]] !== 'water' && halts.every((h) => dist(h, rail[j]) >= 3),
    );
    if (idx === undefined) return null;
    halts.push(rail[idx]);
  }
  return halts;
}

/** 3 or 4 forts off the rail and the water, spread apart */
function fortsOf(terrain: KhazanaTerrain[], rail: number[], halts: number[], rand: RandomInt): number[] | null {
  const m = 3 + rand(2);
  const spots = shuffle(
    Array.from({ length: CELLS }, (_, c) => c).filter((c) => terrain[c] !== 'water' && !rail.includes(c) && halts.every((h) => dist(h, c) >= 2)),
    rand,
  );
  const forts: number[] = [];
  for (const c of spots) {
    if (forts.length === m) break;
    if (forts.every((f) => dist(f, c) >= 3)) forts.push(c);
  }
  return forts.length === m ? forts : null;
}

/** a fresh map from the seed; retries until every part fits */
export function makeMap(rand: RandomInt): KhazanaMap {
  for (let tries = 0; tries < 500; tries++) {
    const land = terrainOf(rand);
    if (!land) continue;
    const rail = railOf(land.terrain, land.lake, rand);
    if (!rail) continue;
    const halts = haltsOf(land.terrain, rail, rand);
    if (!halts) continue;
    const forts = fortsOf(land.terrain, rail, halts, rand);
    if (!forts) continue;
    return { terrain: land.terrain, forts, halts, rail };
  }
  throw new Error('khazana: no map fits');
}

/** each jeep on its own edge cell (off the water), spread as far apart as they go */
export function jeepStarts(n: number, terrain: KhazanaTerrain[], rand: RandomInt): number[] {
  const edge = Array.from({ length: CELLS }, (_, c) => c).filter((c) => onEdge(c) && terrain[c] !== 'water');
  const starts = [pick(edge, rand)];
  while (starts.length < n) {
    const left = edge.filter((c) => !starts.includes(c));
    const gap = (c: number) => Math.min(...starts.map((s) => dist(s, c)));
    const best = Math.max(...left.map(gap));
    starts.push(pick(left.filter((c) => gap(c) >= best - 1), rand));
  }
  return starts;
}
