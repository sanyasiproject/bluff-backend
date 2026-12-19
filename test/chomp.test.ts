import { describe, expect, it } from 'vitest';
import { bite, ChompGame, onlyPoison } from '../src/games/chomp/game.js';
import { chompModule, parseChompMove, POISON_MS } from '../src/games/chomp/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'chomp', opts });
const name = (id: string | null) => id ?? '?';
/** A starts (rand 0) */
const fresh = (players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}) => new ChompGame(players, cfg(opts), () => 0);
const said = (g: ChompGame, events: GameEvent[]) => events.map((e) => chompModule.describe(g, e, name)).filter((x) => x !== null);
const eat = (g: ChompGame, id: string, row: number, col: number) => chompModule.move(g, id, { type: 'eat', row, col });
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: false, lastPlace });

describe('Chomp setup', () => {
  it('a 5 × 6 bar by default; the other bars; 2 to 4 players', () => {
    const v = fresh().view();
    expect(v).toMatchObject({ rows: 5, cols: 6, widths: [6, 6, 6, 6, 6], turnId: 'A', moves: 0, loser: null, over: false, places: {}, last: null });
    expect(fresh(['A', 'B'], { board: '4x5' }).view()).toMatchObject({ rows: 4, cols: 5, widths: [5, 5, 5, 5] });
    expect(fresh(['A', 'B'], { board: '7x8' }).view()).toMatchObject({ rows: 7, cols: 8 });
    expect(fresh(['A', 'B'], { board: '9x9' }).view()).toMatchObject({ rows: 5, cols: 6 });
    expect(new ChompGame(['A', 'B', 'C'], cfg(), (m) => m - 1).turnId).toBe('C');
    expect(() => fresh(['A'])).toThrow('Chomp needs 2 to 4 players');
    expect(() => fresh(['A', 'B', 'C', 'D', 'E'])).toThrow('Chomp needs 2 to 4 players');
  });

  it('Play again: the worst place last game starts', () => {
    const g = fresh(['A', 'B', 'C']);
    chompModule.onStart!(g, [seat('A', 1), seat('B', 1), seat('C', 3)]);
    expect(g.turnId).toBe('C');
  });

  it('bite and onlyPoison', () => {
    expect(bite([6, 6, 4, 2], 1, 3)).toEqual({ eaten: 4, widths: [6, 3, 3, 2] });
    expect(bite([6, 6, 4, 2], 2, 0)).toEqual({ eaten: 6, widths: [6, 6, 0, 0] });
    expect(onlyPoison([1, 0, 0])).toBe(true);
    expect(onlyPoison([1, 1, 0])).toBe(false);
    expect(onlyPoison([2, 0])).toBe(false);
  });
});

describe('Chomp moves', () => {
  it('a bite eats the square and everything right of and below it; the turn passes in seat order', () => {
    const g = fresh(['A', 'B', 'C']);
    expect(eat(g, 'A', 2, 3)).toEqual([{ kind: 'chomp', ev: { type: 'eat', playerId: 'A', row: 2, col: 3, eaten: 9, auto: false } }]);
    expect(g.view()).toMatchObject({ widths: [6, 6, 3, 3, 3], turnId: 'B', moves: 1, last: { seq: 1, playerId: 'A', row: 2, col: 3, eaten: 9, auto: false } });
    eat(g, 'B', 0, 4);
    expect(g.widths).toEqual([4, 4, 3, 3, 3]);
    expect(g.turnId).toBe('C');
    expect(chompModule.tallies(g, 'A')).toEqual({ squares: 9 });
  });

  it('error texts and payload checks', () => {
    const g = fresh();
    eat(g, 'A', 1, 2);
    expect(err(() => eat(g, 'A', 0, 1))).toBe('Not your turn');
    expect(err(() => eat(g, 'Z', 0, 1))).toBe("You're not playing this game");
    expect(err(() => eat(g, 'B', 3, 4))).toBe('Pick a square that is still there');
    expect(err(() => eat(g, 'B', 5, 0))).toBe('Pick a square that is still there');
    expect(err(() => eat(g, 'B', -1, 0))).toBe('Pick a square that is still there');
    expect(err(() => eat(g, 'B', 0, 0))).toBe('The poison goes last');
    expect(err(() => chompModule.move(g, 'B', { type: 'eat', row: '1', col: 0 }))).toBe('Pick a square that is still there');
    expect(err(() => chompModule.move(g, 'B', { type: 'take' }))).toBe('Invalid move');
    expect(parseChompMove({ type: 'eat', row: 1, col: 0, auto: true })).toEqual({ type: 'eat', row: 1, col: 0, auto: true });
    expect(g.moves).toBe(1);
  });
});

