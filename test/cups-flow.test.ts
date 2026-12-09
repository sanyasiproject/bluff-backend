import { describe, expect, it } from 'vitest';
import { gameFits, giveWalkover, liveSides, matchSides, nextSides, noShow, pickGame, readyMatches, refresh, replayMatch, reportGame, sideLeft, tableStarted } from '../src/cups/engine/index.js';
import { CUPS, type CupCore, type CupMatchView } from '../src/types.js';
import { match, rules, seeded, start, table } from './cups-helpers.js';

let gameNo = 0;
/** reports one game by side: places best first (ties in one array) */
const play = (cup: CupCore, m: CupMatchView, places: string[][], rand: (n: number) => number = () => 0) => reportGame(cup, m.id, { places, at: 1, gameId: `x${++gameNo}` }, rand);
/** the match's two sides */
const pair = (m: CupMatchView) => matchSides(m) as [string, string];

describe('knockout flow', () => {
  it('opens round 1, fills the next round from winners, and never moves a live match back', () => {
    const { cup, events, rand } = start(rules({ format: 'knockout' }), 8);
    expect(events.filter((e) => e.kind === 'ready')).toHaveLength(4);
    const [qf1, qf2, qf3] = ['Quarter-final 1', 'Quarter-final 2', 'Quarter-final 3'].map((l) => match(cup, l));
    const sf1 = match(cup, 'Semi-final 1');
    expect(sf1.status).toBe('waiting');
    expect(sf1.tables).toEqual([]);
    const [a, b] = pair(qf1);
    const out = play(cup, qf1, [[a], [b]]);
    expect(out[0]).toEqual({ kind: 'decided', match: qf1.id, places: [[a], [b]], how: 'played' });
    expect(sf1.slots[0].side).toBe(a);
    expect(sf1.status).toBe('waiting');
    tableStarted(cup, qf3.id, 0, 'q3');
    refresh(cup, rand);
    expect(qf3.status).toBe('live');
    const [c] = pair(qf2);
    const next = play(cup, qf2, [[c], [pair(qf2)[1]]]);
    expect(next).toContainEqual({ kind: 'ready', match: sf1.id });
    expect(matchSides(sf1)).toEqual([a, c]);
    expect(sf1.tables.map((t) => t.players)).toEqual([[a, c]]);
  });

  it('counts each game once (gameId) and ignores waiting and done matches', () => {
    const { cup, rand } = start(rules({ format: 'knockout' }), 4);
    const sf = match(cup, 'Semi-final 1');
    const [a, b] = pair(sf);
    const g = { places: [[a], [b]], at: 1, gameId: 'same' };
    expect(reportGame(cup, sf.id, g, rand).length).toBeGreaterThan(0);
    expect(reportGame(cup, sf.id, g, rand)).toEqual([]);
    expect(reportGame(cup, match(cup, 'Final').id, { ...g, gameId: 'other' }, rand)).toEqual([]);
  });

  it('plays a series: first to 2 of 3; a draw is played again, then a coin tossed at that moment wins the game', () => {
    const { cup } = start(rules({ format: 'knockout', bestOf: 3 }), 4);
    const sf = match(cup, 'Semi-final 1');
    const [a, b] = pair(sf);
    expect(sf.bestOf).toBe(3);
    expect(play(cup, sf, [[a], [b]])).toEqual([{ kind: 'ready', match: sf.id }]);
    expect(sf.score).toEqual({ [a]: 1, [b]: 0 });
    for (let i = 0; i < CUPS.maxReplays; i++) expect(play(cup, sf, [[a, b]])).toEqual([{ kind: 'replay', match: sf.id, why: 'draw' }, { kind: 'ready', match: sf.id }]);
    expect(sf.replays).toBe(CUPS.maxReplays);
    // rand picks the first of the tied: b takes this game, 1–1, kept as b's win
    expect(play(cup, sf, [[b, a]], () => 0)).toEqual([{ kind: 'toss', match: sf.id, side: b }, { kind: 'ready', match: sf.id }]);
    expect(sf.score).toEqual({ [a]: 1, [b]: 1 });
    expect(sf.games.at(-1)!.places).toEqual([[b], [a]]);
    // draws count afresh after the coin
    expect(play(cup, sf, [[a, b]])[0]).toEqual({ kind: 'replay', match: sf.id, why: 'draw' });
    expect(play(cup, sf, [[a], [b]])[0]).toMatchObject({ kind: 'decided', places: [[a], [b]], how: 'played' });
    expect(sf.games).toHaveLength(6);
  });

  it('the coin is tossed for each match when it is needed, not fixed for the whole cup', () => {
    const won = new Set<boolean>();
    for (let seed = 1; seed <= 40; seed++) {
      const { cup } = start(rules({ format: 'knockout' }), 4, seed);
      const sf = match(cup, 'Semi-final 1');
      const [a, b] = pair(sf);
      const rand = seeded(seed * 7);
      for (let i = 0; i <= CUPS.maxReplays; i++) play(cup, sf, [[a, b]], rand);
      expect(sf.result!.how).toBe('toss');
      const coinFavourite = cup.tossOrder.indexOf(a) < cup.tossOrder.indexOf(b) ? a : b;
      won.add(sf.result!.places[0][0] === coinFavourite);
    }
    expect([...won].sort()).toEqual([false, true]);
  });

  it('a best-of-5 final needs 3 wins', () => {
    const { cup } = start(rules({ format: 'knockout', finalBestOf: 5, teams: true }), 2);
    const fin = match(cup, 'Final');
    expect(fin.bestOf).toBe(5);
    const [a, b] = pair(fin);
    play(cup, fin, [[a], [b]]);
    play(cup, fin, [[b], [a]]);
    play(cup, fin, [[a], [b]]);
    expect(fin.status).not.toBe('done');
    play(cup, fin, [[a], [b]]);
    expect(fin.result).toEqual({ places: [[a], [b]], how: 'played' });
    expect(cup.championId).toBe(a);
    expect(cup.podium).toEqual([[a], [b]]);
  });

  it('the host can give a walkover, and can play a started game again with the series kept', () => {
    const { cup, rand } = start(rules({ format: 'knockout', bestOf: 3 }), 4);
    const [sf1, sf2] = [match(cup, 'Semi-final 1'), match(cup, 'Semi-final 2')];
    const [a, b] = pair(sf1);
    play(cup, sf1, [[a], [b]]);
    expect(replayMatch(cup, sf1.id, 'host')).toEqual([]);
    expect(tableStarted(cup, sf1.id, 0, 'live1')).toBe(true);
    expect([sf1.status, table(sf1).status, table(sf1).gameId]).toEqual(['live', 'live', 'live1']);
    expect(replayMatch(cup, sf1.id, 'host', rand)).toEqual([{ kind: 'replay', match: sf1.id, why: 'host' }, { kind: 'ready', match: sf1.id }]);
    expect([sf1.status, table(sf1).status, table(sf1).gameId]).toEqual(['ready', 'waiting', null]);
    expect(sf1.score[a]).toBe(1);
    expect(replayMatch(cup, match(cup, 'Final').id, 'host')).toEqual([]);
    const [c, d] = pair(sf2);
    const out = giveWalkover(cup, sf2.id, d, rand);
    expect(out[0]).toEqual({ kind: 'decided', match: sf2.id, places: [[d], [c]], how: 'walkover' });
    expect(sf2.absent).toEqual([c]);
    expect(table(sf2).status).toBe('done');
    expect(giveWalkover(cup, sf2.id, c, rand)).toEqual([]);
  });
});

