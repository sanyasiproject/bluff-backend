import { describe, expect, it } from 'vitest';
import { matchSides, planCup } from '../src/cups/engine/index.js';
import type { CupCore, CupSettings, CupSrc } from '../src/types.js';
import { ids, match, roundSides, rules, seeded, start } from './cups-helpers.js';

const real = (cup: CupCore) => cup.matches.filter((m) => m.slots.length >= 2);
const srcs = (cup: CupCore, label: string) => match(cup, label).slots.map((s) => s.src as CupSrc);
const G = (letter: string, rank: number) => ({ stage: `g${letter}`, rank });
const L = (rank: number) => ({ stage: 'league', rank });
const W = (cup: CupCore, label: string, place = 1) => ({ match: match(cup, label).id, place });

describe('knockout plans', () => {
  it('one against one: n - 1 matches, byes to the top seeds, seeds 1 and 2 apart, everyone once in round 1', () => {
    for (const teams of [false, true]) {
      for (let n = teams ? 2 : 3; n <= (teams ? 8 : 16); n++) {
        for (const thirdPlace of [false, true]) {
          const { cup } = start(rules({ teams, thirdPlace, maxSides: teams ? 8 : 16 }), n);
          const size = 2 ** Math.ceil(Math.log2(n));
          const byes = cup.matches.filter((m) => m.slots.length === 1);
          const third = thirdPlace && n >= 4 ? 1 : 0;
          expect(real(cup)).toHaveLength(n - 1 + third);
          expect(byes).toHaveLength(size - n);
          expect(byes.flatMap(matchSides).sort()).toEqual(cup.sides.slice(0, size - n).sort());
          expect(byes.every((m) => m.result?.how === 'bye' && m.label === 'Free pass' && m.no === 0)).toBe(true);
          const first = roundSides(cup, 'ko', 0);
          expect(first.sort()).toEqual([...cup.sides].sort());
          const r0 = cup.matches.filter((m) => m.round === 0);
          const half = (side: string) => r0.findIndex((m) => matchSides(m).includes(side)) < r0.length / 2;
          if (n > 2) expect(half(cup.sides[0])).not.toBe(half(cup.sides[1]));
          expect(cup.matches.at(-1)!.label).toBe('Final');
          expect(real(cup).map((m) => m.no)).toEqual(real(cup).map((_, i) => i + 1));
        }
      }
    }
  });

  it('names rounds from the end and uses best-of for one-v-one matches', () => {
    const { cup } = start(rules({ bestOf: 3, finalBestOf: 5, thirdPlace: true }), 16);
    expect([...new Set(cup.matches.map((m) => m.label.replace(/ \d$/, '')))]).toEqual(['Round of 16', 'Quarter-final', 'Semi-final', 'Third place', 'Final']);
    expect([...new Set(cup.matches.map((m) => m.phase))]).toEqual(['r16', 'quarter', 'semi', 'final']);
    expect(cup.matches.map((m) => m.bestOf)).toEqual([...Array(14).fill(3), 3, 5]);
    expect(srcs(cup, 'Third place')).toEqual([W(cup, 'Semi-final 1', 2), W(cup, 'Semi-final 2', 2)]);
  });

  it('games of 3 or 4: even games, firsts and seconds go to different games, duel finals', () => {
    for (let n = 3; n <= 16; n++) {
      for (const koSize of [3, 4]) {
        for (const koAdvance of [1, 2]) {
          for (const koDuelFinals of [false, true]) {
            const { cup } = start(rules({ koSize, koAdvance, koDuelFinals, thirdPlace: true }), n);
            expect(roundSides(cup, 'ko', 0).sort()).toEqual([...cup.sides].sort());
            for (const r of new Set(cup.matches.map((m) => m.round))) {
              const sizes = cup.matches.filter((m) => m.round === r && m.label !== 'Third place' && m.slots.length > 1).map((m) => m.slots.length);
              expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
              expect(Math.max(...sizes)).toBeLessThanOrEqual(koSize);
            }
            for (const m of cup.matches) {
              const from = m.slots.flatMap((s) => (s.src && 'match' in s.src ? [s.src.match] : []));
              // only a final of everyone left may hold two places of one game
              if (m.label !== 'Third place' && m.label !== 'Final') expect(new Set(from).size, `${n} ${koSize} ${koAdvance} ${m.label}`).toBe(from.length);
              expect(m.advance).toBe(m.label === 'Final' || m.label === 'Third place' || m.slots.length < 2 ? 1 : Math.min(koAdvance, m.slots.length - 1));
            }
            const fin = cup.matches.at(-1)!;
            expect(fin.label).toBe('Final');
            if (koDuelFinals) expect(fin.slots).toHaveLength(2);
          }
        }
      }
    }
    const { cup } = start(rules({ koSize: 4, koAdvance: 2, koDuelFinals: true }), 8);
    expect(cup.matches.map((m) => m.label)).toEqual(['Quarter-final 1', 'Quarter-final 2', 'Semi-final 1', 'Semi-final 2', 'Final']);
    expect(srcs(cup, 'Semi-final 1')).toEqual([{ match: 'm1', place: 1 }, { match: 'm2', place: 2 }]);
    expect(srcs(cup, 'Semi-final 2')).toEqual([{ match: 'm2', place: 1 }, { match: 'm1', place: 2 }]);
    const three = start(rules({ koSize: 4, koDuelFinals: true }), 3).cup;
    expect(three.matches.map((m) => m.label)).toEqual(['Free pass', 'Semi-final', 'Final']);
  });
});

