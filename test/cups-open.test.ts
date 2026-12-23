// Open cups (pure engine): joining any time, games from whoever is free, the best five games, real games only, closing, and the finish prize.
import { describe, expect, it } from 'vitest';
import {
  addGames,
  allTables,
  championWins,
  closeOpen,
  cupFinishers,
  cupPhases,
  cupSettingsProblems,
  cupShape,
  cupTimeProblems,
  cupWinners,
  defaultCupSettings,
  dropGame,
  joinOpen,
  matchSides,
  openReady,
  openTables,
  planCup,
  playedToEnd,
  prizeSides,
  reportTable,
  sideLeft,
  sideStatus,
  standings,
  tableStarted,
} from '../src/cups/engine/index.js';
import { CUP_FINISH_PRIZE, CUP_KIND_NAMES, CUP_KINDS, CUPS, type CupCore, type CupSettings, type GameKind } from '../src/types.js';
import { seeded } from './cups-helpers.js';

const rand = seeded(7);
const MIN = 60_000;

const rules = (over: Partial<CupSettings> = {}): CupSettings => ({ ...defaultCupSettings('Ravi', 'chess'), format: 'open', maxSides: 16, leagueSize: 4, turnUpMin: 3, ...over });
/** an open cup with these people in it */
function open(people: string[], over: Partial<CupSettings> = {}): CupCore {
  const cup = planCup(rules(over), people.slice(0, 1), rand);
  for (const p of people.slice(1)) joinOpen(cup, p, rand);
  return cup;
}
let gameNo = 0;
/** one game between these, best first, as long as sec */
function play(cup: CupCore, order: string[], o: { sec?: number; quit?: string[]; game?: GameKind } = {}) {
  addGames(cup, [{ sides: order, pick: { game: o.game ?? cup.settings.games.list[0].game } }], rand);
  const m = cup.matches[cup.matches.length - 1];
  const id = `g${++gameNo}`;
  expect(tableStarted(cup, m.id, 0, id)).toBe(true);
  reportTable(cup, m.id, 0, id, order.map((p) => [p]), rand, 1, { sec: o.sec ?? 60, quit: o.quit });
  expect(m.status).toBe('done');
  return m;
}
const seats = (cup: CupCore, waiting: [string, number][], now: number, allowed?: (k: GameKind) => boolean, alone = false) => {
  const { games, again } = openTables(cup, waiting.map(([side, at]) => ({ side, at })), rand, { now, patience: 15_000, alone, allowed });
  return { sides: games.map((g) => g.sides), picks: games.map((g) => g.pick.game), again };
};

describe('open cups: rules', () => {
  it('starts with one person and an open table, and needs no bracket', () => {
    const cup = open(['a']);
    expect(cup.stages).toEqual([expect.objectContaining({ id: 'league', kind: 'league', done: false })]);
    expect(cup.matches).toEqual([]);
    expect(cupSettingsProblems(rules(), null)).toEqual([]);
    expect(cupShape(rules(), 16)).toMatchObject({ matches: 0, steps: [{ name: 'Open table' }] });
    expect(cupPhases(rules({ games: { mode: 'rotate', list: [{ game: 'chess' }, { game: 'ludo' }] } }), 16)[0].sizes).toEqual([2, 3, 4]);
  });

  it('is for single players, and every game must fit its tables', () => {
    expect(cupSettingsProblems(rules({ teams: true, maxSides: 8 }), null)).toContain('An open cup is for single players. Pick solo');
    expect(cupSettingsProblems(rules({ leagueSize: 2, games: { mode: 'one', list: [{ game: 'rmcs' }] } }), null)[0]).toMatch(/is for 4 players, but games here take up to 2/);
    expect(cupSettingsProblems(rules({ leagueSize: 4, games: { mode: 'one', list: [{ game: 'rmcs' }] } }), null)).toEqual([]);
  });

  it('times: closes 20 minutes to 24 hours from now, meets before that; other cups start within 7 days; times already set can pass', () => {
    const now = 1_800_000_000_000;
    const at = (closeAt: number | null, startAt: number | null = null) => cupTimeProblems(rules({ closeAt, startAt }), now);
    expect(at(null)).toEqual(['Pick when the cup closes']);
    expect(at(now + 5 * MIN)[0]).toMatch(/20 minutes or more/);
    expect(at(now + 25 * 60 * MIN)[0]).toMatch(/within 24 hours/);
    expect(at(now + 120 * MIN)).toEqual([]);
    expect(at(now + 120 * MIN, now + 60 * MIN)).toEqual([]);
    expect(at(now + 120 * MIN, now + 121 * MIN)[0]).toMatch(/meeting time before/);
    const ko = (startAt: number | null, before?: number) => cupTimeProblems({ ...defaultCupSettings('R'), startAt }, now, before === undefined ? undefined : { startAt: before });
    expect(ko(null)).toEqual([]);
    expect(ko(now + 60 * MIN)).toEqual([]);
    expect(ko(now - 5 * MIN)[0]).toMatch(/still to come/);
    expect(ko(now - 5 * MIN, now - 5 * MIN)).toEqual([]);
    expect(ko(now + 8 * 1440 * MIN)[0]).toMatch(/within 7 days/);
    expect(ko(NaN)[0]).toMatch(/still to come/);
  });
});

