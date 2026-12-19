import { describe, expect, it } from 'vitest';
import { accountSide, cupTeamPlay, matchSides, membersOf, playsBoards, playsPairs, readyMatches, replayTable, reportTable, standings, stopTable, tableStarted } from '../src/cups/engine/index.js';
import { CUPS, type CupCore, type CupMatchView, type CupSettings, type GameKind } from '../src/types.js';
import { match, rules, start, table } from './cups-helpers.js';

const one = (game: GameKind) => ({ mode: 'one' as const, list: [{ game }] });
let gameNo = 0;
/** starts a table's game and reports its places by account */
function finish(cup: CupCore, m: CupMatchView, board: number, places: string[][], rand: (n: number) => number = () => 0) {
  const id = `t${++gameNo}`;
  expect(tableStarted(cup, m.id, board, id)).toBe(true);
  return reportTable(cup, m.id, board, id, places, rand);
}

/** a final between two teams of two, playing this game */
function teamFinal(game: GameKind, over: Partial<CupSettings> = {}) {
  const { cup, rand } = start(rules({ teams: true, format: 'knockout', games: one(game), ...over }), 2);
  const m = match(cup, 'Final');
  const [A, B] = matchSides(m);
  const [a0, a1] = membersOf(cup, A);
  const [b0, b1] = membersOf(cup, B);
  return { cup, rand, m, A, B, a0, a1, b0, b1 };
}