describe('league and groups plans', () => {
  it('one v one: every pair meets once a cycle, odd counts rest once, more days repeat', () => {
    for (let n = 3; n <= 11; n++) {
      const days = n % 2 ? n : n - 1;
      if (days > 10) continue;
      const { cup } = start(rules({ format: 'league', rounds: days, playoff: 'none' }), n);
      const met = new Map<string, number>();
      for (const m of cup.matches) met.set(matchSides(m).sort().join(), (met.get(matchSides(m).sort().join()) ?? 0) + 1);
      expect(met.size).toBe((n * (n - 1)) / 2);
      expect([...met.values()].every((v) => v === 1)).toBe(true);
      for (let d = 0; d < days; d++) {
        const sides = roundSides(cup, 'league', d);
        expect(new Set(sides).size).toBe(sides.length);
        expect(sides).toHaveLength(n - (n % 2));
      }
    }
    const { cup } = start(rules({ format: 'league', rounds: 6, playoff: 'none' }), 4);
    expect(cup.matches).toHaveLength(12);
  });

  it('bigger games: everyone plays once a matchday in even games, few repeat meetings', () => {
    for (const leagueSize of [3, 4, 5]) {
      for (let n = 3; n <= 16; n++) {
        const { cup } = start(rules({ format: 'league', leagueSize, rounds: 4, playoff: 'none' }), n);
        for (let d = 0; d < 4; d++) {
          const day = cup.matches.filter((m) => m.round === d);
          expect(roundSides(cup, 'league', d).sort()).toEqual([...cup.sides].sort());
          const sizes = day.map((m) => m.slots.length);
          expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
          expect(day).toHaveLength(n <= leagueSize ? 1 : Math.ceil(n / leagueSize));
        }
      }
    }
    const { cup } = start(rules({ format: 'league', leagueSize: 4, rounds: 5, playoff: 'none' }), 16);
    const met = new Map<string, number>();
    for (const m of cup.matches) for (const a of matchSides(m)) for (const b of matchSides(m)) if (a < b) met.set(a + b, (met.get(a + b) ?? 0) + 1);
    expect(Math.max(...met.values())).toBeLessThanOrEqual(2);
    expect([...met.values()].filter((v) => v > 1).length).toBeLessThanOrEqual(8);
  });

  it('seeds playoffs from the table', () => {
    const po = (playoff: CupSettings['playoff'], thirdPlace = false) => start(rules({ format: 'league', playoff, thirdPlace, rounds: 1 }), 6).cup;
    expect(srcs(po('final'), 'Final')).toEqual([L(1), L(2)]);
    const ladder = po('ladder3');
    expect(srcs(ladder, 'Semi-final')).toEqual([L(2), L(3)]);
    expect(srcs(ladder, 'Final')).toEqual([L(1), W(ladder, 'Semi-final')]);
    const semis = po('semis4', true);
    expect([srcs(semis, 'Semi-final 1'), srcs(semis, 'Semi-final 2')]).toEqual([[L(1), L(4)], [L(2), L(3)]]);
    expect(srcs(semis, 'Third place')).toEqual([W(semis, 'Semi-final 1', 2), W(semis, 'Semi-final 2', 2)]);
    const ipl = po('ipl4');
    expect(srcs(ipl, 'Qualifier 2')).toEqual([W(ipl, 'Qualifier 1', 2), W(ipl, 'Eliminator')]);
    expect(srcs(ipl, 'Final')).toEqual([W(ipl, 'Qualifier 1'), W(ipl, 'Qualifier 2')]);
    expect(srcs(po('table4'), 'Final')).toEqual([L(1), L(2), L(3), L(4)]);
    expect(po('none').stages.map((s) => s.id)).toEqual(['league']);
    expect(ipl.stages.map((s) => [s.id, s.cut])).toEqual([['league', 4], ['po', 0]]);
  });

  it('deals groups in draw order and pairs group toppers across groups', () => {
    const { cup } = start(rules({ format: 'groups', groupCount: 4, groupAdvance: 2, rounds: 2 }), 14);
    const members = ['gA', 'gB', 'gC', 'gD'].map((g) => [...new Set(cup.matches.filter((m) => m.stage === g).flatMap(matchSides))]);
    expect(members.map((m) => m.length)).toEqual([4, 4, 3, 3]);
    expect(members[0].sort()).toEqual(['p1', 'p13', 'p5', 'p9']);
    expect(['Quarter-final 1', 'Quarter-final 2', 'Quarter-final 3', 'Quarter-final 4'].map((l) => srcs(cup, l))).toEqual([
      [G('A', 1), G('B', 2)],
      [G('C', 1), G('D', 2)],
      [G('B', 1), G('A', 2)],
      [G('D', 1), G('C', 2)],
    ]);
    expect(cup.matches.find((m) => m.stage === 'gB')!.label).toBe('Group B · Round 1');
    const two = start(rules({ format: 'groups', groupCount: 2, groupAdvance: 1 }), 6).cup;
    expect(srcs(two, 'Final')).toEqual([G('A', 1), G('B', 1)]);
    const four = start(rules({ format: 'groups', groupCount: 4, groupAdvance: 1, thirdPlace: true }), 8).cup;
    expect([srcs(four, 'Semi-final 1'), srcs(four, 'Semi-final 2')]).toEqual([[G('A', 1), G('B', 1)], [G('C', 1), G('D', 1)]]);
    expect(four.matches.at(-2)!.label).toBe('Third place');
  });
});

