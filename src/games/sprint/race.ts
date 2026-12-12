// One car's inputs and its cached replay, and the race's ranking (pure: only types.ts).
import { SPRINT_BACKDATE, sprintRun, type SprintCar, type SprintInput, type SprintItem } from '../../types.js';

/** one car: its inputs (sorted by tick) and its replay, cached at two points */
export interface CarTrack {
  inputs: SprintInput[];
  /** the car at a step no input can reach back to any more (at most the server step − SPRINT_BACKDATE) */
  base: SprintCar;
  /** the car at the last step worked out */
  cur: SprintCar;
  /** an input landed before cur.tick: cur is worked out again from base */
  stale: boolean;
}

/** a car's track from its start car (sprintStartCar: its grid lane, and Nitro only in Super powers) */
export const newTrack = (start: SprintCar): CarTrack => ({ inputs: [], base: { ...start }, cur: { ...start }, stale: false });

/** the step an input counts from: never in the future, never before the car's last input, never more than SPRINT_BACKDATE back */
export function clampTick(tick: number, now: number, last: number): number {
  return Math.min(now, Math.max(tick, last, now - SPRINT_BACKDATE));
}

/** adds an input already clamped; one on the same step as the last replaces it (keeping a Power press), so the list stays sorted */
export function addInput(t: CarTrack, input: SprintInput): void {
  const last = t.inputs[t.inputs.length - 1];
  if (last && last.tick === input.tick) t.inputs[t.inputs.length - 1] = { ...input, use: last.use || input.use };
  else t.inputs.push(input);
  if (input.tick < t.cur.tick) t.stale = true;
}

/** the pedals and lane in force at the end of the list (the start's when none); a Power press is only for its own step */
export function lastControls(t: CarTrack): { lane: number; boost: boolean; gas: boolean } {
  const last = t.inputs[t.inputs.length - 1];
  return last ? { lane: last.lane, boost: last.boost, gas: last.gas } : { lane: t.base.lane, boost: false, gas: false };
}

/** the car at step `to`; base follows to − SPRINT_BACKDATE in jumps, so a late input replays at most a few dozen steps */
export function carAt(items: readonly SprintItem[], length: number, t: CarTrack, to: number): SprintCar {
  if (t.stale) {
    t.cur = sprintRun(items, length, t.inputs, Math.max(to, t.base.tick), t.base);
    t.stale = false;
  } else if (t.cur.tick < to) t.cur = sprintRun(items, length, t.inputs, to, t.cur);
  const safe = to - SPRINT_BACKDATE;
  if (safe - t.base.tick >= SPRINT_BACKDATE) t.base = sprintRun(items, length, t.inputs, safe, t.base);
  return t.cur;
}

/** a is ahead of b: home first by finish step, then the rest by distance */
const ahead = (a: SprintCar, b: SprintCar): boolean =>
  a.finish !== null ? b.finish === null || a.finish < b.finish : b.finish === null && a.d > b.d;

/** places as 1 + how many are strictly ahead, so cars on the same step (or the same distance) share */
export function rankCars(cars: [string, SprintCar][]): Map<string, number> {
  return new Map(cars.map(([id, c]) => [id, 1 + cars.filter(([, o]) => ahead(o, c)).length]));
}
