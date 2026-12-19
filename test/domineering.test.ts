import { describe, expect, it } from 'vitest';
import { domFits, domPlaces } from '../src/games/domineering/core.js';
import { DomineeringGame } from '../src/games/domineering/game.js';
import { domineeringModule, parseDomineeringMove } from '../src/games/domineering/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering', opts });
const name = (id: string | null) => id ?? '?';
/** A lays down and moves first (rand 0) */
const fresh = (opts: Record<string, string | number | boolean> = {}) => new DomineeringGame(['A', 'B'], cfg(opts), () => 0);
const said = (g: DomineeringGame, events: GameEvent[]) => events.map((e) => domineeringModule.describe(g, e, name)).filter((x) => x !== null);
const place = (g: DomineeringGame, id: string, cell: number) => domineeringModule.move(g, id, { type: 'place', cell });
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const seat = (id: string, host: boolean, lastPlace: number | null = null) => ({ id, userId: null, name: id, bot: false, host, lastPlace });
/** 6 × 6 with every square covered but these */
const only = (g: DomineeringGame, free: number[]) => g.cells.forEach((_, i) => (g.cells[i] = free.includes(i) ? -1 : 0));

describe('Domineering setup', () => {
  it('7 × 7 by default; 6 and 8 as options; down moves first; 2 players, or 4 in 2 vs 2', () => {
    const v = fresh().view();
    expect(v).toMatchObject({ size: 7, seats: ['A', 'B'], turnId: 'A', roles: { A: 'down', B: 'across' }, options: { A: 42, B: 42 }, moves: 0, winner: null, places: {}, last: null });
    expect(v.cells).toEqual(new Array(49).fill(-1));
    expect(fresh({ size: 6 }).view().size).toBe(6);
    expect(fresh({ size: 8 }).view().options).toEqual({ A: 56, B: 56 });
    expect(fresh({ size: 5 }).view().size).toBe(7);
    const g = new DomineeringGame(['A', 'B'], cfg(), () => 1);
    expect(g.view()).toMatchObject({ turnId: 'B', roles: { A: 'across', B: 'down' } });
    expect(() => new DomineeringGame(['A', 'B', 'C'], cfg())).toThrow('Domineering needs 2 players, or 4 in 2 vs 2');
    expect(() => new DomineeringGame(['A', 'B', 'C', 'D'], cfg())).toThrow('Domineering needs 2 players, or 4 in 2 vs 2');
  });

  it("the host's role choice; random: on Play again the last game's loser lays down", () => {
    const g = fresh({ role: 'across' });
    domineeringModule.onStart!(g, [seat('A', true), seat('B', false)]);
    expect(g.view()).toMatchObject({ turnId: 'B', roles: { A: 'across', B: 'down' } });
    const h = fresh({ role: 'down' });
    domineeringModule.onStart!(h, [seat('A', false), seat('B', true)]);
    expect(h.view()).toMatchObject({ turnId: 'B', roles: { B: 'down' } });
    const k = fresh({ role: 'random' });
    domineeringModule.onStart!(k, [seat('A', true, 1), seat('B', false, 2)]);
    expect(k.view()).toMatchObject({ turnId: 'B', roles: { B: 'down' } });
    const s = fresh();
    domineeringModule.onStart!(s, [seat('A', true), seat('B', false)]);
    expect(s.down).toBe('A');
  });

  it('domFits and domPlaces', () => {
    const cells = new Array(36).fill(-1);
    expect(domFits(cells, 6, 30, 'down')).toBe(false);
    expect(domFits(cells, 6, 34, 'across')).toBe(true);
    expect(domFits(cells, 6, 29, 'across')).toBe(false);
    expect(domFits(cells, 6, 5, 'across')).toBe(false);
    expect(domFits(cells, 6, 36, 'across')).toBe(false);
    expect(domFits(cells, 6, 1.5, 'down')).toBe(false);
    cells[7] = 1;
    expect(domFits(cells, 6, 1, 'down')).toBe(false);
    expect(domPlaces(cells, 6, 'down')).toHaveLength(30 - 2);
  });
});

