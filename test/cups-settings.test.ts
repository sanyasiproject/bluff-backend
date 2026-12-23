import { describe, expect, it } from 'vitest';
import { CUP_PAIRS_INFO, CUP_TEAM_PLAY_INFO, cupGameSizes, cupPairsOn, cupPhases, cupRounds, cupSettingsProblems, cupShape, cupSideRange, cupTeamPlay, defaultCupSettings, matchSides, waitText } from '../src/cups/engine/index.js';
import { parseCupSettings } from '../src/validate.js';
import { CUPS, GAME_CATALOG, type CupSettings, type GameKind } from '../src/types.js';
import { roundSides, rules, start } from './cups-helpers.js';

const problems = (over: Partial<CupSettings>, sides: number | null = null, allowed?: (k: GameKind) => boolean) => cupSettingsProblems(rules(over), sides, allowed);
const one = (game: GameKind, opts?: Record<string, string>) => ({ mode: 'one' as const, list: [opts ? { game, opts } : { game }] });

describe('cup settings', () => {
  it('starts from a knockout of 8, one against one, with the host in the name', () => {
    const s = defaultCupSettings('Ravi', 'chess');
    expect(s).toMatchObject({ name: "Ravi's Cup", trophy: 'gold', format: 'knockout', teams: false, maxSides: 8, koSize: 2, bestOf: 1, finalBestOf: 1, rounds: 0, points: 'classic', playoff: 'final', groupCount: 2, groupAdvance: 2, draw: 'random', turnUpMin: 5 });
    expect(s.games).toEqual({ mode: 'one', list: [{ game: 'chess' }] });
    expect(defaultCupSettings('  ').name).toBe('My Cup');
    expect(defaultCupSettings('x'.repeat(40)).name.length).toBeLessThanOrEqual(32);
    expect(cupSettingsProblems(defaultCupSettings('Ravi'), null)).toEqual([]);
  });

  it('knows the player counts each game takes in a cup match', () => {
    expect(cupGameSizes({ game: 'rasta' })).toEqual([2, 3, 4]);
    expect(cupGameSizes({ game: 'rmcs' })).toEqual([4]);
    expect(cupGameSizes({ game: 'carrom' })).toEqual([2, 4]);
    expect(cupGameSizes({ game: 'carrom', opts: { mode: 'freestyle' } })).toEqual([2, 3, 4]);
    expect(cupGameSizes({ game: 'chess' })).toEqual([2]);
    expect(cupGameSizes({ game: 'bluff' })).toEqual([2, 3, 4, 5]);
    expect(cupGameSizes({ game: 'ludo' })).toEqual([2, 3, 4]);
    expect(cupGameSizes({ game: 'nope' as GameKind })).toEqual([]);
    for (const g of GAME_CATALOG) expect(cupGameSizes({ game: g.kind }).length).toBeGreaterThan(0);
  });

  it('plays team matches as 2v2, one game of 4, or two boards', () => {
    for (const game of ['ludo', 'sikka', 'carrom', 'bluff', 'rang'] as GameKind[]) expect(cupTeamPlay({ game })).toBe('duo');
    for (const game of ['crazy7', 'rmcs', 'rasta', 'dots', 'snakes'] as GameKind[]) expect(cupTeamPlay({ game })).toBe('four');
    for (const game of ['chess', 'goti', 'nava', 'uttt'] as GameKind[]) expect(cupTeamPlay({ game })).toBe('boards');
  });

  it('Pair up: team cups share a seat in turn-based games that take 2; real-time games and games only for 4 play the usual way', () => {
    expect(defaultCupSettings('Ravi').pairs).toBe(false);
    for (const game of ['uttt', 'chess', 'ludo', 'bluff', 'carrom', 'nim', 'crazy7', 'snakes'] as GameKind[]) expect(cupTeamPlay({ game }, true)).toBe('pairs');
    for (const game of ['fruit', 'spikes', 'sprint', 'bomb', 'ank', 'wordhunt', 'rmcs'] as GameKind[]) expect(cupTeamPlay({ game }, true)).toBe('four');
    expect(cupTeamPlay({ game: 'uttt' }, false)).toBe('boards');
    expect([cupPairsOn({ teams: true, pairs: true }), cupPairsOn({ teams: false, pairs: true }), cupPairsOn({ teams: true })]).toEqual([true, false, false]);
    expect(Object.keys(CUP_TEAM_PLAY_INFO).sort()).toEqual(['boards', 'duo', 'four', 'pairs']);
    expect(CUP_PAIRS_INFO.short).toBe('Pair up · each team shares one seat');
  });

  it('sets the side range by format', () => {
    expect(cupSideRange(rules())).toEqual({ min: 3, max: 16 });
    expect(cupSideRange(rules({ teams: true }))).toEqual({ min: 2, max: 8 });
    // playoffs need more sides than they take
    const least = (playoff: CupSettings['playoff'], teams = false) => cupSideRange(rules({ format: 'league', playoff, teams })).min;
    expect((['none', 'final', 'ladder3', 'semis4', 'ipl4', 'table3', 'table4'] as const).map((p) => least(p))).toEqual([3, 3, 4, 5, 5, 4, 5]);
    expect((['none', 'final', 'ladder3', 'semis4', 'ipl4'] as const).map((p) => least(p, true))).toEqual([2, 3, 4, 5, 5]);
    expect(cupSideRange(rules({ format: 'league', playoff: 'semis4' }))).toEqual({ min: 5, max: 16 });
    expect(cupSideRange(rules({ format: 'league', leagueSize: 0, playoff: 'none' }))).toEqual({ min: 3, max: 5 });
    expect(cupSideRange(rules({ format: 'groups', groupCount: 4, groupAdvance: 2 }))).toEqual({ min: 12, max: 16 });
    expect(cupSideRange(rules({ format: 'groups', groupCount: 2, groupAdvance: 1, teams: true }))).toEqual({ min: 4, max: 8 });
  });
});