describe('open cups: who plays whom', () => {
  it('two people waiting for a game for 2 play at once; one waits alone', () => {
    const cup = open(['a', 'b', 'c']);
    expect(seats(cup, [['a', 0]], 100)).toEqual({ sides: [], picks: [], again: null });
    expect(seats(cup, [['a', 0], ['b', 50]], 100).sides).toEqual([['a', 'b']]);
    expect(seats(cup, [['c', 60], ['a', 0], ['b', 50]], 100).sides).toEqual([['a', 'b']]);
  });

  it('a game for up to 4 waits a little for a full table, then plays with those there', () => {
    const cup = open(['a', 'b', 'c', 'd', 'e'], { games: { mode: 'one', list: [{ game: 'ludo' }] } });
    expect(seats(cup, [['a', 0], ['b', 2_000]], 3_000)).toEqual({ sides: [], picks: [], again: 15_000 });
    expect(seats(cup, [['a', 0], ['b', 2_000], ['c', 9_000]], 15_000).sides).toEqual([['a', 'b', 'c']]);
    // nobody else is around: no waiting for people who can't come
    expect(seats(cup, [['a', 0], ['b', 2_000]], 3_000, undefined, true).sides).toEqual([['a', 'b']]);
    const five = seats(cup, [['a', 0], ['b', 0], ['c', 0], ['d', 0], ['e', 1_000]], 1_000);
    expect(five.sides).toHaveLength(1);
    expect(five.sides[0]).toHaveLength(4);
    expect(five.again).toBeNull();
  });

  it('pairs people who have met least, longest waiting first; the same two again wait a little while others play', () => {
    const cup = open(['a', 'b', 'c', 'd']);
    play(cup, ['a', 'b']);
    expect(seats(cup, [['a', 0], ['b', 1], ['c', 2]], 100).sides).toEqual([['a', 'c']]);
    // only the two of them are here: play again at once
    expect(seats(cup, [['a', 0], ['b', 1]], 100).sides).toEqual([['a', 'b']]);
    // c and d are playing: a and b wait for one of them, but not for long
    addGames(cup, [{ sides: ['c', 'd'], pick: { game: 'chess' } }], rand);
    expect(seats(cup, [['a', 0], ['b', 1]], 100)).toMatchObject({ sides: [], again: 15_000 });
    expect(seats(cup, [['a', 0], ['b', 1]], 15_000).sides).toEqual([['a', 'b']]);
  });

  it('takes the next game of the list that fits, and skips one that is switched off', () => {
    const list = [{ game: 'chess' as const }, { game: 'rmcs' as const }, { game: 'ludo' as const }];
    const cup = open(['a', 'b', 'c', 'd'], { games: { mode: 'rotate', list } });
    expect(seats(cup, [['a', 0], ['b', 0]], 100).picks).toEqual(['chess']);
    play(cup, ['a', 'b'], { game: 'chess' });
    // Raja Mantri's turn, but it takes 4: two people get Ludo, the next one they can play (not Chess again)
    expect(seats(cup, [['a', 0], ['b', 0]], 100)).toEqual({ sides: [], picks: [], again: 15_000 });
    expect(seats(cup, [['a', 0], ['b', 0]], 15_000).picks).toEqual(['ludo']);
    expect(seats(cup, [['a', 0], ['b', 0], ['c', 0], ['d', 0]], 100).picks).toEqual(['rmcs']);
    expect(seats(cup, [['a', 0], ['b', 0], ['c', 0], ['d', 0]], 100, (k) => k !== 'rmcs').picks).toEqual(['ludo']);
    expect(seats(cup, [['a', 0], ['b', 0]], 100, () => false)).toEqual({ sides: [], picks: [], again: null });
    // one game that takes exactly 4 never makes a smaller table, however long they wait
    const four = open(['a', 'b'], { games: { mode: 'one', list: [{ game: 'rmcs' }] } });
    expect(seats(four, [['a', 0], ['b', 0]], 999_999)).toEqual({ sides: [], picks: [], again: null });
  });
});

