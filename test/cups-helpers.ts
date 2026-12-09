// Shared bits for the cups engine tests: seeded randomness, settings, and a stand-in server that plays a cup to the end through its tables.
import {
  defaultCupSettings,
  gameFits,
  liveSides,
  membersOf,
  nextSides,
  noShow,
  pickGame,
  planCup,
  readyMatches,
  refresh,
  replayMatch,
  replayTable,
  reportTable,
  sideLeft,
  stopTable,
  tableStarted,
  tablesFor,
  type CupEvent,
} from '../src/cups/engine/index.js';
import { mulberry32 } from '../src/rand.js';
import type { CupCore, CupMatchView, CupSettings, CupTable } from '../src/types.js';

/** a seeded rand(n): whole numbers in [0, n) */
export function seeded(seed: number): (n: number) => number {
  const next = mulberry32(seed);
  return (n: number) => Math.floor(next() * n);
}

/** cup settings: the defaults with these changes */
export const rules = (over: Partial<CupSettings> = {}): CupSettings => ({ ...defaultCupSettings('Ravi', 'bluff'), maxSides: 16, rounds: 3, ...over });

/** side ids p1..pn (or t1..tn for teams) */
export const ids = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

/** each team's players: t1 → [t1a (captain), t1b] */
export const teamMembers = (sides: string[]) => Object.fromEntries(sides.map((t) => [t, [`${t}a`, `${t}b`]]));

/** plans and refreshes a cup */
export function start(s: CupSettings, n: number, seed = 1): { cup: CupCore; rand: (n: number) => number; events: CupEvent[] } {
  const rand = seeded(seed);
  const sides = ids(n, s.teams ? 't' : 'p');
  const cup = planCup(s, sides, rand, s.teams ? teamMembers(sides) : undefined);
  const events = refresh(cup, rand);
  return { cup, rand, events };
}

const byId = (cup: CupCore, id: string) => cup.matches.find((m) => m.id === id)!;

/** a match by label (the first one) */
export const match = (cup: CupCore, label: string): CupMatchView => cup.matches.find((m) => m.label === label)!;

/** a match's table on a board */
export const table = (m: CupMatchView, board = 0): CupTable => m.tables.find((t) => t.board === board)!;