describe('problems in plain words', () => {
  it('says when a game does not fit the cup, and how to fix it', () => {
    expect(problems({ koSize: 4, maxSides: 8, games: one('chess') })).toEqual(['Chess is for 2 players, but this cup has games of 4. Pick another game or make games of 2']);
    expect(problems({ games: one('rmcs'), maxSides: 8 })).toEqual(['Raja Mantri Chor Sipahi is for 4 players, but this cup has games of 2. Pick another game or make games of 4']);
    expect(problems({ koSize: 4, maxSides: 8, games: one('carrom') }, 7)).toEqual(['Carrom is for 2 or 4 players, but this cup has games of 3. Pick another game or change the number of players']);
    expect(problems({ koSize: 4, maxSides: 8, games: one('rasta') }, 7)).toEqual([]);
    expect(problems({ format: 'league', leagueSize: 0, playoff: 'none', maxSides: 5, games: one('chess') })).toEqual(['Chess is for 2 players, but this cup has games of 5. Pick another game or make games of 2']);
    expect(problems({ teams: true, maxSides: 8, games: one('chess') })).toEqual([]);
    const phase = { mode: 'phase' as const, list: [{ game: 'bluff' as const }, { game: 'chess' as const }], byPhase: { final: 1 } };
    expect(problems({ koSize: 4, maxSides: 4, games: phase })).toEqual(['Final: Chess is for 2 players, not 4. Pick another game']);
    expect(problems({ format: 'league', leagueSize: 4, maxSides: 8, playoff: 'none', games: { mode: 'rotate', list: [{ game: 'chess' }] } })).toEqual([
      'No game in your list is for 4 players. Add one',
      'Chess is for 2 players, but this cup has games of 4. Remove it or make games of 2',
    ]);
  });

  it('checks every field', () => {
    expect(problems({ name: '  ' })).toEqual(['Give your cup a name']);
    expect(problems({ name: 'x'.repeat(33) })).toEqual(['Keep the name to 32 letters or fewer']);
    expect(problems({ koSize: 5, koAdvance: 3, bestOf: 2, finalBestOf: 4, rounds: 11, leagueSize: 6, groupCount: 3, groupAdvance: 0, turnUpMin: 7 })).toEqual([
      'Knockout games take 2, 3 or 4 players',
      'Pick top 1 or top 2 to go on from each game',
      'Matches are best of 1 or 3',
      'The final is best of 1, 3 or 5',
      'Points table games take 2 to 5 players, or everyone',
      'Pick 1 to 10 rounds, or Auto',
      'Pick 2 or 4 groups',
      'Pick top 1 or top 2 to go on from each group',
      'Pick how long players get to join: 3 min, 5 min, 10 min, 2 hours or 1 day, or no limit',
    ]);
    expect(problems({ rounds: -1 })).toEqual(['Pick 1 to 10 rounds, or Auto']);
    expect(problems({ rounds: 0 })).toEqual([]);
    for (const turnUpMin of CUPS.turnUpChoices) expect(problems({ turnUpMin })).toEqual([]);
    const odd = rules() as unknown as Record<string, unknown>;
    Object.assign(odd, { trophy: 'tin', points: 'x', playoff: 'x', draw: 'x', teams: 'yes', koDuelFinals: 1, thirdPlace: null });
    expect(cupSettingsProblems(odd as unknown as CupSettings, null)).toEqual([
      'Pick a trophy',
      'Pick solo or teams of 2',
      'Turn one-v-one semi-finals on or off',
      'Turn the third-place match on or off',
      'Pick how games give points',
      'Pick what comes after the points table',
      'Pick who plays whom: random, or you arrange it',
    ]);
    expect(problems({ format: 'x' as CupSettings['format'] })).toEqual(['Pick knockout, points table, groups or an open cup']);
    // Pair up: true or false (older cups: missing); a game list that can't all be shared is fine
    expect(problems({ teams: true, maxSides: 8, pairs: 'yes' as unknown as boolean })).toEqual(['Turn Pair up on or off']);
    expect(problems({ teams: true, maxSides: 8, pairs: true, games: { mode: 'rotate', list: [{ game: 'uttt' }, { game: 'fruit' }] } })).toEqual([]);
    expect(problems({ teams: true, maxSides: 8, pairs: undefined })).toEqual([]);
    expect(problems({ format: 'league', teams: true, playoff: 'table3', maxSides: 8 })).toEqual(['A final table is for solo cups. Pick another playoff']);
  });

  it("reads Pair up from the app: team cups only, a boolean, missing is off", () => {
    const base = { ...rules(), teams: true };
    expect(parseCupSettings({ ...base, pairs: true }).pairs).toBe(true);
    expect(parseCupSettings({ ...base, pairs: false }).pairs).toBe(false);
    expect(parseCupSettings({ ...base, pairs: undefined }).pairs).toBe(false);
    expect(cupSettingsProblems(parseCupSettings({ ...base, maxSides: 8, pairs: 'yes' }), null)).toEqual(['Turn Pair up on or off']);
    // solo cups: off, whatever was sent
    expect(parseCupSettings({ ...rules(), pairs: true }).pairs).toBe(false);
    expect(parseCupSettings({ ...rules(), pairs: 'yes' }).pairs).toBe(false);
  });

  it('checks how many can play', () => {
    expect(problems({ maxSides: 20 })).toEqual(['Pick 3 to 16 players']);
    expect(problems({ teams: true, maxSides: 9 })).toEqual(['Pick 2 to 8 teams']);
    expect(problems({ format: 'league', playoff: 'semis4', maxSides: 4 })).toEqual(['The playoffs need at least 5 players']);
    expect(problems({ format: 'league', playoff: 'final', maxSides: 3, teams: true })).toEqual([]);
    expect(problems({ format: 'league', playoff: 'final', maxSides: 8, teams: true }, 2)).toEqual(['Need 1 more team to start']);
    expect(problems({ format: 'league', leagueSize: 0, maxSides: 8 })).toEqual(['Everyone in one game works for up to 5 players. Lower the players or pick smaller games']);
    expect(problems({ format: 'groups', groupCount: 4, maxSides: 10 })).toEqual(['4 groups need at least 12 players']);
    expect(problems({ format: 'groups', groupCount: 4, groupAdvance: 2, teams: true, maxSides: 8 })).toEqual(['4 groups with the top 2 going on need 12 teams. Pick 2 groups or top 1']);
    expect(problems({ maxSides: 8 }, 2)).toEqual(['Need 1 more player to start']);
    expect(problems({ teams: true, maxSides: 8 }, 1)).toEqual(['Need 1 more team to start']);
    expect(problems({ format: 'league', playoff: 'ipl4', maxSides: 8 }, 2)).toEqual(['Need 3 more players to start']);
    expect(problems({ maxSides: 8 }, 10)).toEqual(['Too many players: this cup takes up to 8']);
    expect(problems({ maxSides: 8 }, 8)).toEqual([]);
  });

  it('checks the games list, switched-off games and game settings', () => {
    expect(problems({ games: { mode: 'one', list: [] } })).toEqual(['Pick a game']);
    expect(problems({ games: { mode: 'x' as 'one', list: [{ game: 'ludo' }] } })).toEqual(['Pick how games are chosen']);
    expect(problems({ games: one('snooker' as GameKind) })).toEqual(['Pick games from the list']);
    expect(problems({ games: one('ludo') }, null, (k) => k !== 'ludo')).toEqual(['Ludo is switched off right now. Pick another game']);
    expect(problems({ games: one('ludo', { mode: 'turbo' }) })).toEqual(['Pick a mode for Ludo from the list']);
    expect(problems({ games: one('ludo', { colour: 'red' }) })).toEqual(["Pick Ludo's settings from the list"]);
    expect(problems({ games: one('ludo', { mode: 'timed', time: '10', joda: 'true' }) })).toEqual([]);
    expect(problems({ games: { mode: 'phase', list: [{ game: 'ludo' }], byPhase: { final: 2 } } })).toEqual(['Pick a game for every stage']);
  });
});