describe('open cups: the table', () => {
  it('counts the best five games, so more games never cost points and never add more than five wins', () => {
    const cup = open(['a', 'b', 'c']);
    for (let i = 0; i < 7; i++) play(cup, ['a', 'b']);
    for (let i = 0; i < 6; i++) play(cup, ['c', 'a']);
    const rows = Object.fromEntries(standings(cup, 'league').map((r) => [r.side, r]));
    expect(rows.a).toMatchObject({ played: 13, won: 7, lost: 6, points: 3 * CUPS.openBest, real: 13 });
    expect(rows.c).toMatchObject({ played: 6, points: 3 * CUPS.openBest });
    // level on points: more wins first
    expect(standings(cup, 'league').map((r) => r.side)).toEqual(['a', 'c', 'b']);
  });

  it('someone who joins late or comes back keeps their points; a player who leaves drops to the bottom', () => {
    const cup = open(['a', 'b']);
    play(cup, ['a', 'b']);
    joinOpen(cup, 'z', rand);
    play(cup, ['z', 'b']);
    sideLeft(cup, 'a', rand);
    expect(standings(cup, 'league').map((r) => r.side)).toEqual(['z', 'b', 'a']);
    joinOpen(cup, 'a', rand);
    expect(cup.sides.filter((s) => s === 'a')).toHaveLength(1);
    expect(standings(cup, 'league').find((r) => r.side === 'a')).toMatchObject({ points: 3, played: 1 });
  });

  it('dropped games give nobody points, and the next game gets a new number', () => {
    const cup = open(['a', 'b', 'c']);
    addGames(cup, [{ sides: ['a', 'b'], pick: { game: 'chess' } }], rand);
    dropGame(cup, 'm1', ['b'], rand);
    expect(cup.matches[0]).toMatchObject({ status: 'done', absent: ['b'], result: { how: 'void' } });
    expect(standings(cup, 'league').every((r) => r.played === 0 && r.points === 0)).toBe(true);
    expect(cup.stages[0].done).toBe(false);
    addGames(cup, [{ sides: ['a', 'c'], pick: { game: 'chess' } }], rand);
    expect(cup.matches.map((m) => [m.id, m.label])).toEqual([['m1', 'Game 1'], ['m2', 'Game 2']]);
  });
});

