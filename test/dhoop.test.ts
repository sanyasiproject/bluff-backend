import { describe, expect, it } from 'vitest';
import { DhoopGame } from '../src/games/dhoop/game.js';
import { dhoopModule, parseDhoopMove } from '../src/games/dhoop/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { DHOOP_LOCK_MS, DHOOP_PHASES, DHOOP_TARIFF, dhoopStarts, type DhoopAction } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'dhoop' });
const name = (id: string | null) => id ?? '?';
let clock = 1000;
const fresh = (players = ['A', 'B'], bots: string[] = []) => new DhoopGame(players, cfg(), () => 0, bots, () => clock);
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const dhoopEvs = (events: GameEvent[]) => events.flatMap((e) => (e.kind === 'dhoop' ? [e.ev] : []));
const at = (r: number, c: number, size = 7) => r * size + c;
const plant = (cell: number): DhoopAction => ({ kind: 'plant', cell });
const grow = (cell: number): DhoopAction => ({ kind: 'grow', cell });
const sell = (cell: number): DhoopAction => ({ kind: 'sell', cell });
/** an empty park with these pieces: [seat, cell, height] */
const lay = (g: DhoopGame, pieces: [number, number, number][]) => {
  g.owner = g.owner.map(() => -1);
  g.height = g.height.map(() => 0);
  for (const [s, c, h] of pieces) {
    g.owner[c] = s;
    g.height[c] = h;
  }
};
const waitAll = (g: DhoopGame) => g.waiting().flatMap((id) => g.lock(id, []));

describe('Dhoop Chhaon setup', () => {
  it('a 7 x 7 park at 2-3, 8 x 8 at 4-5; an array and a pole each, 4 sunshine, tariff 20, a lock-in phase open', () => {
    for (const n of [2, 3, 4, 5]) {
      const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
      const v = fresh(ids).view('A', true);
      expect(v.size).toBe(n <= 3 ? 7 : 8);
      expect(v.owner).toHaveLength(v.size * v.size);
      dhoopStarts(n).forEach((s, seat) => {
        expect([v.owner[s.array], v.height[s.array], v.owner[s.pole], v.height[s.pole]]).toEqual([seat, 2, seat, 0]);
      });
      expect(v.owner.filter((o) => o >= 0)).toHaveLength(2 * n);
      expect(Object.values(v.sun)).toEqual(ids.map(() => 4));
      expect([v.tariff, v.phase, v.phases, v.moves, v.over]).toEqual([DHOOP_TARIFF, 0, DHOOP_PHASES, 0, false]);
      expect(v.lock).toEqual({ locked: [], endsAt: clock + DHOOP_LOCK_MS, now: clock });
      expect(v.myLock).toBeNull();
    }
  });
});

describe('Dhoop Chhaon locks', () => {
  it('checks every action on the board after the ones before it, and the total against sunshine', () => {
    const g = fresh();
    // A: array at (5,1), pole at (4,1); B: array at (1,5), pole at (2,5)
    expect(err(() => g.lock('A', [grow(at(5, 1))]))).toBe('Not enough sunshine');
    expect(err(() => g.lock('A', [plant(at(0, 6))]))).toBe('Plant on an empty cell near your pieces');
    expect(err(() => g.lock('A', [grow(at(1, 5))]))).toBe('Grow one of your pieces below a tower');
    expect(err(() => g.lock('A', [sell(at(5, 1))]))).toBe('Sell one of your towers');
    expect(err(() => g.lock('A', [plant(at(3, 1)), grow(at(3, 1))]))).toBe('Two actions on one cell');
    expect(err(() => g.lock('A', [plant(at(3, 1)), plant(at(3, 2)), plant(at(3, 3))]))).toBe('At most 2 actions a phase');
    // a pole costs my poles (1), the second costs 2 on the board after the first: 3 of 4
    expect(err(() => g.lock('A', [plant(at(3, 1)), grow(at(4, 1)), plant(at(3, 2))]))).toBe('At most 2 actions a phase');
    // the second pole may be planted in range of the first
    expect(err(() => g.lock('A', [plant(at(3, 2)), plant(at(1, 2))]))).toBeNull();
    expect(g.locks.A.map((a) => a.cost)).toEqual([1, 2]);
    expect(err(() => g.lock('A', []))).toBe('Already locked');
  });

  it('a second grow to the same height costs one more', () => {
    const g = fresh();
    lay(g, [[0, at(4, 1), 0], [0, at(4, 3), 0], [1, at(1, 5), 2]]);
    g.sun.A = 3;
    // pole to panel: 1 + my panels (0), then 1 + 1
    expect(err(() => g.lock('A', [grow(at(4, 1)), grow(at(4, 3))]))).toBeNull();
    expect(g.locks.A.map((a) => a.cost)).toEqual([1, 2]);
  });

  it('only my own lock shows: others and watchers see who locked, never what', () => {
    const g = fresh(['A', 'B', 'C']);
    g.lock('A', [plant(at(3, 1))]);
    expect(g.view('A', true).myLock).toEqual([plant(at(3, 1))]);
    expect(g.view('B', true).myLock).toBeNull();
    expect(g.view('W', false).myLock).toBeNull();
    expect(g.view('B', true).lock.locked).toEqual(['A']);
    expect(JSON.stringify(g.view('B', true))).not.toContain('"plant"');
  });

  it('the phase resolves once every seat has locked; sunshine comes after the actions', () => {
    const g = fresh();
    const evs = dhoopEvs(g.lock('A', [grow(at(4, 1))]));
    expect(evs).toEqual([{ type: 'lock', playerId: 'A', auto: false }]);
    const done = dhoopEvs(g.lock('B', []));
    expect(done[1]).toMatchObject({ type: 'reveal', phase: 0 });
    const v = g.view('A', true);
    expect([v.phase, v.moves, v.height[at(4, 1)]]).toEqual([1, 1, 1]);
    // morning: shadows fall west; A's panel (1) and array (2) both in the sun, minus 1 spent
    expect(v.last!.income).toEqual({ A: 3, B: 2 });
    expect(v.sun).toEqual({ A: 4 - 1 + 3, B: 6 });
    expect(v.last!.actions).toEqual({ A: [{ ...grow(at(4, 1)), done: true }], B: [] });
    expect(v.lock.locked).toEqual([]);
  });
});

