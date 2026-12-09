import { describe, expect, it } from 'vitest';
import { cupPlaceOf, liveSides, matchSides, nextMatchOf, noShow, readyMatches, reportGame, sideLeft, sideOfAccount, sideStatus, standings } from '../src/cups/engine/index.js';
import type { CupCore, CupMatchView, CupView } from '../src/types.js';
import { finished, match, rules, seeded, simulate, start } from './cups-helpers.js';

let gameNo = 0;
const play = (cup: CupCore, m: CupMatchView, places: string[][]) => reportGame(cup, m.id, { places, at: 1, gameId: `s${++gameNo}` }, () => 0);
/** the first listed side wins every ready match until nothing is ready */
const playOut = (cup: CupCore) => {
  for (let i = 0; i < 500 && readyMatches(cup).length; i++) {
    const m = readyMatches(cup)[0];
    play(cup, m, liveSides(cup, m).map((s) => [s]));
  }
};

describe('leaving', () => {
  it('a leaver loses every match ahead by walkover and never wins, whenever they leave', () => {
    for (let at = 0; at < 8; at++) {
      const { cup, rand } = start(rules({ format: 'knockout', thirdPlace: true }), 8, at + 1);
      const leaver = cup.sides[at % 8];
      for (let step = 0; readyMatches(cup).length; step++) {
        if (step === at) sideLeft(cup, leaver, rand);
        const m = readyMatches(cup)[0];
        if (!m) break;
        play(cup, m, liveSides(cup, m).map((s) => [s]));
      }
      expect(finished(cup)).toBe(true);
      expect(cup.championId).not.toBe(leaver);
      expect(cup.gone).toEqual([leaver]);
      for (const m of cup.matches) if (m.result!.places[0]?.includes(leaver)) expect(m.games.length).toBeGreaterThan(0);
    }
  });

  it('a 2-side match goes to the other side; a bigger game drops the leaver last with no points', () => {
    const { cup, rand } = start(rules({ format: 'league', leagueSize: 4, rounds: 2, playoff: 'none' }), 8);
    const day1 = cup.matches.filter((m) => m.round === 0);
    const [m1] = day1;
    const [a, b, c, d] = matchSides(m1);
    m1.status = 'live';
    sideLeft(cup, d, rand);
    expect(m1.status).toBe('live');
    play(cup, m1, [[c], [b], [a]]);
    expect(m1.result).toEqual({ places: [[c], [b], [a], [d]], how: 'played' });
    expect(m1.absent).toEqual([d]);
    const rows = standings(cup, 'league');
    expect(rows.find((r) => r.side === c)!.points).toBe(3);
    expect(rows.find((r) => r.side === a)!.points).toBe(1);
    const gone = rows.find((r) => r.side === d)!;
    expect(gone).toMatchObject({ played: 1, points: 0, lost: 1, goesOn: false, rank: 8 });
    // d's day 2 game goes on without d
    const later = cup.matches.find((m) => m.round === 1 && matchSides(m).includes(d))!;
    expect(liveSides(cup, later)).toHaveLength(3);
    const duel = start(rules({ format: 'league', playoff: 'none', rounds: 3 }), 4);
    sideLeft(duel.cup, 'p1', duel.rand);
    const theirs = duel.cup.matches.filter((m) => matchSides(m).includes('p1'));
    expect(theirs.every((m) => m.result?.how === 'walkover' && !m.result.places[0].includes('p1'))).toBe(true);
  });

  it('a leaver who topped a group gives their spot to the next side', () => {
    const { cup, rand } = start(rules({ format: 'groups', groupCount: 2, groupAdvance: 1, rounds: 3 }), 6);
    playOut(cup);
    // replay from scratch: the group winner leaves before the group ends
    const again = start(rules({ format: 'groups', groupCount: 2, groupAdvance: 1, rounds: 3 }), 6);
    const winnerA = standings(cup, 'gA')[0].side;
    for (let i = 0; i < 3; i++) {
      const m = readyMatches(again.cup)[0];
      play(again.cup, m, liveSides(again.cup, m).map((s) => [s]));
    }
    sideLeft(again.cup, winnerA, rand);
    playOut(again.cup);
    expect(finished(again.cup)).toBe(true);
    expect(matchSides(match(again.cup, 'Final'))).not.toContain(winnerA);
    expect(standings(again.cup, 'gA').at(-1)!.side).toBe(winnerA);
  });
});