describe('phases and shape', () => {
  it('lists the phases in play order with their match sizes', () => {
    expect(cupPhases(rules(), 8)).toEqual([
      { key: 'quarter', name: 'Quarter-finals', sizes: [2] },
      { key: 'semi', name: 'Semi-finals', sizes: [2] },
      { key: 'final', name: 'Final', sizes: [2] },
    ]);
    expect(cupPhases(rules({ format: 'league', leagueSize: 3, playoff: 'table4' }), 7)).toEqual([
      { key: 'league', name: 'Points table', sizes: [2, 3] },
      { key: 'final', name: 'Final', sizes: [4] },
    ]);
    expect(cupPhases(rules({ koSize: 4, koAdvance: 1 }), 16).map((p) => [p.key, p.sizes])).toEqual([['semi', [4]], ['final', [4]]]);
  });

  it('describes the cup in steps with a match count', () => {
    expect(cupShape(rules({ thirdPlace: true }), 6)).toEqual({
      steps: [
        { key: 'quarter', name: 'Quarter-finals', detail: '2 matches · 2 free passes' },
        { key: 'semi', name: 'Semi-finals', detail: '2 matches' },
        { key: 'third', name: 'Third place', detail: '1 match' },
        { key: 'final', name: 'Final', detail: '1 match' },
      ],
      matches: 6,
    });
    expect(cupShape(rules({ format: 'league', rounds: 5, playoff: 'semis4', finalBestOf: 3 }), 6)).toEqual({
      steps: [
        { key: 'league', name: 'Points table', detail: '5 rounds · 15 matches' },
        { key: 'po:Semi-final', name: 'Semi-finals', detail: '1st v 4th · 2nd v 3rd' },
        { key: 'po:Final', name: 'Final', detail: 'The two winners · best of 3' },
      ],
      matches: 18,
    });
    expect(cupShape(rules({ format: 'groups', rounds: 3 }), 8).steps).toEqual([
      { key: 'groups', name: 'Groups', detail: '2 groups of 4 · 12 matches' },
      { key: 'semi', name: 'Semi-finals', detail: 'A1 v B2 · B1 v A2' },
      { key: 'final', name: 'Final', detail: '1 match' },
    ]);
    expect(cupShape(rules({ koSize: 3, koAdvance: 1 }), 9).steps.map((s) => `${s.name}: ${s.detail}`)).toEqual(['Semi-finals: 3 games of 3', 'Final: One game of 3']);
  });
});