describe('open cups: closing and prizes', () => {
  /** a and b play 3 real games, c plays 2 */
  const evening = () => {
    const cup = open(['a', 'b', 'c']);
    play(cup, ['a', 'b']);
    play(cup, ['c', 'a']);
    play(cup, ['c', 'b']);
    play(cup, ['a', 'b']);
    return cup;
  };

  it('stays open until it is closed, then the best of those with three real games win', () => {
    const cup = evening();
    expect(cup.championId).toBeNull();
    expect(openReady(cup).sort()).toEqual(['a', 'b']);
    // c has the best start but only two games: not in the running yet
    closeOpen(cup, rand);
    expect(cup.podium).toEqual([['a'], ['b']]);
    expect(cup.championId).toBe('a');
    expect(championWins(cup)).toBe(2);
    expect(standings(cup, 'league').map((r) => r.side)).toEqual(['a', 'b', 'c']);
    // two in the running: no coins, like any cup of two
    expect(prizeSides(cup)).toBe(2);
    expect([cupWinners(cup), cupFinishers(cup)]).toEqual([[], []]);
  });

  it('pays the top three and the finish prize to everyone else with three real games', () => {
    const cup = open(['a', 'b', 'c', 'd', 'e']);
    for (const [x, y] of [['a', 'b'], ['a', 'c'], ['a', 'd'], ['b', 'c'], ['b', 'd'], ['c', 'd'], ['e', 'a']] as const) play(cup, [x, y]);
    closeOpen(cup, rand);
    expect(prizeSides(cup)).toBe(4);
    expect(cupWinners(cup).map((w) => [w.id, w.place, w.coins])).toEqual([['a', 1, 20_000], ['b', 2, 10_000], ['c', 3, 5_000]]);
    // d lost all three and still finishes with coins; e played one game
    expect(cupFinishers(cup)).toEqual([{ id: 'd', place: 0, coins: CUP_FINISH_PRIZE }]);
    expect(cupFinishers(cup, ['d'])).toEqual([]);
  });

  it('the place on the result comes from the full table, also in an app that only has the latest games', () => {
    const cup = open(['a', 'b', 'c', 'd', 'e']);
    for (const [x, y] of [['a', 'b'], ['a', 'c'], ['a', 'd'], ['b', 'c'], ['b', 'd'], ['c', 'd'], ['c', 'e'], ['e', 'd']] as const) play(cup, [x, y]);
    closeOpen(cup, rand);
    const places = (view: CupCore) => Object.fromEntries(cup.sides.map((side) => [side, sideStatus(view, side).place]));
    expect(places(cup)).toEqual({ a: 1, b: 2, c: 3, d: 4, e: 5 });
    const app = { ...cup, matches: cup.matches.slice(-2), tables: allTables(cup) };
    expect(places(app)).toEqual(places(cup));
  });

  it('a game you walked out of, or one over at once, is not a real game', () => {
    const cup = open(['a', 'b', 'c']);
    play(cup, ['a', 'b'], { quit: ['b'] });
    play(cup, ['a', 'b'], { sec: 5 });
    play(cup, ['a', 'c']);
    const real = Object.fromEntries(standings(cup, 'league').map((r) => [r.side, r.real ?? 0]));
    expect(real).toEqual({ a: 2, b: 0, c: 1 });
  });

  it('nobody wins without two players in the running', () => {
    const cup = open(['a', 'b']);
    play(cup, ['a', 'b']);
    closeOpen(cup, rand);
    expect([cup.championId, cup.podium, cup.stages[0].done]).toEqual([null, [], true]);
  });
});

it('every named cup is in the list shelves count and sort by', () => {
  expect([...CUP_KINDS].sort()).toEqual(Object.keys(CUP_KIND_NAMES).sort());
});

describe('the finish prize in other cups', () => {
  it('goes to everyone else who turned up every time and walked out of nothing', () => {
    const cup = planCup({ ...defaultCupSettings('R', 'chess'), format: 'league', playoff: 'none', leagueSize: 2, rounds: 1, maxSides: 6 }, ['a', 'b', 'c', 'd', 'e', 'f'], rand);
    // a hand-made day: three games, one walk-out, one no-show
    const [x, y, z] = cup.matches;
    const set = (m: typeof x, first: string, last: string, more: object = {}) =>
      Object.assign(m, { slots: [first, last].map((side) => ({ side, src: null })), status: 'done', result: { places: [[first], [last]], how: 'played' }, games: [{ places: [[first], [last]], at: 1, gameId: m.id, sec: 60 }], ...more });
    set(x, 'a', 'b');
    set(y, 'c', 'd', { games: [{ places: [['c'], ['d']], at: 1, gameId: 'y', sec: 60, quit: ['d'] }] });
    set(z, 'e', 'f', { absent: ['f'], games: [], result: { places: [['e'], ['f']], how: 'walkover' } });
    expect(cup.sides.filter((s) => playedToEnd(cup, s)).sort()).toEqual(['a', 'b', 'c']);
    cup.podium = [['a'], ['c'], ['e']];
    // e won by a no-show: a top place, no finish prize; b finished
    expect(cupFinishers(cup).map((p) => p.id)).toEqual(['b']);
    expect(matchSides(z)).toEqual(['e', 'f']);
  });
});