describe('no-shows and void', () => {
  it('a no-show loses this match only; nobody there makes a league game void', () => {
    const { cup, rand } = start(rules({ format: 'league', playoff: 'none', rounds: 3 }), 4);
    const [m1, m2] = readyMatches(cup);
    const [a, b] = matchSides(m1);
    expect(noShow(cup, m1.id, [b], rand)[0]).toEqual({ kind: 'decided', match: m1.id, places: [[a], [b]], how: 'walkover' });
    // b still plays day 2 (it waits for the other day 1 game)
    expect(nextMatchOf(cup, b)).toMatchObject({ label: 'Round 2', status: 'waiting' });
    const [c, d] = matchSides(m2);
    expect(noShow(cup, m2.id, [c, d], rand)[0]).toEqual({ kind: 'decided', match: m2.id, places: [], how: 'void' });
    const rows = standings(cup, 'league');
    expect(rows.find((r) => r.side === a)).toMatchObject({ played: 1, won: 1, points: 3 });
    expect(rows.find((r) => r.side === b)).toMatchObject({ played: 1, lost: 1, points: 0, form: ['L'] });
    expect(rows.find((r) => r.side === c)).toMatchObject({ played: 0, points: 0 });
  });

  it('a void knockout match sends nobody on: the next match is a walkover', () => {
    const { cup, rand } = start(rules({ format: 'knockout' }), 4);
    const [sf1, sf2] = [match(cup, 'Semi-final 1'), match(cup, 'Semi-final 2')];
    noShow(cup, sf1.id, matchSides(sf1), rand);
    const [c, d] = matchSides(sf2);
    play(cup, sf2, [[d], [c]]);
    expect(match(cup, 'Final').result).toEqual({ places: [[d]], how: 'walkover' });
    expect(cup.championId).toBe(d);
  });

  it('in a bigger game the ones who came play on; a knockout game with no more left than go on sends them all', () => {
    const { cup, rand } = start(rules({ format: 'knockout', koSize: 4, koAdvance: 2 }), 8);
    const [g1, g2] = cup.matches;
    const [a, b, c, d] = matchSides(g1);
    noShow(cup, g1.id, [d], rand);
    expect(g1.status).toBe('ready');
    play(cup, g1, [[c], [a], [b]]);
    expect(g1.result).toEqual({ places: [[c], [a], [b], [d]], how: 'played' });
    const [e, f, g, h] = matchSides(g2);
    noShow(cup, g2.id, [e, f], rand);
    expect(g2.result!.how).toBe('walkover');
    expect(matchSides(match(cup, 'Final')).sort()).toEqual([a, c, g, h].sort());
  });
});

describe('status and places', () => {
  it('shows each side what is next, and where they finished', () => {
    const { cup } = start(rules({ format: 'knockout', thirdPlace: false }), 8);
    const qf1 = match(cup, 'Quarter-final 1');
    const [a, b] = matchSides(qf1);
    expect(sideStatus(cup, a)).toMatchObject({ state: 'ready', text: 'Quarter-final 1 is ready', match: qf1 });
    qf1.status = 'live';
    expect(sideStatus(cup, a)).toMatchObject({ state: 'live', text: 'Playing Quarter-final 1' });
    play(cup, qf1, [[a], [b]]);
    expect(sideStatus(cup, a)).toMatchObject({ state: 'waiting', text: 'Next: Semi-final 1' });
    expect(sideStatus(cup, b)).toMatchObject({ state: 'out', text: 'Out · 5th', place: 5 });
    expect(sideStatus(cup, 'nobody').text).toBe('Not in this cup');
    playOut(cup);
    const champ = cup.championId!;
    expect(sideStatus(cup, champ)).toMatchObject({ state: 'champion', place: 1 });
    const runnerUp = cup.podium[1][0];
    expect(sideStatus(cup, runnerUp)).toMatchObject({ state: 'done', text: 'Finished 2nd', place: 2 });
    for (const s of cup.podium[2]) expect(cupPlaceOf(cup, s)).toBe(3);
    expect(cupPlaceOf(cup, b)).toBe(5);
  });

  it('league sides wait for the table; IPL style gives 3rd to the Qualifier 2 loser and 4th to the Eliminator loser', () => {
    const { cup } = start(rules({ format: 'league', playoff: 'ipl4', rounds: 3 }), 6);
    const first = readyMatches(cup)[0];
    play(cup, first, liveSides(cup, first).map((s) => [s]));
    const done = matchSides(first)[0];
    expect(sideStatus(cup, done).state).toMatch(/waiting|ready/);
    playOut(cup);
    const [q1, el, q2] = ['Qualifier 1', 'Eliminator', 'Qualifier 2'].map((l) => match(cup, l));
    expect(matchSides(q2)).toEqual([q1.result!.places[1][0], el.result!.places[0][0]]);
    expect(cup.podium[2]).toEqual([q2.result!.places[1][0]]);
    expect(cupPlaceOf(cup, el.result!.places[1][0])).toBe(4);
    const rows = standings(cup, 'league');
    expect(cupPlaceOf(cup, rows[5].side)).toBe(6);
  });

  it('finds the side an account plays as', () => {
    const view = { settings: rules({ teams: true }), teams: [{ id: 't1', name: 'Team Sher', emoji: '🦁', color: '#ff8a3d', members: ['u1', 'u2'] as [string, string] }] };
    expect(sideOfAccount(view, 'u2')).toBe('t1');
    expect(sideOfAccount(view, 'u3')).toBeNull();
    const solo = { settings: rules(), teams: [], entrants: [{ id: 'u1' }] as CupView['entrants'] };
    expect(sideOfAccount(solo, 'u1')).toBe('u1');
    expect(sideOfAccount(solo, 'u9')).toBeNull();
  });

  it('a chaotic cup still gives every side a state that makes sense', () => {
    const r = simulate(rules({ format: 'groups', groupCount: 4, groupAdvance: 2, thirdPlace: true }), 14, 9, { leave: 0.05, noShow: 0.1, tie: 0.3, stop: 0.05 });
    expect(finished(r.cup)).toBe(true);
    for (const s of r.cup.sides) expect(['champion', 'done']).toContain(sideStatus(r.cup, s).state);
    const rand = seeded(3);
    expect(rand(10)).toBeLessThan(10);
  });
});
