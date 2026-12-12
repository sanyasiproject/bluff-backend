import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPRINT_STEP_MS, SprintGame } from '../src/games/sprint/game.js';
import { parseSprintMove, raceSeconds, SPRINT_PUSH_MS, sprintModule } from '../src/games/sprint/module.js';
import { addInput, carAt, clampTick, newTrack, rankCars } from '../src/games/sprint/race.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { resumeRoom } from '../src/persist/resume.js';
import type { Room } from '../src/rooms.js';
import type { GameEvent, SprintEvent } from '../src/tableTypes.js';
import { isSprintPower, SPRINT_ACCEL, SPRINT_BACKDATE, SPRINT_BOOST, SPRINT_COUNTDOWN_MS, SPRINT_CRUISE, SPRINT_DECEL, SPRINT_FUEL_CAN, SPRINT_FUEL_START, SPRINT_FUEL_USE, SPRINT_GAS, SPRINT_GAS_ACCEL, SPRINT_GRACE_MS, SPRINT_HIT, SPRINT_HZ, SPRINT_JUMP_STEPS, SPRINT_LENGTHS, SPRINT_POWERS, SPRINT_SHIELD_STEPS, SPRINT_TURBO_STEPS, sprintCar, sprintStartCar, sprintStartLane, sprintRun, sprintStep, sprintTrack, type BotLevel, type SprintCar, type SprintInput, type SprintItem, type SprintMode, type SprintPower } from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import { playing, run } from './persist/movers.js';

const config = (length = 'short', traffic = 'normal', botLevel: BotLevel = 'hard', mode?: string) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'sprint', opts: { length, traffic, ...(mode ? { mode } : {}) } }), botLevel });

type Clock = { now: () => number; set: (ms: number) => number; add: (ms: number) => number };

/** a race on a clock the test moves; `seed` is what the game's rand returns (mod n) */
function game(ids = ['A', 'B'], opts: { length?: string; traffic?: string; mode?: string; bots?: string[]; level?: BotLevel; seed?: number } = {}) {
  let t = 1_000_000;
  const clock: Clock = { now: () => t, set: (ms) => (t = ms), add: (ms) => (t += ms) };
  const g = new SprintGame(ids, config(opts.length, opts.traffic, opts.level, opts.mode), (n) => (opts.seed ?? 12_345) % n, opts.bots ?? [], clock.now, () => 0.5);
  return { g, clock };
}

/** plays the timed steps on the test clock until the race is over (or `ms` more pass) */
function race(g: SprintGame, clock: Clock, ms = 1_000_000): GameEvent[] {
  const events: GameEvent[] = [];
  const end = clock.now() + ms;
  for (;;) {
    const s = g.nextStep();
    if (!s) break;
    // nothing more due in the window: the clock still moves to its end
    if (s.at > end) {
      clock.set(Math.max(clock.now(), end));
      break;
    }
    clock.set(Math.max(clock.now(), s.at));
    events.push(...s.run());
  }
  return events;
}

const sprintEvents = (events: GameEvent[]): SprintEvent[] => events.flatMap((e) => (e.kind === 'sprint' ? [e.ev] : []));
const finishes = (events: GameEvent[]) => sprintEvents(events).filter((e): e is Extract<SprintEvent, { type: 'finish' }> => e.type === 'finish');

/** a seeded random in [0, 1) */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Sadak Sprint road', () => {
  it('the same seed always builds the same road; another seed another road', () => {
    for (const heavy of [false, true]) {
      for (const powers of [false, true]) {
        expect(sprintTrack(42, SPRINT_LENGTHS.normal, heavy, powers)).toEqual(sprintTrack(42, SPRINT_LENGTHS.normal, heavy, powers));
        expect(sprintTrack(43, SPRINT_LENGTHS.normal, heavy, powers)).not.toEqual(sprintTrack(42, SPRINT_LENGTHS.normal, heavy, powers));
      }
    }
    // the game's road is the one the apps build from the view, in both race types
    for (const mode of ['normal', 'powers'] as SprintMode[]) {
      const { g } = game(['A', 'B'], { length: 'long', traffic: 'heavy', mode, seed: 987_654_321 });
      const v = g.view();
      expect(v).toMatchObject({ seed: 987_654_321, length: SPRINT_LENGTHS.long, traffic: 'heavy', mode });
      expect(g.items).toEqual(sprintTrack(v.seed, v.length, v.traffic === 'heavy', v.mode === 'powers'));
    }
  });

  it('is fair: never all 3 lanes blocked, cans only in a free lane, two-obstacle rows only with room, a clear start and finish', () => {
    let twos = 0;
    for (let seed = 1; seed <= 400; seed++) {
      for (const len of Object.values(SPRINT_LENGTHS)) {
        const heavy = seed % 2 === 0;
        // every mix of road and race type
        const items = sprintTrack(seed * 7919, len, heavy, seed % 4 < 2);
        const rows = new Map<number, SprintItem[]>();
        for (const it of items) rows.set(it.at, [...(rows.get(it.at) ?? []), it]);
        const ats = [...rows.keys()];
        expect(ats).toEqual([...ats].sort((a, b) => a - b));
        expect(ats[0]).toBeGreaterThanOrEqual(3_500);
        expect(ats[ats.length - 1]).toBeLessThan(len - 2_000);
        let last = -Infinity;
        for (const [at, row] of rows) {
          const blocked = row.filter((i) => !isSprintPower(i.kind)).map((i) => i.lane);
          const cans = row.filter((i) => isSprintPower(i.kind)).map((i) => i.lane);
          expect(blocked.length).toBeGreaterThanOrEqual(1);
          expect(blocked.length).toBeLessThanOrEqual(2);
          expect(new Set(blocked).size).toBe(blocked.length);
          expect(cans.length).toBeLessThanOrEqual(1);
          for (const c of cans) expect(blocked).not.toContain(c);
          if (blocked.length === 2) {
            twos++;
            expect(at - last).toBeGreaterThanOrEqual(2_400);
          }
          expect(at - last).toBeGreaterThanOrEqual(heavy ? 1_600 : 1_900);
          last = at;
        }
      }
    }
    expect(twos).toBeGreaterThan(1_000);
  }, 30_000);

  it('Normal has no cans at all; Super powers has every kind of can over many roads', () => {
    const kinds = new Map<SprintPower, number>();
    let rows = 0;
    for (let seed = 1; seed <= 300; seed++) {
      for (const heavy of [false, true]) {
        expect(sprintTrack(seed * 104_729, SPRINT_LENGTHS.normal, heavy).filter((i) => isSprintPower(i.kind))).toEqual([]);
        const items = sprintTrack(seed * 104_729, SPRINT_LENGTHS.normal, heavy, true);
        rows += new Set(items.map((i) => i.at)).size;
        for (const it of items) if (isSprintPower(it.kind)) kinds.set(it.kind, (kinds.get(it.kind) ?? 0) + 1);
      }
    }
    expect([...kinds.keys()].sort()).toEqual([...SPRINT_POWERS].sort());
    // each kind is a real share of the cans, and cans sit in a good part of the rows
    const total = [...kinds.values()].reduce((a, b) => a + b, 0);
    for (const [kind, n] of kinds) expect(n / total, kind).toBeGreaterThan(0.15);
    expect(total / rows).toBeGreaterThan(0.2);
  });
});

