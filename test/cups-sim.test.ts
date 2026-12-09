import { describe, expect, it } from 'vitest';
import { cupSettingsProblems, cupSideRange, cupTeamPlay } from '../src/cups/engine/index.js';
import type { CupFormat, CupPlayoff, CupSettings, GameKind } from '../src/types.js';
import { finished, rules, seeded, simulate, type SimOptions, type SimResult } from './cups-helpers.js';

const CALM: SimOptions = { leave: 0, noShow: 0, tie: 0.15, stop: 0 };
const CHAOS: SimOptions = { leave: 0.03, noShow: 0.08, tie: 0.3, stop: 0.06, replay: 0.03, off: 0.03 };
const PLAYOFFS: CupPlayoff[] = ['none', 'final', 'ladder3', 'semis4', 'ipl4', 'table3', 'table4'];
const POOL: GameKind[] = ['bluff', 'ludo', 'chess', 'rmcs', 'rasta', 'carrom', 'crazy7', 'dots', 'snakes', 'goti', 'uttt'];
/** team games by how they play: one 2v2 room, a game of 4 adding up places, two boards */
const TEAM_GAMES: GameKind[] = ['bluff', 'crazy7', 'chess'];

/** one champion, a podium led by them, every match and stage done, tables and games that fit, nothing broken on the way */
function expectSound(r: SimResult, what: string): void {
  const { cup } = r;
  const at = `${what} (steps ${r.steps})`;
  expect(r.problems, at).toEqual([]);
  expect(r.misfits, at).toEqual([]);
  expect(finished(cup), at).toBe(true);
  expect(cup.championId, at).not.toBeNull();
  expect(cup.sides, at).toContain(cup.championId);
  expect(r.events.filter((e) => e.kind === 'champion'), at).toHaveLength(1);
  expect(cup.podium[0], at).toEqual([cup.championId]);
  expect(cup.podium.length, at).toBeLessThanOrEqual(3);
  const flat = cup.podium.flat();
  expect(new Set(flat).size, at).toBe(flat.length);
  const rounds = new Map<string, string[]>();
  for (const m of cup.matches) {
    const key = `${m.stage}:${m.round}`;
    const met = [...(rounds.get(key) ?? []), ...m.slots.flatMap((x) => (x.side ? [x.side] : []))];
    expect(new Set(met).size, `${at} twice in ${key}`).toBe(met.length);
    rounds.set(key, met);
    expect(m.result, `${at} ${m.id}`).not.toBeNull();
    const placed = m.result!.places.flat();
    expect(new Set(placed).size, `${at} ${m.id}`).toBe(placed.length);
    for (const s of placed) expect(m.slots.map((x) => x.side), `${at} ${m.id}`).toContain(s);
    expect(m.tables.every((t) => t.status === 'done'), `${at} ${m.id} tables`).toBe(true);
    expect(m.tiebreak ?? null, `${at} ${m.id} tiebreak`).toBeNull();
    if (m.result!.how === 'played') expect(m.games.length, `${at} ${m.id} played without a game`).toBeGreaterThan(0);
  }
}