describe('Domineering moves', () => {
  it('down covers the cell and the one below, across the cell and the one right; options count what each could lay', () => {
    const g = fresh();
    expect(place(g, 'A', 0)).toEqual([{ kind: 'domineering', ev: { type: 'place', playerId: 'A', cell: 0, dir: 'down', auto: false } }]);
    expect(g.cells[0]).toBe(0);
    expect(g.cells[7]).toBe(0);
    expect(g.view()).toMatchObject({ turnId: 'B', moves: 1, options: { A: 40, B: 40 }, last: { seq: 1, playerId: 'A', cell: 0, dir: 'down', auto: false } });
    place(g, 'B', 1);
    expect(g.cells[1]).toBe(1);
    expect(g.cells[2]).toBe(1);
    expect(domineeringModule.tallies(g, 'B')).toEqual({ dominoes: 1 });
  });

  it('error texts and payload checks', () => {
    const g = fresh();
    expect(err(() => place(g, 'B', 0))).toBe('Not your turn');
    expect(err(() => place(g, 'Z', 0))).toBe("You're not playing this game");
    expect(err(() => place(g, 'A', 42))).toBe('No room for a domino down there');
    expect(err(() => place(g, 'A', 49))).toBe('No room for a domino down there');
    expect(err(() => domineeringModule.move(g, 'A', { type: 'place', cell: 'x' }))).toBe('Pick a square for your domino');
    expect(err(() => domineeringModule.move(g, 'A', { type: 'eat' }))).toBe('Invalid move');
    place(g, 'A', 0);
    expect(err(() => place(g, 'B', 6))).toBe('No room for a domino across there');
    expect(err(() => place(g, 'B', 7))).toBe('No room for a domino across there');
    expect(parseDomineeringMove({ type: 'place', cell: 3, auto: true })).toEqual({ type: 'place', cell: 3, auto: true });
  });
});

describe('Domineering end', () => {
  it('the next player has nowhere to lay a domino: they lose at once', () => {
    const g = fresh({ size: 6 });
    only(g, [0, 6, 12, 18]);
    const events = place(g, 'A', 0);
    expect(events).toEqual([
      { kind: 'domineering', ev: { type: 'place', playerId: 'A', cell: 0, dir: 'down', auto: false } },
      { kind: 'domineering', ev: { type: 'stuck', playerId: 'B' } },
      { kind: 'gameOver', loserId: null },
    ]);
    expect(g.view()).toMatchObject({ winner: 'A', turnId: null, places: { A: 1, B: 2 } });
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B']);
    expect(said(g, events)).toEqual([['over', 'B has no room for a domino. A wins 🎉']]);
    expect(err(() => place(g, 'B', 12))).toBe('The game is over');
  });

  it('a player down to one spot is told', () => {
    const g = fresh({ size: 6 });
    only(g, [0, 6, 12, 18, 30, 31]);
    expect(said(g, place(g, 'A', 0))).toEqual([['play', 'B has room for just one more domino 😬']]);
  });

  it('a walk-out hands the game to the other; a kick stops it; closed: nobody wins', () => {
    const g = fresh();
    const events = g.leave('A');
    expect(g.view()).toMatchObject({ winner: 'B', places: { B: 1, A: 2 } });
    expect(g.losers()).toEqual(['A']);
    expect(said(g, events)).toEqual([['over', 'Game over. B wins 🎉']]);
    const h = fresh();
    expect(said(h, h.removePlayer('B'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect(h.winners()).toEqual([]);
    const k = fresh();
    expect(said(k, k.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
    expect(k.winners()).toEqual([]);
  });

  it('a stand-in move is marked auto; a bot move never is', () => {
    const g = new DomineeringGame(['A', 'B'], cfg({ size: 6 }), () => 0, ['B']);
    const m = domineeringModule.botMove(g, 'A', 'hard', Math.random) as { auto: boolean };
    expect(m.auto).toBe(true);
    domineeringModule.move(g, 'A', m);
    expect(g.last?.auto).toBe(true);
    domineeringModule.move(g, 'B', { ...(domineeringModule.botMove(g, 'B', 'normal', Math.random) as object), auto: true });
    expect(g.last?.auto).toBe(false);
  });
});
