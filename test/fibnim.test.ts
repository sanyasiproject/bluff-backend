import { describe, expect, it } from 'vitest';
import { fibnimLost, zeckendorfMin } from '../src/games/fibnim/brain.js';
import { FibNimGame } from '../src/games/fibnim/game.js';
import { fibnimModule, parseFibNimMove } from '../src/games/fibnim/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'fibnim', opts });
const name = (id: string | null) => id ?? '?';
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
/** A is seat 0 and moves first */
function fresh(coins: number): FibNimGame {
  const g = new FibNimGame(['A', 'B'], cfg(), () => 0);
  g.coins = coins;
  return g;
}
const say = (g: FibNimGame, ev: GameEvent[]) => ev.map((e) => fibnimModule.describe(g, e, name)).filter((x) => x !== null);
const take = (count: number) => ({ type: 'take', count });

describe('Fibonacci Nim setup', () => {
  it('one pile by the coins option; the first take is up to coins - 1', () => {
    for (const [coins, [lo, hi]] of Object.entries({ small: [15, 25], medium: [25, 40], big: [40, 60] })) {
      const seen = new Set<number>();
      for (let s = 0; s < 400; s++) {
        const g = new FibNimGame(['A', 'B'], cfg({ coins }), ints(s));
        expect(g.coins).toBeGreaterThanOrEqual(lo);
        expect(g.coins).toBeLessThanOrEqual(hi);
        seen.add(g.coins);
      }
      expect(seen.size).toBe(hi - lo + 1);
    }
    const g = new FibNimGame(['A', 'B'], cfg(), () => 1);
    expect(g.view()).toMatchObject({ seats: ['A', 'B'], turnId: 'B', maxTake: g.coins - 1, lastTake: null, last: null, moves: 0, winner: null, places: {} });
    expect(() => new FibNimGame(['A'], cfg(), () => 0)).toThrow('Fibonacci Nim is for 2 to 4 players');
  });
});

describe('Fibonacci Nim moves', () => {
  it('parses moves and refuses bad payloads', () => {
    expect(parseFibNimMove({ type: 'take', count: 2 })).toEqual({ type: 'take', count: 2 });
    expect(() => parseFibNimMove({ type: 'split', count: 2 })).toThrow('Invalid move');
    const g = fresh(20);
    expect(() => fibnimModule.move(g, 'B', take(1))).toThrow('Not your turn');
    expect(() => fibnimModule.move(g, 'X', take(1))).toThrow("You're not playing this game");
    expect(() => fibnimModule.move(g, 'A', take(20))).toThrow('Take 1 to 19 coins');
    expect(() => fibnimModule.move(g, 'A', take(0))).toThrow('Take 1 to 19 coins');
    expect(() => fibnimModule.move(g, 'A', { type: 'take' })).toThrow('Take 1 to 19 coins');
  });

  it('each take is at most twice the last; the view shows the limit; the last coin wins', () => {
    const g = fresh(20);
    let ev = fibnimModule.move(g, 'A', take(3));
    expect(ev).toEqual([{ kind: 'fibnim', ev: { type: 'take', playerId: 'A', count: 3, left: 17, auto: false } }]);
    expect(say(g, ev)).toEqual([['play', 'A took 3 coins, 17 left']]);
    expect(g.view()).toMatchObject({ coins: 17, maxTake: 6, lastTake: 3, turnId: 'B', moves: 1, last: { seq: 1, playerId: 'A', count: 3, auto: false } });
    expect(() => fibnimModule.move(g, 'B', take(7))).toThrow('Take 1 to 6 coins');
    fibnimModule.move(g, 'B', take(1));
    expect(g.view().maxTake).toBe(2);
    expect(() => fibnimModule.move(g, 'A', take(3))).toThrow('Take 1 to 2 coins');
    fibnimModule.move(g, 'A', take(2));
    fibnimModule.move(g, 'B', take(4));
    fibnimModule.move(g, 'A', take(8));
    // 2 left, the limit is 16 but only 2 coins
    expect(g.view()).toMatchObject({ coins: 2, maxTake: 2 });
    ev = fibnimModule.move(g, 'B', take(2));
    expect(say(g, ev)).toEqual([['play', 'B took 2 coins'], ['over', 'B takes the last coin and wins 🎉']]);
    expect(g.view()).toMatchObject({ coins: 0, maxTake: 0, turnId: null, winner: 'B', places: { B: 1, A: 2 } });
    expect([g.winners(), g.losers()]).toEqual([['B'], ['A']]);
  });

  it('one coin left after a take of 1 still says Take 1 coin', () => {
    const g = fresh(3);
    fibnimModule.move(g, 'A', take(1));
    fibnimModule.move(g, 'B', take(1));
    expect(() => fibnimModule.move(g, 'A', take(2))).toThrow('Take 1 coin');
  });

  it('walk-out, kick and close', () => {
    let g = fresh(30);
    expect(say(g, g.leave('A'))).toEqual([['over', 'Game over. B wins 🎉']]);
    expect([g.winners(), g.losers()]).toEqual([['B'], ['A']]);
    g = fresh(30);
    expect(say(g, g.removePlayer('B'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    g = fresh(30);
    expect(say(g, g.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
  });

  it('the timer plays a person’s move marked automatic', () => {
    const g = fresh(30);
    const m = fibnimModule.botMove(g, 'A', 'hard', mulberry32(2));
    expect(m).toMatchObject({ auto: true });
    expect(fibnimModule.move(g, 'A', m)[0]).toMatchObject({ ev: { auto: true } });
  });
});

describe('Fibonacci Nim theory', () => {
  it('Zeckendorf: the smallest term; the formula matches a brute force', () => {
    expect([1, 2, 3, 4, 6, 7, 11, 12, 20, 33].map(zeckendorfMin)).toEqual([1, 2, 3, 1, 1, 2, 3, 1, 2, 1]);
    // lost[n][m]: n coins, take at most m
    const lost: boolean[][] = [[]];
    for (let m = 0; m <= 130; m++) lost[0][m] = true;
    for (let n = 1; n <= 65; n++) {
      lost.push([]);
      for (let m = 0; m <= 130; m++) {
        let l = true;
        for (let t = 1; t <= Math.min(n, m) && l; t++) if (lost[n - t][Math.min(2 * t, 130)]) l = false;
        lost[n][m] = l;
        expect(fibnimLost({ coins: n, max: m })).toBe(l);
      }
    }
  });
});
