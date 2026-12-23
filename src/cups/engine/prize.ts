// Cup prizes: free entry, or one the host asks (its coins come on top, see potByPlace); new coins to the top three and a small one to everyone else who played to the end. The top amounts come from how many people play; every extra player adds more than the last.
import { CUP_FINISH_PRIZE, CUP_PRIZE_FIRST, CUP_PRIZE_MIN, type CupCore, type CupPrize } from '../../types.js';
import { liveSides, realGames } from './match.js';
import { openReady } from './open.js';
import { sideStatus } from './status.js';
import { cupPlayers } from './trophy.js';

/** 2nd and 3rd as a share of 1st, rounded to this many coins */
const SECOND = 0.5;
const THIRD = 0.25;
const ROUND = 500;
const share = (first: number, part: number): number => Math.round((first * part) / ROUND) * ROUND;

/** what each place wins with this many sides: [1st, 2nd, 3rd], 3rd only with 3 or more sides; [] below the smallest cup. A team shares its prize */
export function cupPrizes(sides: number, teams: boolean): number[] {
  const people = cupPlayers(sides, teams);
  if (people < CUP_PRIZE_MIN || sides < 2) return [];
  const first = CUP_PRIZE_FIRST[Math.min(people, CUP_PRIZE_MIN + CUP_PRIZE_FIRST.length - 1) - CUP_PRIZE_MIN];
  const all = [first, share(first, SECOND), share(first, THIRD)];
  return all.slice(0, Math.min(3, sides));
}

/** the side finished at least one game of this cup */
export const sidePlayed = (cup: Pick<CupCore, 'matches'>, side: string): boolean => cup.matches.some((m) => m.games.some((g) => g.places.some((p) => p.includes(side))));

/** sides the prize counts: those that finished a game, or still can (a side that never turns up stops counting once it's out); an open cup counts players with CUPS.openMin real games */
export function prizeSides(cup: CupCore): number {
  if (cup.settings.format === 'open') return openReady(cup).length;
  return cup.sides.filter((s) => {
    if (sidePlayed(cup, s)) return true;
    if (cup.matches.some((m) => m.status !== 'done' && liveSides(cup, m).includes(s))) return true;
    const st = sideStatus(cup, s).state;
    return st === 'ready' || st === 'live' || st === 'waiting';
  }).length;
}

/** a finished cup's prizes by account: ties split the places they fill, teams split between partners; only people who stayed and whose side played (the others take no share) */
export function cupWinners(cup: CupCore, left: readonly string[] = []): Pick<CupPrize, 'id' | 'place' | 'coins'>[] {
  const prizes = cupPrizes(prizeSides(cup), cup.settings.teams);
  const out: Pick<CupPrize, 'id' | 'place' | 'coins'>[] = [];
  const peopleOf = (side: string) => cup.members?.[side] ?? [side];
  let at = 0;
  for (const group of cup.podium) {
    const able = group.filter((side) => sidePlayed(cup, side) && peopleOf(side).some((id) => !left.includes(id)));
    const pot = prizes.slice(at, at + able.length).reduce((a, b) => a + b, 0);
    for (const side of able) {
      const people = peopleOf(side);
      const coins = Math.floor(Math.floor(pot / able.length) / people.length);
      if (coins <= 0) continue;
      for (const id of people) if (!left.includes(id)) out.push({ id, place: at + 1, coins });
    }
    at += group.length;
  }
  return out;
}

/** 1st, 2nd and 3rd place's parts of the entries */
const POT_PARTS = [4, 2, 1];
/** the entries go to as many places as the cup has prizes; a cup too small for prizes gives them all to 1st */
const potParts = (sides: number, teams: boolean): number[] => POT_PARTS.slice(0, Math.max(1, cupPrizes(sides, teams).length));
const total = (list: number[]): number => list.reduce((a, b) => a + b, 0);

/** what each place gets from the entries with this many sides, 1st first (what rounding leaves goes to 1st) */
export function potByPlace(pot: number, sides: number, teams: boolean): number[] {
  if (pot <= 0) return [];
  const parts = potParts(sides, teams);
  const out = parts.map((p) => Math.floor((pot * p) / total(parts)));
  out[0] += pot - total(out);
  return out;
}

/** a finished cup's entries by account: the whole pot over the podium, among people who stayed and whose side played; ties share the parts of the places they fill, a team's part goes to its partners still in. [] when nobody can take it (then every entry goes back) */
export function potWinners(cup: CupCore, left: readonly string[], pot: number): Pick<CupPrize, 'id' | 'place' | 'coins'>[] {
  if (pot <= 0) return [];
  const parts = potParts(prizeSides(cup), cup.settings.teams);
  const stayed = (side: string) => (cup.members?.[side] ?? [side]).filter((id) => !left.includes(id));
  const takers: { id: string; place: number; part: number }[] = [];
  let at = 0;
  for (const group of cup.podium) {
    const able = group.filter((side) => sidePlayed(cup, side) && stayed(side).length > 0);
    const part = total(parts.slice(at, at + able.length)) / Math.max(1, able.length);
    if (part > 0) for (const side of able) for (const id of stayed(side)) takers.push({ id, place: at + 1, part: part / stayed(side).length });
    at += group.length;
  }
  if (takers.length === 0) return [];
  const all = total(takers.map((t) => t.part));
  const out = takers.map((t) => ({ id: t.id, place: t.place, coins: Math.floor((pot * t.part) / all) }));
  // what rounding leaves goes to the first of them, so the winners get exactly what was paid in
  out[0].coins += pot - total(out.map((w) => w.coins));
  return out.filter((w) => w.coins > 0);
}

/** this person played their cup to the end: an open cup asks for CUPS.openMin real games, the others that they turned up every time and walked out of nothing */
export function playedToEnd(cup: CupCore, side: string, id: string = side): boolean {
  if (cup.settings.format === 'open') return openReady(cup).includes(side);
  return cup.matches.some((m) => realGames(m, side, id) > 0) && !cup.matches.some((m) => (m.absent ?? []).includes(side) || m.games.some((g) => (g.quit ?? []).includes(id)));
}

/** the finish prize: everyone without a top prize who stayed and played to the end, in cups that give prizes */
export function cupFinishers(cup: CupCore, left: readonly string[] = []): Pick<CupPrize, 'id' | 'place' | 'coins'>[] {
  if (cupPrizes(prizeSides(cup), cup.settings.teams).length === 0) return [];
  const paid = new Set([...left, ...cupWinners(cup, left).map((w) => w.id)]);
  return cup.sides.flatMap((side) => (cup.members?.[side] ?? [side]).filter((id) => !paid.has(id) && playedToEnd(cup, side, id)).map((id) => ({ id, place: 0, coins: CUP_FINISH_PRIZE })));
}