describe('Dhoop Chhaon resolve', () => {
  it('two seats planting on one cell: neither plants, both refunded', () => {
    const g = fresh();
    const cell = at(3, 3);
    g.lock('A', [plant(cell)]);
    g.lock('B', [plant(cell)]);
    const v = g.view('A', true);
    expect(v.owner[cell]).toBe(-1);
    expect(v.last!.actions.A[0].done).toBe(false);
    expect(v.sun).toEqual({ A: 6, B: 6 });
  });

  it('every sale this phase scores the same tariff (+2 on a centre cell), then the tariff drops by the sales', () => {
    const g = fresh(['A', 'B', 'C']);
    lay(g, [[0, at(3, 3), 3], [1, at(0, 0), 3], [2, at(6, 6), 3], [2, at(6, 4), 1]]);
    g.sun.A = 4;
    g.sun.B = 4;
    g.sun.C = 4;
    g.lock('A', [sell(at(3, 3))]);
    g.lock('B', [sell(at(0, 0))]);
    const evs = dhoopEvs(g.lock('C', [sell(at(6, 6))]));
    expect(evs[1]).toMatchObject({ type: 'reveal', sold: { A: 22, B: 20, C: 20 } });
    expect(g.tariff).toBe(DHOOP_TARIFF - 3);
    expect(g.scores).toEqual({ A: 22, B: 20, C: 20 });
    expect(g.owner[at(3, 3)]).toBe(-1);
    expect(g.sun).toEqual({ A: 0, B: 0, C: 1 });
    const lines = evs.map((e) => dhoopModule.describe(g, { kind: 'dhoop', ev: e }, name)).filter(Boolean);
    expect(lines).toEqual([['play', 'A sold for 22, B sold for 20, C sold for 20. The tariff is now 17 ☀️']]);
  });

  it('a piece shades same-height or shorter pieces as far as it is tall, in the phase direction', () => {
    const g = fresh();
    // noon (phase 1): shadows fall north; A's tower at (4,3) shades rows 3, 2, 1 of column 3
    lay(g, [[0, at(4, 3), 3], [1, at(3, 3), 2], [1, at(1, 3), 3], [1, at(2, 0), 1]]);
    g.phase = 1;
    waitAll(g);
    // B: the array is shaded, the taller-or-equal tower at (1,3) is shaded too (3 <= 3), the panel at (2,0) earns 1
    expect(g.last!.income).toEqual({ A: 3, B: 1 });
  });

  it('after 12 phases leftover sunshine scores 1 per 3 and the most points win (ties share)', () => {
    const g = fresh(['A', 'B', 'C']);
    for (let k = 0; k < DHOOP_PHASES; k++) waitAll(g);
    expect(g.over).toBe(true);
    const v = g.view('A', true);
    // every array earns 2 a phase (no shade on the start layout): 4 + 24 = 28 -> 9
    expect(v.scores).toEqual({ A: 9, B: 9, C: 9 });
    expect(v.winnerIds).toEqual(['A', 'B', 'C']);
    expect(v.places).toEqual({ A: 1, B: 1, C: 1 });
    expect([v.lock.endsAt, v.lock.locked, v.phase, v.moves]).toEqual([null, [], DHOOP_PHASES - 1, DHOOP_PHASES]);
  });
});

