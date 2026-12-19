import { describe, expect, it } from 'vitest';
import { CoinRowGame } from '../src/games/coinrow/game.js';
import { coinrowModule, parseCoinRowMove } from '../src/games/coinrow/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'coinrow', opts });
const name = (id: string | null) => id ?? '?';
/** A starts (rand 0); the row set by hand */
const fresh = (row: number[], players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}) => {
  const g = new CoinRowGame(players, cfg(opts), () => 0);
  g.row.splice(0, g.row.length, ...row);
  return g;
};
const said = (g: CoinRowGame, events: GameEvent[]) => events.map((e) => coinrowModule.describe(g, e, name)).filter((x) => x !== null);
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: false, lastPlace });

describe('Coins in a Row setup', () => {
  it('14 coins of 1 to 9 and one coin a take by default; the options; 2 to 4 players', () => {
    let k = 0;
    const g = new CoinRowGame(['A', 'B'], cfg(), (m) => k++ % m);
    const v = g.view();
    expect(v.row).toHaveLength(14);
    expect(v.row.every((x) => x >= 1 && x <= 9)).toBe(true);
    expect(v.takeMax).toBe(1);
    expect(v).toMatchObject({ seats: ['A', 'B'], moves: 0, over: false, places: {}, last: null, totals: { A: 0, B: 0 } });
    const big = new CoinRowGame(['A', 'B', 'C'], cfg({ length: 18, take: 2, values: 'big' }), (m) => m - 1);
    expect(big.row).toEqual(new Array(18).fill(20));
    expect(big.takeMax).toBe(2);
    expect(big.turnId).toBe('C');
    expect(new CoinRowGame(['A', 'B'], cfg({ length: 10 }), () => 0).row).toEqual(new Array(10).fill(1));
    expect(new CoinRowGame(['A', 'B'], cfg({ length: 11 }), () => 0).row).toHaveLength(14);
    expect(() => new CoinRowGame(['A'], cfg())).toThrow('Coins in a Row needs 2 to 4 players');
    expect(() => new CoinRowGame(['A', 'B', 'C', 'D', 'E'], cfg())).toThrow('Coins in a Row needs 2 to 4 players');
  });

  it('Play again: the worst place last game starts', () => {
    const g = fresh([1, 2, 3], ['A', 'B', 'C']);
    coinrowModule.onStart!(g, [seat('A', 1), seat('B', 3), seat('C', 2)]);
    expect(g.turnId).toBe('B');
    coinrowModule.onStart!(g, [seat('A', null), seat('B', null), seat('C', null)]);
    expect(g.turnId).toBe('B');
  });
});

describe('Coins in a Row moves', () => {
  it('takes from either end, adds to the total, passes the turn in seat order', () => {
    const g = fresh([5, 1, 2, 9], ['A', 'B', 'C']);
    const e1 = coinrowModule.move(g, 'A', { type: 'take', end: 'right', count: 1 });
    expect(e1).toEqual([{ kind: 'coinrow', ev: { type: 'take', playerId: 'A', end: 'right', values: [9], auto: false } }]);
    expect(g.row).toEqual([5, 1, 2]);
    expect(g.totals.A).toBe(9);
    expect(g.turnId).toBe('B');
    coinrowModule.move(g, 'B', { type: 'take', end: 'left', count: 1 });
    expect(g.view()).toMatchObject({ turnId: 'C', row: [1, 2], totals: { A: 9, B: 5, C: 0 }, moves: 2, last: { seq: 2, playerId: 'B', end: 'left', values: [5], auto: false } });
    // a missing count is one coin
    coinrowModule.move(g, 'C', { type: 'take', end: 'right' });
    expect(g.totals.C).toBe(2);
  });

  it('take 2: one or two coins from one end; never more than are left', () => {
    const g = fresh([3, 4, 5], ['A', 'B'], { take: 2 });
    coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 2 });
    expect(g.totals.A).toBe(7);
    expect(g.last?.values).toEqual([3, 4]);
    expect(err(() => coinrowModule.move(g, 'B', { type: 'take', end: 'left', count: 2 }))).toBe('Take 1 coin');
    const h = fresh([3, 4, 5, 6], ['A', 'B'], { take: 2 });
    coinrowModule.move(h, 'A', { type: 'take', end: 'right', count: 2 });
    expect(h.last?.values).toEqual([5, 6]);
    expect(h.row).toEqual([3, 4]);
  });

  it('error texts and payload checks', () => {
    const g = fresh([1, 2, 3]);
    expect(err(() => coinrowModule.move(g, 'B', { type: 'take', end: 'left', count: 1 }))).toBe('Not your turn');
    expect(err(() => coinrowModule.move(g, 'Z', { type: 'take', end: 'left', count: 1 }))).toBe("You're not playing this game");
    expect(err(() => coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 2 }))).toBe('Take 1 coin');
    expect(err(() => coinrowModule.move(g, 'A', { type: 'take', end: 'middle', count: 1 }))).toBe('Take from the left or the right end');
    expect(err(() => coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 3 }))).toBe('Take 1 or 2 coins');
    expect(err(() => coinrowModule.move(g, 'A', { type: 'grab' }))).toBe('Invalid move');
    expect(err(() => coinrowModule.move(g, 'A', null))).toBe('Invalid move');
    expect(parseCoinRowMove({ type: 'take', end: 'right', count: 2, auto: true })).toEqual({ type: 'take', end: 'right', count: 2, auto: true });
    expect(g.moves).toBe(0);
  });

  it('a stand-in move is marked auto; a bot move never is', () => {
    const g = new CoinRowGame(['A', 'B'], cfg(), () => 0, ['B']);
    const m = coinrowModule.botMove(g, 'A', 'hard', Math.random) as { auto: boolean };
    expect(m.auto).toBe(true);
    coinrowModule.move(g, 'A', m);
    expect(g.last?.auto).toBe(true);
    const b = coinrowModule.botMove(g, 'B', 'expert', Math.random) as { auto: boolean };
    expect(b.auto).toBe(false);
    coinrowModule.move(g, 'B', { ...b, auto: true });
    expect(g.last?.auto).toBe(false);
  });
});

