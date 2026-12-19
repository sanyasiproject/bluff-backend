import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/domineering/brain.js';
import { domFits } from '../src/games/domineering/core.js';
import { DomineeringGame } from '../src/games/domineering/game.js';
import { domineeringModule as mod } from '../src/games/domineering/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number | boolean>;
const cfg = (opts: Opts = {}, teams = false) => parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering', teams, opts });
const name = (id: string | null) => id ?? '?';
const said = (g: DomineeringGame, events: GameEvent[]) => events.map((e) => mod.describe(g, e, name)).filter((x) => x !== null);
const place = (g: DomineeringGame, id: string, cell: number) => mod.move(g, id, { type: 'place', cell });
/** 2 vs 2: A and C (seats 0 and 2) against B and D; rand 0: A's team lays down and A moves first */
const team = (opts: Opts = {}, rand = () => 0, bots: string[] = []) => new DomineeringGame(['A', 'B', 'C', 'D'], cfg(opts, true), rand, bots);
const seat = (id: string, lastPlace: number | null = null) => ({ id, userId: null, name: id, bot: false, host: id === 'B', lastPlace });
/** every square covered but these */
const only = (g: DomineeringGame, free: number[]) => g.cells.forEach((_, i) => (g.cells[i] = free.includes(i) ? -1 : 0));

describe('Domineering: who can play', () => {
  it('2 players, or 4 in 2 vs 2; never 3, never 4 without teams', () => {
    const text = 'Domineering needs 2 players, or 4 in 2 vs 2';
    expect(() => mod.checkStart!(cfg(), 3)).toThrow(text);
    expect(() => mod.checkStart!(cfg({}, true), 3)).toThrow(text);
    expect(() => mod.checkStart!(cfg(), 4)).toThrow(text);
    expect(() => mod.checkStart!(cfg({}, true), 4)).not.toThrow();
    expect(() => mod.checkStart!(cfg(), 2)).not.toThrow();
    expect(() => new DomineeringGame(['A', 'B', 'C', 'D'], cfg())).toThrow(text);
    expect(new DomineeringGame(['A', 'B'], cfg({}, true), () => 0).view()).toMatchObject({ format: 'duel', teams: null, out: [], round: 1, winnerIds: [] });
  });
});

describe('Domineering 2 vs 2', () => {
  it('partners share their team direction; turns go seat by seat; cells keep the seat index', () => {
    const g = team();
    expect(g.view()).toMatchObject({
      format: 'teams', teams: [['A', 'C'], ['B', 'D']], out: [], round: 1, winnerIds: [], turnId: 'A',
      roles: { A: 'down', B: 'across', C: 'down', D: 'across' }, options: { A: 42, B: 42, C: 42, D: 42 },
    });
    expect(team({}, () => 1).view()).toMatchObject({ turnId: 'B', roles: { A: 'across', B: 'down', C: 'across', D: 'down' } });
    place(g, 'A', 0);
    expect(g.turnId).toBe('B');
    place(g, 'B', 1);
    expect(g.turnId).toBe('C');
    place(g, 'C', 3);
    expect(g.turnId).toBe('D');
    place(g, 'D', 5);
    expect(g.turnId).toBe('A');
    expect([g.cells[0], g.cells[7], g.cells[1], g.cells[2], g.cells[3], g.cells[10], g.cells[5], g.cells[6]]).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(() => place(g, 'C', 14)).toThrow('Not your turn');
    expect(() => place(g, 'A', 7)).toThrow('No room for a domino down there');
    expect(g.view().options.A).toBe(g.view().options.C);
  });

  it("the role option is seat 0's team's; random: on Play again the losing team lays down", () => {
    const a = team({ role: 'across' });
    mod.onStart!(a, [seat('A'), seat('B'), seat('C'), seat('D')]);
    expect(a.view()).toMatchObject({ turnId: 'B', roles: { A: 'across', B: 'down', C: 'across', D: 'down' } });
    const d = team({ role: 'down' }, () => 1);
    mod.onStart!(d, [seat('A'), seat('B'), seat('C'), seat('D')]);
    expect(d.view()).toMatchObject({ turnId: 'A', roles: { A: 'down', C: 'down' } });
    const r = team({ role: 'random' });
    mod.onStart!(r, [seat('A', 2), seat('B', 1), seat('C', 2), seat('D', 1)]);
    expect(r.view()).toMatchObject({ turnId: 'A', roles: { A: 'down' } });
    const s = team({ role: 'random' });
    mod.onStart!(s, [seat('A', 1), seat('B', 2), seat('C', null), seat('D', 2)]);
    expect(s.view()).toMatchObject({ turnId: 'B', roles: { B: 'down', D: 'down' } });
  });

  it('the next team has no room: both partners win, the stuck team is 2nd', () => {
    const g = team({ size: 6 });
    only(g, [0, 6, 12, 18]);
    const events = place(g, 'A', 0);
    expect(events.at(-2)).toEqual({ kind: 'domineering', ev: { type: 'stuck', playerId: 'B' } });
    expect(said(g, events)).toEqual([['over', 'B has no room for a domino. A and C win 🎉']]);
    expect(g.view()).toMatchObject({ winner: 'A', winnerIds: ['A', 'C'], turnId: null, places: { A: 1, C: 1, B: 2, D: 2 } });
    expect([g.winners(), g.losers()]).toEqual([['A', 'C'], ['B', 'D']]);
  });

  it('a partner who leaves: the other plays on for the team; both gone: the other team wins', () => {
    const g = team();
    place(g, 'A', 0);
    expect(said(g, g.leave('D'))).toEqual([['play', 'D left. B plays on for the team']]);
    expect(g.view()).toMatchObject({ out: ['D'], turnId: 'B' });
    place(g, 'B', 1);
    place(g, 'C', 3);
    // seat 3 (D) is played by B
    expect(g.turnId).toBe('B');
    place(g, 'B', 5);
    expect(g.turnId).toBe('A');
    expect(said(g, g.leave('A'))).toEqual([['play', 'A left. C plays on for the team']]);
    expect(g.turnId).toBe('C');
    expect(said(g, g.leave('B'))).toEqual([['over', 'Game over. C wins 🎉']]);
    expect(g.view()).toMatchObject({ winnerIds: ['C'], out: ['D', 'A', 'B'], places: { C: 1, A: 2, B: 2, D: 2 } });
    const h = team();
    h.leave('B');
    expect(said(h, h.leave('D'))).toEqual([['over', 'Game over. A and C win 🎉']]);
    const k = team();
    k.leave('B');
    expect(said(k, k.removePlayer('D'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect(k.winners()).toEqual([]);
  });

  it("bots read the mover's role from roles and lay their team's direction", () => {
    const g = team({ size: 6 }, () => 0, ['A', 'B', 'C', 'D']);
    const rand = mulberry32(7);
    for (let i = 0; !g.over && i < 40; i++) {
      const id = g.turnId!;
      const level = (['normal', 'hard', 'expert'] as const)[i % 3];
      const m = decide(g, id, level, rand, 20);
      expect(domFits(g.cells, g.size, m.cell, g.view().roles[id])).toBe(true);
      place(g, id, m.cell);
    }
    expect(g.over).toBe(true);
    expect(g.winnerIds).toEqual(g.teams![g.teamOf(g.winnerIds[0])]);
  });
});
