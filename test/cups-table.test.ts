import { describe, expect, it } from 'vitest';
import { allTables, averaged, matchSides, pointsFor, readyMatches, reportGame, standings } from '../src/cups/engine/index.js';
import type { CupCore, CupHow, CupMatchView, CupPointsRule } from '../src/types.js';
import { rules, start } from './cups-helpers.js';

/** a finished league from game results (places best first); absent: per game, sides that didn't play it */
function league(sides: string[], games: string[][][], o: { points?: CupPointsRule; toss?: string[]; done?: boolean; gone?: string[]; cut?: number; absent?: Record<number, string[]>; how?: Record<number, CupHow> } = {}): CupCore {
  const matches: CupMatchView[] = games.map((places, i) => ({
    id: `m${i + 1}`,
    stage: 'league',
    round: i,
    no: i + 1,
    label: `Day ${i + 1}`,
    phase: 'league',
    slots: places.flat().map((side) => ({ side, src: null })),
    advance: 0,
    bestOf: 1,
    game: null,
    status: 'done',
    games: [],
    score: {},
    result: { places, how: o.how?.[i] ?? 'played' },
    tables: [],
    deadline: null,
    readyAt: null,
    replays: 0,
    ...(o.absent?.[i] ? { absent: o.absent[i] } : {}),
  }));
  return {
    settings: rules({ format: 'league', playoff: 'final', points: o.points ?? 'classic' }),
    sides,
    gone: o.gone ?? [],
    stages: [{ id: 'league', kind: 'league', name: 'League', cut: o.cut ?? 2, done: o.done ?? true }],
    matches,
    championId: null,
    podium: [],
    tossOrder: o.toss ?? sides,
  };
}

const order = (cup: CupCore) => standings(cup, 'league').map((r) => r.side);

describe('points', () => {
  it('classic: round(3(k - p) / (k - 1)) for place p of k: 3/0, 3/2/0, 3/2/1/0, 3/2/2/1/0; a one-v-one draw 1; ties take the better place', () => {
    expect([pointsFor('classic', 2, 1, 1), pointsFor('classic', 2, 1, 2), pointsFor('classic', 2, 2, 1)]).toEqual([3, 1, 0]);
    expect([1, 2, 3].map((p) => pointsFor('classic', 3, p, 1))).toEqual([3, 2, 0]);
    expect([1, 2, 3, 4].map((p) => pointsFor('classic', 4, p, 1))).toEqual([3, 2, 1, 0]);
    expect([1, 2, 3, 4, 5].map((p) => pointsFor('classic', 5, p, 1))).toEqual([3, 2, 2, 1, 0]);
    expect([pointsFor('classic', 4, 1, 2), pointsFor('classic', 4, 2, 2), pointsFor('classic', 3, 2, 2), pointsFor('classic', 5, 4, 2)]).toEqual([3, 2, 2, 1]);
  });

  it('winner only: 1st 3, a shared 1st 1 each, everyone else 0', () => {
    expect([pointsFor('winner', 4, 1, 1), pointsFor('winner', 4, 1, 2), pointsFor('winner', 4, 2, 1), pointsFor('winner', 2, 1, 2)]).toEqual([3, 1, 0, 1]);
  });
});

