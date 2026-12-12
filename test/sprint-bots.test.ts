import { describe, expect, it } from 'vitest';
import { BOT_STYLES, botDrive, type DriveControls, type DriveStyle } from '../src/games/sprint/brain.js';
import { SPRINT_CAP, SprintGame } from '../src/games/sprint/game.js';
import { SPRINT_BOOST, SPRINT_CRUISE, SPRINT_GAS, SPRINT_LENGTHS, SPRINT_POWERS, sprintCar, sprintStartCar, sprintStep, sprintTrack, type BotLevel, type SprintCar, type SprintHeld, type SprintItem, type SprintLength, type SprintMode } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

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

/** one car alone on a road of a race type: it decides every `every` steps; with `lag`, what it sees now is acted on that many steps later */
function solo(seed: number, length: number, style: DriveStyle, rand: () => number, mode: SprintMode, every = 4, lag = 0): number {
  const items = sprintTrack(seed, length, false, mode === 'powers');
  const c = sprintStartCar(1, mode);
  const cap = Math.ceil((SPRINT_CAP * length) / SPRINT_CRUISE);
  let ctl: DriveControls = { lane: 1, boost: false, gas: false, use: false };
  let pending: (DriveControls & { at: number }) | null = null;
  while (c.finish === null && c.tick < cap) {
    if (c.tick % every === 0) {
      if (lag === 0) ctl = botDrive(items, length, c, style, seed ^ 0x5bd1, rand);
      else {
        // it can't react before `lag` steps: plan from where the car will be by then
        const ahead = { ...c };
        for (let k = 0; k < lag; k++) sprintStep(items, length, ahead, ctl.lane, ctl.boost, ctl.gas);
        pending = { at: c.tick + lag, ...botDrive(items, length, ahead, style, seed ^ 0x5bd1, rand) };
      }
    }
    if (pending && pending.at <= c.tick) {
      ctl = pending;
      pending = null;
    }
    sprintStep(items, length, c, ctl.lane, ctl.boost, ctl.gas, ctl.use);
    // Power is pressed on one step only
    ctl = { ...ctl, use: false };
  }
  return c.finish ?? cap;
}