describe('ties at a knockout cut', () => {
  it('sides clear of the cut are through at once; only the tied sides play again, for the spots left', () => {
    const { cup } = start(rules({ format: 'knockout', koSize: 4, koAdvance: 2 }), 8);
    const g1 = cup.matches[0];
    expect([g1.slots.length, g1.advance]).toEqual([4, 2]);
    const [a, b, c, d] = matchSides(g1);
    // a tie for 3rd doesn't matter: a and b go on
    expect(play(cup, g1, [[a], [b], [c, d]])[0]).toMatchObject({ kind: 'decided', how: 'played' });
    const g2 = cup.matches[1];
    const [e, f, g, h] = matchSides(g2);
    expect(play(cup, g2, [[e], [f, g, h]])).toEqual([{ kind: 'replay', match: g2.id, why: 'tie' }, { kind: 'ready', match: g2.id }]);
    expect(g2.tiebreak).toEqual({ through: [e], tied: [f, g, h], spots: 1 });
    expect(nextSides(cup, g2)).toEqual([f, g, h]);
    expect(g2.tables.map((t) => [t.board, t.players, t.status])).toEqual([[0, [f, g, h], 'waiting']]);
    // the tiebreak counts only the tied sides: g takes the spot, f and h share the place below
    play(cup, g2, [[e], [g], [f, h]]);
    expect(g2.result).toEqual({ places: [[e], [g], [f, h]], how: 'played' });
    expect(g2.tiebreak).toBeNull();
    expect(matchSides(match(cup, 'Final')).sort()).toEqual([a, b, e, g].sort());
  });

  it('a tiebreak narrows down, then the coin settles it; a tied side leaving settles it at once', () => {
    const { cup, rand } = start(rules({ format: 'knockout', koSize: 4, koAdvance: 2 }), 8);
    const g1 = cup.matches[0];
    const [a, b, c, d] = matchSides(g1);
    play(cup, g1, [[a, b, c], [d]]);
    expect(g1.tiebreak).toEqual({ through: [], tied: [a, b, c], spots: 2 });
    play(cup, g1, [[c], [a, b]]);
    expect(g1.tiebreak).toEqual({ through: [c], tied: [a, b], spots: 1 });
    expect(g1.tables[0].players).toEqual([a, b]);
    const out = play(cup, g1, [[a, b]], () => 0);
    const lucky = (out.find((x) => x.kind === 'toss') as { side: string }).side;
    expect([a, b]).toContain(lucky);
    expect(g1.result).toEqual({ places: [[c], [lucky], [lucky === a ? b : a], [d]], how: 'toss' });
    const g2 = cup.matches[1];
    const [e, f, g, h] = matchSides(g2);
    play(cup, g2, [[e], [f, g], [h]]);
    expect(g2.tiebreak).toEqual({ through: [e], tied: [f, g], spots: 1 });
    sideLeft(cup, f, rand);
    expect(g2.result).toEqual({ places: [[e], [g], [h], [f]], how: 'played' });
    expect(g2.absent).toEqual([f]);
  });
});