describe('Sadak Sprint simulation and replay', () => {
  // a Super powers road, so replays meet every kind of can too
  const items = sprintTrack(77, SPRINT_LENGTHS.short, true, true);
  const len = SPRINT_LENGTHS.short;
  /** random controls, a change every few steps, now and then a Power press */
  const inputsOf = (seed: number, upTo: number): SprintInput[] => {
    const r = rng(seed);
    const out: SprintInput[] = [];
    for (let t = 0; t < upTo; t += 1 + Math.floor(r() * 12)) out.push({ tick: t, lane: Math.floor(r() * 3), boost: r() < 0.5, gas: r() < 0.6, use: r() < 0.15 });
    return out;
  };
  /** the same inputs with no Power press */
  const noPress = (inputs: SprintInput[]) => inputs.map((i) => ({ ...i, use: false }));

  it('runs the same every time, step by step or from a midway car', () => {
    const inputs = inputsOf(5, 1_500);
    expect(SPRINT_POWERS.every((k) => items.some((i) => i.kind === k))).toBe(true);
    const a = sprintRun(items, len, inputs, 1_500);
    expect(sprintRun(items, len, inputs, 1_500)).toEqual(a);
    // from a midway car: a press on its step counts, one before it was already played
    const pressed = inputs.find((i) => i.use && i.tick > 300)!.tick;
    for (const mid of [640, pressed, pressed + 1]) expect(sprintRun(items, len, inputs, 1_500, sprintRun(items, len, inputs, mid))).toEqual(a);
    // by hand: the controls in force at each step, a Power press only on its own step
    const c = sprintCar();
    for (let t = 0; t < 1_500; t++) {
      const ctl = [...inputs].reverse().find((i) => i.tick <= t) ?? { tick: -1, lane: 1, boost: false, gas: false, use: false };
      sprintStep(items, len, c, ctl.lane, ctl.boost, ctl.gas, ctl.use && ctl.tick === t);
    }
    expect(c).toEqual(a);
    expect(a.finish).not.toBeNull();
    // the presses did something
    expect(sprintRun(items, len, noPress(inputs), 1_500)).not.toEqual(a);
  });

  it('the cached replay matches a full replay, with late inputs dated back up to SPRINT_BACKDATE', () => {
    const roads = { normal: sprintTrack(77, len, true), powers: items };
    let cans = 0;
    let pressed = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed);
      // both race types, from every grid lane
      const mode: SprintMode = seed % 2 ? 'powers' : 'normal';
      const road = roads[mode];
      const start = sprintStartCar(seed % 3, mode);
      const t = newTrack(start);
      let now = 0;
      let last = 0;
      while (now < 1_400) {
        now += 1 + Math.floor(r() * 6);
        if (r() < 0.6) carAt(road, len, t, now);
        // a phone's input from a little while ago, clamped like the server does
        const at = clampTick(now - Math.floor(r() * 30), now, last);
        addInput(t, { tick: at, lane: Math.floor(r() * 3), boost: r() < 0.4, gas: r() < 0.6, use: r() < 0.15 });
        last = at;
        expect(carAt(road, len, t, now)).toEqual(sprintRun(road, len, t.inputs, now, start));
        expect(t.base.tick).toBeLessThanOrEqual(Math.max(0, now - SPRINT_BACKDATE));
      }
      expect(t.inputs.map((i) => i.tick)).toEqual([...t.inputs.map((i) => i.tick)].sort((a, b) => a - b));
      // the start car is copied, never driven itself
      expect(start).toEqual(sprintStartCar(seed % 3, mode));
      if (mode === 'normal') expect(t.cur.fuel).toBe(0);
      cans += t.cur.cans;
      if (JSON.stringify(sprintRun(road, len, noPress(t.inputs), now, start)) !== JSON.stringify(t.cur)) pressed++;
    }
    expect(cans).toBeGreaterThan(0);
    expect(pressed).toBeGreaterThan(0);
  });

  it('a Power press counts once: on its own step, never again from a later cached car, kept through a same-step change', () => {
    const road: SprintItem[] = [{ at: 2_000, lane: 1, kind: 'shield' }, { at: 4_000, lane: 1, kind: 'jump' }];
    const start = sprintCar(1, 0);
    const t = newTrack(start);
    addInput(t, { tick: 0, lane: 1, boost: false, gas: false, use: false });
    expect(carAt(road, len, t, 40).power).toBe('shield');
    addInput(t, { tick: 40, lane: 1, boost: false, gas: false, use: true });
    // a change on the same step (Gas on) keeps the press
    addInput(t, { tick: 40, lane: 1, boost: false, gas: true, use: false });
    expect(t.inputs[1]).toEqual({ tick: 40, lane: 1, boost: false, gas: true, use: true });
    const at41 = { ...carAt(road, len, t, 41) };
    expect(at41).toMatchObject({ power: null, shield: SPRINT_SHIELD_STEPS });
    // the Jump picked up later stays kept: the press is never played again
    const end = carAt(road, len, t, 300);
    expect(end).toMatchObject({ power: 'jump', cans: 2 });
    expect(t.base.tick).toBeGreaterThan(41);
    for (const from of [start, sprintRun(road, len, t.inputs, 40, start), at41]) expect(sprintRun(road, len, t.inputs, 300, from)).toEqual(end);
    // a late input replays from the cached base, past the press
    addInput(t, { tick: 290, lane: 0, boost: false, gas: true, use: false });
    expect(carAt(road, len, t, 300)).toMatchObject({ power: 'jump' });
    expect(t.cur).toEqual(sprintRun(road, len, t.inputs, 300, start));
  });

  it('ranks home cars by finish step, then the rest by distance; equal shares', () => {
    const car = (d: number, finish: number | null) => ({ ...sprintCar(), d, finish });
    const places = rankCars([['a', car(200_000, 900)], ['b', car(200_100, 900)], ['c', car(180_000, null)], ['d', car(200_050, 880)], ['e', car(180_000, null)]]);
    expect(Object.fromEntries(places)).toEqual({ d: 1, a: 2, b: 2, c: 4, e: 4 });
  });
});

