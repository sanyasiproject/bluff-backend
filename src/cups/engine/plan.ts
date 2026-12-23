// Plans a cup: stages, matches and where each empty spot comes from, for knockout, league (+ playoffs), groups (+ knockout) and open cups (a table that fills as games are made).
import { CUPS, type CupCore, type CupGamePick, type CupMatchView, type CupSettings, type CupSlot, type CupSrc, type CupStageView } from '../../types.js';
import { CUP_PLAYOFF_INFO, koPhaseKey, koRoundName } from './labels.js';
import { gameFits } from './settings.js';

type Rand = (n: number) => number;
/** a spot's filler: a known side, or a place in an earlier match */
type Ref = { side: string } | { src: CupSrc };

interface Plan {
  s: CupSettings;
  stages: CupStageView[];
  matches: CupMatchView[];
}

/** plans the whole cup (sides in draw order, members: each team's [captain, partner]); every match starts 'waiting', so call refresh() next */
export function planCup(s: CupSettings, sides: string[], rand: (n: number) => number, members?: Record<string, string[]>): CupCore {
  const core = layout(s, sides, rand, true);
  assignGames(core);
  core.tossOrder = shuffled(sides, rand);
  core.members = Object.fromEntries(sides.map((side) => [side, [...(members?.[side] ?? (core.settings.teams ? [] : [side]))]]));
  return core;
}

/** rounds a points table (or a group) of n sides plays: the setting, or Auto (0) so everyone meets about once, at most CUPS.maxRounds */
export function cupRounds(s: CupSettings, n: number): number {
  if (s.rounds > 0) return Math.min(Math.floor(s.rounds), CUPS.maxRounds);
  const size = s.teams ? 2 : s.leagueSize === 0 ? n : s.leagueSize;
  const auto = n <= size ? 3 : size === 2 ? (n % 2 ? n : n - 1) : Math.ceil((n - 1) / (size - 1));
  return Math.max(1, Math.min(auto, CUPS.maxRounds));
}

/** the cup's skeleton for n made-up sides (no meeting search, no games): phases and shape read it */
export function planShape(s: CupSettings, n: number): CupCore {
  return layout(s, Array.from({ length: Math.max(2, n) }, (_, i) => `s${i + 1}`), () => 0, false);
}

function layout(settings: CupSettings, sides: string[], rand: Rand, search: boolean): CupCore {
  if (sides.length < 2 && settings.format !== 'open') throw new Error('A cup needs at least 2 sides');
  const s = sane(JSON.parse(JSON.stringify(settings)));
  const p: Plan = { s, stages: [], matches: [] };
  if (s.format === 'league') {
    league(p, sides, rand, search);
    playoffs(p);
  } else if (s.format === 'groups') groups(p, sides, rand, search);
  else if (s.format === 'open') p.stages.push({ id: 'league', kind: 'league', name: 'Open table', cut: 0, done: false, byAverage: false });
  else {
    p.stages.push({ id: 'ko', kind: 'knockout', name: 'Knockout', cut: 0, done: false, byAverage: false });
    if (s.teams || s.koSize <= 2) bracket(p, sides);
    else heats(p, sides);
  }
  let no = 0;
  for (const m of p.matches) m.no = m.slots.length >= 2 ? ++no : 0;
  const members = Object.fromEntries(sides.map((side) => [side, s.teams ? [] : [side]]));
  return { settings: s, sides: [...sides], gone: [], stages: p.stages, matches: p.matches, championId: null, podium: [], tossOrder: [...sides], members };
}