/** random places for these ids: shuffled, with ties now and then */
export function randomPlaces(ids: string[], rand: (n: number) => number, tieChance: number): string[][] {
  const order = [...ids];
  for (let i = order.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const out: string[][] = [];
  for (const s of order) {
    if (out.length && rand(1000) < tieChance * 1000) out[out.length - 1].push(s);
    else out.push([s]);
  }
  return out;
}

export interface SimOptions {
  /** chance a step makes a side leave the cup */
  leave: number;
  /** chance a ready match's join deadline finds some sides absent (a knockout never with everyone absent: the server leaves that to the host) */
  noShow: number;
  /** chance two neighbours tie in a game */
  tie: number;
  /** chance a live game ends early or aborts (half the time with players gone) */
  stop: number;
  /** chance a live table loses its room, or the host plays the match again */
  replay?: number;
  /** chance the match's game is switched off when a table is about to start */
  off?: number;
}

export interface SimResult {
  cup: CupCore;
  events: CupEvent[];
  steps: number;
  /** a table started with a game that didn't fit who was there (should never happen) */
  misfits: string[];
  /** broken rules seen on the way (should stay empty) */
  problems: string[];
}

/** a ready match's waiting tables seat who plays next, by the play mode; no table seats anyone out of the match */
function tablesOk(cup: CupCore, m: CupMatchView): string | null {
  const live = liveSides(cup, m);
  for (const t of m.tables) {
    if (t.status !== 'waiting') continue;
    for (const a of t.players) if (!live.some((s) => membersOf(cup, s).includes(a))) return `${m.id} board ${t.board} seats ${a}, who isn't in it`;
  }
  if (m.status !== 'ready' || m.tables.some((t) => t.status !== 'waiting')) return null;
  const want = tablesFor(cup, m, nextSides(cup, m));
  const got = m.tables.map((t) => `${t.board}:${t.players.join()}`).join(' ');
  const need = want.map((t) => `${t.board}:${t.players.join()}`).join(' ');
  return got === need ? null : `${m.id} tables ${got}, want ${need}`;
}

/** plays a cup the way the server would: tables start and finish (random places by account, ties), stop or abort (some players gone),
 *  lose their rooms, games get switched off; sides leave the cup or don't come */
export function simulate(s: CupSettings, n: number, seed: number, o: SimOptions): SimResult {
  const { cup, rand, events } = start(s, n, seed);
  const chance = (p = 0) => p > 0 && rand(10000) < p * 10000;
  const misfits: string[] = [];
  const problems: string[] = [];
  let steps = 0;
  let gameNo = 0;
  for (; steps < 20000; steps++) {
    const open = cup.matches.filter((m) => m.status === 'ready' || m.status === 'live');
    if (!open.length) break;
    const m = open[rand(open.length)];
    const bad = tablesOk(cup, m);
    if (bad) problems.push(bad);
    const left = cup.sides.filter((x) => !cup.gone.includes(x));
    if (left.length > 1 && chance(o.leave)) {
      events.push(...sideLeft(cup, left[rand(left.length)], rand));
      continue;
    }
    const live = liveSides(cup, m);
    if (m.status === 'ready' && chance(o.noShow)) {
      const absent = live.filter(() => rand(2) === 0);
      if (m.advance > 0 && absent.length >= live.length) absent.pop();
      if (absent.length) {
        events.push(...noShow(cup, m.id, absent, rand));
        continue;
      }
    }
    if (chance((o.replay ?? 0) / 4)) {
      events.push(...replayMatch(cup, m.id, 'host', rand));
      continue;
    }
    const tables = m.tables.filter((t) => t.status !== 'done');
    if (!tables.length) {
      problems.push(`${m.id} is ${m.status} with no table to play`);
      break;
    }
    const t = tables[rand(tables.length)];
    if (t.status === 'waiting') {
      const off = chance(o.off) ? m.game?.game : undefined;
      const pick = pickGame(cup, m.id, rand, off ? (k) => k !== off : undefined);
      if (!pick) {
        // paused until the game is switched back on; without a switch, nothing fitting is a bug (the coin should have settled it)
        if (!off) problems.push(`${m.id} has no game for ${nextSides(cup, m).length}`);
        continue;
      }
      const k = nextSides(cup, m).length;
      if (!gameFits(pick, k, cup.settings.teams)) misfits.push(`${m.id} ${pick.game} for ${k}`);
      // a new game may have changed the tables: start one that waits
      const waiting = m.tables.filter((x) => x.status === 'waiting');
      const go = waiting[rand(waiting.length)];
      if (!go || !tableStarted(cup, m.id, go.board, `g${++gameNo}`)) problems.push(`${m.id} board ${go?.board} didn't start`);
      continue;
    }
    if (chance(o.stop)) {
      const absent = rand(2) ? t.players.filter(() => rand(3) === 0) : [];
      events.push(...stopTable(cup, m.id, t.board, absent, rand));
      continue;
    }
    if (chance(o.replay)) {
      events.push(...replayTable(cup, m.id, t.board, 'stopped', rand));
      continue;
    }
    // a result from any other game than the table's never counts
    if (rand(40) === 0 && reportTable(cup, m.id, t.board, 'old', [t.players], rand).length) problems.push(`${m.id} counted an old game`);
    events.push(...reportTable(cup, m.id, t.board, t.gameId!, randomPlaces(t.players, rand, o.tie), rand));
  }
  if (steps >= 20000) problems.push('never finished');
  return { cup, events, steps, misfits, problems };
}

/** every match done, every stage done */
export const finished = (cup: CupCore) => cup.matches.every((m) => m.status === 'done') && cup.stages.every((st) => st.done);

/** sides that met in a round of a stage */
export function roundSides(cup: CupCore, stage: string, round: number): string[] {
  return cup.matches.filter((m) => m.stage === stage && m.round === round).flatMap((m) => m.slots.flatMap((x) => (x.side ? [x.side] : [])));
}

export { byId, readyMatches };