describe('Dhoop Chhaon leaving', () => {
  it('a leaver keeps their score for last place; locks wait only for those still in', () => {
    const g = fresh(['A', 'B', 'C']);
    g.lock('A', []);
    g.lock('B', []);
    const evs = dhoopEvs(g.leave('C'));
    expect(evs[0]).toMatchObject({ type: 'reveal', phase: 0, income: { C: 0 } });
    expect(err(() => g.lock('C', []))).toBe("You're not playing this game");
    while (!g.over) waitAll(g);
    expect(g.places).toEqual(['A', 'B', 'C']);
    expect(g.placeOf('C')).toBe(3);
    expect(g.winners()).toEqual(['A', 'B']);
  });

  it('a walk-out with one left ends the game for them; a kick aborts it', () => {
    const g = fresh();
    g.leave('B');
    expect([g.over, g.walkout, g.winners()]).toEqual([true, true, ['A']]);
    const k = fresh();
    k.removePlayer('B');
    expect([k.over, k.aborted, k.winners()]).toEqual([true, true, []]);
  });
});

describe('Dhoop Chhaon module', () => {
  it('parses locks and refuses bad payloads', () => {
    expect(parseDhoopMove({ type: 'lock', actions: [{ kind: 'plant', cell: 3 }] })).toEqual({ type: 'lock', actions: [plant(3)], auto: false });
    expect(parseDhoopMove({ type: 'lock' })).toEqual({ type: 'lock', actions: [], auto: false });
    expect(() => parseDhoopMove({ type: 'grow', cell: 3 })).toThrow('Invalid move');
    expect(() => parseDhoopMove({ type: 'lock', actions: [{ kind: 'dig', cell: 1 }] })).toThrow('Pick a cell in the park');
    expect(() => parseDhoopMove({ type: 'lock', actions: [plant(1), plant(2), plant(3)] })).toThrow('Lock in up to 2 actions');
  });

  it('bots lock after a short think, then the deadline gives people a stand-in marked auto', () => {
    clock = 5000;
    const g = fresh(['A', 'B', 'C'], ['B', 'C']);
    const keys = new Set([dhoopModule.turnKey(g)]);
    const a1 = dhoopModule.auto(g)!;
    expect(a1.delayMs).toBeGreaterThanOrEqual(1200);
    expect(a1.delayMs).toBeLessThan(DHOOP_LOCK_MS);
    dhoopEvs(a1.run());
    keys.add(dhoopModule.turnKey(g));
    dhoopEvs(dhoopModule.auto(g)!.run());
    keys.add(dhoopModule.turnKey(g));
    expect(g.view('A', true).lock.locked).toEqual(['B', 'C']);
    const last = dhoopModule.auto(g)!;
    expect(last.delayMs).toBe(DHOOP_LOCK_MS);
    const evs = dhoopEvs(last.run());
    expect(evs[0]).toEqual({ type: 'lock', playerId: 'A', auto: true });
    expect(evs[1]).toMatchObject({ type: 'reveal', phase: 0 });
    keys.add(dhoopModule.turnKey(g));
    expect(keys.size).toBe(4);
    // a person can't mark their own move as a bot's, and a bot's lock is never a stand-in
    expect(dhoopModule.move(g, 'B', { type: 'lock', actions: [], auto: true })).toEqual([{ kind: 'dhoop', ev: { type: 'lock', playerId: 'B', auto: false } }]);
  });

  it('every reveal of a new day is read out; the game-over line names the winner', () => {
    const g = fresh();
    let lines: unknown[] = [];
    for (let k = 0; k < DHOOP_PHASES; k++) {
      const evs = waitAll(g);
      lines = lines.concat(evs.map((e) => dhoopModule.describe(g, e, name)).filter(Boolean));
    }
    expect(lines).toEqual([
      ['round', 'Day 2: Morning ☀️'],
      ['round', 'Day 3: Morning ☀️'],
      ['round', 'Day 4: Morning ☀️'],
      ['over', 'Sunset. A and B share the park with 9 points 🎉'],
    ]);
  });
});