/** numbers the planner relies on, kept in range so a half-made setting still gives a shape (the problems list says what's wrong) */
function sane(s: CupSettings): CupSettings {
  const oneOf = (v: number, xs: number[], d: number) => (xs.includes(v) ? v : d);
  s.koSize = oneOf(s.koSize, [2, 3, 4], 2);
  s.koAdvance = oneOf(s.koAdvance, [1, 2], 1);
  s.leagueSize = oneOf(s.leagueSize, [0, 2, 3, 4, 5], 2);
  s.rounds = s.rounds === 0 ? 0 : Math.max(1, Math.min(CUPS.maxRounds, Math.floor(s.rounds) || 1));
  s.groupCount = oneOf(s.groupCount, [2, 4], 2);
  s.groupAdvance = oneOf(s.groupAdvance, [1, 2], 1);
  s.bestOf = oneOf(s.bestOf, [1, 3], 1);
  s.finalBestOf = oneOf(s.finalBestOf, [1, 3, 5], 1);
  // open cups are solo, and the table's top wins
  if (s.format === 'open') Object.assign(s, { teams: false, playoff: 'none' });
  // Pair up is for team cups only
  s.pairs = s.teams === true && s.pairs === true;
  return s;
}

/** a match nobody has played yet */
export function newMatch(id: string, stage: string, round: number, label: string, phase: string, slots: CupSlot[], advance: number, bestOf: number): CupMatchView {
  return {
    id,
    stage,
    round,
    no: 0,
    label,
    phase,
    slots,
    advance,
    bestOf,
    game: null,
    status: 'waiting',
    games: [],
    score: {},
    result: null,
    tables: [],
    deadline: null,
    readyAt: null,
    replays: 0,
    absent: [],
    hold: null,
    stops: 0,
    tiebreak: null,
  };
}

function add(p: Plan, stage: string, round: number, label: string, phase: string, slots: CupSlot[], advance: number, bestOf: number): CupMatchView {
  const m = newMatch(`m${p.matches.length + 1}`, stage, round, label, phase, slots, advance, bestOf);
  p.matches.push(m);
  return m;
}

export const sideSlot = (side: string): CupSlot => ({ side, src: null });
const srcSlot = (src: CupSrc): CupSlot => ({ side: null, src });
const refSlot = (r: Ref): CupSlot => ('side' in r ? sideSlot(r.side) : srcSlot(r.src));
const placeOf = (m: CupMatchView, place: number): CupSrc => ({ match: m.id, place });

/** names a knockout round's matches: "Semi-final 1", "Quarter-final 3", "Final", "Round 1"; a side alone gets a "Free pass" */
function labelRound(ms: CupMatchView[], name: string): void {
  const real = ms.filter((m) => m.slots.length >= 2);
  const one = name === 'Semi-finals' ? 'Semi-final' : name === 'Quarter-finals' ? 'Quarter-final' : null;
  for (const m of ms) {
    if (m.slots.length < 2) m.label = 'Free pass';
    else if (!one) m.label = name;
    else m.label = real.length === 1 ? one : `${one} ${real.indexOf(m) + 1}`;
  }
}

/** one against one: a bracket of the next power of 2, byes for the top seeds (seed s meets seed P+1-s) */
function bracket(p: Plan, sides: string[]): void {
  const { s } = p;
  const n = sides.length;
  let size = 2;
  while (size < n) size *= 2;
  const rounds = Math.round(Math.log2(size));
  let order = [1];
  while (order.length < size) {
    const m = order.length * 2;
    order = order.flatMap((x) => [x, m + 1 - x]);
  }
  let prev: CupMatchView[] = [];
  for (let r = 0; r < rounds; r++) {
    const left = rounds - r;
    const phase = koPhaseKey(left, size >> r, r);
    if (left === 1 && s.thirdPlace && prev.length === 2 && prev.every((m) => m.slots.length === 2)) {
      add(p, 'ko', r, 'Third place', 'semi', prev.map((m) => srcSlot(placeOf(m, 2))), 1, s.bestOf);
    }
    const cur: CupMatchView[] = [];
    for (let i = 0; i < size >> (r + 1); i++) {
      const slots =
        r === 0
          ? [order[2 * i], order[2 * i + 1]].filter((x) => x <= n).map((x) => sideSlot(sides[x - 1]))
          : [srcSlot(placeOf(prev[2 * i], 1)), srcSlot(placeOf(prev[2 * i + 1], 1))];
      cur.push(add(p, 'ko', r, '', phase, slots, 1, left === 1 ? s.finalBestOf : slots.length === 2 ? s.bestOf : 1));
    }
    labelRound(cur, koRoundName(left, size >> r, r));
    prev = cur;
  }
}