describe('tables', () => {
  it('counts played, wins, draws, losses, points and form (oldest first, last 5)', () => {
    const games = [[['a'], ['b']], [['a', 'b']], [['b'], ['a']], [['a'], ['b']], [['a'], ['b']], [['a'], ['b']]];
    const [a, b] = standings(league(['a', 'b'], games), 'league');
    expect(a).toMatchObject({ side: 'a', rank: 1, played: 6, won: 4, drawn: 1, lost: 1, firsts: 4, seconds: 0, points: 13, goesOn: true, toss: false });
    expect(a.form).toEqual(['D', 'L', 'W', 'W', 'W']);
    expect(b).toMatchObject({ played: 6, won: 1, drawn: 1, lost: 4, points: 4 });
  });

  it('bigger games: firsts and seconds, places in the form', () => {
    const [row] = standings(league(['a', 'b', 'c', 'd'], [[['b'], ['a'], ['c'], ['d']], [['a', 'c'], ['b'], ['d']], [['d'], ['b'], ['c'], ['a']]]), 'league').filter((r) => r.side === 'a');
    expect(row).toMatchObject({ played: 3, won: 0, drawn: 1, lost: 2, firsts: 1, seconds: 1, points: 2 + 3 + 0 });
    expect(row.form).toEqual(['2', 'D', '4']);
  });

  it('ties: points, then firsts, then head-to-head, then seconds, then the coin', () => {
    // firsts: a won twice, b once (both 6 points)
    const firsts = league(['a', 'b', 'c', 'd'], [[['a'], ['c']], [['a'], ['d']], [['c'], ['a']], [['b'], ['d']], [['b', 'c']], [['b', 'd']], [['b', 'c']]], { toss: ['b', 'a', 'c', 'd'] });
    expect(order(firsts).slice(0, 2)).toEqual(['a', 'b']);
    // head-to-head: a beat b, both on 4 points and 1 win, the coin would favour b
    const h2h = league(['a', 'b', 'c', 'd'], [[['a'], ['b']], [['a', 'c']], [['b'], ['d']], [['b', 'c']]], { toss: ['b', 'c', 'a', 'd'] });
    expect(standings(h2h, 'league').map((r) => [r.side, r.points, r.toss])).toEqual([['a', 4, false], ['b', 4, false], ['c', 2, false], ['d', 0, false]]);
    // seconds: a and b on 5 points and 1 first each in games of 4, never met; a has a 2nd, the coin would favour b
    const games = [
      [['a'], ['w'], ['x'], ['y']],
      [['b'], ['z'], ['w'], ['x']],
      [['w'], ['a'], ['y'], ['z']],
      [['x'], ['z'], ['b'], ['y']],
      [['y'], ['w'], ['b'], ['x']],
      [['z'], ['x'], ['w'], ['a']],
    ];
    const rows = standings(league(['a', 'b', 'w', 'x', 'y', 'z'], games, { toss: ['b', 'a', 'w', 'x', 'y', 'z'], done: false }), 'league');
    expect(rows.map((r) => [r.side, r.points, r.firsts, r.seconds, r.toss])).toEqual([
      ['w', 9, 1, 2, false],
      ['z', 7, 1, 2, false],
      ['x', 6, 1, 1, false],
      ['a', 5, 1, 1, false],
      ['b', 5, 1, 0, false],
      ['y', 4, 1, 0, false],
    ]);
  });

  it('the coin settles what nothing else does, and says so only once the table is done', () => {
    const even = (done: boolean) => standings(league(['a', 'b', 'c'], [[['a', 'b', 'c']]], { toss: ['c', 'a', 'b'], done }), 'league');
    expect(even(true).map((r) => [r.side, r.toss])).toEqual([['c', true], ['a', true], ['b', true]]);
    expect(even(false).map((r) => r.toss)).toEqual([false, false, false]);
  });

  it('head-to-head in bigger games scores only the tied sides against each other', () => {
    // a and b on 7 points and 1 first; a has more 2nds, but b beat a in the one game they shared
    const games = [
      [['a'], ['c'], ['d']],
      [['b'], ['c'], ['e']],
      [['c'], ['b'], ['d'], ['a']],
      [['d'], ['a'], ['e']],
      [['c'], ['a'], ['e']],
      [['c'], ['d'], ['b'], ['e']],
      [['d'], ['c'], ['b'], ['e']],
    ];
    const rows = standings(league(['a', 'b', 'c', 'd', 'e'], games, { toss: ['a', 'b', 'c', 'd', 'e'] }), 'league');
    expect(rows.map((r) => [r.side, r.points, r.firsts, r.seconds])).toEqual([['c', 15, 3, 3], ['d', 9, 2, 1], ['b', 7, 1, 1], ['a', 7, 1, 2], ['e', 0, 0, 0]]);
  });

  it('leavers drop to the bottom and never go on; no-shows score nothing; void games do not count', () => {
    const games = [[['a'], ['b']], [['c'], ['d']], [['a'], ['c']], [['b'], ['d']], [['c', 'd']]];
    const cup = league(['a', 'b', 'c', 'd'], games, { gone: ['a'], toss: ['c', 'b', 'a', 'd'], absent: { 1: ['d'], 4: ['c', 'd'] }, how: { 1: 'walkover', 4: 'void' } });
    cup.matches[4].result = { places: [], how: 'void' };
    const rows = standings(cup, 'league');
    expect(rows.map((r) => r.side)).toEqual(['c', 'b', 'd', 'a']);
    expect(rows[3]).toMatchObject({ side: 'a', points: 6, goesOn: false, rank: 4 });
    expect(rows[0]).toMatchObject({ side: 'c', played: 2, points: 3 });
    expect(rows[2]).toMatchObject({ side: 'd', played: 2, points: 0, form: ['L', 'L'] });
    expect(rows.filter((r) => r.goesOn).map((r) => r.side)).toEqual(['c', 'b']);
    expect(Object.keys(allTables(cup))).toEqual(['league']);
  });

  it('a finished table whose sides played different numbers of games ranks by points per game, then the usual tie-breaks', () => {
    // a: 1 game, 3 points; b: 2 games, 4; e: 2 games, 4; c: 2 games, 3; d: 3 games, 0
    const games = [[['a'], ['c']], [['b'], ['d']], [['b', 'e']], [['c'], ['d']], [['e'], ['d']]];
    const table = (done: boolean) => standings(league(['a', 'b', 'c', 'd', 'e'], games, { toss: ['e', 'b', 'a', 'c', 'd'], done }), 'league');
    expect(table(false).map((r) => [r.side, r.points, r.played])).toEqual([['e', 4, 2], ['b', 4, 2], ['a', 3, 1], ['c', 3, 2], ['d', 0, 3]]);
    expect(table(true).map((r) => r.side)).toEqual(['a', 'e', 'b', 'c', 'd']);
    expect(table(true).map((r) => r.toss)).toEqual([false, true, true, false, false]);
    expect(averaged(league(['a', 'b', 'c', 'd', 'e'], games), 'league')).toBe(true);
    // the same games played: points as usual; a side that left doesn't count
    const even = league(['a', 'b', 'c'], [[['a'], ['b']], [['c'], ['a']], [['b'], ['c']]], { gone: ['c'] });
    expect(averaged(even, 'league')).toBe(false);
    expect(averaged(league(['a', 'b', 'c'], [[['a'], ['b']]], { gone: ['c'] }), 'league')).toBe(false);
  });

  it('a 1v1 points table with an odd number of sides ranks by points per game when rests leave games played uneven', () => {
    const { cup, rand } = start(rules({ format: 'league', playoff: 'none', rounds: 2 }), 5);
    for (let i = 0; i < 20 && readyMatches(cup).length; i++) {
      const m = readyMatches(cup)[0];
      reportGame(cup, m.id, { places: matchSides(m).map((x) => [x]), at: 1, gameId: `avg${i}` }, rand);
    }
    const st = cup.stages[0];
    expect([st.done, st.byAverage]).toEqual([true, true]);
    const rows = standings(cup, 'league');
    const avg = rows.map((r) => (r.played ? r.points / r.played : 0));
    expect([...avg].sort((x, y) => y - x)).toEqual(avg);
    expect(new Set(rows.map((r) => r.played)).size).toBe(2);
  });
});