describe('plans are random only through rand', () => {
  it('repeats for a seed, and plans 16 sides fast', () => {
    const s = rules({ format: 'league', leagueSize: 4, rounds: 10, playoff: 'ipl4' });
    const a = planCup(s, ids(16), seeded(9));
    expect(JSON.stringify(planCup(s, ids(16), seeded(9)))).toBe(JSON.stringify(a));
    expect(JSON.stringify(planCup(s, ids(16), seeded(10)))).not.toBe(JSON.stringify(a));
    expect([...a.tossOrder].sort()).toEqual([...a.sides].sort());
    expect(a.matches.every((m) => m.status === 'waiting' && m.result === null)).toBe(true);
    for (const size of [3, 4, 5]) {
      const t = performance.now();
      planCup({ ...s, leagueSize: size }, ids(16), seeded(size));
      expect(performance.now() - t).toBeLessThan(50);
    }
  });
});

describe('what a plan starts with', () => {
  it("keeps each side's players (solo [id], teams [captain, partner]) and starts every match clean", () => {
    const solo = planCup(rules({ format: 'league', playoff: 'final' }), ids(5), seeded(1));
    expect(solo.members).toEqual(Object.fromEntries(ids(5).map((p) => [p, [p]])));
    expect(solo.matches.map((m) => m.label)).toContain('Round 3');
    expect(solo.stages.map((st) => [st.id, st.name, st.byAverage])).toEqual([['league', 'Points table', false], ['po', 'Playoffs', false]]);
    for (const m of solo.matches) expect(m).toMatchObject({ status: 'waiting', tables: [], absent: [], hold: null, stops: 0, tiebreak: null, replays: 0 });
    const pairs = { t1: ['u1', 'u2'], t2: ['u3', 'u4'], t3: ['u5', 'u6'] };
    const teams = planCup(rules({ teams: true }), ['t1', 't2', 't3'], seeded(1), pairs);
    expect(teams.members).toEqual(pairs);
    expect(teams.members!.t1).not.toBe(pairs.t1);
    expect(planCup(rules({ teams: true }), ['t1', 't2'], seeded(1)).members).toEqual({ t1: [], t2: [] });
  });
});