/** every option grid for a format, solo and teams (each team way to play), at every side count the rules allow */
function grid(format: CupFormat): { s: CupSettings; n: number }[] {
  const out: { s: CupSettings; n: number }[] = [];
  const push = (s: CupSettings) => {
    const r = cupSideRange(s);
    for (let n = r.min; n <= r.max; n++) {
      const game = s.teams ? TEAM_GAMES[(out.length + n) % TEAM_GAMES.length] : 'bluff';
      const one = { ...s, maxSides: r.max, games: { mode: 'one' as const, list: [{ game }] } };
      if (!cupSettingsProblems(one, n).length) out.push({ s: one, n });
    }
  };
  for (const teams of [false, true]) {
    for (const thirdPlace of [false, true]) {
      if (format === 'knockout') {
        for (const koSize of teams ? [2] : [2, 3, 4]) {
          for (const koAdvance of koSize === 2 ? [1] : [1, 2]) {
            for (const koDuelFinals of koSize === 2 ? [false] : [false, true]) push(rules({ format, teams, thirdPlace, koSize, koAdvance, koDuelFinals, bestOf: 3, finalBestOf: 5 }));
          }
        }
      } else if (format === 'league') {
        for (const leagueSize of teams ? [2] : [0, 2, 3, 4, 5]) {
          for (const playoff of PLAYOFFS) {
            if (teams && (playoff === 'table3' || playoff === 'table4')) continue;
            push(rules({ format, teams, thirdPlace, leagueSize, playoff, rounds: leagueSize % 3, points: thirdPlace && leagueSize !== 5 ? 'winner' : 'classic' }));
          }
        }
      } else {
        for (const groupCount of [2, 4]) {
          for (const groupAdvance of [1, 2]) {
            for (const leagueSize of teams ? [2] : [0, 2, 3, 4]) push(rules({ format, teams, thirdPlace, groupCount, groupAdvance, leagueSize, rounds: thirdPlace ? 0 : 2, bestOf: 3 }));
          }
        }
      }
    }
  }
  return out;
}

describe('cups engine: simulated cups through their tables always finish with one champion', () => {
  for (const format of ['knockout', 'league', 'groups'] as CupFormat[]) {
    it(`${format}: every option and side count, solo and every team way to play, calm and chaotic`, () => {
      const all = grid(format);
      expect(all.length).toBeGreaterThan(20);
      const ways = new Set(all.filter(({ s }) => s.teams).map(({ s }) => cupTeamPlay(s.games.list[0])));
      expect([...ways].sort()).toEqual(['boards', 'duo', 'four']);
      all.forEach(({ s, n }, i) => {
        expectSound(simulate(s, n, 1000 + i, CALM), `${format} calm #${i} n=${n} ${JSON.stringify(s)}`);
        expectSound(simulate(s, n, 5000 + i, CHAOS), `${format} chaos #${i} n=${n} ${JSON.stringify(s)}`);
      });
    }, 180_000);
  }

  it('thousands of random cups: random formats, options, games, results, leavers, no-shows, stops, lost rooms and switched-off games', () => {
    const rand = seeded(42);
    const one = <T,>(xs: readonly T[]): T => xs[rand(xs.length)];
    let runs = 0;
    for (let tries = 0; runs < 3000 && tries < 40000; tries++) {
      const teams = rand(4) === 0;
      const mode = one(['one', 'rotate', 'surprise'] as const);
      const list = mode === 'one' ? [{ game: one(POOL) }] : POOL.filter(() => rand(3) === 0).concat('bluff').map((game) => ({ game }));
      const s = rules({
        format: one(['knockout', 'league', 'groups'] as const),
        teams,
        games: { mode, list },
        koSize: one([2, 3, 4]),
        koAdvance: one([1, 2]),
        koDuelFinals: rand(2) === 0,
        thirdPlace: rand(2) === 0,
        bestOf: one([1, 3]),
        finalBestOf: one([1, 3, 5]),
        leagueSize: one([0, 2, 3, 4, 5]),
        rounds: rand(11),
        points: one(['classic', 'winner'] as const),
        playoff: one(PLAYOFFS),
        groupCount: one([2, 4]),
        groupAdvance: one([1, 2]),
      });
      const r = cupSideRange(s);
      if (r.min > r.max) continue;
      const n = r.min + rand(r.max - r.min + 1);
      s.maxSides = n + rand(r.max - n + 1);
      if (cupSettingsProblems(s, n).length) continue;
      const opts: SimOptions = {
        leave: rand(3) ? 0 : 0.04,
        noShow: rand(2) ? 0 : 0.1,
        tie: rand(2) ? 0.1 : 0.4,
        stop: rand(3) ? 0 : 0.08,
        replay: rand(4) ? 0 : 0.05,
        off: rand(4) ? 0 : 0.05,
      };
      expectSound(simulate(s, n, tries, opts), `random #${tries} n=${n} ${JSON.stringify(s)} ${JSON.stringify(opts)}`);
      runs++;
    }
    expect(runs).toBe(3000);
  }, 300_000);
});
