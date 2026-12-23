// Cup settings: defaults, which games fit which match sizes, player ranges, plain problems (rules and times), and the cup's phases and shape.
import { CUPS, CUP_TROPHIES, GAME_CATALOG, pairsAllowed, type CupFormat, type CupGameMode, type CupGamePick, type CupPlayoff, type CupPointsRule, type CupSettings, type GameKind } from '../../types.js';
import { CUP_PLAYOFF_INFO, ordinal, phaseName, waitText } from './labels.js';
import { cupRounds, planShape } from './plan.js';

const FORMATS: CupFormat[] = ['knockout', 'league', 'groups', 'open'];
const PLAYOFFS: CupPlayoff[] = ['none', 'final', 'ladder3', 'semis4', 'ipl4', 'table3', 'table4'];
const POINTS: CupPointsRule[] = ['classic', 'winner'];
const MODES: CupGameMode[] = ['one', 'phase', 'rotate', 'surprise'];

/** a new cup: knockout, solo, 8 players, one against one, best of 1, rounds on Auto, 5 minutes to join, a gold trophy */
export function defaultCupSettings(hostName: string, game?: GameKind): CupSettings {
  const host = hostName.trim().slice(0, CUPS.nameMax - 6).trim();
  return {
    name: host ? `${host}'s Cup` : 'My Cup',
    trophy: 'gold',
    format: 'knockout',
    teams: false,
    pairs: false,
    maxSides: 8,
    games: { mode: 'one', list: [{ game: game ?? 'ludo' }] },
    koSize: 2,
    koAdvance: 1,
    koDuelFinals: false,
    bestOf: 1,
    finalBestOf: 1,
    thirdPlace: false,
    leagueSize: 2,
    rounds: 0,
    points: 'classic',
    playoff: 'final',
    groupCount: 2,
    groupAdvance: 2,
    draw: 'random',
    turnUpMin: 5,
  };
}

/** player counts one cup match of this game can have (a room seats at most 5) */
export function cupGameSizes(pick: CupGamePick): number[] {
  const info = GAME_CATALOG.find((g) => g.kind === pick.game);
  if (!info) return [];
  if (pick.game === 'rasta') return [2, 3, 4];
  if (pick.game === 'rmcs') return [4];
  // Domineering has two sides: 2 players solo (4 only as 2 vs 2, which team cups play)
  if (pick.game === 'domineering') return [2];
  if (pick.game === 'carrom') return pick.opts?.mode === 'freestyle' ? [2, 3, 4] : [2, 4];
  const out: number[] = [];
  for (let k = Math.max(2, info.minPlayers); k <= Math.min(5, info.maxPlayers); k++) out.push(k);
  return out;
}

/** open cups: the match sizes made of this game, up to the cup's biggest table (leagueSize; 0: as many as a room takes) */
export const openSizes = (s: Pick<CupSettings, 'leagueSize'>, pick: CupGamePick): number[] => cupGameSizes(pick).filter((k) => k <= (s.leagueSize || 5));

/** a team cup with Pair up can play this game shared: turn-based, and a game for 2 */
export function cupPairsFits(pick: CupGamePick): boolean {
  const info = GAME_CATALOG.find((g) => g.kind === pick.game);
  return !!info && pairsAllowed(info) && cupGameSizes(pick).includes(2);
}

/** the cup plays Pair up: a team cup with it on (solo cups ignore it) */
export const cupPairsOn = (s: Pick<CupSettings, 'teams' | 'pairs'>): boolean => s.teams === true && s.pairs === true;

/** how a team match plays this game: Pair up (one game for 2, each team sharing a seat), one 2v2 room, one room of 4 adding up places, or two one-v-one boards at once */
export function cupTeamPlay(pick: CupGamePick, pairs = false): 'pairs' | 'duo' | 'four' | 'boards' {
  if (pairs && cupPairsFits(pick)) return 'pairs';
  if (GAME_CATALOG.find((g) => g.kind === pick.game)?.teams) return 'duo';
  return cupGameSizes(pick).includes(4) ? 'four' : 'boards';
}

/** a match of k sides can play this game (team matches are always 2 sides and every game has a team way to play) */
export function gameFits(pick: CupGamePick, k: number, teams: boolean): boolean {
  if (!GAME_CATALOG.some((g) => g.kind === pick.game)) return false;
  return teams ? k === 2 : cupGameSizes(pick).includes(k);
}

