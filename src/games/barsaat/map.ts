import type { RandomInt } from '../../rand.js';
import { BARSAAT_BAANDH_SIZE, BARSAAT_BAANDH_START_MAX, BARSAAT_MAX_HEIGHT, BARSAAT_NADI_RADIUS, barsaatDrain, barsaatIsland } from '../../types.js';

/** angle steps within one coast arc and distance steps from the middle that share one bump of noise */
const ARC_STEPS = 6;
/** Nadi Chor islands drawn to pick the fairest from */
const DRAWS = 24;

/**
 * Nadi Chor's heights: high in the middle, falling to 0-1 at the shore, with noise looked up by (distance, place within the arc)
 * so every coast arc gets as near the same hills as a square grid allows. Sea is -1.
 */
export function nadiHeights(players: number, rand: RandomInt): { size: number; height: number[]; coast: number[] } {
  // of a few draws, the one whose coasts start out draining the most evenly
  let best: { size: number; height: number[]; coast: number[] } | null = null;
  let spread = Infinity;
  for (let k = 0; k < DRAWS; k++) {
    const m = nadiDraw(players, rand);
    const d = barsaatDrain(m.height, m.coast, m.size, players).drained;
    const s = Math.max(...d) - Math.min(...d);
    if (s < spread) [spread, best] = [s, m];
  }
  return best!;
}

function nadiDraw(players: number, rand: RandomInt): { size: number; height: number[]; coast: number[] } {
  const { size, land, coast } = barsaatIsland(players);
  const rad = BARSAAT_NADI_RADIUS[players] ?? 5;
  const c0 = (size - 1) / 2;
  const arcs = players === 2 ? 4 : players;
  const width = (Math.PI * 2) / arcs;
  const noise = new Map<string, number>();
  const bump = (d: number, k: number): number => {
    const key = `${d},${k}`;
    if (!noise.has(key)) noise.set(key, rand(5) - 2);
    return noise.get(key)!;
  };
  const height = land.map((isLand, i) => {
    if (!isLand) return -1;
    const r = Math.floor(i / size);
    const c = i % size;
    const d = Math.hypot(r - c0, c - c0);
    const a = (Math.atan2(r - c0, c - c0) + Math.PI * 2.5) % (Math.PI * 2);
    const k = Math.min(ARC_STEPS - 1, Math.floor(((a % width) / width) * ARC_STEPS));
    const base = 8.6 - (8.2 / rad) * d;
    // the shore stays low so every arc keeps its outlets
    const n = d > rad - 1.2 ? Math.min(0, bump(Math.round(d * 2), k)) : bump(Math.round(d * 2), k);
    return Math.max(0, Math.min(BARSAAT_MAX_HEIGHT, Math.round(base + n * 0.8)));
  });
  return { size, height, coast };
}

/** Baandh's hillside: heights 0-3, the same after a quarter turn (four-fold rotational symmetry); the edge drains */
export function baandhHeights(players: number, rand: RandomInt): { size: number; height: number[] } {
  const size = BARSAAT_BAANDH_SIZE[players] ?? 6;
  const height = new Array<number>(size * size).fill(-1);
  const rot = (r: number, c: number): [number, number] => [c, size - 1 - r];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (height[r * size + c] >= 0) continue;
      // one draw per orbit of the quarter turn; the rim leans higher so basins hold water
      const rim = Math.min(r, c, size - 1 - r, size - 1 - c) === 0 ? 1 : 0;
      const h = Math.min(BARSAAT_BAANDH_START_MAX, rand(BARSAAT_BAANDH_START_MAX + 1) + (rim && rand(2) === 0 ? 1 : 0));
      let [rr, cc] = [r, c];
      for (let k = 0; k < 4; k++) {
        height[rr * size + cc] = h;
        [rr, cc] = rot(rr, cc);
      }
    }
  }
  return { size, height };
}