/** knockout games of 3 or 4: each round splits who's left into even games; the top 1 or 2 of each go on */
function heats(p: Plan, sides: string[]): void {
  const { s } = p;
  const size = s.koSize;
  let refs: Ref[] = sides.map((side) => ({ side }));
  const rounds: { ms: CupMatchView[]; sides: number }[] = [];
  const oneVone = (r: number, slots: CupSlot[]) => add(p, 'ko', r, '', '', slots, 1, s.bestOf);
  for (let r = 0; ; r++) {
    const rem = refs.length;
    if (rem <= 2 || (!s.koDuelFinals && rem <= size)) {
      rounds.push({ ms: [add(p, 'ko', r, '', '', refs.map(refSlot), 1, rem === 2 ? s.finalBestOf : 1)], sides: rem });
      break;
    }
    if (s.koDuelFinals && rem <= 4) {
      // one-v-one semi-finals (3 left: the first goes straight through), then a one-v-one final
      const semis =
        rem === 3
          ? [add(p, 'ko', r, '', '', [refSlot(refs[0])], 1, 1), oneVone(r, [refSlot(refs[1]), refSlot(refs[2])])]
          : pairSemis(refs).map((pair) => oneVone(r, pair.map(refSlot)));
      rounds.push({ ms: semis, sides: rem });
      const last: CupMatchView[] = [];
      if (rem === 4 && s.thirdPlace) last.push(add(p, 'ko', r + 1, 'Third place', 'semi', semis.map((m) => srcSlot(placeOf(m, 2))), 1, s.bestOf));
      last.push(add(p, 'ko', r + 1, '', '', semis.map((m) => srcSlot(placeOf(m, 1))), 1, s.finalBestOf));
      rounds.push({ ms: last, sides: 2 });
      break;
    }
    const count = Math.ceil(rem / size);
    const games: Ref[][] = Array.from({ length: count }, () => []);
    refs.forEach((ref, i) => games[i % count].push(ref));
    spread(games);
    const ms = games.map((g) => add(p, 'ko', r, '', '', g.map(refSlot), Math.min(s.koAdvance, g.length - 1), g.length === 2 ? s.bestOf : 1));
    rounds.push({ ms, sides: rem });
    // 1st places by game, then 2nd places in reverse game order, dealt round the next games
    refs = [...ms.map((m) => ({ src: placeOf(m, 1) })), ...ms.filter((m) => m.advance >= 2).reverse().map((m) => ({ src: placeOf(m, 2) }))];
  }
  rounds.forEach(({ ms, sides: count }, r) => {
    const left = rounds.length - r;
    const phase = koPhaseKey(left, count, r);
    const play = ms.filter((m) => m.label !== 'Third place');
    for (const m of play) m.phase = phase;
    labelRound(play, koRoundName(left, count, r));
  });
}

const fromMatch = (r: Ref) => ('src' in r && 'match' in r.src ? r.src.match : null);
const placeIn = (r: Ref) => ('src' in r && 'place' in r.src ? r.src.place : 0);

/** swaps spots so no game gets two places of one earlier game (a 2nd for a 2nd where it can) */
function spread(games: Ref[][]): void {
  const clash = (g: Ref[], skip: number, from: string | null) => from !== null && g.some((r, k) => k !== skip && fromMatch(r) === from);
  for (const g of games) {
    for (let i = 0; i < g.length; i++) {
      const from = fromMatch(g[i]);
      if (!clash(g, i, from)) continue;
      let done = false;
      for (const samePlace of [true, false]) {
        for (const h of games) {
          if (h === g || done) continue;
          for (let j = 0; j < h.length && !done; j++) {
            const other = h[j];
            if (samePlace && placeIn(other) !== placeIn(g[i])) continue;
            if (clash(g, i, fromMatch(other)) || clash(h, j, from)) continue;
            h[j] = g[i];
            g[i] = other;
            done = true;
          }
        }
        if (done) break;
      }
    }
  }
}

