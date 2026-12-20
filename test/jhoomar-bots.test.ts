import { describe, expect, it } from 'vitest';
import { decide, JHOOMAR_BOT } from '../src/games/jhoomar/brain.js';
import { JhoomarGame } from '../src/games/jhoomar/game.js';
import { jhoomarModule } from '../src/games/jhoomar/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'jhoomar', opts });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plays one game to the end; every snip is checked legal before it is played */
function playOut(ids: string[], levels: BotLevel[], seed: number, opts: Record<string, string> = {}): { g: JhoomarGame; worst: number } {
  const r = mulberry32(seed);
  const g = new JhoomarGame(ids, cfg(opts), (m) => Math.floor(r() * m));
  let worst = 0;
  while (!g.over) {
    const id = g.turnId!;
    const t0 = performance.now();
    const m = decide(g, id, levels[ids.indexOf(id)], r);
    worst = Math.max(worst, performance.now() - t0);
    expect(g.legalFor(id)).toContain(m.thread);
    jhoomarModule.move(g, id, m);
    if (g.moves > 400) throw new Error('too many snips');
  }
  return { g, worst };
}

describe('Jhoomar bots finish games', () => {
  it.each([2, 3, 4, 5])('%i players: 60 games of every level mix end with places for all', (n) => {
    const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
    for (let seed = 1; seed <= 60; seed++) {
      const levels = ids.map((_, i) => LEVELS[(seed + i) % 3]);
      const { g } = playOut(ids, levels, seed);
      const v = g.view('A');
      expect(v.over).toBe(true);
      expect(v.turnId).toBeNull();
      expect(Object.keys(v.places).sort()).toEqual(ids);
      expect(Math.min(...Object.values(v.places))).toBe(1);
      // nobody can snip at the end
      for (const id of ids) expect(g.over || g.legalFor(id).length === 0).toBe(true);
      const top = Math.max(...Object.values(v.scores));
      expect(g.winners().every((id) => v.scores[id] === top)).toBe(true);
    }
  }, 120_000);

  it('Last cut: 60 games end with the last cutter first', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { g } = playOut(['A', 'B'], [LEVELS[seed % 3], LEVELS[(seed + 1) % 3]], seed, { duel: 'lastcut' });
      expect(g.winners()).toEqual([g.lastSnipper]);
      expect(g.view('A').places[g.lastSnipper!]).toBe(1);
    }
  }, 60_000);
});

describe('Jhoomar bot levels', () => {
  /** wins (a shared first counts half) for `a` against `b`, seats swapped every game */
  function duel(a: BotLevel, b: BotLevel, games: number, seed0: number, opts: Record<string, string> = {}): number {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = seed % 2 ? ['X', 'Y'] : ['Y', 'X'];
      const { g } = playOut(ids, ids.map((id) => (id === 'X' ? a : b)), seed + seed0, opts);
      const won = g.winners();
      if (won.includes('X')) wins += 1 / won.length;
    }
    return wins;
  }

  /** wins for one `a` seat against `b` in the other seats of a 3-player game */
  function party(a: BotLevel, b: BotLevel, games: number, seed0: number): number {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const ids = ['X', 'Y', 'Z'];
      const rot = seed % 3;
      const order = [...ids.slice(rot), ...ids.slice(0, rot)];
      const { g } = playOut(order, order.map((id) => (id === 'X' ? a : b)), seed + seed0);
      const won = g.winners();
      if (won.includes('X')) wins += 1 / won.length;
    }
    return wins;
  }

  it('Hard beats Normal, and Expert beats Hard, in two-player games', () => {
    const hn = duel('hard', 'normal', 100, 1000);
    const eh = duel('expert', 'hard', 100, 2000);
    console.log('jhoomar duel hard-normal', hn, 'expert-hard', eh);
    expect(hn).toBeGreaterThanOrEqual(60);
    expect(eh).toBeGreaterThanOrEqual(55);
  }, 120_000);

  it('Expert wins more than its share against two Normals', () => {
    const w = party('expert', 'normal', 60, 3000);
    console.log('jhoomar party expert vs 2 normal', w);
    expect(w).toBeGreaterThan(30);
  }, 120_000);

  it('Last cut: Expert beats Normal', () => {
    const w = duel('expert', 'normal', 60, 4000, { duel: 'lastcut' });
    console.log('jhoomar lastcut expert-normal', w);
    expect(w).toBeGreaterThanOrEqual(40);
  }, 120_000);

  it('Expert thinks within its time, 2 to 5 players', () => {
    let worst = 0;
    for (const n of [2, 3, 4, 5]) {
      const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
      worst = Math.max(worst, playOut(ids, ids.map(() => 'expert' as BotLevel), n).worst);
    }
    console.log('jhoomar expert worst ms', worst);
    expect(worst).toBeLessThan(JHOOMAR_BOT.expert.ms + 80);
  }, 60_000);
});

describe('Jhoomar 2v2 bots', () => {
  const tcfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'jhoomar', teams: true });
  /** one 2v2 game to the end; every snip is checked legal before it is played */
  function teamOut(levels: BotLevel[], seed: number): { g: JhoomarGame; worst: number } {
    const ids = ['A', 'B', 'C', 'D'];
    const r = mulberry32(seed);
    const g = new JhoomarGame(ids, tcfg(), (m) => Math.floor(r() * m));
    let worst = 0;
    while (!g.over) {
      const id = g.turnId!;
      const t0 = performance.now();
      const m = decide(g, id, levels[ids.indexOf(id)], r);
      worst = Math.max(worst, performance.now() - t0);
      expect(g.legalFor(id)).toContain(m.thread);
      jhoomarModule.move(g, id, m);
      if (g.moves > 400) throw new Error('too many snips');
    }
    return { g, worst };
  }

  it('30 games of every level mix end with the higher team winning together, in its time', () => {
    let worst = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const { g, worst: w } = teamOut([0, 1, 2, 3].map((i) => LEVELS[(seed + i) % 3]), seed);
      worst = Math.max(worst, w);
      const [a, b] = g.view('A').teamScores!;
      expect(g.winners()).toEqual(a === b ? ['A', 'C', 'B', 'D'] : a > b ? ['A', 'C'] : ['B', 'D']);
    }
    expect(worst).toBeLessThan(JHOOMAR_BOT.expert.ms + 80);
  }, 120_000);

  it('Hard and Expert never drop their own team’s beads for a rival bead', () => {
    for (const level of ['hard', 'expert'] as BotLevel[]) {
      const g = new JhoomarGame(['A', 'B', 'C', 'D'], tcfg(), () => 0);
      // team 0 chain: ceiling - 0 - 1 - 2 - 3 (team 1); ceiling - 5 (team 0) - 4 (team 1)
      g.beads = [0, 0, 0, 1, 1, 0].map((owner, cell) => ({ cell, owner, alive: true }));
      g.threads = [[-1, 0], [0, 1], [1, 2], [2, 3], [-1, 5], [5, 4]].map(([a, b]) => ({ a, b, alive: true }));
      // C (seat 2) plays team 0's colour: its partner A's beads are its own
      g.turnId = 'C';
      const { thread } = decide(g, 'C', level, () => 0.5);
      // only the two snips that drop a single rival bead
      expect([3, 5]).toContain(thread);
    }
  });
});
