import { describe, expect, it } from 'vitest';
import { StoneRowGame } from '../src/games/stonerow/game.js';
import { parseStoneRowMove, stonerowModule } from '../src/games/stonerow/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'stonerow', opts });
const name = (id: string | null) => id ?? '?';
/** A starts (rand 0); the row set by hand */
const fresh = (row: number[], players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}) => {
  const g = new StoneRowGame(players, cfg(opts), () => 0);
  g.row.splice(0, g.row.length, ...row);
  return g;
};
const said = (g: StoneRowGame, events: GameEvent[]) => events.map((e) => stonerowModule.describe(g, e, name)).filter((x) => x !== null);
const take = (g: StoneRowGame, id: string, count: number) => stonerowModule.move(g, id, { type: 'take', count });
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: false, lastPlace });

describe('Row of Piles setup', () => {
  it('10 piles of 1 to 9 by default, M = 1; the options; 2 to 4 players', () => {
    let k = 0;
    const g = new StoneRowGame(['A', 'B'], cfg(), (m) => k++ % m);
    const v = g.view();
    expect(v.row).toHaveLength(10);
    expect(v.row.every((x) => x >= 1 && x <= 9)).toBe(true);
    expect(v).toMatchObject({ seats: ['A', 'B'], m: 1, maxTake: 2, moves: 0, over: false, places: {}, last: null, totals: { A: 0, B: 0 } });
    const big = new StoneRowGame(['A', 'B', 'C', 'D'], cfg({ piles: 12, values: 'big' }), (m) => m - 1);
    expect(big.row).toEqual(new Array(12).fill(20));
    expect(big.turnId).toBe('D');
    expect(new StoneRowGame(['A', 'B'], cfg({ piles: 8 }), () => 0).row).toHaveLength(8);
    expect(new StoneRowGame(['A', 'B'], cfg({ piles: 9 }), () => 0).row).toHaveLength(10);
    expect(() => new StoneRowGame(['A'], cfg())).toThrow('Row of Piles needs 2 to 4 players');
  });

  it('Play again: the worst place last game starts', () => {
    const g = fresh([1, 2, 3], ['A', 'B', 'C']);
    stonerowModule.onStart!(g, [seat('A', 2), seat('B', 1), seat('C', 3)]);
    expect(g.turnId).toBe('C');
  });
});

describe('Row of Piles moves', () => {
  it('takes the first piles; M grows to the biggest take; the most a take is min(2M, piles left)', () => {
    const g = fresh([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ['A', 'B', 'C']);
    expect(take(g, 'A', 2)).toEqual([{ kind: 'stonerow', ev: { type: 'take', playerId: 'A', count: 2, values: [1, 2], auto: false } }]);
    expect(g.view()).toMatchObject({ turnId: 'B', row: [3, 4, 5, 6, 7, 8, 9, 10], m: 2, maxTake: 4, totals: { A: 3 }, last: { seq: 1, playerId: 'A', count: 2, values: [1, 2] } });
    take(g, 'B', 1);
    expect(g.view()).toMatchObject({ m: 2, maxTake: 4 });
    take(g, 'C', 4);
    expect(g.view()).toMatchObject({ row: [8, 9, 10], m: 4, maxTake: 3, totals: { A: 3, B: 3, C: 22 } });
    take(g, 'A', 3);
    expect(g.over).toBe(true);
    expect(g.view().maxTake).toBe(0);
  });

  it('error texts and payload checks', () => {
    const g = fresh([1, 2, 3, 4]);
    expect(err(() => take(g, 'B', 1))).toBe('Not your turn');
    expect(err(() => take(g, 'Z', 1))).toBe("You're not playing this game");
    expect(err(() => take(g, 'A', 3))).toBe('Take 1 to 2 piles');
    expect(err(() => take(g, 'A', 0))).toBe('Take 1 to 2 piles');
    expect(err(() => stonerowModule.move(g, 'A', { type: 'take', count: 1.5 }))).toBe('Say how many piles to take');
    expect(err(() => stonerowModule.move(g, 'A', { type: 'eat' }))).toBe('Invalid move');
    expect(parseStoneRowMove({ type: 'take', count: 2, auto: true })).toEqual({ type: 'take', count: 2, auto: true });
    const one = fresh([5]);
    expect(err(() => take(one, 'A', 2))).toBe('Take 1 pile');
  });

  it('a take that raises M to 3 or more is told', () => {
    const g = fresh([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(said(g, take(g, 'A', 2))).toEqual([]);
    expect(said(g, take(g, 'B', 4))).toEqual([['play', 'B takes 4 piles. Next can take up to 6 🪨']]);
    expect(said(g, take(g, 'A', 3))).toEqual([]);
  });
});

describe('Row of Piles end and leaving', () => {
  it('places by total, equal totals share; the winners told', () => {
    const g = fresh([4, 4, 8]);
    take(g, 'A', 2);
    const events = take(g, 'B', 1);
    expect(g.view()).toMatchObject({ over: true, totals: { A: 8, B: 8 }, places: { A: 1, B: 1 } });
    expect(g.winners()).toEqual(['A', 'B']);
    expect(g.losers()).toEqual([]);
    expect(said(g, events)).toEqual([['over', 'A and B tie on 8 coins 🤝']]);
    const h = fresh([4, 9, 1]);
    take(h, 'A', 1);
    const end = take(h, 'B', 2);
    expect(h.view().places).toEqual({ B: 1, A: 2 });
    expect(said(h, end)).toEqual([['over', 'B wins with 10 coins 🎉']]);
    expect(stonerowModule.tallies(h, 'B')).toEqual({ coins: 10, bestCoins: 10 });
  });

  it('a leaver is out and placed last; the turn passes; one left wins alone', () => {
    const g = fresh([1, 1, 1, 1, 1, 1], ['A', 'B', 'C']);
    take(g, 'A', 1);
    g.leave('B');
    expect(g.turnId).toBe('C');
    take(g, 'C', 2);
    take(g, 'A', 3);
    expect(g.view().places).toEqual({ A: 1, C: 2, B: 3 });
    const h = fresh([1, 1, 1], ['A', 'B']);
    const events = h.leave('A');
    expect(h.winners()).toEqual(['B']);
    expect(h.losers()).toEqual(['A']);
    expect(h.view().places).toEqual({ B: 1, A: 2 });
    expect(said(h, events)).toEqual([['over', 'Game over. B wins 🎉']]);
    const k = fresh([1, 1, 1], ['A', 'B']);
    k.removePlayer('B');
    expect(k.aborted).toBe(true);
  });
});