/** how many sides the cup can start with: players, or teams in team cups (playoffs need more sides than they take, groups enough to leave some out) */
export function cupSideRange(s: CupSettings): { min: number; max: number } {
  const base = s.teams ? { min: CUPS.minTeams, max: CUPS.maxTeams } : { min: CUPS.minSolo, max: CUPS.maxSolo };
  const everyone = !s.teams && s.leagueSize === 0;
  if (s.format === 'league') {
    const top = CUP_PLAYOFF_INFO[s.playoff]?.top ?? 0;
    return { min: Math.max(base.min, top ? top + 1 : 0), max: everyone ? Math.min(base.max, 5) : base.max };
  }
  if (s.format === 'groups') {
    return { min: Math.max(base.min, s.groupCount * (s.groupAdvance + 1)), max: everyone ? Math.min(base.max, s.groupCount * 5) : base.max };
  }
  return base;
}

/** a part of the cup that plays one game in 'phase' mode, with the match sizes it uses */
export interface CupPhase {
  key: string;
  name: string;
  sizes: number[];
}

/** the cup's phases in play order and the match sizes each one uses (byes left out) */
export function cupPhases(s: CupSettings, sides: number): CupPhase[] {
  if (s.format === 'open') return [{ key: 'league', name: 'Open table', sizes: [...new Set(s.games.list.flatMap((p) => openSizes(s, p)))].sort((a, b) => a - b) }];
  const out: CupPhase[] = [];
  for (const m of planShape(s, sides).matches) {
    if (m.slots.length < 2) continue;
    let phase = out.find((p) => p.key === m.phase);
    if (!phase) out.push((phase = { key: m.phase, name: phaseName(m.phase), sizes: [] }));
    if (!phase.sizes.includes(m.slots.length)) phase.sizes.push(m.slots.length);
  }
  for (const p of out) p.sizes.sort((a, b) => a - b);
  return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** 3 → "3"; [3, 4] → "3 or 4"; [2, 3, 4] → "2, 3 or 4" */
function orList(xs: (number | string)[]): string {
  return xs.length < 2 ? String(xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;
}

/** a game's sizes for people: "2 players", "2 or 4 players", "2 to 5 players" */
function forWho(sizes: number[]): string {
  const run = sizes.length > 2 && sizes[sizes.length - 1] - sizes[0] === sizes.length - 1;
  return `${run ? `${sizes[0]} to ${sizes[sizes.length - 1]}` : orList(sizes)} players`;
}

/** the cup's plan in steps for the wizard and the lobby ("Quarter-finals · 4 matches"), and about how many matches it takes */
export interface CupShape {
  steps: { key: string; name: string; detail: string }[];
  matches: number;
}

/** "Q1" for Qualifier 1, "semi" for Semi-final: short names for where a playoff spot comes from */
const shortLabel = (label: string) => label.replace(/^Qualifier (\d)$/, 'Q$1').replace(/^Semi-final$/, 'semi');

/** the cup for this many sides as steps (one a round or stage) and its real matches (byes left out) */
export function cupShape(s: CupSettings, sides: number): CupShape {
  if (s.format === 'open') return { steps: [{ key: 'league', name: 'Open table', detail: `Join any time · your best ${CUPS.openBest} games count` }], matches: 0 };
  const core = planShape(s, sides);
  const n = core.sides.length;
  const steps: CupShape['steps'] = [];
  const groups = core.stages.filter((st) => st.kind === 'group');
  for (const st of core.stages) {
    const ms = core.matches.filter((m) => m.stage === st.id);
    if (st.kind === 'league') {
      steps.push({ key: 'league', name: 'Points table', detail: `${plural(cupRounds(core.settings, n), 'round', 'rounds')} · ${plural(ms.length, 'match', 'matches')}` });
    } else if (st.kind === 'group') {
      if (st !== groups[0]) continue;
      const all = core.matches.filter((m) => groups.some((g) => g.id === m.stage));
      const sizes = [...new Set(groups.map((g) => Math.floor(n / groups.length) + (groups.indexOf(g) < n % groups.length ? 1 : 0)))];
      steps.push({ key: 'groups', name: 'Groups', detail: `${groups.length} groups of ${orList(sizes.sort((a, b) => a - b))} · ${plural(all.length, 'match', 'matches')}` });
    } else if (st.kind === 'playoff') {
      for (const m of ms) {
        const stem = m.label.replace(/^Semi-final \d$/, 'Semi-final');
        const tables = m.slots.every((x) => x.src && 'stage' in x.src);
        const parts = m.slots.map((x) => (!x.src ? '' : 'stage' in x.src ? ordinal(x.src.rank) : `${x.src.place === 1 ? 'winner' : 'loser'} ${shortLabel(cupLabel(core.matches, x.src.match))}`));
        let detail = tables && m.slots.length > 2 ? `Top ${m.slots.length} in one game` : parts.every((p) => p.startsWith('winner')) ? 'The two winners' : parts.join(' v ');
        if (m.bestOf > 1) detail += ` · best of ${m.bestOf}`;
        const last = steps[steps.length - 1];
        if (last?.key === `po:${stem}`) {
          last.name = `${stem}s`;
          last.detail += ` · ${detail}`;
        } else steps.push({ key: `po:${stem}`, name: stem, detail });
      }
    } else {
      // knockout rounds: one step a round, the third-place match on its own
      const rounds: CupShape['steps'] = [];
      for (const m of ms) {
        const third = m.label === 'Third place';
        const key = third ? 'third' : m.phase;
        if (rounds.some((r) => r.key === key)) continue;
        const same = ms.filter((x) => x.round === m.round && (x.label === 'Third place') === third);
        const real = same.filter((x) => x.slots.length >= 2);
        const byes = same.length - real.length;
        const big = real.some((x) => x.slots.length > 2);
        const sizes = [...new Set(real.map((x) => x.slots.length))].sort((a, b) => a - b);
        const pairs = real.length <= 2 && real.every((x) => x.slots.every((y) => y.src && 'stage' in y.src));
        let detail = big
          ? real.length === 1 ? `One game of ${sizes[0]}` : `${real.length} games of ${orList(sizes)}`
          : pairs ? real.map((x) => x.slots.map((y) => (y.src && 'stage' in y.src ? `${y.src.stage.slice(1)}${y.src.rank}` : '')).join(' v ')).join(' · ') : plural(real.length, 'match', 'matches');
        if (!big && real[0] && real[0].bestOf > 1) detail += ` · best of ${real[0].bestOf}`;
        if (byes) detail += ` · ${plural(byes, 'free pass', 'free passes')}`;
        rounds.push({ key, name: third ? 'Third place' : phaseName(m.phase), detail });
      }
      steps.push(...rounds);
    }
  }
  return { steps, matches: core.matches.filter((m) => m.slots.length >= 2).length };
}

/** a match's label by id */
function cupLabel(matches: { id: string; label: string }[], id: string): string {
  return matches.find((m) => m.id === id)?.label ?? '';
}

const isIn = (v: unknown, xs: number[]) => typeof v === 'number' && xs.includes(v);

/** what stops these settings from working, in plain sentences ([] = fine); sides: how many joined (null: not known yet, the most allowed is used) */
export function cupSettingsProblems(s: CupSettings, sides: number | null, gameAllowed?: (k: GameKind) => boolean): string[] {
  const out: string[] = [];
  const noun = s.teams ? 'teams' : 'players';
  const name = typeof s.name === 'string' ? s.name.trim() : '';
  if (!name) out.push('Give your cup a name');
  else if (name.length > CUPS.nameMax) out.push(`Keep the name to ${CUPS.nameMax} letters or fewer`);
  if (!CUP_TROPHIES.some((t) => t.id === s.trophy)) out.push('Pick a trophy');
  if (!FORMATS.includes(s.format)) out.push('Pick knockout, points table, groups or an open cup');
  if (typeof s.teams !== 'boolean') out.push('Pick solo or teams of 2');
  if (s.pairs !== undefined && typeof s.pairs !== 'boolean') out.push('Turn Pair up on or off');
  if (!isIn(s.koSize, [2, 3, 4])) out.push('Knockout games take 2, 3 or 4 players');
  if (!isIn(s.koAdvance, [1, 2])) out.push('Pick top 1 or top 2 to go on from each game');
  if (typeof s.koDuelFinals !== 'boolean') out.push('Turn one-v-one semi-finals on or off');
  if (!isIn(s.bestOf, [1, 3])) out.push('Matches are best of 1 or 3');
  if (!isIn(s.finalBestOf, [1, 3, 5])) out.push('The final is best of 1, 3 or 5');
  if (typeof s.thirdPlace !== 'boolean') out.push('Turn the third-place match on or off');
  if (!isIn(s.leagueSize, [0, 2, 3, 4, 5])) out.push('Points table games take 2 to 5 players, or everyone');
  if (!Number.isInteger(s.rounds) || s.rounds < 0 || s.rounds > CUPS.maxRounds) out.push(`Pick 1 to ${CUPS.maxRounds} rounds, or Auto`);
  if (!POINTS.includes(s.points)) out.push('Pick how games give points');
  if (!PLAYOFFS.includes(s.playoff)) out.push('Pick what comes after the points table');
  if (!isIn(s.groupCount, [2, 4])) out.push('Pick 2 or 4 groups');
  if (!isIn(s.groupAdvance, [1, 2])) out.push('Pick top 1 or top 2 to go on from each group');
  if (s.draw !== 'random' && s.draw !== 'host') out.push('Pick who plays whom: random, or you arrange it');
  const waits = CUPS.turnUpChoices.filter((m) => m > 0);
  if (!isIn(s.turnUpMin, [...CUPS.turnUpChoices])) out.push(`Pick how long players get to join: ${orList(waits.map(waitText))}, or no limit`);
  if (s.teams === true && s.format === 'league' && (s.playoff === 'table3' || s.playoff === 'table4')) out.push('A final table is for solo cups. Pick another playoff');
  if (s.teams === true && s.format === 'open') out.push('An open cup is for single players. Pick solo');
  const shapeOk = out.length === 0;
  const r = cupSideRange(s);
  let countOk = false;
  if (shapeOk) {
    const base = s.teams ? CUPS.minTeams : CUPS.minSolo;
    const everyone = !s.teams && s.leagueSize === 0;
    if (r.min > r.max) out.push(`${s.groupCount} groups with the top ${s.groupAdvance} going on need ${r.min} ${noun}. Pick 2 groups or top 1`);
    else if (!Number.isInteger(s.maxSides) || s.maxSides < r.min || s.maxSides > r.max) {
      if (s.maxSides > r.max && everyone) out.push(`Everyone in one game works for ${s.format === 'groups' ? 'groups of up to 5' : 'up to 5 players'}. Lower the players or pick smaller games`);
      else if (s.maxSides < r.min && r.min > base) out.push(s.format === 'groups' ? `${s.groupCount} groups need at least ${r.min} ${noun}` : `The playoffs need at least ${r.min} ${noun}`);
      else out.push(`Pick ${r.min} to ${r.max} ${noun}`);
    } else countOk = true;
    if (countOk && sides !== null) {
      const most = Math.min(r.max, s.maxSides);
      if (sides < r.min) out.push(`Need ${plural(r.min - sides, `more ${noun.slice(0, -1)}`, `more ${noun}`)} to start`);
      else if (sides > most) out.push(`Too many ${noun}: this cup takes up to ${most}`);
    }
  }
  const g = s.games;
  if (!g || !MODES.includes(g.mode)) out.push('Pick how games are chosen');
  else if (!Array.isArray(g.list) || g.list.length === 0) out.push('Pick a game');
  else if (g.list.length > GAME_CATALOG.length) out.push(`Pick up to ${GAME_CATALOG.length} games`);
  else {
    let known = true;
    for (const pick of g.list) {
      const info = GAME_CATALOG.find((x) => x.kind === pick?.game);
      if (!info) {
        known = false;
        continue;
      }
      if (gameAllowed && !gameAllowed(info.kind)) out.push(`${info.name} is switched off right now. Pick another game`);
      for (const [id, v] of Object.entries(pick.opts ?? {})) {
        const spec = info.options.find((o) => o.id === id);
        if (!spec) out.push(`Pick ${info.name}'s settings from the list`);
        // a choice that costs coins (Ludo's two dice) is for rooms only: refused like one that isn't there
        else if (!spec.choices.some((c) => !c.extra && String(c.value) === v)) out.push(`Pick a ${spec.label.toLowerCase()} for ${info.name} from the list`);
      }
    }
    if (!known) out.push('Pick games from the list');
    if (g.mode === 'phase' && Object.values(g.byPhase ?? {}).some((i) => !Number.isInteger(i) || i < 0 || i >= g.list.length)) out.push('Pick a game for every stage');
    const n = sides !== null && sides >= r.min && sides <= r.max ? sides : s.maxSides;
    if (known && countOk && !s.teams) out.push(...fitProblems(s, n));
    if (countOk && s.points === 'winner' && s.format !== 'knockout') {
      const sizes = s.format === 'open' ? cupPhases(s, n)[0].sizes : [...new Set(planShape(s, n).matches.filter((m) => m.stage === 'league' || m.stage.startsWith('g')).map((m) => m.slots.length))].sort((a, b) => a - b);
      if (sizes.length > 1) out.push(`Winner only works when every game has the same number of players (this cup has games of ${orList(sizes)}). Pick 3 · 2 · 1 points`);
    }
  }
  if (s.entry !== undefined && s.entry !== 0 && (!Number.isInteger(s.entry) || s.entry < CUPS.entryMin)) out.push(`Make the entry free, or ${CUPS.entryMin} coins or more`);
  return [...new Set(out)];
}

const isTime = (t: unknown): t is number => typeof t === 'number' && Number.isInteger(t) && t > 0;

/** what's wrong with the cup's times at this moment ([] = fine); before: the times it already had, which may have come and gone; minute: one minute (the server's tests shorten it) */
export function cupTimeProblems(s: CupSettings, now: number, before?: Pick<CupSettings, 'startAt'>, minute = 60_000): string[] {
  const { startAt: at, closeAt: end } = s;
  if (s.format === 'open') {
    if (!isTime(end)) return ['Pick when the cup closes'];
    // a minute's grace: people pick a time and read the page before they tap Create
    if (end < now + (CUPS.openShortest - 1) * minute) return [`Keep it open for ${CUPS.openShortest} minutes or more`];
    if (end > now + CUPS.openLongest * 60 * minute) return [`An open cup closes within ${CUPS.openLongest} hours`];
    if (at !== null && at !== undefined && (!isTime(at) || at < now - minute || at >= end)) return ['Pick a meeting time before the cup closes'];
    return [];
  }
  if (at === null || at === undefined || at === before?.startAt) return [];
  if (!isTime(at) || at < now - minute) return ['Pick a start time that is still to come'];
  if (at > now + CUPS.startAheadDays * 1_440 * minute) return [`Pick a start within ${CUPS.startAheadDays} days`];
  return [];
}

/** games that can't be played by the match sizes this cup has */
function fitProblems(s: CupSettings, n: number): string[] {
  const phases = cupPhases(s, n);
  const all = [...new Set(phases.flatMap((p) => p.sizes))].sort((a, b) => a - b);
  const { mode, list, byPhase } = s.games;
  const nameOf = (p: CupGamePick) => GAME_CATALOG.find((x) => x.kind === p.game)?.name ?? p.game;
  // offer a game size this game takes, or a different player count when the size is already right
  const fix = (sizes: number[]) => {
    const now = s.format === 'knockout' ? s.koSize : s.leagueSize;
    const can = (s.format === 'knockout' ? [2, 3, 4] : [2, 3, 4, 5]).filter((k) => sizes.includes(k));
    return !sizes.includes(now) && can.length ? ` or make games of ${orList(can)}` : ' or change the number of players';
  };
  const out: string[] = [];
  if (s.format === 'open') {
    for (const p of list) if (openSizes(s, p).length === 0) out.push(`${nameOf(p)} is for ${forWho(cupGameSizes(p))}, but games here take up to ${s.leagueSize}. Remove it or make games of ${orList([3, 4, 5].filter((k) => cupGameSizes(p).includes(k)))}`);
    return out;
  }
  if (mode === 'one') {
    const sizes = cupGameSizes(list[0]);
    const bad = all.filter((k) => !sizes.includes(k));
    if (bad.length) out.push(`${nameOf(list[0])} is for ${forWho(sizes)}, but this cup has games of ${orList(bad)}. Pick another game${fix(sizes)}`);
  } else if (mode === 'phase') {
    for (const ph of phases) {
      const pick = list[byPhase?.[ph.key] ?? 0] ?? list[0];
      const sizes = cupGameSizes(pick);
      const bad = ph.sizes.filter((k) => !sizes.includes(k));
      if (bad.length) out.push(`${ph.name}: ${nameOf(pick)} is for ${forWho(sizes)}, not ${orList(bad)}. Pick another game`);
    }
  } else {
    for (const k of all) if (!list.some((p) => cupGameSizes(p).includes(k))) out.push(`No game in your list is for ${k} players. Add one`);
    for (const p of list) {
      const sizes = cupGameSizes(p);
      if (!all.some((k) => sizes.includes(k))) out.push(`${nameOf(p)} is for ${forWho(sizes)}, but this cup has games of ${orList(all)}. Remove it${fix(sizes)}`);
    }
  }
  return out;
}
