import { describe, expect, it } from 'vitest';
import { ANK_BOT, botAnswer } from '../src/games/ank/brain.js';
import { AnkGame } from '../src/games/ank/game.js';
import { ankModule } from '../src/games/ank/module.js';
import { solve } from '../src/games/ank/solver.js';
import { mulberry32 } from '../src/rand.js';
import { ankRun, type AnkStep, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (botLevel: BotLevel, opts: object = {}) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'ank', opts }), botLevel });
const intOf = (seed: number) => {
  const r = mulberry32(seed);
  return (n: number) => Math.floor(r() * n);
};

/** an all-bot game played to the end on a moved clock; every locked answer is checked against the round's numbers */
function botGame(players: number, level: BotLevel, seed: number, opts: object = {}) {
  const ids = Array.from({ length: players }, (_, i) => `B${i}`);
  const clock = { t: 0 };
  const g = new AnkGame(ids, cfg(level, opts), intOf(seed), ids, mulberry32(seed * 31 + 1), () => clock.t);
  let steps = 0;
  for (let s = g.nextStep(); s && steps < 500; s = g.nextStep(), steps++) {
    clock.t = Math.max(clock.t, s.at);
    s.run();
  }
  for (const r of g.history) {
    for (const id of ids) {
      const a = r.answers[id]!;
      const run = ankRun(r.nums, a.steps);
      if (run.error !== null || run.values[a.answer] !== a.value) throw new Error(`bad bot answer ${JSON.stringify(a)}`);
    }
  }
  return g;
}

describe('Ank Nishana bots', () => {
  it.each([2, 3, 4, 5, 8])('%i bots finish 200 games, every answer a real step list', (players) => {
    const levels: BotLevel[] = ['normal', 'hard', 'expert'];
    for (let seed = 1; seed <= 200; seed++) {
      const g = botGame(players, levels[seed % 3], seed, seed % 2 ? {} : { large: 1 + (seed % 4 > 1 ? 1 : 0), time: 45 });
      expect(g.over).toBe(true);
      expect(g.history).toHaveLength(5);
      expect(g.winners()).toHaveLength(1);
      expect(g.places).toHaveLength(players);
      // every bot locked before time ran out, so every round ended early
      for (const r of g.history) expect(Object.values(r.answers).every((a) => a !== null && a.ms < g.roundMs)).toBe(true);
    }
  }, 120_000);

  it('Expert scores more than Normal in at least 80 of 100 games on the same numbers', () => {
    let wins = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const e = botGame(2, 'expert', seed);
      const n = botGame(2, 'normal', seed);
      expect(e.history.map((r) => r.target)).toEqual(n.history.map((r) => r.target));
      if (e.scores.get('B0')! > n.scores.get('B0')!) wins++;
    }
    expect(wins).toBeGreaterThanOrEqual(80);
  }, 60_000);

  it('locks at the level’s share of the round and is exact about as often as its level says', () => {
    for (const level of ['normal', 'hard', 'expert'] as BotLevel[]) {
      const r = mulberry32(77);
      let exact = 0;
      const nums = [100, 75, 6, 5, 3, 2];
      const s = solve(nums);
      for (let k = 0; k < 400; k++) {
        const target = 101 + Math.floor(r() * 899);
        if (!s.values.has(target)) continue;
        const a = botAnswer(nums, target, level, r, s);
        const lv = ANK_BOT[level];
        expect(a.share >= lv.lock[0] && a.share <= lv.lock[1]).toBe(true);
        const d = Math.abs(a.value - target);
        if (d === 0) exact++;
        else if (level === 'hard') expect(d).toBeLessThanOrEqual(6);
        else if (level === 'normal') expect(d).toBeLessThanOrEqual(15);
      }
      const rate = exact / 400;
      expect(Math.abs(rate - ANK_BOT[level].exact)).toBeLessThan(0.12);
    }
  });

  it("'hard' botMove is the same every time for the same random source, and fast", () => {
    const clock = { t: 0 };
    const g = new AnkGame(['P', 'B'], cfg('hard'), intOf(4), ['B'], mulberry32(5), () => clock.t);
    clock.t = g.startsAt;
    g.nextStep()!.run();
    // a different solve first, so the timing includes the bot's own search
    solve([1, 2, 3, 4, 5, 6]);
    const t = performance.now();
    const a = ankModule.botMove(g, 'B', 'hard', mulberry32(9)) as { steps: AnkStep[]; answer: number; round: number };
    expect(performance.now() - t).toBeLessThan(50);
    expect(ankModule.botMove(g, 'B', 'hard', mulberry32(9))).toEqual(a);
    expect(a.round).toBe(1);
    expect(ankRun(g.nums, a.steps).error).toBeNull();
    // the person can lock the bot's answer as their own
    expect(ankModule.move(g, 'P', a)).toEqual([{ kind: 'ank', ev: { type: 'lock', playerId: 'P' } }]);
  });

  it('bots answer only from their own view: the numbers and target, never others’ answers', () => {
    const clock = { t: 0 };
    const g = new AnkGame(['P', 'B'], cfg('expert'), intOf(8), ['B'], mulberry32(3), () => clock.t);
    // in the countdown the view has no numbers, so the bot has nothing to work with
    expect(g.view('B', true).nums).toEqual([]);
    expect(ankModule.botMove(g, 'B', 'expert', mulberry32(1))).toEqual({ type: 'submit', round: 1, steps: [], answer: 0 });
    clock.t = g.startsAt;
    g.nextStep()!.run();
    const before = ankModule.botMove(g, 'B', 'expert', mulberry32(1));
    const v = g.view('B', true);
    const own = botAnswer(v.nums, v.target, 'expert', mulberry32(1));
    expect(before).toEqual({ type: 'submit', round: 1, steps: own.steps, answer: own.answer });
    // P locks: B's view shows only a tick, and B's answer does not change
    ankModule.move(g, 'P', { type: 'submit', round: 1, steps: [], answer: 0 });
    expect(g.view('B', true).mine).toBeNull();
    expect(ankModule.botMove(g, 'B', 'expert', mulberry32(1))).toEqual(before);
    // the planned lock came from the same view: steps that build a real value
    const plan = g.botPlans.get('B')!;
    expect(ankRun(g.nums, plan.steps).error).toBeNull();
  });
});
