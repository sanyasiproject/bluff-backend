import { describe, expect, it } from 'vitest';
import { BOT_STYLES, botDrive, type DriveStyle } from '../src/games/sprint/brain.js';
import { SPRINT_CAP, SprintGame } from '../src/games/sprint/game.js';
import { SPRINT_CRUISE, SPRINT_LENGTHS, sprintCar, sprintStep, sprintTrack, type BotLevel, type SprintLength } from '../src/types.js';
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

/** one car alone on a road: it decides every `every` steps; with `lag`, what it sees now is acted on that many steps later */
function solo(seed: number, length: number, style: DriveStyle, rand: () => number, every = 4, lag = 0): number {
  const items = sprintTrack(seed, length, false);
  const c = sprintCar();
  const cap = Math.ceil((SPRINT_CAP * length) / SPRINT_CRUISE);
  let ctl = { lane: 1, boost: false };
  let pending: { at: number; lane: number; boost: boolean } | null = null;
  while (c.finish === null && c.tick < cap) {
    if (c.tick % every === 0) {
      if (lag === 0) ctl = botDrive(items, length, c, style, seed ^ 0x5bd1, rand);
      else {
        // it can't react before `lag` steps: plan from where the car will be by then
        const ahead = { ...c };
        for (let k = 0; k < lag; k++) sprintStep(items, length, ahead, ctl.lane, ctl.boost);
        pending = { at: c.tick + lag, ...botDrive(items, length, ahead, style, seed ^ 0x5bd1, rand) };
      }
    }
    if (pending && pending.at <= c.tick) {
      ctl = { lane: pending.lane, boost: pending.boost };
      pending = null;
    }
    sprintStep(items, length, c, ctl.lane, ctl.boost);
  }
  return c.finish ?? cap;
}

describe('Sadak Sprint bots', () => {
  it('race to the end hundreds of times without errors (2 to 4 bots, every level, length and road)', () => {
    const levels: BotLevel[] = ['normal', 'hard', 'expert'];
    const lengths: SprintLength[] = ['short', 'short', 'normal'];
    let races = 0;
    for (let i = 0; i < 200; i++) {
      const n = 2 + (i % 3);
      const ids = Array.from({ length: n }, (_, k) => `b${k}`);
      const config = { ...parseConfig({ decks: 1, bluffRule: 'one', game: 'sprint', opts: { length: lengths[i % 3], traffic: i % 2 ? 'heavy' : 'normal' } }), botLevel: levels[Math.floor(i / 3) % 3] };
      let t = 5_000_000;
      const r = rng(i + 1);
      const g = new SprintGame(ids, config, (m) => Math.floor(r() * m), ids, () => t, r);
      while (!g.over) {
        const s = g.nextStep()!;
        t = Math.max(t, s.at);
        s.run();
      }
      races++;
      expect(g.aborted).toBe(false);
      expect(g.winners().length).toBeGreaterThanOrEqual(1);
      for (const id of ids) {
        const c = g.car(id);
        expect(c.finish, `race ${i} ${id}`).not.toBeNull();
        expect(c.finish!).toBeLessThan(g.capTick);
        expect(g.placeOf(id)).toBeGreaterThanOrEqual(1);
        const ticks = g.tracks.get(id)!.inputs.map((x) => x.tick);
        expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
      }
    }
    expect(races).toBe(200);
  }, 120_000);

  it('levels are clearly ordered by finish time, and a careful person beats Normal', () => {
    const length = SPRINT_LENGTHS.normal;
    const tracks = Array.from({ length: 60 }, (_, i) => 2_000 + i * 31);
    const avg = (style: DriveStyle, every = 4, lag = 0) => {
      const r = rng(9);
      return tracks.reduce((s, seed) => s + solo(seed, length, style, r, every, lag), 0) / tracks.length;
    };
    const normal = avg(BOT_STYLES.normal);
    const hard = avg(BOT_STYLES.hard);
    const expert = avg(BOT_STYLES.expert);
    // a careful person: looks well ahead, misses 8 % of rows, nitro on clear road, 300 ms between choices, 250 ms to react
    const person = avg({ look: 24, miss: 0.08, can: 500, nitro: 'clear' }, 6, 5);
    // steps at 20 a second: Expert at least 0.5 s ahead of Hard, Hard at least 2 s ahead of Normal
    expect(hard - expert).toBeGreaterThan(10);
    expect(normal - hard).toBeGreaterThan(40);
    expect(normal - person).toBeGreaterThan(40);
    // and nobody comes close to the no-hit nitro-all-the-way time
    expect(expert).toBeGreaterThan(length / 230);
  }, 120_000);
});
