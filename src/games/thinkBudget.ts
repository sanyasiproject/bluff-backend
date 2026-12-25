// Pure (the offline runner's brains import it): no Node APIs here.

/** the most one bot think may take right now (ms); only the server's think queue lowers it, and only while bots pile up */
let cap = Infinity;

/** set by the think queue around each think; Infinity: no limit */
export function setThinkCap(ms: number): void {
  cap = ms > 0 ? ms : Infinity;
}

/** a brain's time for this think: its own budget, less while the server is busy */
export const thinkMs = (own: number): number => Math.min(own, cap);