/** four into two one-v-one semi-finals: best against worst, never two from the same game when it can be helped */
function pairSemis(refs: Ref[]): [Ref, Ref][] {
  const same = (a: Ref, b: Ref) => 'src' in a && 'src' in b && 'match' in a.src && 'match' in b.src && a.src.match === b.src.match;
  for (const [a, b, c, d] of [[0, 3, 1, 2], [0, 2, 1, 3], [0, 1, 2, 3]]) {
    if (!same(refs[a], refs[b]) && !same(refs[c], refs[d])) return [[refs[a], refs[b]], [refs[c], refs[d]]];
  }
  return [[refs[0], refs[3]], [refs[1], refs[2]]];
}

/** a random order (Fisher-Yates with the cup's rand) */
function shuffled<T>(xs: T[], rand: Rand): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** n sides into ceil(n / size) games, sizes as even as possible (bigger first) */
function gameSizes(n: number, size: number): number[] {
  const count = Math.ceil(n / size);
  return Array.from({ length: count }, (_, i) => Math.floor(n / count) + (i < n % count ? 1 : 0));
}

/** every round of a points table (or one group): the games, each a list of sides */
function leagueDays(s: CupSettings, sides: string[], rand: Rand, search: boolean): string[][][] {
  const n = sides.length;
  const size = s.teams ? 2 : s.leagueSize === 0 ? n : s.leagueSize;
  const days: string[][][] = [];
  if (n < 2) return days;
  const rounds = cupRounds(s, n);
  if (n <= size) {
    for (let d = 0; d < rounds; d++) days.push([[...sides]]);
    return days;
  }
  if (size === 2) {
    for (let d = 0; d < rounds; d++) days.push(circleDay(sides, d));
    return days;
  }
  const met = sides.map(() => sides.map(() => 0));
  const small = sides.map(() => 0);
  const sizes = gameSizes(n, size);
  for (let d = 0; d < rounds; d++) {
    const games = search ? bestSplit(sizes, met, small, rand) : deal(n, sizes);
    for (const g of games) {
      for (const a of g) for (const b of g) if (a !== b) met[a][b]++;
      if (g.length < sizes[0]) for (const a of g) small[a]++;
    }
    days.push(games.map((g) => g.map((i) => sides[i])));
  }
  return days;
}

/** round robin by the circle method: the first side stays, the rest turn one place a round; odd counts rest one side a round */
function circleDay(sides: string[], day: number): string[][] {
  const list: (string | null)[] = sides.length % 2 ? [...sides, null] : [...sides];
  const m = list.length;
  const d = day % (m - 1);
  const rest = list.slice(1);
  const turned = [list[0], ...rest.slice(rest.length - d), ...rest.slice(0, rest.length - d)];
  const out: string[][] = [];
  for (let i = 0; i < m / 2; i++) {
    const a = turned[i];
    const b = turned[m - 1 - i];
    if (a !== null && b !== null) out.push([a, b]);
  }
  return out;
}

/** sides dealt round the games in order (no search) */
function deal(n: number, sizes: number[]): number[][] {
  const games: number[][] = sizes.map(() => []);
  let g = 0;
  for (let i = 0; i < n; i++) {
    while (games[g % sizes.length].length >= sizes[g % sizes.length]) g++;
    games[g % sizes.length].push(i);
    g++;
  }
  return games;
}

const MEET = 4;
const TRIES = 6;

