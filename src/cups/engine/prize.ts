// Cup prizes: free entry, new coins to the top three and a small one to everyone else who played to the end. The top amounts come from how many people play; every extra player adds more than the last.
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