describe('Sadak Sprint race types and powers', () => {
  const len = SPRINT_LENGTHS.short;
  /** drives in `lane` until the car is past road item `i` */
  const past = (road: SprintItem[], c: SprintCar, i: number, lane = 1, boost = false, gas = false) => {
    while (c.next <= i) sprintStep(road, len, c, lane, boost, gas);
  };
  /** a car's front after each step on an empty road, Power pressed from `pressTick` (index: the car's tick) */
  const fronts = (start: SprintCar, pressTick: number, steps = 200) => {
    const c = { ...start };
    const d = [c.d];
    for (let k = 0; k < steps; k++) {
      sprintStep([], len, c, c.lane, false, false, k === pressTick);
      d.push(c.d);
    }
    return d;
  };

  it('the race type is a lobby option: Normal unless Super powers is picked', () => {
    const make = (opts?: Record<string, unknown>) => new SprintGame(['A', 'B'], parseConfig({ decks: 1, bluffRule: 'one', game: 'sprint', ...(opts ? { opts } : {}) }), (n) => 7 % n);
    expect(make().mode).toBe('normal');
    expect(make({ mode: 'normal' }).mode).toBe('normal');
    expect(make({ mode: 'powers' }).mode).toBe('powers');
    // another game's mode, or junk: Normal
    for (const mode of ['classic', 'nitro', true, 1]) expect(make({ mode }).mode).toBe('normal');
    const [n, p] = [make(), make({ mode: 'powers' })];
    expect([n.view().mode, p.view().mode]).toEqual(['normal', 'powers']);
    // Normal: no cans and empty tanks; Super powers: cans and SPRINT_FUEL_START to begin with
    expect(n.items.some((i) => isSprintPower(i.kind))).toBe(false);
    expect(p.items.some((i) => isSprintPower(i.kind))).toBe(true);
    expect(Object.values(n.view().cars).map((c) => c.fuel)).toEqual([0, 0]);
    expect(Object.values(p.view().cars).map((c) => c.fuel)).toEqual([SPRINT_FUEL_START, SPRINT_FUEL_START]);
    expect(p.view().start).toEqual({ A: 0, B: 2 });
  });

  it('speeds: cruising by itself, SPRINT_GAS with Gas, SPRINT_BOOST with Nitro (Gas or not); nothing works while spinning on oil', () => {
    const top = (boost: boolean, gas: boolean, fuel = 100) => {
      const c = { ...sprintCar(1, fuel), speed: SPRINT_CRUISE };
      for (let k = 0; k < 45; k++) sprintStep([], len, c, 1, boost, gas); // Gas tops out in 40 steps, a full tank of Nitro lasts 50
      return c.speed;
    };
    expect([top(false, false), top(false, true), top(true, false), top(true, true), top(true, true, 0)]).toEqual([SPRINT_CRUISE, SPRINT_GAS, SPRINT_BOOST, SPRINT_BOOST, SPRINT_GAS]);
    // Gas keeps adding speed while held (slowly, about 2 s to the top); letting go eases back to cruising
    const c = { ...sprintCar(1, 0), speed: SPRINT_CRUISE };
    const climb: number[] = [];
    while (c.speed < SPRINT_GAS) {
      const was = c.speed;
      sprintStep([], len, c, 1, false, true);
      expect(c.speed - was).toBe(SPRINT_GAS_ACCEL);
      climb.push(c.speed);
    }
    expect(climb.length).toBe((SPRINT_GAS - SPRINT_CRUISE) / SPRINT_GAS_ACCEL);
    expect(climb.length / SPRINT_HZ).toBeGreaterThanOrEqual(1.5);
    sprintStep([], len, c, 1, false, true);
    expect(c.speed).toBe(SPRINT_GAS);
    sprintStep([], len, c, 1, false, false);
    expect(c.speed).toBe(SPRINT_GAS - SPRINT_DECEL);
    for (let k = 0; k < SPRINT_HZ * 2; k++) sprintStep([], len, c, 1, false, false);
    expect(c.speed).toBe(SPRINT_CRUISE);
    // on oil at top speed with Gas, Nitro and Turbo all on: none of them works until the spin is over
    const road: SprintItem[] = [{ at: 1_000, lane: 1, kind: 'oil' }];
    for (const turbo of [0, 30]) {
      const c: SprintCar = { ...sprintCar(1, 50), speed: SPRINT_BOOST, turbo };
      past(road, c, 0, 1, true, true);
      const fuel = c.fuel;
      expect(c.spin).toBe(SPRINT_HIT.oil.spin);
      for (let k = 1; k < SPRINT_HIT.oil.spin; k++) {
        sprintStep(road, len, c, 1, true, true);
        expect(c.speed).toBeLessThanOrEqual(SPRINT_CRUISE);
      }
      expect(c.fuel).toBe(fuel);
      // back in control: Turbo (still on) or Nitro again
      sprintStep(road, len, c, 1, true, true);
      expect(c.speed).toBe(SPRINT_CRUISE + SPRINT_ACCEL);
      expect(c.fuel).toBe(turbo > 0 ? fuel : fuel - SPRINT_FUEL_USE);
    }
  });

  it('Normal: the tank starts empty, so holding nitro does nothing; Gas works', () => {
    const road = sprintTrack(77, len, true);
    expect(sprintStartCar(2, 'normal')).toEqual(sprintCar(2, 0));
    expect(sprintStartCar(2, 'powers')).toEqual(sprintCar(2, SPRINT_FUEL_START));
    // nitro held from step 60 (up to speed by then)
    const drive = (r: SprintItem[], boost: boolean, mode: SprintMode) => sprintRun(r, len, [{ tick: 0, lane: 2, boost: false, gas: false, use: false }, { tick: 60, lane: 2, boost, gas: false, use: false }], 1_500, sprintStartCar(2, mode));
    expect(drive(road, true, 'normal')).toEqual(drive(road, false, 'normal'));
    // the same nitro does count with a Super powers tank
    expect(drive(road, true, 'powers').fuel).toBe(0);
    expect(drive([], true, 'powers').d).toBeGreaterThan(drive([], false, 'powers').d);
    // a Normal race on the server: A holds Nitro all the way, never past cruising; B holds Gas
    const { g, clock } = game(['A', 'B']);
    g.input('A', 0, 0, true);
    g.input('B', 0, 2, false, true);
    const top = { A: 0, B: 0 };
    while (!g.over) {
      stepOnce(g, clock);
      for (const id of ['A', 'B'] as const) top[id] = Math.max(top[id], g.car(id).speed);
    }
    expect(top).toEqual({ A: SPRINT_CRUISE, B: SPRINT_GAS });
    expect(g.car('A')).toMatchObject({ fuel: 0, cans: 0 });
  });

  it('Nitro: a can adds SPRINT_FUEL_CAN at once (100 at most); held, it burns SPRINT_FUEL_USE a step at top speed', () => {
    const road: SprintItem[] = [3_000, 5_000, 7_000].map((at): SprintItem => ({ at, lane: 1, kind: 'nitro' }));
    const c = sprintCar(1, 0);
    past(road, c, 0);
    expect(c).toMatchObject({ fuel: SPRINT_FUEL_CAN, cans: 1, power: null });
    past(road, c, 2);
    expect(c).toMatchObject({ fuel: 100, cans: 3, power: null });
    for (let k = 0; k < 100 / SPRINT_FUEL_USE; k++) sprintStep(road, len, c, 1, true);
    expect(c).toMatchObject({ fuel: 0, speed: SPRINT_BOOST });
    sprintStep(road, len, c, 1, true);
    expect(c.speed).toBe(SPRINT_BOOST - SPRINT_DECEL);
  });

  it('Shield, Jump and Turbo cans are kept for the Power button, one at a time (the newest); Power with nothing kept does nothing', () => {
    const road: SprintItem[] = [
      { at: 2_000, lane: 1, kind: 'shield' },
      { at: 3_000, lane: 1, kind: 'nitro' },
      { at: 4_000, lane: 1, kind: 'jump' },
      { at: 6_000, lane: 1, kind: 'cone' },
      { at: 8_000, lane: 1, kind: 'turbo' },
    ];
    const c = sprintCar(1, 0);
    past(road, c, 0);
    expect(c).toMatchObject({ power: 'shield', shield: 0, cans: 1 });
    past(road, c, 1);
    expect(c).toMatchObject({ power: 'shield', fuel: SPRINT_FUEL_CAN, cans: 2 });
    past(road, c, 2);
    expect(c).toMatchObject({ power: 'jump', shield: 0, jump: 0, cans: 3 });
    // kept is not on: the cone hits
    past(road, c, 3);
    expect(c).toMatchObject({ power: 'jump', hits: 1 });
    past(road, c, 4);
    expect(c).toMatchObject({ power: 'turbo', turbo: 0, cans: 4 });
    const bare = sprintCar(1, 0);
    const pressed = { ...bare };
    sprintStep([], len, bare, 1, false);
    sprintStep([], len, pressed, 1, false, false, true);
    expect(pressed).toEqual(bare);
  });

  it(`Shield: once used, stops the next obstacle within SPRINT_SHIELD_STEPS steps and is gone; then it runs out`, () => {
    const road: SprintItem[] = [{ at: 2_000, lane: 1, kind: 'shield' }, { at: 6_000, lane: 1, kind: 'oil' }, { at: 8_000, lane: 1, kind: 'cone' }];
    const c = sprintCar(1, 0);
    past(road, c, 0);
    sprintStep(road, len, c, 1, false, false, true);
    expect(c).toMatchObject({ power: null, shield: SPRINT_SHIELD_STEPS });
    // the oil: no knock, no spin, no slowdown; the shield is gone and the next obstacle hits
    past(road, c, 1);
    expect(c).toMatchObject({ shield: 0, hits: 0, spin: 0, speed: SPRINT_CRUISE });
    past(road, c, 2);
    expect(c).toMatchObject({ hits: 1, spin: SPRINT_HIT.cone.spin, speed: Math.floor((SPRINT_CRUISE * SPRINT_HIT.cone.keep) / 10) });
    // pressed from tick 50 (played on step 51): an obstacle on its last step is stopped, one a step later hits
    const S = SPRINT_SHIELD_STEPS;
    const held: SprintCar = { ...sprintCar(1, 0), power: 'shield' };
    const d = fronts(held, 50);
    for (const [at, hits] of [[d[51 + S], 0], [d[51 + S] + 1, 1]]) {
      const car = { ...held };
      for (let k = 0; k < 200; k++) sprintStep([{ at, lane: 1, kind: 'cone' }], len, car, 1, false, false, k === 50);
      expect(car, `cone at ${at}`).toMatchObject({ hits, shield: 0 });
    }
  });

  it('Jump: once used, flies over every item for SPRINT_JUMP_STEPS steps, then meets them again', () => {
    const J = SPRINT_JUMP_STEPS;
    const held: SprintCar = { ...sprintCar(1, 0), power: 'jump' };
    // pressed from tick 50 (played on step 51)
    const d = fronts(held, 50);
    // an obstacle on the next step, a can halfway, an obstacle on the last step in the air, one just after landing
    const road: SprintItem[] = [
      { at: d[51] + 1, lane: 1, kind: 'cone' },
      { at: d[51 + 10], lane: 1, kind: 'shield' },
      { at: d[51 + J], lane: 1, kind: 'pit' },
      { at: d[51 + J] + 1, lane: 1, kind: 'cone' },
    ];
    const c = { ...held };
    for (let k = 0; k <= 50; k++) sprintStep(road, len, c, 1, false, false, k === 50);
    expect(c).toMatchObject({ power: null, jump: J });
    for (let k = 1; k <= J; k++) {
      sprintStep(road, len, c, 1, false);
      expect(c).toMatchObject({ d: d[51 + k], jump: J - k, hits: 0, cans: 0, power: null });
    }
    sprintStep(road, len, c, 1, false);
    expect(c).toMatchObject({ jump: 0, hits: 1, spin: SPRINT_HIT.cone.spin });
  });

  it('Turbo: once used, top speed for SPRINT_TURBO_STEPS more steps with no fuel used, then back to Nitro or Gas', () => {
    for (const fuel of [0, SPRINT_FUEL_START]) {
      const c: SprintCar = { ...sprintCar(1, fuel), speed: SPRINT_CRUISE, power: 'turbo' };
      // pressed with Nitro and Gas held: Turbo burns none of the tank
      sprintStep([], len, c, 1, true, true, true);
      expect(c).toMatchObject({ power: null, turbo: SPRINT_TURBO_STEPS, fuel, speed: SPRINT_CRUISE + SPRINT_ACCEL });
      for (let k = 0; k < SPRINT_TURBO_STEPS; k++) sprintStep([], len, c, 1, true, true);
      expect(c).toMatchObject({ turbo: 0, fuel, speed: SPRINT_BOOST });
      sprintStep([], len, c, 1, true, true);
      expect(c.speed).toBe(fuel > 0 ? SPRINT_BOOST : SPRINT_BOOST - SPRINT_DECEL);
      expect(c.fuel).toBe(Math.max(0, fuel - SPRINT_FUEL_USE));
    }
  });
});