/** a round's split that keeps repeat meetings low (and shares out the smaller games): random starts, then swaps that help */
function bestSplit(sizes: number[], met: number[][], small: number[], rand: Rand): number[][] {
  const n = sizes.reduce((a, b) => a + b, 0);
  const big = sizes[0];
  const cost = (games: number[][]) => {
    let c = 0;
    for (const g of games) {
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) c += MEET * met[g[i]][g[j]];
      if (g.length < big) for (const a of g) c += small[a];
    }
    return c;
  };
  let best: number[][] = [];
  let bestCost = Infinity;
  for (let t = 0; t < TRIES; t++) {
    const order = shuffled(Array.from({ length: n }, (_, i) => i), rand);
    let at = 0;
    const games = sizes.map((k) => order.slice(at, (at += k)));
    for (let pass = 0, better = true; better && pass < 50; pass++) {
      better = false;
      for (let x = 0; x < games.length; x++) {
        for (let y = x + 1; y < games.length; y++) {
          const X = games[x];
          const Y = games[y];
          for (let i = 0; i < X.length; i++) {
            for (let j = 0; j < Y.length; j++) {
              const a = X[i];
              const b = Y[j];
              let delta = 0;
              for (const c of X) if (c !== a) delta += MEET * (met[b][c] - met[a][c]);
              for (const c of Y) if (c !== b) delta += MEET * (met[a][c] - met[b][c]);
              if (X.length < big) delta += small[b] - small[a];
              if (Y.length < big) delta += small[a] - small[b];
              if (delta < 0) {
                X[i] = b;
                Y[j] = a;
                better = true;
              }
            }
          }
        }
      }
    }
    const c = cost(games);
    if (c < bestCost) {
      bestCost = c;
      best = games.map((g) => [...g]);
    }
  }
  return best;
}

/** the points table ('league'): one stage, one set of games a round; playoffs read its table */
function league(p: Plan, sides: string[], rand: Rand, search: boolean): void {
  const { s } = p;
  p.stages.push({ id: 'league', kind: 'league', name: 'Points table', cut: CUP_PLAYOFF_INFO[s.playoff]?.top ?? 0, done: false, byAverage: false });
  leagueDays(s, sides, rand, search).forEach((games, d) => {
    for (const g of games) add(p, 'league', d, `Round ${d + 1}`, 'league', g.map(sideSlot), 0, 1);
  });
}

/** after the league: final, ladder, semi-finals, IPL style or a final table, seeded from the table */
function playoffs(p: Plan): void {
  const { s } = p;
  if (s.playoff === 'none' || !CUP_PLAYOFF_INFO[s.playoff]) return;
  p.stages.push({ id: 'po', kind: 'playoff', name: 'Playoffs', cut: 0, done: false, byAverage: false });
  const L = (rank: number) => srcSlot({ stage: 'league', rank });
  const duel = (round: number, label: string, slots: CupSlot[]) => add(p, 'po', round, label, 'playoffs', slots, 1, s.bestOf);
  const final = (round: number, slots: CupSlot[]) => add(p, 'po', round, 'Final', 'final', slots, 1, slots.length === 2 ? s.finalBestOf : 1);
  const won = (m: CupMatchView) => srcSlot(placeOf(m, 1));
  const lost = (m: CupMatchView) => srcSlot(placeOf(m, 2));
  if (s.playoff === 'final') final(0, [L(1), L(2)]);
  else if (s.playoff === 'ladder3') {
    const semi = duel(0, 'Semi-final', [L(2), L(3)]);
    final(1, [L(1), won(semi)]);
  } else if (s.playoff === 'semis4') {
    const a = duel(0, 'Semi-final 1', [L(1), L(4)]);
    const b = duel(0, 'Semi-final 2', [L(2), L(3)]);
    if (s.thirdPlace) duel(1, 'Third place', [lost(a), lost(b)]);
    final(1, [won(a), won(b)]);
  } else if (s.playoff === 'ipl4') {
    const q1 = duel(0, 'Qualifier 1', [L(1), L(2)]);
    const el = duel(0, 'Eliminator', [L(3), L(4)]);
    const q2 = duel(1, 'Qualifier 2', [lost(q1), won(el)]);
    final(2, [won(q1), won(q2)]);
  } else final(0, Array.from({ length: s.playoff === 'table3' ? 3 : 4 }, (_, i) => L(i + 1)));
}

const LETTERS = 'ABCD';