describe('match tables by how the game is played', () => {
  it("solo: one table of the players in slot order; places by account are places by side; only the table's own game counts", () => {
    const { cup, rand } = start(rules({ format: 'knockout', koSize: 4, koAdvance: 2 }), 8);
    const m = cup.matches[0];
    const sides = matchSides(m);
    expect(m.tables).toEqual([{ board: 0, players: sides, room: null, status: 'waiting', places: null, gameId: null, here: [] }]);
    expect(cup.members?.[sides[0]]).toEqual([sides[0]]);
    expect(tableStarted(cup, m.id, 0, 'g1')).toBe(true);
    expect([m.status, table(m).status, table(m).gameId]).toEqual(['live', 'live', 'g1']);
    expect(reportTable(cup, m.id, 0, 'old', [sides], rand)).toEqual([]);
    expect(reportTable(cup, m.id, 1, 'g1', [sides], rand)).toEqual([]);
    const [a, b, c, d] = sides;
    // strangers are left out, a missing player is last
    const out = reportTable(cup, m.id, 0, 'g1', [[c], [a, 'stranger'], [b]], rand);
    expect(out[0]).toEqual({ kind: 'decided', match: m.id, places: [[c], [a], [b], [d]], how: 'played' });
    expect(table(m)).toMatchObject({ status: 'done', places: [[c], [a], [b], [d]], gameId: 'g1' });
    expect(reportTable(cup, m.id, 0, 'g1', [sides], rand)).toEqual([]);
    expect(tableStarted(cup, m.id, 0, 'g2')).toBe(false);
  });

  it('teams 2v2 in one room (Ludo): seated A0, B0, A1, B1; the team of whoever came first wins; the room stays for the next game', () => {
    const { cup, m, A, B, a0, a1, b0, b1 } = teamFinal('ludo', { finalBestOf: 3 });
    expect(cupTeamPlay(m.game!)).toBe('duo');
    expect(accountSide(cup, b1)).toBe(B);
    expect(m.tables.map((t) => [t.board, t.players])).toEqual([[0, [a0, b0, a1, b1]]]);
    table(m).room = 'ROOM';
    table(m).here = [a0, b0, a1];
    expect(finish(cup, m, 0, [[b1, b0], [a0, a1]])).toEqual([{ kind: 'ready', match: m.id }]);
    expect(m.score).toEqual({ [A]: 0, [B]: 1 });
    expect(m.tables).toEqual([{ board: 0, players: [a0, b0, a1, b1], room: 'ROOM', status: 'waiting', places: null, gameId: null, here: [a0, b0, a1] }]);
    finish(cup, m, 0, [[a1], [b0], [a0], [b1]]);
    expect(finish(cup, m, 0, [[a0, a1, b0, b1]])[0]).toEqual({ kind: 'replay', match: m.id, why: 'draw' });
    finish(cup, m, 0, [[a0, a1], [b0, b1]]);
    expect(m.result).toEqual({ places: [[A], [B]], how: 'played' });
  });

  it('teams in one game of 4 (Crazy 7): places add up 4/3/2/1 per team, then the better best place, else a draw', () => {
    const { cup, m, A, B, a0, a1, b0, b1 } = teamFinal('crazy7', { finalBestOf: 5 });
    expect(cupTeamPlay(m.game!)).toBe('four');
    expect(m.tables[0].players).toEqual([a0, b0, a1, b1]);
    finish(cup, m, 0, [[a0], [b0], [b1], [a1]]);
    expect(m.games[0]).toMatchObject({ places: [[A], [B]], pts: { [A]: 5, [B]: 5 } });
    finish(cup, m, 0, [[b0], [b1], [a0], [a1]]);
    expect(m.games[1]).toMatchObject({ places: [[B], [A]], pts: { [A]: 3, [B]: 7 } });
    // tied places take the better place's points: level and the same best place is a draw, played again
    expect(finish(cup, m, 0, [[a0, b0], [a1, b1]])[0]).toEqual({ kind: 'replay', match: m.id, why: 'draw' });
    expect(m.games[2]).toMatchObject({ places: [[A, B]], pts: { [A]: 6, [B]: 6 } });
    expect(m.score).toEqual({ [A]: 1, [B]: 1 });
  });

  it('teams in a 2-player game (Chess): two boards at once, a win 1 each; level after both, the captains play a decider (board 3)', () => {
    const { cup, rand, m, A, B, a0, a1, b0, b1 } = teamFinal('chess');
    expect(cupTeamPlay(m.game!)).toBe('boards');
    expect(m.tables.map((t) => [t.board, t.players])).toEqual([[1, [a0, b0]], [2, [a1, b1]]]);
    expect(tableStarted(cup, m.id, 2, 'b2')).toBe(true);
    expect(finish(cup, m, 1, [[a0], [b0]])).toEqual([]);
    expect([m.status, table(m, 1).status, table(m, 1).places]).toEqual(['live', 'done', [[A], [B]]]);
    expect(reportTable(cup, m.id, 2, 'b2', [[b1], [a1]], rand)).toEqual([{ kind: 'decider', match: m.id }, { kind: 'ready', match: m.id }]);
    expect(m.status).toBe('ready');
    expect(m.tables.map((t) => [t.board, t.players, t.status])).toEqual([[1, [a0, b0], 'done'], [2, [a1, b1], 'done'], [3, [a0, b0], 'waiting']]);
    const ids = [table(m, 1).gameId, 'b2'];
    const won = finish(cup, m, 3, [[b0], [a0]]);
    expect(won[0]).toEqual({ kind: 'decided', match: m.id, places: [[B], [A]], how: 'played' });
    expect(m.games).toEqual([{ places: [[B], [A]], at: 0, gameId: [...ids, table(m, 3).gameId].join('+'), pts: { [A]: 1, [B]: 2 } }]);
    expect(cup.championId).toBe(B);
    // a late copy of any board's game never counts again
    expect(reportTable(cup, m.id, 1, ids[0]!, [[b0], [a0]], rand)).toEqual([]);
  });

  it('a drawn board is ½ each; a drawn decider is played again in a knockout, and stands as a draw in a points table', () => {
    const k = teamFinal('chess', { finalBestOf: 3 });
    finish(k.cup, k.m, 1, [[k.a0, k.b0]]);
    finish(k.cup, k.m, 2, [[k.a1], [k.b1]]);
    expect(k.m.games[0]).toMatchObject({ places: [[k.A], [k.B]], pts: { [k.A]: 1.5, [k.B]: 0.5 } });
    expect(k.m.tables.map((t) => [t.board, t.status])).toEqual([[1, 'waiting'], [2, 'waiting']]);
    finish(k.cup, k.m, 1, [[k.b0], [k.a0]]);
    finish(k.cup, k.m, 2, [[k.a1], [k.b1]]);
    expect(finish(k.cup, k.m, 3, [[k.a0, k.b0]])).toEqual([{ kind: 'replay', match: k.m.id, why: 'draw' }, { kind: 'ready', match: k.m.id }]);
    expect(k.m.tables.map((t) => [t.board, t.status])).toEqual([[1, 'done'], [2, 'done'], [3, 'waiting']]);
    finish(k.cup, k.m, 3, [[k.a0], [k.b0]]);
    expect(k.m.result).toEqual({ places: [[k.A], [k.B]], how: 'played' });
    expect(k.m.score).toEqual({ [k.A]: 2, [k.B]: 0 });
    const { cup } = start(rules({ teams: true, format: 'league', playoff: 'none', games: one('chess') }), 3);
    const m = readyMatches(cup)[0];
    const [A, B] = matchSides(m);
    finish(cup, m, 1, [[membersOf(cup, A)[0]], [membersOf(cup, B)[0]]]);
    finish(cup, m, 2, [[membersOf(cup, B)[1]], [membersOf(cup, A)[1]]]);
    finish(cup, m, 3, [[membersOf(cup, A)[0], membersOf(cup, B)[0]]]);
    expect(m.result).toEqual({ places: [[A, B]], how: 'played' });
    expect(standings(cup, 'league').filter((r) => r.played).map((r) => [r.points, r.drawn])).toEqual([[1, 1], [1, 1]]);
  });
});