describe('Sadak Sprint moves', () => {
  it('parses { type: input, tick, lane, boost, gas, use } strictly', () => {
    expect(parseSprintMove({ type: 'input', tick: 12, lane: 2, boost: true, gas: true, use: false })).toEqual({ type: 'input', tick: 12, lane: 2, boost: true, gas: true, use: false });
    expect(parseSprintMove({ type: 'input', tick: 0, lane: 0, boost: false, gas: false, use: true, extra: 1 })).toEqual({ type: 'input', tick: 0, lane: 0, boost: false, gas: false, use: true });
    const ok = { type: 'input', tick: 1, lane: 1, boost: false, gas: false, use: false };
    const bad: unknown[] = [
      null, 'input', {}, { ...ok, type: 'move' },
      { ...ok, tick: -1 }, { ...ok, tick: 1.5 }, { ...ok, tick: '3' }, { ...ok, tick: Infinity }, { ...ok, tick: 2 ** 60 },
      { ...ok, lane: 3 }, { ...ok, lane: -1 }, { ...ok, lane: 0.5 },
      { ...ok, boost: 'yes' }, { ...ok, boost: undefined },
      { ...ok, gas: 1 }, { ...ok, gas: null }, { ...ok, gas: undefined },
      { ...ok, use: 'true' }, { ...ok, use: 0 }, { ...ok, use: undefined },
      // the old shape, before Gas and Power
      { type: 'input', tick: 1, lane: 1, boost: false },
    ];
    for (const raw of bad) expect(() => parseSprintMove(raw), JSON.stringify(raw)).toThrow('Invalid move');
  });

  it('inputs in the countdown count from step 0; one on the same step replaces the last, keeping a Power press', () => {
    const { g } = game();
    expect(g.phase).toBe('countdown');
    expect(sprintModule.move(g, 'A', { type: 'input', tick: 50, lane: 0, boost: false, gas: true, use: true })).toEqual([{ kind: 'sprint', ev: { type: 'input', playerId: 'A', tick: 0 } }]);
    expect(g.tracks.get('A')!.inputs).toEqual([{ tick: 0, lane: 0, boost: false, gas: true, use: true }]);
    g.input('A', 0, 2, true);
    expect(g.tracks.get('A')!.inputs).toEqual([{ tick: 0, lane: 2, boost: true, gas: false, use: true }]);
  });

  it('clamps an input tick: never in the future, never more than SPRINT_BACKDATE back, never before an earlier input', () => {
    const { g, clock } = game();
    clock.set(g.startsAt);
    g.go();
    // the server is at step 100 (5 s in)
    clock.set(g.startsAt + 5_000);
    const at = (tick: number) => (g.input('A', tick, 0, false)[0] as { ev: { tick: number } }).ev.tick;
    expect(at(150)).toBe(100);
    expect(at(10)).toBe(100);
    // now at step 140: a second old at most
    clock.set(g.startsAt + 7_000);
    expect(at(5)).toBe(140 - SPRINT_BACKDATE);
    expect(at(130)).toBe(130);
    // before the last input (130): counts from it, replacing it
    expect(g.input('A', 124, 2, true)[0]).toEqual({ kind: 'sprint', ev: { type: 'input', playerId: 'A', tick: 130 } });
    const off = { gas: false, use: false };
    expect(g.tracks.get('A')!.inputs).toEqual([{ tick: 100, lane: 0, boost: false, ...off }, { tick: 120, lane: 0, boost: false, ...off }, { tick: 130, lane: 2, boost: true, ...off }]);
    // the server's car is the replay of exactly those inputs
    expect(g.view().cars.A).toEqual(withoutNext(sprintRun(g.items, g.length, g.tracks.get('A')!.inputs, 140, sprintStartCar(sprintStartLane(0, 2), g.mode))));
    expect(g.view().tick).toBe(140);
  });

  it('refuses inputs once the race is over, from someone not racing, and after a settled finish', () => {
    const { g, clock } = game(['A', 'B', 'C', 'D']);
    expect(() => g.input('Z', 0, 1, false)).toThrow("You're not in this race");
    g.leave('D');
    expect(() => g.input('D', 0, 1, false)).toThrow("You're not in this race");
    g.input('B', 0, 0, true);
    g.input('C', 0, 2, false);
    while (g.settled.size === 0 && !g.over) race(g, clock, SPRINT_STEP_MS);
    expect(g.over).toBe(false);
    const home = [...g.settled.keys()][0];
    expect(g.inPlay(home)).toBe(false);
    expect(() => g.input(home, g.tick, 1, false)).toThrow("You've already finished");
    race(g, clock);
    expect(() => g.input('B', g.tick, 1, false)).toThrow('The race is over');
  });
});