describe('Coins in a Row end', () => {
  it('the empty row ends the game: places by total, the winner told', () => {
    const g = fresh([4, 1, 2]);
    coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 1 });
    coinrowModule.move(g, 'B', { type: 'take', end: 'right', count: 1 });
    const events = coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 1 });
    expect(events.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    const v = g.view();
    expect(v).toMatchObject({ over: true, turnId: null, row: [], totals: { A: 5, B: 2 }, places: { A: 1, B: 2 } });
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B']);
    expect(g.places).toEqual(['A', 'B']);
    expect(said(g, events)).toEqual([['over', 'A wins with 5 coins 🎉']]);
    expect(err(() => coinrowModule.move(g, 'B', { type: 'take', end: 'left', count: 1 }))).toBe('The game is over');
    expect(coinrowModule.inPlay(g, 'A')).toBe(false);
    expect(coinrowModule.tallies(g, 'A')).toEqual({ coins: 5, bestCoins: 5 });
  });

  it('equal totals share a place', () => {
    const g = fresh([3, 1, 2, 2, 3, 5], ['A', 'B', 'C']);
    for (const [id, end] of [['A', 'left'], ['B', 'left'], ['C', 'left'], ['A', 'left'], ['B', 'left'], ['C', 'left']] as const) {
      coinrowModule.move(g, id, { type: 'take', end, count: 1 });
    }
    // A 3 + 2, B 1 + 3, C 2 + 5
    expect(g.totals).toEqual({ A: 5, B: 4, C: 7 });
    const h = fresh([3, 3, 1, 2, 2, 1], ['A', 'B', 'C']);
    let last: GameEvent[] = [];
    for (const id of ['A', 'B', 'C', 'A', 'B', 'C']) last = coinrowModule.move(h, id, { type: 'take', end: 'left', count: 1 });
    expect(h.totals).toEqual({ A: 5, B: 5, C: 2 });
    expect(h.view().places).toEqual({ A: 1, B: 1, C: 3 });
    expect(h.winners()).toEqual(['A', 'B']);
    expect(h.losers()).toEqual(['C']);
    expect(said(h, last)).toEqual([['over', 'A and B tie on 5 coins 🤝']]);
  });

  it('a big grab is told', () => {
    const g = fresh([9, 1, 1]);
    expect(said(g, coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 1 }))).toEqual([['play', 'A grabs 9 💰']]);
    expect(said(g, coinrowModule.move(g, 'B', { type: 'take', end: 'left', count: 1 }))).toEqual([]);
  });
});

describe('Coins in a Row leaving', () => {
  it('a leaver on turn: the turn passes, they are out and placed below everyone still in', () => {
    const g = fresh([5, 5, 5, 5, 1, 2], ['A', 'B', 'C']);
    coinrowModule.move(g, 'A', { type: 'take', end: 'left', count: 1 });
    const key = coinrowModule.turnKey(g);
    expect(g.leave('B')).toEqual([]);
    expect(coinrowModule.turnKey(g)).not.toBe(key);
    expect(g.turnId).toBe('C');
    expect(coinrowModule.inPlay(g, 'B')).toBe(false);
    for (const id of ['C', 'A', 'C', 'A', 'C']) coinrowModule.move(g, id, { type: 'take', end: 'left', count: 1 });
    expect(g.over).toBe(true);
    expect(g.totals).toEqual({ A: 11, B: 0, C: 12 });
    expect(g.view().places).toEqual({ C: 1, A: 2, B: 3 });
    expect(g.winners()).toEqual(['C']);
    expect(g.losers()).toEqual(['A', 'B']);
  });

  it('the later leaver ranks better; with one player left they win alone', () => {
    const g = fresh([5, 5, 5], ['A', 'B', 'C', 'D']);
    g.leave('C');
    g.leave('A');
    const events = g.leave('D');
    expect(g.over).toBe(true);
    expect(g.walkout).toBe(true);
    expect(g.view().places).toEqual({ B: 1, D: 2, A: 3, C: 4 });
    expect(g.winners()).toEqual(['B']);
    expect(said(g, events)).toEqual([['over', 'Game over. B wins 🎉']]);
  });

  it('a kick that leaves one stops the game; with more it goes on and the kicked get no place', () => {
    const g = fresh([5, 5], ['A', 'B']);
    const events = g.removePlayer('B');
    expect(g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect(said(g, events)).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    const h = fresh([5, 5], ['A', 'B', 'C']);
    h.removePlayer('A');
    expect(h.turnId).toBe('B');
    coinrowModule.move(h, 'B', { type: 'take', end: 'left', count: 1 });
    coinrowModule.move(h, 'C', { type: 'take', end: 'left', count: 1 });
    expect(h.view().places).toEqual({ B: 1, C: 1 });
    expect(h.placeOf('A')).toBeNull();
  });

  it('closed with only bots left: nobody wins', () => {
    const g = fresh([5, 5], ['A', 'B']);
    const events = g.close();
    expect(g.winners()).toEqual([]);
    expect(said(g, events)).toEqual([['over', 'Game over. Only bots are left playing']]);
  });
});