describe('team cups with Pair up', () => {
  it('a shareable game (Ultimate Tic-Tac-Toe): one table seated A0, B0, A1, B1; both partners of the winning seat win; a draw is played again', () => {
    const { cup, m, A, B, a0, a1, b0, b1 } = teamFinal('uttt', { pairs: true, finalBestOf: 3 });
    expect(cupTeamPlay(m.game!, true)).toBe('pairs');
    expect([playsPairs(cup, m), playsBoards(cup, m)]).toEqual([true, false]);
    expect(m.tables.map((t) => [t.board, t.players])).toEqual([[0, [a0, b0, a1, b1]]]);
    expect(finish(cup, m, 0, [[b0, b1], [a0, a1]])).toEqual([{ kind: 'ready', match: m.id }]);
    expect(m.games[0].places).toEqual([[B], [A]]);
    // a seat played alone (the partner never came): the partner still counts with the team
    finish(cup, m, 0, [[a0], [b0, b1]]);
    expect(m.games[1].places).toEqual([[A], [B]]);
    expect(finish(cup, m, 0, [[a0, a1, b0, b1]])[0]).toEqual({ kind: 'replay', match: m.id, why: 'draw' });
    finish(cup, m, 0, [[a1, a0], [b1, b0]]);
    expect(m.result).toEqual({ places: [[A], [B]], how: 'played' });
    expect(m.score).toEqual({ [A]: 2, [B]: 1 });
  });

  it("a seat given up loses the match for its team; the team still at its seat doesn't lose", () => {
    const { cup, rand, m, A, a0, a1, b0, b1 } = teamFinal('uttt', { pairs: true });
    tableStarted(cup, m.id, 0, 'g1');
    // both partners of B's seat out (forfeit): B loses
    expect(stopTable(cup, m.id, 0, [b0, b1], rand).some((e) => e.kind === 'decided')).toBe(true);
    expect(m.result?.places[0]).toEqual([A]);
    expect([a0, a1].every((id) => accountSide(cup, id) === A)).toBe(true);
  });

  it('Pair up off, a solo cup, or a game that can\'t be shared (real-time, or only for 4) plays the usual way', () => {
    expect(teamFinal('uttt').m.tables.map((t) => t.board)).toEqual([1, 2]);
    const fruit = teamFinal('fruit', { pairs: true });
    expect([cupTeamPlay(fruit.m.game!, true), playsPairs(fruit.cup, fruit.m)]).toEqual(['four', false]);
    expect(fruit.m.tables.map((t) => [t.board, t.players])).toEqual([[0, [fruit.a0, fruit.b0, fruit.a1, fruit.b1]]]);
    // a game of 4 still adds up places
    finish(fruit.cup, fruit.m, 0, [[fruit.a0], [fruit.b0], [fruit.b1], [fruit.a1]]);
    expect(fruit.m.games[0]).toMatchObject({ places: [[fruit.A], [fruit.B]], pts: { [fruit.A]: 5, [fruit.B]: 5 } });
    expect(cupTeamPlay({ game: 'rmcs' }, true)).toBe('four');
    // a solo cup ignores the switch
    const { cup } = start(rules({ format: 'knockout', pairs: true, games: one('uttt') }), 4);
    expect(cup.settings.pairs).toBe(false);
    expect(playsPairs(cup, cup.matches[0])).toBe(false);
  });
});