const withoutNext = ({ next: _n, ...car }: ReturnType<typeof sprintCar>) => car;

/** one timed step on the test clock; the server step it ran at */
function stepOnce(g: SprintGame, clock: Clock): { events: GameEvent[]; tick: number } {
  const s = g.nextStep()!;
  clock.set(Math.max(clock.now(), s.at));
  const events = s.run();
  return { events, tick: g.tick };
}

describe('Sadak Sprint finishes and the end', () => {
  it('a finish settles once the server is more than SPRINT_BACKDATE steps past it; the same step shares the place', () => {
    const { g, clock } = game(['A', 'B', 'C']);
    // A and B both move to the middle lane at once and then drive the same; C keeps to the left lane
    g.input('A', 0, 1, false);
    g.input('B', 0, 1, false);
    g.input('C', 0, 0, false);
    const fAB = sprintRun(g.items, g.length, [{ tick: 0, lane: 1, boost: false, gas: false, use: false }], g.capTick, sprintStartCar(sprintStartLane(0, 3), g.mode)).finish!;
    expect(sprintRun(g.items, g.length, [{ tick: 0, lane: 1, boost: false, gas: false, use: false }], g.capTick, sprintStartCar(sprintStartLane(1, 3), g.mode)).finish).toBe(fAB);
    const fC = sprintRun(g.items, g.length, [{ tick: 0, lane: 0, boost: false, gas: false, use: false }], g.capTick, sprintStartCar(sprintStartLane(2, 3), g.mode)).finish;
    expect(fC).not.toBe(fAB);
    const settledAt = new Map<string, number>();
    let firstSettle = 0;
    const all: GameEvent[] = [];
    while (!g.over) {
      const { events, tick } = stepOnce(g, clock);
      all.push(...events);
      for (const f of finishes(events)) settledAt.set(f.playerId, tick);
      if (firstSettle === 0 && g.endsAt !== null) firstSettle = clock.now();
      // crossed the line but not settled: still racing, no place yet
      for (const id of g.order) {
        if (g.over || g.settled.has(id) || g.car(id).finish === null) continue;
        expect(tick - g.car(id).finish!).toBeLessThanOrEqual(SPRINT_BACKDATE);
        expect(g.inPlay(id)).toBe(true);
        expect(g.view().places[id]).toBeUndefined();
      }
    }
    const fin = finishes(all);
    const a = fin.find((f) => f.playerId === 'A')!;
    expect(a.tick).toBe(fAB);
    expect(fin.find((f) => f.playerId === 'B')).toMatchObject({ tick: fAB, place: a.place });
    expect(settledAt.get('A')! - fAB).toBeGreaterThan(SPRINT_BACKDATE);
    expect(settledAt.get('A')! - fAB).toBeLessThanOrEqual(SPRINT_BACKDATE + 4);
    expect(g.endsAt).toBe(firstSettle + SPRINT_GRACE_MS);
    if (fC !== null && fC < fAB) expect([g.placeOf('C'), g.placeOf('A'), g.placeOf('B')]).toEqual([1, 2, 2]);
    else expect([g.placeOf('A'), g.placeOf('B'), g.placeOf('C')]).toEqual([1, 1, 3]);
    expect(g.view().places).toEqual({ A: g.placeOf('A'), B: g.placeOf('B'), C: g.placeOf('C') });
    expect(all[all.length - 1]).toEqual({ kind: 'gameOver', loserId: null });
  });

  it('the rest get SPRINT_GRACE_MS after the first settled finish, then rank by distance', () => {
    const { g, clock } = game(['A', 'B', 'C'], { length: 'long', bots: ['A'], level: 'expert' });
    g.input('B', 0, 0, false);
    g.input('C', 0, 2, false);
    let firstSettle = 0;
    const all: GameEvent[] = [];
    while (!g.over) {
      all.push(...stepOnce(g, clock).events);
      if (firstSettle === 0 && g.endsAt !== null) firstSettle = clock.now();
    }
    expect(finishes(all).map((f) => f.playerId)).toEqual(['A']);
    expect(g.endsAt).toBe(firstSettle + SPRINT_GRACE_MS);
    expect(clock.now()).toBeGreaterThanOrEqual(g.endsAt!);
    expect(clock.now() - g.endsAt!).toBeLessThanOrEqual(SPRINT_STEP_MS);
    expect(sprintEvents(all).map((e) => e.type)).toEqual(['go', 'finish', 'timeUp']);
    const [b, c] = [g.car('B'), g.car('C')];
    expect([b.finish, c.finish]).toEqual([null, null]);
    expect(b.d).not.toBe(c.d);
    expect(g.placeOf('A')).toBe(1);
    expect(g.placeOf('B')).toBe(b.d > c.d ? 2 : 3);
    expect(g.placeOf('C')).toBe(c.d > b.d ? 2 : 3);
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B', 'C']);
    expect(g.places[0]).toBe('A');
  });

  it('stops at the hard cap with nobody home: everyone by distance, equal distance shares', () => {
    const { g, clock } = game(['A', 'B']);
    // oil every 2 m in the middle lane: nobody gets far
    g.items.splice(0, g.items.length, ...Array.from({ length: 600 }, (_, i): SprintItem => ({ at: 500 + i * 200, lane: 1, kind: 'oil' })));
    // both steer into it from their grid lanes
    g.input('A', 0, 1, false);
    g.input('B', 0, 1, false);
    const events = race(g, clock);
    expect(g.over).toBe(true);
    expect(g.tick).toBeGreaterThanOrEqual(g.capTick);
    expect(g.tick - g.capTick).toBeLessThan(4);
    expect(g.car('A').finish).toBeNull();
    expect(sprintEvents(events).map((e) => e.type)).toEqual(['go', 'timeUp']);
    expect(g.winners()).toEqual(['A', 'B']);
    expect(g.losers()).toEqual([]);
    expect(sprintModule.describe(g, events[events.length - 1], (id) => id ?? '')).toEqual(['over', 'Game over. A and B share the win 🎉']);
  });

  it('bots drive by inputs dated at the server step, never back', () => {
    const { g, clock } = game(['A', 'B', 'C'], { bots: ['A', 'B'], level: 'normal' });
    race(g, clock);
    expect(g.over).toBe(true);
    for (const id of ['A', 'B']) {
      const ticks = g.tracks.get(id)!.inputs.map((i) => i.tick);
      expect(ticks.length).toBeGreaterThan(3);
      // one step every 200 ms is 4 race steps
      expect(ticks.every((t) => t % 4 === 0)).toBe(true);
      expect(ticks).toEqual([...new Set(ticks)].sort((a, b) => a - b));
      expect(g.car(id).finish).not.toBeNull();
    }
    expect(g.placeOf('C')).toBe(3);
  });
});

