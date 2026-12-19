import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/raatbazaar/brain.js';
import { RaatBazaarGame } from '../src/games/raatbazaar/game.js';
import { raatbazaarModule } from '../src/games/raatbazaar/module.js';
import { mulberry32 } from '../src/rand.js';
import { RAAT_MINUTES, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (botLevel: BotLevel, opts: object = {}) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'raatbazaar', opts }), botLevel });
const intOf = (seed: number) => {
  const r = mulberry32(seed);
  return (n: number) => Math.floor(r() * n);
};

/** an all-bot game on a moved clock, played to the end through the game's own timed steps */
function botGame(players: number, level: BotLevel, seed: number, opts: object = {}) {
  const ids = Array.from({ length: players }, (_, i) => `B${i}`);
  const clock = { t: 0 };
  const g = new RaatBazaarGame(ids, cfg(level, opts), intOf(seed), ids, mulberry32(seed * 31 + 1), () => clock.t);
  let steps = 0;
  for (let s = g.nextStep(); s && steps < 2_000; s = g.nextStep(), steps++) {
    clock.t = Math.max(clock.t, s.at);
    const ev = s.run();
    // bots always lock before the deadline: no stand-ins
    for (const e of ev) if (e.kind === 'raatbazaar' && e.ev.type === 'lock') expect(e.ev.auto).toBe(false);
  }
  return g;
}

/** seats at different levels (no bots in the game: each seat's orders come from its own level's brain every minute) */
function mixed(levels: BotLevel[], seed: number, opts: object = {}): number[] {
  const ids = levels.map((_, i) => `P${i}`);
  const clock = { t: 0 };
  const g = new RaatBazaarGame(ids, cfg('normal', { markets: 1, ...opts }), intOf(seed), [], mulberry32(seed + 5), () => clock.t);
  for (let n = 0; !g.over && n < 500; n++) {
    if (g.nextAt === null) {
      ids.forEach((id, i) => {
        g.orders.set(id, decide(g.view(id, true), id, levels[i], mulberry32(seed * 7 + n + i)));
        g.locked.add(id);
      });
    }
    const s = g.nextStep()!;
    clock.t = Math.max(clock.t, s.at);
    s.run();
  }
  expect(g.over).toBe(true);
  return ids.map((id) => g.scores.get(id)!);
}

/** one seat at `strong` against the rest at `weak`, the strong seat moving round the table: games it outscores the weak average, and both averages */
function oneAgainst(strong: BotLevel, weak: BotLevel, players: number, seeds: number, opts: object = {}) {
  let wins = 0;
  let games = 0;
  let s = 0;
  let w = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    for (let at = 0; at < players; at++) {
      const lv = Array.from({ length: players }, (_, i) => (i === at ? strong : weak));
      const sc = mixed(lv, seed * 13 + at, opts);
      const rest = sc.filter((_, i) => i !== at);
      const avg = rest.reduce((a, b) => a + b, 0) / rest.length;
      s += sc[at];
      w += avg;
      games++;
      if (sc[at] > avg) wins++;
    }
  }
  return { wins, games, strong: Math.round(s / games), weak: Math.round(w / games) };
}

describe('Raat Bazaar bots', () => {
  it.each([2, 3, 4, 5])('%i bots finish 60 games across levels and options, every stall paid by the rule', (players) => {
    const levels: BotLevel[] = ['normal', 'hard', 'expert'];
    for (let seed = 1; seed <= 60; seed++) {
      const level = levels[seed % 3];
      const opts = { markets: seed % 4 === 0 ? 3 : 1, advanced: seed % 2 === 0 };
      const g = botGame(players, level, seed, opts);
      expect(g.over).toBe(true);
      expect(g.market).toBe(opts.markets);
      expect(g.minute).toBeLessThanOrEqual(RAAT_MINUTES);
      expect(g.winners().length).toBeGreaterThanOrEqual(1);
      expect(Object.keys(g.view('B0', true).places)).toHaveLength(players);
      const total = [...g.scores.values()].reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThan(0);
    }
  }, 120_000);

  it('Hard beats Normal and Expert beats Hard head to head (seats swapped, same maps)', () => {
    const duel = (a: BotLevel, b: BotLevel) => {
      let wins = 0;
      for (let seed = 1; seed <= 30; seed++) {
        const x = mixed([a, b], seed);
        const y = mixed([b, a], seed);
        if (x[0] > x[1]) wins++;
        if (y[1] > y[0]) wins++;
      }
      return wins;
    };
    const hn = duel('hard', 'normal');
    const eh = duel('expert', 'hard');
    console.log(`2 players, 60 games: hard beats normal ${hn}, expert beats hard ${eh}`);
    expect(hn).toBeGreaterThanOrEqual(50);
    expect(eh).toBeGreaterThanOrEqual(42);
  }, 120_000);

  it('one stronger bot outscores a table of weaker ones (3 and 5 players, setup stalls too)', () => {
    for (const [players, opts] of [[3, {}], [5, {}], [3, { advanced: true }]] as [number, object][]) {
      const hn = oneAgainst('hard', 'normal', players, 8, opts);
      const eh = oneAgainst('expert', 'hard', players, 8, opts);
      console.log(`${players} players ${JSON.stringify(opts)}: hard vs normal ${JSON.stringify(hn)}, expert vs hard ${JSON.stringify(eh)}`);
      expect(hn.strong).toBeGreaterThan(hn.weak);
      expect(hn.wins / hn.games).toBeGreaterThan(0.7);
      expect(eh.strong).toBeGreaterThan(eh.weak);
      expect(eh.wins / eh.games).toBeGreaterThan(0.55);
    }
  }, 180_000);

  it('a bot decides from its own view only: rivals\' orders never change its choice', () => {
    const ids = ['A', 'B'];
    const g = new RaatBazaarGame(ids, cfg('expert'), intOf(9), [], mulberry32(2), () => 0);
    const before = decide(g.view('A', true), 'A', 'expert', () => 0.5);
    g.setOrder('B', 0, g.stalls[0].node);
    g.setOrder('B', 1, g.stalls[1].node);
    expect(decide(g.view('A', true), 'A', 'expert', () => 0.5)).toEqual(before);
  });

  it('botMove steps toward the brain\'s orders, then locks', () => {
    const g = new RaatBazaarGame(['A', 'B'], cfg('hard'), intOf(4), [], mulberry32(3), () => 0);
    let guard = 0;
    for (;;) {
      const m = raatbazaarModule.botMove(g, 'A', 'normal', () => 0.5) as { type: string };
      raatbazaarModule.move(g, 'A', m);
      if (m.type === 'lock' || guard++ > 3) break;
    }
    expect(g.isLocked('A')).toBe(true);
    expect(g.view('A', true).myOrders!.every((o) => o !== null)).toBe(true);
  });

  it('an Expert decision stays quick on the biggest market', () => {
    const ids = ['A', 'B', 'C', 'D', 'E'];
    const g = new RaatBazaarGame(ids, cfg('expert', { advanced: true }), intOf(5), [], mulberry32(1), () => 0);
    const t0 = performance.now();
    for (const id of ids) decide(g.view(id, true), id, 'expert', Math.random);
    expect((performance.now() - t0) / ids.length).toBeLessThan(60);
  });
});