describe('rounds on Auto', () => {
  it('one v one: everyone meets once (n - 1 rounds, n when odd); games of k: about once; everyone in one game: 3; at most CUPS.maxRounds', () => {
    const auto = (over: Partial<CupSettings>, n: number) => cupRounds(rules({ format: 'league', rounds: 0, ...over }), n);
    expect([3, 4, 5, 6, 7, 10, 11, 12].map((n) => auto({}, n))).toEqual([3, 3, 5, 5, 7, 9, 10, 10]);
    expect([auto({ leagueSize: 3 }, 7), auto({ leagueSize: 4 }, 16), auto({ leagueSize: 5 }, 16), auto({ leagueSize: 3 }, 16)]).toEqual([3, 5, 4, 8]);
    expect([auto({ leagueSize: 0 }, 5), auto({ leagueSize: 4 }, 4), auto({ teams: true }, 5), auto({ teams: true }, 8)]).toEqual([3, 3, 5, 7]);
    expect(auto({ rounds: 4 }, 12)).toBe(4);
    expect(CUPS.maxRounds).toBe(10);
  });

  it('plans that many rounds: a 1v1 table of 6 meets every pair once; groups count their own', () => {
    const { cup } = start(rules({ format: 'league', rounds: 0, playoff: 'none' }), 6);
    expect(new Set(cup.matches.map((m) => m.round)).size).toBe(5);
    expect(new Set(cup.matches.map((m) => matchSides(m).sort().join())).size).toBe(15);
    expect(cup.settings.rounds).toBe(0);
    const groups = start(rules({ format: 'groups', rounds: 0, groupAdvance: 1 }), 9).cup;
    const days = (g: string) => new Set(groups.matches.filter((m) => m.stage === g).map((m) => m.round)).size;
    expect([days('gA'), days('gB')]).toEqual([5, 3]);
    for (let r = 0; r < 5; r++) expect(new Set(roundSides(groups, 'gA', r)).size).toBe(roundSides(groups, 'gA', r).length);
    expect(cupShape(rules({ format: 'league', rounds: 0, playoff: 'final' }), 6).steps[0]).toEqual({ key: 'league', name: 'Points table', detail: '5 rounds · 15 matches' });
  });
});