describe('Sadak Sprint leaving', () => {
  it('a leaver forfeits: the car stops where it was and ranks after everyone still in; a later leaver ranks higher', () => {
    const { g, clock } = game(['A', 'B', 'C', 'D']);
    // A and B drive the same line (the middle lane, like D)
    g.input('A', 0, 1, false);
    g.input('B', 0, 1, false);
    expect(g.leave('C')).toEqual([]);
    race(g, clock, SPRINT_COUNTDOWN_MS + 10_000);
    const before = g.view().cars.D;
    expect(before.d).toBeGreaterThan(0);
    expect(g.leave('D')).toEqual([]);
    expect(g.forfeited).toEqual(new Set(['C', 'D']));
    expect(g.inPlay('D')).toBe(false);
    clock.add(3_000);
    expect(g.view().cars.D).toEqual(before);
    race(g, clock);
    expect(g.over).toBe(true);
    expect([g.placeOf('A'), g.placeOf('B')]).toEqual([1, 1]);
    expect([g.placeOf('D'), g.placeOf('C')]).toEqual([3, 4]);
    expect(g.places).toEqual(['A', 'B', 'D', 'C']);
    // off the race's own results; still losers who pay
    expect(g.view().places).toEqual({ A: 1, B: 1 });
    expect(g.winners()).toEqual(['A', 'B']);
    expect(g.losers()).toEqual(['C', 'D']);
  });

  it('two players: a walk-out hands the race to the other at once', () => {
    const { g, clock } = game(['A', 'B']);
    race(g, clock, SPRINT_COUNTDOWN_MS + 2_000);
    const events = g.leave('A');
    expect(events[events.length - 1]).toEqual({ kind: 'gameOver', loserId: null });
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A']);
    expect([g.placeOf('B'), g.placeOf('A')]).toEqual([1, 2]);
    expect(sprintModule.describe(g, events[events.length - 1], (id) => ({ A: 'Asha', B: 'Ravi' })[id ?? ''] ?? '')).toEqual(['over', 'Game over. Ravi wins 🎉']);
  });

  it('a kick that leaves one player stops the race: nobody wins or pays', () => {
    const { g } = game(['A', 'B']);
    const events = g.removePlayer('B');
    expect(g.over && g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect(g.placeOf('A')).toBeNull();
    expect(sprintModule.describe(g, events[events.length - 1], () => '')).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
  });

  it('a settled finish stands when its driver leaves; the race ends once nobody is left racing', () => {
    const { g, clock } = game(['A', 'B', 'C']);
    g.input('B', 0, 0, true);
    g.input('C', 0, 2, false);
    while (g.settled.size === 0) stepOnce(g, clock);
    expect(g.over).toBe(false);
    const home = [...g.settled.keys()];
    for (const id of home) expect(g.leave(id)).toEqual([]);
    expect(g.forfeited.size).toBe(0);
    const racing = g.order.filter((id) => g.racing(id));
    // everyone still racing walks out: the race is over with the finishers' places standing
    const events = racing.flatMap((id) => g.leave(id));
    expect(g.over).toBe(true);
    expect(events[events.length - 1]).toEqual({ kind: 'gameOver', loserId: null });
    for (const id of home) expect(g.placeOf(id)).toBe(1);
    expect(g.losers()).toEqual(expect.arrayContaining(racing));
  });

  it('close (no person racing): everyone on the road is placed by where they are now', () => {
    const { g, clock } = game(['A', 'B'], { bots: ['B'], level: 'expert' });
    race(g, clock, SPRINT_COUNTDOWN_MS + 20_000);
    const events = g.close();
    expect(g.over && g.closed).toBe(true);
    expect(events[events.length - 1]).toEqual({ kind: 'gameOver', loserId: null });
    const [a, b] = [g.car('A'), g.car('B')];
    expect(g.winners()).toEqual([b.d > a.d ? 'B' : 'A']);
    expect(g.close()).toEqual([]);
  });
});

describe('Sadak Sprint view and announcer', () => {
  it('shows every car (no road pointer), the countdown, and only settled places while racing', () => {
    const { g, clock } = game(['A', 'B', 'C'], { traffic: 'heavy' });
    const v = g.view();
    expect(v).toMatchObject({ phase: 'countdown', mode: 'normal', tick: 0, length: SPRINT_LENGTHS.short, traffic: 'heavy', startsAt: 1_000_000 + SPRINT_COUNTDOWN_MS, places: {}, endsAt: null, now: 1_000_000 });
    expect(Object.keys(v.cars)).toEqual(['A', 'B', 'C']);
    // Normal: every car on its grid lane with an empty tank and no powers on
    expect(v.cars.A).toEqual(withoutNext(sprintStartCar(sprintStartLane(0, 3), 'normal')));
    expect(v.cars.A).toMatchObject({ fuel: 0, power: null, shield: 0, jump: 0, turbo: 0 });
    // a grid start: one car per lane
    expect(v.start).toEqual({ A: 0, B: 1, C: 2 });
    expect('next' in v.cars.A).toBe(false);
    race(g, clock, SPRINT_COUNTDOWN_MS + 1_000);
    // between timed steps the view still shows the cars at the server step now
    clock.add(120);
    const w = g.view();
    expect(w.phase).toBe('race');
    expect(w.tick).toBe(22);
    expect(w.cars.B.tick).toBe(22);
    expect(w.cars.B.d).toBeGreaterThan(0);
    expect(w.now).toBe(clock.now());
  });

  it('announces the green light, each finish with its time, time up and the result; no line per input', () => {
    const { g } = game();
    const n = (id: string | null) => ({ A: 'Asha', B: 'Ravi' })[id ?? ''] ?? 'Someone';
    const say = (ev: SprintEvent) => sprintModule.describe(g, { kind: 'sprint', ev }, n);
    expect(say({ type: 'go' })).toEqual(['round', 'Go! 🏎️']);
    expect(say({ type: 'finish', playerId: 'A', place: 1, tick: 824 })).toEqual(['finish', 'Asha finishes 1st! 🏁 (41.20 s)']);
    expect(say({ type: 'finish', playerId: 'B', place: 2, tick: 900 })).toEqual(['finish', 'Ravi finishes 2nd! 🏁 (45.00 s)']);
    expect(say({ type: 'timeUp' })).toEqual(['round', "Time's up! The rest are placed by distance"]);
    expect(say({ type: 'input', playerId: 'A', tick: 3 })).toBeNull();
    expect(raceSeconds(1)).toBe('0.05');
  });

  it('module: inputs are live, steps push views, its own move rate, counters from the car', () => {
    const { g, clock } = game();
    const live = sprintModule.live!;
    expect(SPRINT_PUSH_MS).toBe(100);
    expect(live.ms).toBe(SPRINT_PUSH_MS);
    expect(live.is({ kind: 'sprint', ev: { type: 'input', playerId: 'A', tick: 0 } })).toBe(true);
    expect(live.is({ kind: 'sprint', ev: { type: 'go' } })).toBe(false);
    expect(sprintModule.moveRate).toBe(120);
    expect(sprintModule.clock(g)).toBeNull();
    const a = sprintModule.auto(g)!;
    expect(a.quiet).toBeFalsy();
    expect(a.delayMs).toBe(SPRINT_COUNTDOWN_MS);
    const key = sprintModule.turnKey(g);
    g.input('A', 0, 0, true);
    // people's inputs never move the timers' key
    expect(sprintModule.turnKey(g)).toBe(key);
    race(g, clock);
    for (const id of g.order) expect(sprintModule.tallies(g, id)).toEqual({ hits: g.car(id).hits, cans: g.car(id).cans });
    expect(sprintModule.missionCounts({ hits: 3 }, true)).toEqual({});
  });
});

const T0 = new Date('2026-11-28T10:00:00Z').getTime();

/** saved now, restored `downMs` later with the clocks resumed then */
function restartRoom(r: Room, downMs: number, graceMs: number): Room {
  const doc = roomDoc(r, Date.now())!;
  vi.setSystemTime(Date.now() + downMs);
  const back = roomFromDoc(doc);
  resumeRoom(back, doc.savedAt.getTime(), Date.now(), graceMs);
  return back;
}

describe('Sadak Sprint after a server restart', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }));
  afterEach(() => vi.useRealTimers());

  it('a race under way goes back to the line of the same road with a fresh countdown', () => {
    const r = playing('sprint', 2);
    const g = r.plugged as SprintGame;
    sprintModule.move(g, r.members[0].id, { type: 'input', tick: 0, lane: 0, boost: true, gas: true, use: false });
    run(r, 30);
    expect(g.phase).toBe('race');
    expect(g.tick).toBeGreaterThan(100);
    const room = restartRoom(r, 60_000, 3_000);
    const back = room.plugged as SprintGame;
    expect(back.phase).toBe('countdown');
    expect(back.seed).toBe(g.seed);
    expect(back.items).toEqual(g.items);
    expect(back.startsAt).toBe(Date.now() + 3_000);
    expect(back.view()).toMatchObject({ tick: 0, places: {}, endsAt: null });
    for (const id of back.order) {
      expect(back.car(id)).toEqual(sprintStartCar(sprintStartLane(back.order.indexOf(id), back.order.length), 'normal'));
      expect(back.tracks.get(id)!.inputs).toEqual([]);
    }
    run(room, 6_000);
    expect(back.over).toBe(true);
  });

  it('a Super powers race comes back as Super powers: the same road with its cans, full tanks on the line', () => {
    const r = playing('sprint', 2, 0, { mode: 'powers' });
    const g = r.plugged as SprintGame;
    expect(g.mode).toBe('powers');
    run(r, 30);
    const back = restartRoom(r, 60_000, 3_000).plugged as SprintGame;
    expect(back.mode).toBe('powers');
    expect(back.items).toEqual(g.items);
    expect(back.items.some((i) => isSprintPower(i.kind))).toBe(true);
    expect(back.view()).toMatchObject({ phase: 'countdown', mode: 'powers', tick: 0 });
    for (const id of back.order) expect(back.car(id)).toEqual(sprintStartCar(sprintStartLane(back.order.indexOf(id), back.order.length), 'powers'));
  });

  it('a countdown starts again in full after the downtime', () => {
    const r = playing('sprint', 3);
    const back = restartRoom(r, 600_000, 0).plugged as SprintGame;
    expect(back.phase).toBe('countdown');
    expect(back.startsAt).toBe(Date.now() + SPRINT_COUNTDOWN_MS);
  });
});
