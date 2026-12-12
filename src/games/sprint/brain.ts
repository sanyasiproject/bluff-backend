// Sadak Sprint bots: they drive the same sprintStep as everyone, planning a few lane choices ahead (pure: only types.ts).
import { SPRINT_BOOST, SPRINT_LANES, sprintStep, type BotLevel, type SprintCar, type SprintItem } from '../../types.js';

/** how a driver plans: steps looked ahead, share of obstacle rows noticed too late, a nitro can's worth (cm), how it uses nitro */
export interface DriveStyle {
  look: number;
  miss: number;
  can: number;
  nitro: 'sloppy' | 'even' | 'clear';
}

/** Normal: short look, a quarter of rows seen too late, nitro at random; Hard: 10 %, nitro unless it costs a hit; Expert: long look, 3 %, nitro only on clear road */
export const BOT_STYLES: Record<BotLevel, DriveStyle> = {
  normal: { look: 14, miss: 0.25, can: 150, nitro: 'sloppy' },
  hard: { look: 22, miss: 0.1, can: 600, nitro: 'even' },
  expert: { look: 32, miss: 0.03, can: 900, nitro: 'clear' },
};

/** a row not noticed in time is only seen this close to the car's front (cm): too late to steer round */
const LATE_CM = 250;
/** a hit counts as this much road lost (cm) on top of the slowdown the plan itself sees */
const HIT_COST = 2_000;
/** the chance a sloppy driver has nitro on at each look */
const SLOPPY_NITRO = 0.6;

/** the same number in [0, 1) every time for one bot and one row */
export function rowRoll(salt: number, at: number): number {
  let h = Math.imul(salt ^ Math.imul(at, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** the road ahead as this driver sees it: items not yet reached within `reach`, minus the rows it hasn't noticed yet */
export function roadSeen(items: readonly SprintItem[], car: SprintCar, reach: number, miss: number, salt: number): SprintItem[] {
  const road: SprintItem[] = [];
  for (let i = car.next; i < items.length && items[i].at <= car.d + reach; i++) {
    const it = items[i];
    if (it.at - car.d > LATE_CM && rowRoll(salt, it.at) < miss) continue;
    road.push(it);
  }
  return road;
}

interface Plan {
  lane: number;
  score: number;
  hits: number;
}

/** the best plan with nitro held or not: lanes a, b, c for a third of the look each */
function bestPlan(road: SprintItem[], length: number, car: SprintCar, style: DriveStyle, boost: boolean): Plan {
  const third = Math.ceil(style.look / 3);
  let best: Plan = { lane: car.lane, score: -Infinity, hits: 0 };
  for (let p = 0; p < SPRINT_LANES ** 3; p++) {
    const lanes = [p % 3, Math.floor(p / 3) % 3, Math.floor(p / 9)];
    const c = { ...car, next: 0 };
    for (let k = 0; k < style.look; k++) sprintStep(road, length, c, lanes[Math.floor(k / third)], boost);
    const hits = c.hits - car.hits;
    // fewer lane changes and the middle lane (most room to dodge) break ties
    const moves = Math.abs(lanes[0] - car.lane) + Math.abs(lanes[1] - lanes[0]) + Math.abs(lanes[2] - lanes[1]);
    const score = c.d - car.d - HIT_COST * hits + style.can * (c.cans - car.cans) - 5 * moves + (lanes[0] === 1 ? 3 : 0);
    if (score > best.score) best = { lane: lanes[0], score, hits };
  }
  return best;
}

/** a bot's controls for the next few steps from its car now */
export function botDrive(items: readonly SprintItem[], length: number, car: SprintCar, style: DriveStyle, salt: number, rand: () => number): { lane: number; boost: boolean } {
  const road = roadSeen(items, car, style.look * SPRINT_BOOST, style.miss, salt);
  const calm = bestPlan(road, length, car, style, false);
  if (car.fuel <= 0 || car.spin > 0 || car.finish !== null) return { lane: calm.lane, boost: false };
  const fast = bestPlan(road, length, car, style, true);
  const boost = style.nitro === 'sloppy' ? rand() < SLOPPY_NITRO : style.nitro === 'even' ? fast.hits <= calm.hits : fast.hits === 0;
  return boost ? { lane: fast.lane, boost: true } : { lane: calm.lane, boost: false };
}
