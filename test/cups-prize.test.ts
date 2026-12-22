// Cup prizes: amounts by players (every extra player adds more), 3rd place, ties, teams, no-shows, and every kind of cup played to its end.
import { describe, expect, it } from 'vitest';
import { cupPrizes, cupSettingsProblems, cupWinners, prizeSides, noShow, sidePlayed, sideLeft } from '../src/cups/engine/index.js';
import { CUP_PRIZE_FIRST, CUPS, type CupCore, type CupSettings } from '../src/types.js';
import { rules, simulate, start, teamMembers } from './cups-helpers.js';

const calm = { leave: 0, noShow: 0, tie: 0, stop: 0 };
const sum = (xs: { coins: number }[]) => xs.reduce((n, x) => n + x.coins, 0);

describe('cup prize amounts', () => {
  it('covers every cup size: 3 to 16 people', () => {
    expect(CUP_PRIZE_FIRST).toHaveLength(CUPS.maxSolo - CUPS.minSolo + 1);
    expect(cupPrizes(4, false)).toEqual([20_000, 10_000, 5_000]);
    expect(cupPrizes(6, false)[0]).toBe(30_000);
    expect(cupPrizes(8, false)).toEqual([50_000, 25_000, 12_500]);
    expect(cupPrizes(16, false)).toEqual([250_000, 125_000, 62_500]);
  });

  it('every extra player adds more than the one before; each place stays below the one above', () => {
    let last = 0;
    for (let n = 4; n <= 16; n++) {
      const step = cupPrizes(n, false)[0] - cupPrizes(n - 1, false)[0];
      expect(step).toBeGreaterThan(last);
      last = step;
    }
    for (let n = 3; n <= 16; n++) {
      const [a, b, c] = cupPrizes(n, false);
      expect(a > b && b > c && c > 0).toBe(true);
    }
  });

  it('no prize below 3 people, no 3rd prize for two teams, teams go by people', () => {
    expect([0, 1, 2].map((n) => cupPrizes(n, false))).toEqual([[], [], []]);
    expect(cupPrizes(1, true)).toEqual([]);
    expect(cupPrizes(2, true)).toEqual([20_000, 10_000]);
    expect(cupPrizes(3, true)).toEqual(cupPrizes(6, false));
    expect(cupPrizes(8, true)).toEqual(cupPrizes(16, false));
  });
});