/** groups dealt in draw order (A first), each a mini league; then a one-v-one knockout of the group toppers */
function groups(p: Plan, sides: string[], rand: Rand, search: boolean): void {
  const { s } = p;
  const count = s.groupCount;
  const members: string[][] = Array.from({ length: count }, () => []);
  sides.forEach((side, i) => members[i % count].push(side));
  members.forEach((_, i) => p.stages.push({ id: `g${LETTERS[i]}`, kind: 'group', name: `Group ${LETTERS[i]}`, cut: s.groupAdvance, done: false, byAverage: false }));
  const days = members.map((m) => leagueDays(s, m, rand, search));
  for (let d = 0; d < Math.max(...days.map((x) => x.length)); d++) {
    days.forEach((groupDays, i) => {
      for (const g of groupDays[d] ?? []) add(p, `g${LETTERS[i]}`, d, `Group ${LETTERS[i]} · Round ${d + 1}`, 'groups', g.map(sideSlot), 0, 1);
    });
  }
  p.stages.push({ id: 'ko', kind: 'knockout', name: 'Knockout', cut: 0, done: false, byAverage: false });
  const G = (letter: string, rank: number) => srcSlot({ stage: `g${letter}`, rank });
  const duel = (round: number, label: string, phase: string, slots: CupSlot[]) => add(p, 'ko', round, label, phase, slots, 1, s.bestOf);
  const won = (m: CupMatchView) => srcSlot(placeOf(m, 1));
  const lost = (m: CupMatchView) => srcSlot(placeOf(m, 2));
  let semis: CupMatchView[] = [];
  let round = 0;
  if (count === 4 && s.groupAdvance === 2) {
    const qf = [
      duel(0, 'Quarter-final 1', 'quarter', [G('A', 1), G('B', 2)]),
      duel(0, 'Quarter-final 2', 'quarter', [G('C', 1), G('D', 2)]),
      duel(0, 'Quarter-final 3', 'quarter', [G('B', 1), G('A', 2)]),
      duel(0, 'Quarter-final 4', 'quarter', [G('D', 1), G('C', 2)]),
    ];
    semis = [duel(1, 'Semi-final 1', 'semi', [won(qf[0]), won(qf[1])]), duel(1, 'Semi-final 2', 'semi', [won(qf[2]), won(qf[3])])];
    round = 2;
  } else if (count === 4) {
    semis = [duel(0, 'Semi-final 1', 'semi', [G('A', 1), G('B', 1)]), duel(0, 'Semi-final 2', 'semi', [G('C', 1), G('D', 1)])];
    round = 1;
  } else if (s.groupAdvance === 2) {
    semis = [duel(0, 'Semi-final 1', 'semi', [G('A', 1), G('B', 2)]), duel(0, 'Semi-final 2', 'semi', [G('B', 1), G('A', 2)])];
    round = 1;
  }
  if (!semis.length) {
    add(p, 'ko', 0, 'Final', 'final', [G('A', 1), G('B', 1)], 1, s.finalBestOf);
    return;
  }
  if (s.thirdPlace) duel(round, 'Third place', 'semi', semis.map(lost));
  add(p, 'ko', round, 'Final', 'final', semis.map(won), 1, s.finalBestOf);
}

const pickCopy = (g: CupGamePick): CupGamePick => (g.opts ? { game: g.game, opts: { ...g.opts } } : { game: g.game });

/** sets each match's game ahead (one, per phase, or taking turns by round); surprise games wait for ready time */
function assignGames(core: CupCore): void {
  const { games, teams } = core.settings;
  const list = games.list ?? [];
  if (!list.length || games.mode === 'surprise') return;
  const turns: string[] = [];
  for (const m of core.matches) {
    if (m.slots.length < 2) continue;
    let pick = list[0];
    if (games.mode === 'phase') pick = list[games.byPhase?.[m.phase] ?? 0] ?? list[0];
    else if (games.mode === 'rotate') {
      // the i-th round of the cup (all groups' same round together) plays list[i], or the next game that fits
      const key = `${m.stage.startsWith('g') ? 'groups' : m.stage}:${m.round}`;
      if (!turns.includes(key)) turns.push(key);
      const i = turns.indexOf(key);
      pick = list[i % list.length];
      for (let j = 0; j < list.length; j++) {
        const c = list[(i + j) % list.length];
        if (gameFits(c, m.slots.length, teams)) {
          pick = c;
          break;
        }
      }
    }
    m.game = pickCopy(pick);
  }
}
