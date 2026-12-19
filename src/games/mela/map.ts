import type { RandomInt } from '../../rand.js';
import { MELA_COINS, MELA_SHAPE, melaNeighbours, type MelaPlot } from '../../types.js';

/** is every plot reachable from the first along the paths */
function connected(plots: number, edges: readonly (readonly [number, number])[]): boolean {
  if (plots === 0) return false;
  const nb = melaNeighbours(plots, edges);
  const seen = new Set<number>([0]);
  const q = [0];
  for (let k = 0; k < q.length; k++) for (const j of nb[q[k]]) if (!seen.has(j)) (seen.add(j), q.push(j));
  return seen.size === plots;
}

/** the fairground: grid slots minus a few, jittered spots, paths right and down plus one diagonal per grid square; coins from MELA_COINS */
export function melaMap(players: number, rand: RandomInt): { plots: MelaPlot[]; edges: [number, number][] } {
  const [cols, rows, cut] = MELA_SHAPE[players] ?? MELA_SHAPE[3];
  const jit = () => (rand(1001) / 1000 - 0.5) * 0.2;
  for (let tries = 0; ; tries++) {
    const gone = new Set<number>();
    while (gone.size < cut) gone.add(rand(cols * rows));
    const at = new Map<number, number>();
    const plots: MelaPlot[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (gone.has(r * cols + c)) continue;
        at.set(r * cols + c, plots.length);
        const x = Math.round(((c + 0.5 + jit()) / cols) * 1000) / 1000;
        const y = Math.round(((r + 0.5 + jit()) / rows) * 1000) / 1000;
        plots.push({ x, y, coin: MELA_COINS[rand(MELA_COINS.length)], owner: -1 });
      }
    }
    const slot = (r: number, c: number) => (r < rows && c < cols ? at.get(r * cols + c) : undefined);
    const edges: [number, number][] = [];
    const link = (a: number | undefined, b: number | undefined) => {
      if (a !== undefined && b !== undefined) edges.push([a, b]);
    };
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        link(slot(r, c), slot(r, c + 1));
        link(slot(r, c), slot(r + 1, c));
        if (r + 1 < rows && c + 1 < cols) {
          if (rand(2) === 0) link(slot(r, c), slot(r + 1, c + 1));
          else link(slot(r, c + 1), slot(r + 1, c));
        }
      }
    }
    // a map in pieces (rare) is drawn again
    if (connected(plots.length, edges) || tries >= 30) return { plots, edges };
  }
}