describe('winner-only points', () => {
  it('need every table game to have the same number of players', () => {
    const msg = (sizes: string) => `Winner only works when every game has the same number of players (this cup has games of ${sizes}). Pick 3 · 2 · 1 points`;
    expect(problems({ format: 'league', leagueSize: 3, points: 'winner', playoff: 'none', maxSides: 7 })).toEqual([msg('2 or 3')]);
    expect(problems({ format: 'league', leagueSize: 3, points: 'winner', playoff: 'none', maxSides: 9 })).toEqual([]);
    expect(problems({ format: 'league', leagueSize: 3, points: 'winner', playoff: 'none', maxSides: 9 }, 8)).toEqual([msg('2 or 3')]);
    expect(problems({ format: 'league', points: 'winner', playoff: 'none', maxSides: 7 })).toEqual([]);
    expect(problems({ format: 'groups', leagueSize: 0, points: 'winner', groupAdvance: 1, maxSides: 7 })).toEqual([msg('3 or 4')]);
    expect(problems({ format: 'knockout', koSize: 3, points: 'winner', maxSides: 7 })).toEqual([]);
  });

  it('times to join in words', () => {
    expect(CUPS.turnUpChoices.map(waitText)).toEqual(['No limit', '3 min', '5 min', '10 min', '2 hours', '1 day']);
  });
});
