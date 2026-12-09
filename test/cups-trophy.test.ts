// Named cups and trophy tiers: kinds from formats, the tier rule, the champion's wins and the best tier a cup can give.
import { describe, expect, it } from 'vitest';
import { championWins, cupKindName, cupKindOf, cupMostWins, cupTier, cupTopTier, trophyKind, trophyTier } from '../src/cups/engine/index.js';
import { rules, simulate } from './cups-helpers.js';

describe('named cups', () => {
  it('each format gives its cup; tables of 3 or 4 make a Tables Cup; teams say so', () => {
    expect(cupKindOf(rules({ format: 'knockout', koSize: 2 }))).toBe('knockout');
    expect(cupKindOf(rules({ format: 'knockout', koSize: 3 }))).toBe('tables');
    expect(cupKindOf(rules({ format: 'league' }))).toBe('league');
    expect(cupKindOf(rules({ format: 'groups' }))).toBe('groups');
    expect(cupKindName('knockout', false)).toBe('Knockout Cup');
    expect(cupKindName('tables', false)).toBe('Tables Cup');
    expect(cupKindName('league', true)).toBe('Team League Shield');
    expect(cupKindName('groups', false)).toBe('Grand Cup');
  });

  it('tiers: players + 2 × wins; Bronze < 10, Silver 10–15, Gold 16–21, Legend 22+', () => {
    expect(cupTier(3, 1)).toBe('bronze');
    expect(cupTier(9, 0)).toBe('bronze');
    expect(cupTier(6, 2)).toBe('silver');
    expect(cupTier(15, 0)).toBe('silver');
    expect(cupTier(8, 4)).toBe('gold');
    expect(cupTier(21, 0)).toBe('gold');
    expect(cupTier(16, 3)).toBe('legend');
  });

  it("the champion's wins: decided matches it topped; never more than the most a cup allows", () => {
    for (const [s, n] of [
      [rules({ format: 'knockout', koSize: 2 }), 8],
      [rules({ format: 'knockout', koSize: 2 }), 5],
      [rules({ format: 'league', leagueSize: 2, rounds: 3, playoff: 'final' }), 6],
      [rules({ format: 'groups', leagueSize: 2, groupCount: 2, groupAdvance: 2 }), 8],
    ] as const) {
      const { cup } = simulate(s, n, 7, { leave: 0, noShow: 0, tie: 0, stop: 0 });
      expect(cup.championId).not.toBeNull();
      const wins = championWins(cup);
      expect(wins).toBeGreaterThan(0);
      expect(wins).toBeLessThanOrEqual(cupMostWins(s, n));
    }
    // a knockout of 8: three rounds
    expect(cupMostWins(rules({ format: 'knockout', koSize: 2 }), 8)).toBe(3);
    expect(cupTopTier(rules({ format: 'knockout', koSize: 2 }), 8)).toBe('silver');
    expect(cupTopTier(rules({ format: 'knockout', koSize: 2 }), 16)).toBe('legend');
  });

  it('older trophies fall back to their format and size', () => {
    const old = { cupId: 'c', name: 'Old', trophy: 'kalash' as const, format: 'league' as const, sides: 6, teams: true, partner: null, at: 1 };
    expect(trophyKind(old)).toBe('league');
    expect(trophyTier(old)).toBe('silver');
    expect(trophyKind({ ...old, kind: 'groups' })).toBe('groups');
  });
});
