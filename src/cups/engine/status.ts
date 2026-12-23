// Where a side stands in a cup: its state, match and place; which side an account plays as; its next match.
import type { CupCore, CupMatchView, CupSrc, CupView } from '../../types.js';
import { cupOver, finalOf, fromSrc, placeOrder } from './flow.js';
import { liveSides, matchSides } from './match.js';
import { ordinal } from './labels.js';
import { stageMembers, tableOf } from './table.js';

export type CupSideState = 'ready' | 'live' | 'waiting' | 'out' | 'champion' | 'done';

/** the side an account plays as: its own id in solo cups (if it joined), its team's id in team cups */
export function sideOfAccount(cup: Pick<CupView, 'settings' | 'teams'> & Partial<Pick<CupView, 'entrants'>>, accountId: string): string | null {
  if (cup.settings.teams) return cup.teams.find((t) => t.members.includes(accountId))?.id ?? null;
  if (cup.entrants && !cup.entrants.some((e) => e.id === accountId)) return null;
  return accountId;
}

/** the side's current or next match (ready, live or still waiting for others), in play order */
export function nextMatchOf(cup: CupCore, side: string): CupMatchView | null {
  return cup.matches.find((m) => m.status !== 'done' && liveSides(cup, m).includes(side)) ?? null;
}

/** a spot that could still be filled by this side (it is still playing a match that feeds it, or a table it is in isn't done) */
function couldFill(cup: CupCore, src: CupSrc, side: string, depth = 0): boolean {
  if (depth > 20 || fromSrc(cup, src).done) return false;
  if ('stage' in src) return stageMembers(cup, src.stage).includes(side) && !cup.gone.includes(side);
  const m = cup.matches.find((x) => x.id === src.match);
  if (!m) return false;
  if (liveSides(cup, m).includes(side)) return true;
  return m.slots.some((s) => !s.side && !!s.src && couldFill(cup, s.src, side, depth + 1));
}

/** the side can still play: a match of its own is on, a spot ahead could be its, or its table isn't done */
function stillIn(cup: CupCore, side: string): boolean {
  if (cup.gone.includes(side)) return false;
  if (nextMatchOf(cup, side)) return true;
  for (const m of cup.matches) {
    if (m.status !== 'done' && m.slots.some((s) => !s.side && !!s.src && couldFill(cup, s.src, side))) return true;
  }
  return cup.stages.some((st) => !st.done && (st.kind === 'league' || st.kind === 'group') && stageMembers(cup, st.id).includes(side));
}

/** where the side finished (or was knocked out), once that's settled; null while it's still open */
export function cupPlaceOf(cup: CupCore, side: string): number | null {
  if (!cup.sides.includes(side)) return null;
  if (cup.championId === side) return 1;
  let before = 0;
  for (const g of cup.podium) {
    if (g.includes(side)) return before + 1;
    before += g.length;
  }
  const fin = finalOf(cup);
  for (let i = cup.matches.length - 1; i >= 0; i--) {
    const m = cup.matches[i];
    if (m.status !== 'done' || !m.result || !matchSides(m).includes(side)) continue;
    const st = cup.stages.find((x) => x.id === m.stage);
    if (!st || st.kind === 'league' || st.kind === 'group') break;
    const order = placeOrder(cup, m);
    const at = order.indexOf(side);
    if (m === fin || m.label === 'Third place') {
      let place = m === fin ? 1 : 3;
      for (const g of m.result.places) {
        if (g.includes(side)) return place;
        place += g.length;
      }
      return null;
    }
    const absent = m.absent ?? [];
    const going = order.filter((s) => !absent.includes(s)).slice(0, m.advance);
    if (going.includes(side)) return null;
    // a loser who plays on (third place, Qualifier 2) isn't placed yet
    if (cup.matches.some((x) => x.status !== 'done' && x.slots.some((s) => s.src && 'match' in s.src && s.src.match === m.id && s.src.place === at + 1))) return null;
    if (m.stage === 'po') return m.label === 'Eliminator' ? 4 : 3;
    // knocked out: behind everyone who went on from this round
    const ahead = cup.matches
      .filter((x) => x.stage === m.stage && x.round === m.round && x.label !== 'Third place')
      .reduce((n, x) => n + (x.slots.length < 2 ? 1 : x.advance), 0);
    return ahead + 1;
  }
  // out at the table: the league's rank, or behind every group's better places
  for (const st of cup.stages) {
    if ((st.kind !== 'league' && st.kind !== 'group') || !st.done) continue;
    const row = tableOf(cup, st.id).find((r) => r.side === side);
    if (!row || row.goesOn) continue;
    if (st.kind === 'league') return row.rank;
    const groups = cup.stages.filter((x) => x.kind === 'group');
    let place = 1 + groups.length * st.cut;
    for (let rank = st.cut + 1; rank < row.rank; rank++) place += groups.filter((g) => stageMembers(cup, g.id).length >= rank).length;
    return place;
  }
  return null;
}

/** a side's state for the cup page: ready / live / waiting / out / champion / done, with its match and a short line */
export function sideStatus(cup: CupCore, side: string): { state: CupSideState; match: CupMatchView | null; text: string; place: number | null } {
  if (!cup.sides.includes(side)) return { state: 'out', match: null, text: 'Not in this cup', place: null };
  const place = cupPlaceOf(cup, side);
  if (cup.championId === side) return { state: 'champion', match: null, text: 'Champion', place: 1 };
  if (cupOver(cup)) return { state: 'done', match: null, text: place ? `Finished ${ordinal(place)}` : 'Cup over', place };
  if (cup.gone.includes(side)) return { state: 'out', match: null, text: 'Left the cup', place };
  const next = nextMatchOf(cup, side);
  if (next?.status === 'live') return { state: 'live', match: next, text: `Playing ${next.label}`, place: null };
  if (next?.status === 'ready') return { state: 'ready', match: next, text: `${next.label} is ready`, place: null };
  if (next) return { state: 'waiting', match: next, text: `Next: ${next.label}`, place: null };
  if (stillIn(cup, side)) return { state: 'waiting', match: null, text: cup.settings.format === 'open' ? 'Free to play' : 'Waiting for other games', place: null };
  return { state: 'out', match: null, text: place ? `Out · ${ordinal(place)}` : 'Out', place };
}