describe('who wins what', () => {
  const kinds: [string, Partial<CupSettings>][] = [
    ['knockout', {}],
    ['knockout with a third place match', { thirdPlace: true }],
    ['tables of 4', { koSize: 4, koAdvance: 2 }],
    ['league', { format: 'league', playoff: 'none' }],
    ['league with a final', { format: 'league', playoff: 'final' }],
    ['league, IPL playoffs', { format: 'league', playoff: 'ipl4' }],
    ['groups', { format: 'groups' }],
    ['teams knockout', { teams: true, maxSides: 8 }],
    ['teams league', { teams: true, maxSides: 8, format: 'league', playoff: 'final' }],
    ['teams groups', { teams: true, maxSides: 8, format: 'groups', groupAdvance: 1 }],
  ];
  it.each(kinds)('%s: the champion gets 1st, nobody twice, never more than the pot', (_name, over) => {
    const s = rules({ games: { mode: 'one', list: [{ game: 'ludo' }] }, ...over });
    for (let seed = 1; seed <= 12; seed++) {
      const { cup, problems } = simulate(s, 8, seed, calm);
      expect(problems).toEqual([]);
      const pot = cupPrizes(8, s.teams);
      const won = cupWinners(cup);
      const champs = cup.members?.[cup.championId!] ?? [cup.championId!];
      expect(won.filter((w) => w.place === 1).map((w) => w.id).sort()).toEqual([...champs].sort());
      expect(won.find((w) => w.place === 1)?.coins).toBe(pot[0] / champs.length);
      expect(new Set(won.map((w) => w.id)).size).toBe(won.length);
      expect(new Set(won.map((w) => w.place))).toEqual(new Set([1, 2, 3]));
      expect(sum(won)).toBeLessThanOrEqual(pot.reduce((a, b) => a + b, 0));
    }
  });

  it('every shape and size of cup has a winner for every prize it shows', () => {
    const list = { mode: 'one' as const, list: [{ game: 'ludo' as const }] };
    const shapes: Partial<CupSettings>[] = [
      ...[2, 3, 4].flatMap((koSize) => [1, 2].flatMap((koAdvance) => [true, false].map((koDuelFinals) => ({ koSize, koAdvance, koDuelFinals })))),
      { thirdPlace: true },
      ...(['none', 'final', 'ladder3', 'semis4', 'ipl4', 'table3', 'table4'] as const).flatMap((playoff) => [2, 4].map((leagueSize) => ({ format: 'league' as const, playoff, leagueSize }))),
      ...[2, 4].flatMap((groupCount) => [1, 2].map((groupAdvance) => ({ format: 'groups' as const, groupCount, groupAdvance }))),
    ];
    let tried = 0;
    for (const shape of shapes)
      for (const teams of [false, true])
        for (let n = teams ? 2 : 3; n <= (teams ? 8 : 16); n++) {
          const s = rules({ games: list, rounds: 0, ...shape, teams, maxSides: teams ? 8 : 16 });
          if (cupSettingsProblems(s, n).length) continue;
          tried++;
          const { cup, problems } = simulate(s, n, n, calm);
          expect(problems).toEqual([]);
          const label = `${JSON.stringify(shape)} teams:${teams} n:${n}`;
          expect([label, Math.max(...cupWinners(cup).map((w) => w.place))]).toEqual([label, cupPrizes(n, teams).length]);
        }
    expect(tried).toBeGreaterThan(150);
  });

  it('messy cups (people leave, never come, tie, stop) never pay over the pot, a leaver, or someone who never played', () => {
    for (const [, over] of kinds) {
      const s = rules({ games: { mode: 'one', list: [{ game: 'ludo' }] }, ...over });
      for (let seed = 1; seed <= 25; seed++) {
        const { cup } = simulate(s, 8, seed, { leave: 0.05, noShow: 0.25, tie: 0.2, stop: 0.1 });
        const left = cup.gone.flatMap((x) => cup.members?.[x] ?? [x]);
        const won = cupWinners(cup, left);
        expect(prizeSides(cup)).toBe(cup.sides.filter((x) => sidePlayed(cup, x)).length);
        expect(sum(won)).toBeLessThanOrEqual(cupPrizes(prizeSides(cup), s.teams).reduce((a, b) => a + b, 0));
        for (const w of won) {
          expect(left).not.toContain(w.id);
          expect(Number.isInteger(w.coins) && w.coins > 0).toBe(true);
        }
      }
    }
  });

  /** a finished cup of these sides that all played, with this podium */
  const over = (sides: string[], podium: string[][], teams = false): CupCore => ({
    ...start(rules({ teams }), Math.max(3, sides.length)).cup,
    sides,
    gone: [],
    stages: [],
    podium,
    championId: podium[0][0],
    members: teams ? teamMembers(sides) : undefined,
    matches: [{ ...start(rules(), 3).cup.matches[0], status: 'done', games: [{ places: [sides], at: 1, gameId: 'g' }] }],
  });

  it('two semi-final losers split 3rd; a tie for 2nd splits 2nd and 3rd', () => {
    const p = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    expect(cupWinners(over(p, [['a'], ['b'], ['c', 'd']]))).toEqual([
      { id: 'a', place: 1, coins: 50_000 },
      { id: 'b', place: 2, coins: 25_000 },
      { id: 'c', place: 3, coins: 6_250 },
      { id: 'd', place: 3, coins: 6_250 },
    ]);
    expect(cupWinners(over(p, [['a'], ['b', 'c']])).map((w) => w.coins)).toEqual([50_000, 18_750, 18_750]);
  });

  it('a semi-final loser who never came, or left, takes no share of 3rd', () => {
    const p = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const cup = over(p, [['a'], ['b'], ['c', 'x']]);
    expect(cupWinners({ ...cup, sides: [...p, 'x'] }).at(-1)).toEqual({ id: 'c', place: 3, coins: 12_500 });
    expect(cupWinners(over(p, [['a'], ['b'], ['c', 'd']]), ['d']).at(-1)).toEqual({ id: 'c', place: 3, coins: 12_500 });
    const teams = over(['t1', 't2', 't3'], [['t1'], ['t2'], ['t3', 't4']], true);
    expect(cupWinners({ ...teams, sides: ['t1', 't2', 't3', 't4'] }).filter((w) => w.place === 3).map((w) => w.coins)).toEqual([3_750, 3_750]);
  });

  it('partners split the team prize; a partner who left gets nothing', () => {
    const won = cupWinners(over(['t1', 't2'], [['t1'], ['t2']], true), ['t2b']);
    expect(won).toEqual([
      { id: 't1a', place: 1, coins: 10_000 },
      { id: 't1b', place: 1, coins: 10_000 },
      { id: 't2a', place: 2, coins: 5_000 },
    ]);
  });

  it('players who never turn up stop counting once they are out', () => {
    const { cup, rand } = start(rules(), 8);
    expect(prizeSides(cup)).toBe(8);
    const m = cup.matches.find((x) => x.status === 'ready')!;
    const [x] = m.slots.map((s) => s.side!);
    noShow(cup, m.id, [x], rand);
    expect(prizeSides(cup)).toBe(7);
    const other = cup.matches.find((y) => y.status === 'ready')!.slots[0].side!;
    sideLeft(cup, other, rand);
    expect(prizeSides(cup)).toBe(6);
  });
});