describe('games per match', () => {
  it('rotate takes turns by round and skips games that do not fit', () => {
    const list = [{ game: 'chess' as const }, { game: 'rmcs' as const }, { game: 'ludo' as const }];
    const { cup } = start(rules({ format: 'knockout', koSize: 4, games: { mode: 'rotate', list } }), 16);
    const byRound = [0, 1].map((r) => [...new Set(cup.matches.filter((m) => m.round === r).map((m) => m.game?.game))]);
    // round 1 (games of 4): chess doesn't fit, so rmcs; the final of 4: rmcs is its turn
    expect(byRound[0]).toEqual(['rmcs']);
    expect(byRound[1]).toEqual(['rmcs']);
    const { cup: duel } = start(rules({ format: 'knockout', games: { mode: 'rotate', list } }), 8);
    // quarter-finals take chess; semi-finals skip rmcs (not for 2) to ludo; the final's turn is ludo
    expect(duel.matches.map((m) => m.game?.game)).toEqual(['chess', 'chess', 'chess', 'chess', 'ludo', 'ludo', 'ludo']);
  });

  it('phase mode plays each phase its game; surprise picks a fitting game when the match is ready', () => {
    const list = [{ game: 'bluff' as const }, { game: 'chess' as const }];
    const { cup } = start(rules({ format: 'knockout', games: { mode: 'phase', list, byPhase: { final: 1 } } }), 4);
    expect(match(cup, 'Semi-final 1').game).toEqual({ game: 'bluff' });
    expect(match(cup, 'Final').game).toEqual({ game: 'chess' });
    const s = start(rules({ format: 'league', leagueSize: 3, playoff: 'final', games: { mode: 'surprise', list: [...list, { game: 'rmcs' }] } }), 7, 3);
    for (const m of s.cup.matches) {
      if (m.status === 'ready') expect(gameFits(m.game!, liveSides(s.cup, m).length, false)).toBe(true);
      else expect(m.game).toBeNull();
    }
  });

  it('pickGame keeps the game while it fits and is on, else the first in the list that is, in every mode; null when none', () => {
    const list = [{ game: 'rmcs' as const }, { game: 'ludo' as const }];
    for (const mode of ['one', 'phase', 'rotate'] as const) {
      const { cup, rand } = start(rules({ format: 'league', leagueSize: 4, playoff: 'none', games: { mode, list } }), 4);
      const m = readyMatches(cup)[0];
      expect(m.game).toEqual({ game: 'rmcs' });
      expect(pickGame(cup, m.id, rand)).toEqual({ game: 'rmcs' });
      expect(pickGame(cup, m.id, rand, (k) => k !== 'rmcs')).toEqual({ game: 'ludo' });
      expect(m.game).toEqual({ game: 'ludo' });
      expect(pickGame(cup, m.id, rand, () => false)).toBeNull();
      expect(m.game).toEqual({ game: 'ludo' });
    }
  });

  it('a game that stops fitting when sides drop out is swapped for the first that fits; when none does, the coin decides', () => {
    const list = [{ game: 'rmcs' as const }, { game: 'ludo' as const }];
    const { cup, rand } = start(rules({ format: 'league', leagueSize: 4, playoff: 'none', games: { mode: 'one', list } }), 4);
    const m = readyMatches(cup)[0];
    const [a, b, c, d] = matchSides(m);
    expect(m.tables.map((t) => t.players)).toEqual([[a, b, c, d]]);
    noShow(cup, m.id, [d], rand);
    expect([m.status, m.game?.game]).toEqual(['ready', 'ludo']);
    expect(m.tables.map((t) => t.players)).toEqual([[a, b, c]]);
    const only = start(rules({ format: 'knockout', koSize: 4, koAdvance: 1, games: { mode: 'one', list: [{ game: 'rmcs' }] } }), 8, 5);
    const m2 = readyMatches(only.cup)[0];
    const out = noShow(only.cup, m2.id, [matchSides(m2)[3]], only.rand);
    expect(m2.result!.how).toBe('toss');
    expect(out.filter((x) => x.kind === 'toss')).toHaveLength(1);
    expect(m2.result!.places.flat()).toHaveLength(4);
    expect(m2.result!.places.at(-1)).toEqual([matchSides(m2)[3]]);
  });
});