describe('stopped games, lost rooms and rooms kept', () => {
  it('a stopped game with nobody gone is played again; after CUPS.maxStops stops the coin, tossed then, settles that game', () => {
    const { cup, rand } = start(rules({ format: 'knockout' }), 4);
    const m = match(cup, 'Semi-final 1');
    const [a, b] = matchSides(m);
    for (let i = 1; i <= CUPS.maxStops; i++) {
      tableStarted(cup, m.id, 0, `s${i}`);
      expect(stopTable(cup, m.id, 0, [], rand)).toEqual([{ kind: 'replay', match: m.id, why: 'stopped', board: 0 }, { kind: 'ready', match: m.id }]);
      expect([m.status, m.stops, table(m).status, table(m).gameId]).toEqual(['ready', i, 'waiting', null]);
    }
    tableStarted(cup, m.id, 0, 's3');
    const out = stopTable(cup, m.id, 0, [], () => 0);
    expect(out[0]).toEqual({ kind: 'toss', match: m.id, side: b });
    expect(m.result).toEqual({ places: [[b], [a]], how: 'toss' });
    expect(m.games.at(-1)!.gameId).toMatch(/^toss-/);
  });

  it("players gone from a stopped game lose the match for their side; a bigger game goes on without them; a knockout table nobody stayed at is a stop", () => {
    const { cup, rand } = start(rules({ format: 'knockout' }), 4);
    const m = match(cup, 'Semi-final 1');
    const [a, b] = matchSides(m);
    tableStarted(cup, m.id, 0, 'x');
    expect(stopTable(cup, m.id, 0, [b, 'stranger'], rand)[0]).toEqual({ kind: 'decided', match: m.id, places: [[a], [b]], how: 'walkover' });
    const m2 = match(cup, 'Semi-final 2');
    tableStarted(cup, m2.id, 0, 'y');
    expect(stopTable(cup, m2.id, 0, matchSides(m2), rand)[0]).toEqual({ kind: 'replay', match: m2.id, why: 'stopped', board: 0 });
    expect([m2.status, m2.stops, m2.absent]).toEqual(['ready', 1, []]);
    const big = start(rules({ format: 'league', leagueSize: 4, playoff: 'none' }), 4);
    const g = readyMatches(big.cup)[0];
    const [p, q, r, s] = matchSides(g);
    tableStarted(big.cup, g.id, 0, 'z');
    expect(stopTable(big.cup, g.id, 0, [s], big.rand).slice(0, 2)).toEqual([{ kind: 'replay', match: g.id, why: 'stopped', board: 0 }, { kind: 'ready', match: g.id }]);
    expect([g.status, g.absent, table(g).players, g.stops]).toEqual(['ready', [s], [p, q, r], 0]);
    finish(big.cup, g, 0, [[q], [p], [r]]);
    expect(g.result).toEqual({ places: [[q], [p], [r], [s]], how: 'played' });
    // a player gone from one board of a team match loses only that board; level boards go to the captains' decider
    const t = teamFinal('chess');
    tableStarted(t.cup, t.m.id, 1, 'c1');
    tableStarted(t.cup, t.m.id, 2, 'c2');
    expect(stopTable(t.cup, t.m.id, 1, [t.b0], t.rand)).toEqual([]);
    expect([t.m.status, table(t.m, 1).status, table(t.m, 1).places, table(t.m, 2).status, t.m.absent]).toEqual(['live', 'done', [[t.A], [t.B]], 'live', []]);
    finish(t.cup, t.m, 2, [[t.b1], [t.a1]]);
    expect([t.m.status, table(t.m, 3)?.players]).toEqual(['ready', [t.a0, t.b0]]);
    // the decider walk-out decides the match
    tableStarted(t.cup, t.m.id, 3, 'c3');
    expect(stopTable(t.cup, t.m.id, 3, [t.a0], t.rand)[0]).toEqual({ kind: 'decided', match: t.m.id, places: [[t.B], [t.A]], how: 'played' });
  });

  it('a lost room sends its live table back to waiting, and only that table', () => {
    const t = teamFinal('chess');
    tableStarted(t.cup, t.m.id, 1, 'r1');
    tableStarted(t.cup, t.m.id, 2, 'r2');
    expect(replayTable(t.cup, t.m.id, 1, 'stopped', t.rand)).toEqual([{ kind: 'replay', match: t.m.id, why: 'stopped', board: 1 }]);
    expect([t.m.status, table(t.m, 1).status, table(t.m, 1).gameId, table(t.m, 2).status]).toEqual(['live', 'waiting', null, 'live']);
    expect(replayTable(t.cup, t.m.id, 1, 'stopped')).toEqual([]);
    expect(replayTable(t.cup, t.m.id, 2, 'host')).toEqual([{ kind: 'replay', match: t.m.id, why: 'host', board: 2 }, { kind: 'ready', match: t.m.id }]);
    expect([t.m.status, t.m.stops, t.m.replays]).toEqual(['ready', 0, 2]);
  });

  it("the next game of a series keeps each board's room; the decider gets a room of its own", () => {
    const t = teamFinal('chess', { finalBestOf: 3 });
    table(t.m, 1).room = 'AAAA';
    table(t.m, 1).here = [t.a0, t.b0];
    table(t.m, 2).room = 'BBBB';
    finish(t.cup, t.m, 1, [[t.a0], [t.b0]]);
    finish(t.cup, t.m, 2, [[t.a1], [t.b1]]);
    expect(t.m.tables.map((x) => [x.board, x.room, x.status, x.here])).toEqual([
      [1, 'AAAA', 'waiting', [t.a0, t.b0]],
      [2, 'BBBB', 'waiting', []],
    ]);
    finish(t.cup, t.m, 1, [[t.b0], [t.a0]]);
    finish(t.cup, t.m, 2, [[t.a1], [t.b1]]);
    expect(table(t.m, 3)).toMatchObject({ room: null, players: [t.a0, t.b0], status: 'waiting' });
  });
});
