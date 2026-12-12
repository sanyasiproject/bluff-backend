// Sadak Sprint bots: they drive the same sprintStep as everyone, planning a few lane choices ahead (pure: only types.ts).
import { SPRINT_BOOST, SPRINT_LANES, sprintStep, type BotLevel, type SprintCar, type SprintItem } from '../../types.js';

/** how it uses Gas, Nitro or a kept power: sloppy at random, even unless it costs a hit, clear only on clear road (Shield and Jump, unless sloppy: only to save a hit it can't dodge) */
export type Habit = 'sloppy' | 'even' | 'clear';

/** how a driver plans: steps looked ahead, share of obstacle rows noticed too late, a can's worth (cm), and its habits */
export interface DriveStyle {
  look: number;
  miss: number;
  can: number;
  gas: Habit;
  nitro: Habit;
  power: Habit;
}

/** a driver's controls: the lane wanted, Nitro and Gas held, and the Power button pressed now */
export interface DriveControls {
  lane: number;
  boost: boolean;
  gas: boolean;
  use: boolean;
}

/** Normal: short look, a quarter of rows seen too late, everything at random; Hard: 10 %, unless it costs a hit; Expert: long look, 3 %, Nitro and Turbo only on clear road */
export const BOT_STYLES: Record<BotLevel, DriveStyle> = {
  normal: { look: 14, miss: 0.25, can: 150, gas: 'sloppy', nitro: 'sloppy', power: 'sloppy' },
  hard: { look: 22, miss: 0.1, can: 600, gas: 'even', nitro: 'even', power: 'even' },
  expert: { look: 32, miss: 0.03, can: 900, gas: 'even', nitro: 'clear', power: 'clear' },
};

/** a row not noticed in time is only seen this close to the car's front (cm): too late to steer round */
const LATE_CM = 250;
/** a hit counts as this much road lost (cm) on top of the slowdown the plan itself sees */
const HIT_COST = 2_000;
/** a Shield still on after the plan is worth half a hit: kept for a row noticed too late, not spent on one it could dodge */
const SHIELD_KEPT = HIT_COST / 2;
/** the chance a sloppy driver has Nitro on, Gas on, or presses Power, at each look */
const SLOPPY_NITRO = 0.6;
const SLOPPY_GAS = 0.8;
const SLOPPY_POWER = 0.3;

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

/** the best plan with these pedals (Power pressed on its first step or not): lanes a, b, c for a third of the look each */
function bestPlan(road: SprintItem[], length: number, car: SprintCar, style: DriveStyle, ctl: Omit<DriveControls, 'lane'>): Plan {
  const third = Math.ceil(style.look / 3);
  let best: Plan = { lane: car.lane, score: -Infinity, hits: 0 };
  for (let p = 0; p < SPRINT_LANES ** 3; p++) {
    const lanes = [p % 3, Math.floor(p / 3) % 3, Math.floor(p / 9)];
    const c = { ...car, next: 0 };
    for (let k = 0; k < style.look; k++) sprintStep(road, length, c, lanes[Math.floor(k / third)], ctl.boost, ctl.gas, ctl.use && k === 0);
    const hits = c.hits - car.hits;
    // fewer lane changes and the middle lane (most room to dodge) break ties
    const moves = Math.abs(lanes[0] - car.lane) + Math.abs(lanes[1] - lanes[0]) + Math.abs(lanes[2] - lanes[1]);
    const score = c.d - car.d - HIT_COST * hits + style.can * (c.cans - car.cans) + (c.shield > 0 ? SHIELD_KEPT : 0) - 5 * moves + (lanes[0] === 1 ? 3 : 0);
    if (score > best.score) best = { lane: lanes[0], score, hits };
  }
  return best;
}

/** a pedal or button by habit: at random, unless it costs a hit, or only on clear road */
const worth = (habit: Habit, on: Plan, off: Plan, rand: () => number, sloppy: number): boolean =>
  habit === 'sloppy' ? rand() < sloppy : habit === 'even' ? on.hits <= off.hits : on.hits === 0;

/** a bot's controls for the next few steps from its car now: Gas, then the Power button, then Nitro on top */
export function botDrive(items: readonly SprintItem[], length: number, car: SprintCar, style: DriveStyle, salt: number, rand: () => number): DriveControls {
  const road = roadSeen(items, car, style.look * SPRINT_BOOST, style.miss, salt);
  const none = { boost: false, gas: false, use: false };
  if (car.finish !== null) return { lane: car.lane, ...none };
  const plain = bestPlan(road, length, car, style, none);
  // nothing works while spinning on oil
  const gassy = car.spin === 0 ? bestPlan(road, length, car, style, { ...none, gas: true }) : null;
  const gas = gassy !== null && worth(style.gas, gassy, plain, rand, SLOPPY_GAS);
  let base = gas && gassy ? gassy : plain;
  let use = false;
  if (car.power) {
    const used = bestPlan(road, length, car, style, { ...none, gas, use: true });
    // Shield and Jump save a hit it can't dodge; Turbo is wasted while spinning or already on
    if (style.power === 'sloppy') use = rand() < SLOPPY_POWER;
    else if (car.power === 'turbo') use = car.spin === 0 && car.turbo === 0 && worth(style.power, used, base, rand, 0);
    else use = used.hits < base.hits;
    if (use) base = used;
  }
  // Nitro does nothing on top of Turbo
  if (car.fuel <= 0 || car.spin > 0 || car.turbo > 0 || (use && car.power === 'turbo')) return { lane: base.lane, boost: false, gas, use };
  const fast = bestPlan(road, length, car, style, { boost: true, gas, use });
  const boost = worth(style.nitro, fast, base, rand, SLOPPY_NITRO);
  return { lane: boost ? fast.lane : base.lane, boost, gas, use };
}
