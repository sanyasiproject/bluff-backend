import { describe, expect, it } from 'vitest';
import { wythoffCold, wythoffRules } from '../src/games/wythoff/brain.js';
import { WythoffGame } from '../src/games/wythoff/game.js';
import { parseWythoffMove, wythoffModule } from '../src/games/wythoff/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'wythoff', opts });
const name = (id: string | null) => id ?? '?';
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
/** A is seat 0 and moves first */
function fresh(a: number, b: number): WythoffGame {
  const g = new WythoffGame(['A', 'B'], cfg(), () => 0);
  g.piles[0] = a;
  g.piles[1] = b;
  return g;
}
const say = (g: WythoffGame, ev: GameEvent[]) => ev.map((e) => wythoffModule.describe(g, e, name)).filter((x) => x !== null);
const take = (from: string, count: number) => ({ type: 'take', from, count });

describe('Wythoff setup', () => {
  it('two piles of 1 to N by size', () => {
    for (const [size, n] of Object.entries({ small: 10, medium: 16, big: 25 })) {
      const seen = new Set<number>();
      for (let s = 0; s < 300; s++) {
        const g = new WythoffGame(['A', 'B'], cfg({ size }), ints(s));
        for (const x of g.piles) {
          expect(x).toBeGreaterThanOrEqual(1);
          expect(x).toBeLessThanOrEqual(n);
          seen.add(x);
        }
      }
      expect(seen.size).toBe(n);
    }
    expect(new WythoffGame(['A', 'B'], cfg(), () => 1).view()).toMatchObject({ seats: ['A', 'B'], turnId: 'B', last: null, moves: 0, winner: null, places: {} });
    expect(() => new WythoffGame(['A', 'B', 'C', 'D', 'E'], cfg(), () => 0)).toThrow('Wythoff is for 2 to 4 players');
  });
});

describe('Wythoff moves', () => {
  it('parses moves and refuses bad payloads', () => {
    expect(parseWythoffMove({ type: 'take', from: 'both', count: 2 })).toEqual({ type: 'take', from: 'both', count: 2 });
    expect(() => parseWythoffMove({ type: 'split' })).toThrow('Invalid move');
    const g = fresh(3, 0);
    expect(() => wythoffModule.move(g, 'B', take('a', 1))).toThrow('Not your turn');
    expect(() => wythoffModule.move(g, 'Z', take('a', 1))).toThrow("You're not playing this game");
    expect(() => wythoffModule.move(g, 'A', take('c', 1))).toThrow('Take from one pile or from both');
    expect(() => wythoffModule.move(g, 'A', take('b', 1))).toThrow('That pile is empty');
    expect(() => wythoffModule.move(g, 'A', take('both', 1))).toThrow('Both piles need coins to take from both');
    expect(() => wythoffModule.move(g, 'A', take('a', 4))).toThrow('Take 1 to 3 coins');
    expect(() => wythoffModule.move(g, 'A', take('a', 0))).toThrow('Take 1 to 3 coins');
    expect(() => wythoffModule.move(g, 'A', { type: 'take', from: 'a' })).toThrow('Take 1 to 3 coins');
    expect(() => wythoffModule.move(fresh(1, 5), 'A', take('both', 2))).toThrow('Take 1 coin');
  });

  it('one pile, or the same from both; the last coin wins', () => {
    const g = fresh(4, 6);
    let ev = wythoffModule.move(g, 'A', take('both', 3));
    expect(ev).toEqual([{ kind: 'wythoff', ev: { type: 'take', playerId: 'A', from: 'both', count: 3, auto: false } }]);
    expect(say(g, ev)).toEqual([['play', 'A took 3 from both piles']]);
    expect(g.view()).toMatchObject({ piles: [1, 3], turnId: 'B', moves: 1, last: { seq: 1, playerId: 'A', from: 'both', count: 3, auto: false } });
    ev = wythoffModule.move(g, 'B', take('b', 2));
    expect(say(g, ev)).toEqual([['play', 'B took 2 from pile B']]);
    ev = wythoffModule.move(g, 'A', take('both', 1));
    expect(say(g, ev)).toEqual([['play', 'A took 1 from both piles'], ['over', 'A takes the last coin and wins 🎉']]);
    expect(g.view()).toMatchObject({ piles: [0, 0], turnId: null, winner: 'A', places: { A: 1, B: 2 } });
    expect([g.winners(), g.losers()]).toEqual([['A'], ['B']]);
    expect(() => wythoffModule.move(g, 'B', take('a', 1))).toThrow('The game is over');
  });

  it('walk-out, kick and close', () => {
    let g = fresh(5, 5);
    expect(say(g, g.leave('B'))).toEqual([['over', 'Game over. A wins 🎉']]);
    expect([g.winners(), g.losers(), g.view().places]).toEqual([['A'], ['B'], { A: 1 }]);
    g = fresh(5, 5);
    expect(say(g, g.removePlayer('A'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect([g.winners(), g.losers()]).toEqual([[], []]);
    g = fresh(5, 5);
    expect(say(g, g.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
  });

  it('the timer plays a person’s move marked automatic; turnKey moves on', () => {
    const g = fresh(7, 9);
    const k0 = wythoffModule.turnKey(g);
    const m = wythoffModule.botMove(g, 'A', 'hard', mulberry32(1));
    expect(m).toMatchObject({ auto: true });
    expect(wythoffModule.move(g, 'A', m)[0]).toMatchObject({ ev: { auto: true } });
    expect(wythoffModule.turnKey(g)).not.toBe(k0);
  });
});

describe('Wythoff theory', () => {
  it('cold positions match a brute force up to 30', () => {
    const lost: boolean[][] = [];
    for (let a = 0; a <= 30; a++) {
      lost.push([]);
      for (let b = 0; b <= 30; b++) {
        const ms = wythoffRules.moves([a, b]);
        lost[a][b] = ms.every((m) => {
          const [x, y] = wythoffRules.play([a, b], m);
          return !lost[x][y];
        });
        expect(wythoffCold(a, b)).toBe(lost[a][b]);
      }
    }
    expect([[1, 2], [3, 5], [4, 7], [6, 10], [8, 13]].every(([a, b]) => wythoffCold(a, b) && wythoffCold(b, a))).toBe(true);
  });
});
