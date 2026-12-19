import type { RandomInt } from '../../rand.js';
import { HAWA_BALLOONS, HAWA_COLS, HAWA_LAYERS, HAWA_MAX_VALUE, HAWA_ROWS, HAWA_VILLAGES, type HawaBalloon } from '../../types.js';

/** one seat's sector: wind[layer][row * w + col] and its villages, before it is copied round the strip */
export interface HawaSector {
  w: number;
  wind: [number, number][][];
  villages: { row: number; col: number; value: number }[];
  /** eddy centres (low layer), for tests */
  eddies: { row: number; col: number }[];
}

/** the whole strip: wind[layer][row * cols + col], villages and every seat's balloons at home */
export interface HawaMap {
  cols: number;
  sector: number;
  wind: [number, number][][];
  villages: { cell: number; value: number }[];
  balloons: HawaBalloon[];
}

const sign = (x: number): number => (x > 0 ? 1 : x < 0 ? -1 : 0);
/** the shortest signed column step from a to b on a ring of w */
const ringDelta = (a: number, b: number, w: number): number => {
  let d = (((b - a) % w) + w) % w;
  if (d > w / 2) d -= w;
  return d;
};

// a clockwise 3x3 ring round an eddy centre: top row east, right side south, bottom row west, left side north
const RING: Record<string, [number, number]> = {
  '-1,-1': [1, 0], '-1,0': [1, 0], '-1,1': [0, 1],
  '0,1': [0, 1], '1,1': [-1, 0], '1,0': [-1, 0],
  '1,-1': [0, -1], '0,-1': [0, -1], '0,0': [1, 0],
};

/** builds one sector: a fast eastbound jet up high, cross-winds in the middle, slow eddies low that circle the village clusters */
export function makeSector(w: number, rand: RandomInt): HawaSector {
  const R = HAWA_ROWS;
  const high: [number, number][] = [];
  const mid: [number, number][] = [];
  const low: [number, number][] = [];
  // the jet: +2 through the middle rows, +1 near the edges; it never leaves the strip
  const jet = Array.from({ length: R }, (_, r) => (r >= 2 && r <= 5 ? 2 : 1) - (rand(5) === 0 ? 1 : 0) || 1);
  // cross-winds: each row drifts east or west; the west half of the sector blows south, the east half north
  const rowDx = Array.from({ length: R }, () => (rand(2) === 0 ? 1 : -1));
  const split = Math.floor(w / 2);
  // eddies: two per sector, centres on rows 2..5, rings kept apart
  const shift = rand(w);
  const c1 = (Math.floor(w / 4) + shift) % w;
  const c2 = (c1 + split) % w;
  const eddies = [
    { row: 2 + rand(4), col: c1 },
    { row: 2 + rand(4), col: c2 },
  ];
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < w; c++) {
      high.push([jet[r], 0]);
      mid.push([rowDx[r], c < split ? 1 : -1]);
      // low: on a ring, go round it; elsewhere drift slowly toward the nearest eddy (never off the strip)
      let wind: [number, number] | null = null;
      let near = eddies[0];
      let nd = Infinity;
      for (const e of eddies) {
        const dc = ringDelta(e.col, c, w);
        const dr = r - e.row;
        if (Math.abs(dc) <= 1 && Math.abs(dr) <= 1) wind = RING[`${dr},${dc}`];
        const d = Math.abs(dc) + Math.abs(dr);
        if (d < nd) {
          nd = d;
          near = e;
        }
      }
      if (!wind) {
        const dc = ringDelta(c, near.col, w);
        const dr = near.row - r;
        wind = Math.abs(dr) > 1 && Math.abs(dc) <= 1 ? [0, sign(dr)] : [sign(dc), Math.abs(dr) > 1 ? sign(dr) : 0];
      }
      low.push(wind);
    }
  }
  // villages: one in each eddy's middle, the others near them (all off the north and south rows)
  const villages: HawaSector['villages'] = [];
  const used = new Set<string>();
  const add = (row: number, col: number) => {
    const key = `${row},${col}`;
    if (used.has(key) || row < 1 || row > R - 2) return false;
    used.add(key);
    villages.push({ row, col, value: 1 + rand(HAWA_MAX_VALUE) });
    return true;
  };
  for (const e of eddies) add(e.row, e.col);
  for (let tries = 0; villages.length < HAWA_VILLAGES && tries < 500; tries++) {
    const e = eddies[rand(eddies.length)];
    const dr = rand(5) - 2;
    const dc = rand(5) - 2;
    if (Math.abs(dr) + Math.abs(dc) < 2) continue;
    add(e.row + dr, (((e.col + dc) % w) + w) % w);
  }
  for (let tries = 0; villages.length < HAWA_VILLAGES && tries < 500; tries++) add(1 + rand(R - 2), rand(w));
  return { w, wind: [low, mid, high], villages, eddies };
}

/** the strip for n seats: the one sector copied once per seat, and each seat's balloons at the same spots of its own sector */
export function makeMap(n: number, rand: RandomInt): HawaMap {
  const cols = HAWA_COLS[n] ?? 24;
  const w = cols / n;
  const s = makeSector(w, rand);
  const wind: [number, number][][] = Array.from({ length: HAWA_LAYERS }, () => new Array<[number, number]>(HAWA_ROWS * cols));
  for (let l = 0; l < HAWA_LAYERS; l++) {
    for (let r = 0; r < HAWA_ROWS; r++) for (let c = 0; c < cols; c++) wind[l][r * cols + c] = [...s.wind[l][r * w + (c % w)]] as [number, number];
  }
  const villages: HawaMap['villages'] = [];
  for (let seat = 0; seat < n; seat++) for (const v of s.villages) villages.push({ cell: v.row * cols + seat * w + v.col, value: v.value });
  const k = HAWA_BALLOONS[n] ?? 2;
  // homes: spread over the sector's columns and rows (2 balloons: rows 2 and 5; 3: rows 1, 4, 6)
  const rows = k === 3 ? [1, 4, 6] : [2, 5];
  const balloons: HawaBalloon[] = [];
  for (let seat = 0; seat < n; seat++) {
    for (let b = 0; b < k; b++) {
      const col = seat * w + Math.floor((b * w) / k);
      balloons.push({ seat, k: b, row: rows[b], col, layer: 1, out: false, homeRow: rows[b], homeCol: col });
    }
  }
  return { cols, sector: w, wind, villages, balloons };
}