describe('Chomp poison and end', () => {
  it('only the poison left: the next player eats it through the auto step and loses', () => {
    const g = fresh();
    expect(chompModule.auto(g)).toBeNull();
    eat(g, 'A', 1, 0);
    const told = said(g, eat(g, 'B', 0, 1));
    expect(told).toEqual([['play', 'B leaves only the poison for A 😈']]);
    expect(g.view()).toMatchObject({ widths: [1, 0, 0, 0, 0], turnId: 'A', over: false });
    const key = chompModule.turnKey(g);
    const step = chompModule.auto(g)!;
    expect(step.delayMs).toBe(POISON_MS);
    const events = step.run();
    expect(events).toEqual([{ kind: 'chomp', ev: { type: 'poison', playerId: 'A', auto: true } }, { kind: 'gameOver', loserId: null }]);
    expect(chompModule.turnKey(g)).not.toBe(key);
    expect(g.view()).toMatchObject({ widths: [0, 0, 0, 0, 0], loser: 'A', over: true, turnId: null, places: { B: 1, A: 2 }, last: { playerId: 'A', row: 0, col: 0, eaten: 1, auto: true } });
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A']);
    expect(said(g, events)).toEqual([['over', 'A eats the poison ☠️ B wins 🎉']]);
    // a stale step does nothing
    expect(step.run()).toEqual([]);
    expect(chompModule.auto(g)).toBeNull();
  });

  it('the player facing only the poison may eat it themselves; with 3 the others share 1st', () => {
    const g = fresh(['A', 'B', 'C']);
    eat(g, 'A', 0, 1);
    eat(g, 'B', 2, 0);
    eat(g, 'C', 1, 0);
    expect(g.turnId).toBe('A');
    const events = eat(g, 'A', 0, 0);
    expect(events[0]).toEqual({ kind: 'chomp', ev: { type: 'poison', playerId: 'A', auto: false } });
    expect(g.view().places).toEqual({ A: 3, B: 1, C: 1 });
    expect(g.winners()).toEqual(['B', 'C']);
    expect(said(g, events)).toEqual([['over', 'A eats the poison ☠️ B and C win 🎉']]);
  });
});

describe('Chomp leaving', () => {
  it('2 players: a walk-out hands the game to the other; a kick stops it', () => {
    const g = fresh();
    const events = g.leave('A');
    expect(g.view()).toMatchObject({ over: true, loser: 'A', places: { B: 1, A: 2 } });
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A']);
    expect(said(g, events)).toEqual([['over', 'Game over. B wins 🎉']]);
    const h = fresh();
    h.removePlayer('B');
    expect(h.aborted).toBe(true);
    expect(h.winners()).toEqual([]);
  });

  it('3–4 players: the leaver is out and last, the game goes on; the turn passes, the poison step too', () => {
    const g = fresh(['A', 'B', 'C', 'D']);
    eat(g, 'A', 0, 1);
    eat(g, 'B', 1, 0);
    // only the poison is left for C, who walks out
    expect(chompModule.auto(g)).not.toBeNull();
    expect(g.leave('C')).toEqual([]);
    expect(g.turnId).toBe('D');
    expect(chompModule.inPlay(g, 'C')).toBe(false);
    chompModule.auto(g)!.run();
    expect(g.view()).toMatchObject({ over: true, loser: 'D', places: { A: 1, B: 1, D: 3, C: 4 } });
    expect(g.losers()).toEqual(['C', 'D']);
  });

  it('one player left wins; the later leaver ranks better', () => {
    const g = fresh(['A', 'B', 'C']);
    g.leave('B');
    g.leave('A');
    expect(g.view()).toMatchObject({ over: true, loser: 'A', places: { C: 1, A: 2, B: 3 } });
    expect(g.winners()).toEqual(['C']);
  });

  it('closed with only bots left: nobody wins', () => {
    const g = fresh();
    expect(said(g, g.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
    expect(g.winners()).toEqual([]);
  });
});
