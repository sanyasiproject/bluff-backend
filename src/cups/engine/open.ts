// Open cups: the table stays open until closing time, people join any time, and games are made from whoever is free.
import { CUPS, type CupCore, type CupGamePick, type CupRow, type CupView, type GameKind } from '../../types.js';
import { refresh } from './flow.js';
import { decide, matchSides, type CupEvent, type Rand } from './match.js';
import { newMatch, sideSlot } from './plan.js';
import { openSizes } from './settings.js';
import { tableOf } from './table.js';

/** someone who wants a game, and since when */
export interface OpenSeat {
  side: string;
  at: number;
}

/** one game to make: who plays it and which game */
export interface OpenGame {
  sides: string[];
  pick: CupGamePick;
}

/** an open cup's table: the server's when the view has it, else worked out here */
export const openRows = (cup: CupCore & Partial<Pick<CupView, 'tables'>>): CupRow[] => tableOf(cup, 'league');

/** sides in the running for the prizes: they played CUPS.openMin real games */
export const openReady = (cup: CupCore & Partial<Pick<CupView, 'tables'>>): string[] =>
  openRows(cup)
    .filter((r) => (r.real ?? 0) >= CUPS.openMin)
    .map((r) => r.side);

/** the games that counted, by side */
const gamesOf = (cup: CupCore, side: string) => cup.matches.filter((m) => m.status === 'done' && m.result?.how !== 'void' && matchSides(m).includes(side));

/** these people, longest waiting first: the first one, then whoever has met those picked the fewest times */
function pickSides(cup: CupCore, free: readonly OpenSeat[], size: number): string[] {
  const met = (a: string, b: string) => gamesOf(cup, a).filter((m) => matchSides(m).includes(b)).length;
  const picked = [free[0].side];
  while (picked.length < size) {
    const rest = free.map((f) => f.side).filter((s) => !picked.includes(s));
    const cost = (s: string) => picked.reduce((n, p) => n + met(p, s), 0);
    picked.push(rest.reduce((best, s) => (cost(s) < cost(best) ? s : best)));
  }
  return picked;
}

const lastOf = <T>(list: readonly T[]): T | undefined => list[list.length - 1];

/** both played their last game against each other */
function justMet(cup: CupCore, [a, b]: string[]): boolean {
  const last = lastOf(gamesOf(cup, a));
  return !!last && last === lastOf(gamesOf(cup, b));
}

/** how openTables looks at the line of people waiting */
export interface OpenLine {
  now: number;
  /** the longest anyone waits (ms) for a table to fill up, or for someone new to play */
  patience: number;
  /** nobody else is around to fill a table, so it goes with those here */
  alone?: boolean;
  allowed?: (k: GameKind) => boolean;
}

/**
 * the games to make now from the people waiting, in the list's order: full tables at once, a smaller one (or a rematch while others
 * are playing) once the longest wait reaches patience; again: when the people left over get theirs (null: not enough of them)
 */
export function openTables(cup: CupCore, waiting: readonly OpenSeat[], rand: Rand, { now, patience, alone, allowed }: OpenLine): { games: OpenGame[]; again: number | null } {
  const { mode, list } = cup.settings.games;
  const sizes = (p: CupGamePick) => openSizes(cup.settings, p);
  const picks = (mode === 'one' ? list.slice(0, 1) : list).filter((p) => (!allowed || allowed(p.game)) && sizes(p).length > 0);
  let free = [...waiting].sort((a, b) => a.at - b.at);
  const games: OpenGame[] = [];
  const playing = cup.matches.some((m) => m.status !== 'done');
  while (picks.length > 0 && free.length >= 2) {
    // one game, or the list from its next turn on (surprise: from a random place)
    const from = mode === 'surprise' ? rand(picks.length) : (cup.matches.length + games.length) % picks.length;
    const turn = [...picks.slice(from), ...picks.slice(0, from)];
    const waited = now - free[0].at >= patience;
    const fit = (p: CupGamePick) => lastOf(sizes(p).filter((k) => k <= free.length)) ?? 0;
    const pick = turn.find((p) => fit(p) > 0);
    if (!pick || (fit(pick) < lastOf(sizes(pick))! && !waited && !alone)) break;
    const sides = pickSides(cup, free, fit(pick));
    // the same two again can wait a little for someone new
    if (!waited && sides.length === 2 && (playing || games.length > 0) && justMet(cup, sides)) break;
    games.push({ sides, pick });
    free = free.filter((f) => !sides.includes(f.side));
  }
  const least = Math.min(...picks.map((p) => sizes(p)[0]));
  return { games, again: free.length >= least ? free[0].at + patience : null };
}

/** makes these games: each a match of its own, ready at once */
export function addGames(cup: CupCore, games: readonly OpenGame[], rand: Rand): CupEvent[] {
  for (const g of games) {
    const n = cup.matches.length + 1;
    const m = newMatch(`m${n}`, 'league', n - 1, `Game ${n}`, 'league', g.sides.map(sideSlot), 0, 1);
    m.no = n;
    m.game = g.pick.opts ? { game: g.pick.game, opts: { ...g.pick.opts } } : { game: g.pick.game };
    cup.matches.push(m);
  }
  return refresh(cup, rand);
}

/** drops a game that can't count (away: who didn't come; none: it was over at once): no points, and its players are free again */
export function dropGame(cup: CupCore, matchId: string, away: string[], rand: Rand): CupEvent[] {
  const m = cup.matches.find((x) => x.id === matchId);
  if (!m || m.status === 'done') return [];
  const events: CupEvent[] = [];
  decide(m, [], 'void', events, away);
  return [...events, ...refresh(cup, rand)];
}

/** someone joins while the cup is on, or comes back (their points are kept) */
export function joinOpen(cup: CupCore, side: string, rand: Rand): void {
  cup.gone = cup.gone.filter((s) => s !== side);
  if (cup.sides.includes(side)) return;
  cup.sides.push(side);
  cup.tossOrder.splice(rand(cup.tossOrder.length + 1), 0, side);
  cup.members = { ...cup.members, [side]: [side] };
}

/** closing time with no game on: the table is final and its top wins */
export function closeOpen(cup: CupCore, rand: Rand): CupEvent[] {
  cup.closed = true;
  return refresh(cup, rand);
}