describe('Sadak Sprint bots', () => {
  it('race to the end hundreds of times without errors (2 to 4 bots, every level, length, road and race type)', () => {
    const levels: BotLevel[] = ['normal', 'hard', 'expert'];
    const lengths: SprintLength[] = ['short', 'short', 'normal'];
    let races = 0;
    const used = { gas: 0, power: 0 };
    for (let i = 0; i < 200; i++) {
      const n = 2 + (i % 3);
      const ids = Array.from({ length: n }, (_, k) => `b${k}`);
      const mode = Math.floor(i / 9) % 2 ? 'powers' : 'normal';
      const config = { ...parseConfig({ decks: 1, bluffRule: 'one', game: 'sprint', opts: { length: lengths[i % 3], traffic: i % 2 ? 'heavy' : 'normal', mode } }), botLevel: levels[Math.floor(i / 3) % 3] };
      let t = 5_000_000;
      const r = rng(i + 1);
      const g = new SprintGame(ids, config, (m) => Math.floor(r() * m), ids, () => t, r);
      while (!g.over) {
        const s = g.nextStep()!;
        t = Math.max(t, s.at);
        s.run();
      }
      races++;
      expect(g.mode).toBe(mode);
      expect(g.aborted).toBe(false);
      expect(g.winners().length).toBeGreaterThanOrEqual(1);
      for (const id of ids) {
        const c = g.car(id);
        expect(c.finish, `race ${i} ${id}`).not.toBeNull();
        expect(c.finish!).toBeLessThan(g.capTick);
        expect(g.placeOf(id)).toBeGreaterThanOrEqual(1);
        const inputs = g.tracks.get(id)!.inputs;
        const ticks = inputs.map((x) => x.tick);
        expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
        used.gas += inputs.filter((x) => x.gas).length;
        used.power += inputs.filter((x) => x.use).length;
        // no Power in a Normal race
        if (mode === 'normal') expect(inputs.some((x) => x.use)).toBe(false);
      }
    }
    expect(races).toBe(200);
    expect(used.gas).toBeGreaterThan(1_000);
    expect(used.power).toBeGreaterThan(100);
  }, 120_000);

  it('levels are clearly ordered by finish time, and a careful person beats Normal, in both race types', () => {
    const length = SPRINT_LENGTHS.normal;
    const tracks = Array.from({ length: 60 }, (_, i) => 2_000 + i * 31);
    const times = (mode: SprintMode) => {
      const avg = (style: DriveStyle, every = 4, lag = 0) => {
        const r = rng(9);
        return tracks.reduce((s, seed) => s + solo(seed, length, style, r, mode, every, lag), 0) / tracks.length;
      };
      // a careful person: looks well ahead, misses 8 % of rows, Gas and Power unless they cost a hit, Nitro on clear road, 300 ms between choices, 250 ms to react
      const person: DriveStyle = { look: 24, miss: 0.08, can: 500, gas: 'even', nitro: 'clear', power: 'even' };
      return { normal: avg(BOT_STYLES.normal), hard: avg(BOT_STYLES.hard), expert: avg(BOT_STYLES.expert), person: avg(person, 6, 5) };
    };
    const plain = times('normal');
    const powers = times('powers');
    for (const [mode, { normal, hard, expert, person }] of Object.entries({ normal: plain, powers })) {
      // steps at 20 a second: Expert at least 0.5 s ahead of Hard, Hard at least 2 s ahead of Normal
      expect(hard - expert, mode).toBeGreaterThan(10);
      expect(normal - hard, mode).toBeGreaterThan(40);
      expect(normal - person, mode).toBeGreaterThan(40);
      // and nobody comes close to the no-hit nitro-all-the-way time
      expect(expert, mode).toBeGreaterThan(length / SPRINT_BOOST);
    }
    // every level makes use of the powers: faster in Super powers than in Normal
    for (const k of ['normal', 'hard', 'expert', 'person'] as const) expect(powers[k], k).toBeLessThan(plain[k] - 40);
  }, 120_000);

  it('drive over cans, hold Gas on clear road, and use a kept power sensibly', () => {
    const length = SPRINT_LENGTHS.normal;
    /** a bot from the middle lane at cruising speed (every row seen), deciding every 4 steps, until 10 m past the road */
    const drive = (road: SprintItem[], level: BotLevel, power: SprintHeld | null = null, rand = () => 0.5) => {
      const c: SprintCar = { ...sprintCar(1, 0), d: 10_000, speed: SPRINT_CRUISE, power };
      const style = { ...BOT_STYLES[level], miss: 0 };
      let ctl: DriveControls = { lane: 1, boost: false, gas: false, use: false };
      let top = 0;
      let pressed = 0;
      while (c.d < road[road.length - 1].at + 1_000) {
        if (c.tick % 4 === 0) ctl = botDrive(road, length, c, style, 1, rand);
        if (ctl.use) pressed++;
        sprintStep(road, length, c, ctl.lane, ctl.boost, ctl.gas, ctl.use);
        ctl = { ...ctl, use: false };
        top = Math.max(top, c.speed);
      }
      return { car: c, top, pressed };
    };
    // a whole row blocked (never on a real road): only a power gets through
    const wall: SprintItem[] = [0, 1, 2].map((lane): SprintItem => ({ at: 16_000, lane, kind: 'cone' }));
    // one free lane: dodge it
    const row: SprintItem[] = [{ at: 16_000, lane: 1, kind: 'cone' }, { at: 16_000, lane: 2, kind: 'pit' }];
    for (const level of ['normal', 'hard', 'expert'] as BotLevel[]) {
      for (const kind of SPRINT_POWERS) expect(drive([{ at: 13_000, lane: 0, kind }], level).car.cans, `${level} ${kind}`).toBe(1);
      // Gas on clear road (a sloppy driver's 0.5 is under its odds too)
      expect(drive([{ at: 30_000, lane: 0, kind: 'cone' }], level).top, level).toBe(SPRINT_GAS);
      if (level === 'normal') continue;
      for (const power of ['shield', 'jump'] as const) {
        // a hit it can't dodge: the power takes it
        expect(drive(wall, level, power).car, `${level} ${power} wall`).toMatchObject({ hits: 0, power: null });
        // one it can: around it, the power kept
        expect(drive(row, level, power).car, `${level} ${power} row`).toMatchObject({ hits: 0, power });
      }
      // Turbo on clear road: top speed with an empty tank
      const turbo = drive([{ at: 30_000, lane: 0, kind: 'cone' }], level, 'turbo');
      expect(turbo.car.power, level).toBeNull();
      expect(turbo.top, level).toBe(SPRINT_BOOST);
    }
    // a sloppy driver presses Power now and then, whatever the road
    const r = rng(3);
    const sloppy = drive([{ at: 30_000, lane: 0, kind: 'cone' }], 'normal', 'shield', r);
    expect(sloppy.car.power).toBeNull();
    expect(sloppy.pressed).toBe(1);
  });
});