describe('Dhoop Chhaon 2v2', () => {
  const tcfg = (teams: boolean) => parseConfig({ decks: 1, bluffRule: 'one', game: 'dhoop', teams });
  const four = (teams = true) => new DhoopGame(['A', 'B', 'C', 'D'], tcfg(teams), () => 0, [], () => clock);
  const over = (g: DhoopGame) => dhoopModule.describe(g, { kind: 'gameOver', loserId: null }, name);
  const at8 = (r: number, c: number) => at(r, c, 8);

  it('teams are [[o0, o2], [o1, o3]]; the 4-player park and starts', () => {
    const g = four();
    expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    const v = g.view('A', true);
    expect(v.teams).toEqual([['A', 'C'], ['B', 'D']]);
    expect(v.size).toBe(8);
    expect(dhoopStarts(4).map((s) => v.owner[s.array])).toEqual([0, 1, 2, 3]);
    expect(v.teamScores).toEqual([0, 0]);
    expect(v.ownScores).toEqual({ A: 0, B: 0, C: 0, D: 0 });
  });

  it('partners never shade each other: the shadow passes over a partner and still darkens a rival', () => {
    const g = four();
    // morning: shadows fall west; A's tower at (4,4) passes over C's panel at (4,3) and shades B's panel at (4,2)
    lay(g, [[0, at8(4, 4), 3], [2, at8(4, 3), 1], [1, at8(4, 2), 1]]);
    waitAll(g);
    expect(g.last!.income).toEqual({ A: 3, B: 0, C: 1, D: 0 });
    // teams off: C's panel is shaded like anyone's
    const s = four(false);
    lay(s, [[0, at8(4, 4), 3], [2, at8(4, 3), 1], [1, at8(4, 2), 1]]);
    waitAll(s);
    expect(s.last!.income).toEqual({ A: 3, B: 0, C: 0, D: 0 });
    expect(s.view('A', true).teams).toBeNull();
    expect(s.view('A', true).teamScores).toBeNull();
    expect(s.view('A', true).ownScores).toBeNull();
  });

  it('scores are pooled (sales and leftover sun); the higher team wins together, places 1 and 2', () => {
    const g = four();
    // only B's array earns: 4 + 2 x 12 = 28 sun -> 9; everyone else keeps 4 -> 1
    lay(g, [[1, at8(0, 0), 2]]);
    g.scores.D = 3;
    for (let k = 0; k < DHOOP_PHASES; k++) waitAll(g);
    expect(g.over).toBe(true);
    const v = g.view('A', true);
    expect(v.ownScores).toEqual({ A: 1, B: 9, C: 1, D: 4 });
    expect(v.teamScores).toEqual([2, 13]);
    expect(v.scores).toEqual({ A: 2, B: 13, C: 2, D: 13 });
    expect(v.winnerIds).toEqual(['B', 'D']);
    expect(v.places).toEqual({ A: 2, B: 1, C: 2, D: 1 });
    expect(g.places.slice(0, 2)).toEqual(['B', 'D']);
    expect(g.losers()).toEqual(['A', 'C']);
    expect(over(g)).toEqual(['over', 'Game over. B and D win with 13 points 🎉']);
  });

  it('a tie makes everyone 1st', () => {
    const g = four();
    lay(g, []);
    for (let k = 0; k < DHOOP_PHASES; k++) waitAll(g);
    expect(g.winners()).toEqual(['A', 'C', 'B', 'D']);
    expect(g.view('A', true).places).toEqual({ A: 1, B: 1, C: 1, D: 1 });
    expect(over(g)).toEqual(['over', 'Game over. Both teams tie with 2 points 🤝']);
  });

  it('a leaver’s partner plays on (their points stay in the pool); a team fully gone is a walk-out', () => {
    const g = four();
    g.scores.C = 5;
    g.lock('A', []);
    g.lock('B', []);
    g.lock('D', []);
    const evs = dhoopEvs(g.leave('C'));
    // the rest had all locked: the phase resolved without C
    expect(evs[0]).toMatchObject({ type: 'reveal', phase: 0, income: { C: 0 } });
    expect(g.over).toBe(false);
    expect(g.view('B', true).teamScores![0]).toBe(5);
    g.leave('A');
    expect([g.over, g.walkout, g.winners()]).toEqual([true, true, ['B', 'D']]);
    expect(g.view('B', true).places).toEqual({ A: 2, B: 1, C: 2, D: 1 });
    expect(g.places).toEqual(['B', 'D', 'A', 'C']);
    expect(over(g)).toEqual(['over', 'Game over. B and D win 🎉']);
  });

  it('a kick that empties a team stops the game with no winner', () => {
    const g = four();
    g.removePlayer('B');
    expect(g.over).toBe(false);
    g.removePlayer('D');
    expect([g.over, g.aborted, g.winners()]).toEqual([true, true, []]);
    expect(g.placeOf('A')).toBeNull();
  });
});
