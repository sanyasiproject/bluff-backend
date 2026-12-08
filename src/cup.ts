// Knockout cup: entrants split into games of up to `size` players, each game's winner goes on, until one is left
import type { CupState } from './models.js';
import { cupFeeds, cupShape, type CupGroupView, type CupHow, type GameKind } from './types.js';

/** a new cup; order: round 1 seats as the host placed them, or null to draw names at random */
export function newCup(game: GameKind, entrants: { id: string; name: string }[], size: number, order: string[] | null, rand: (n: number) => number): CupState {
  const ids = order ? [...order] : entrants.map((e) => e.id);
  if (!order) {
    for (let i = ids.length - 1; i > 0; i--) {
      const j = rand(i + 1);
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
  }
  const shape = cupShape(ids.length, size);
  let k = 0;
  const rounds: CupGroupView[][] = shape.map((sizes, r) => sizes.map((n) => ({ ids: Array.from({ length: n }, () => (r === 0 ? ids[k++] : null)), winner: null, how: null })));
  const cup: CupState = { game, size, picked: !!order, names: Object.fromEntries(entrants.map((e) => [e.id, e.name])), rounds, current: null, championId: null, gone: [] };
  settle(cup);
  return cup;
}

/** the game to play now, or null */
export function currentGroup(cup: CupState): CupGroupView | null {
  return cup.current ? cup.rounds[cup.current.round][cup.current.group] : null;
}

/** who sits in a game: its players who haven't left */
export function playersOf(cup: CupState, g: CupGroupView): string[] {
  return g.ids.filter((id): id is string => id !== null && !cup.gone.includes(id));
}

/** the current game was won; returns the others who played it */
export function recordWin(cup: CupState, winnerId: string): string[] {
  const g = currentGroup(cup);
  if (!g || !playersOf(cup, g).includes(winnerId)) throw new Error('Not in the current game');
  const others = playersOf(cup, g).filter((id) => id !== winnerId);
  decide(g, winnerId, 'played');
  settle(cup);
  return others;
}

/** someone left the room: they lose every game still ahead of them */
export function markGone(cup: CupState, id: string): void {
  if (!(id in cup.names) || cup.gone.includes(id)) return;
  cup.gone.push(id);
  settle(cup);
}

/** still in the cup: an entrant who hasn't lost or left */
export function stillIn(cup: CupState, id: string): boolean {
  if (!(id in cup.names) || cup.gone.includes(id)) return false;
  return !cup.rounds.some((r) => r.some((g) => g.winner !== null && g.ids.includes(id) && g.winner !== id));
}

function decide(g: CupGroupView, winner: string, how: CupHow): void {
  g.winner = winner;
  g.how = how;
}

/** fills free passes, walkovers and next round seats until a game needs playing; picks the current game */
function settle(cup: CupState): void {
  let moved = true;
  while (moved) {
    moved = false;
    cup.rounds.forEach((round, r) => {
      const to = cupFeeds(cup.rounds, r);
      round.forEach((g, i) => {
        if (g.winner === null && g.ids.every((id) => id !== null)) {
          const here = playersOf(cup, g);
          if (g.ids.length === 1) {
            decide(g, g.ids[0]!, 'bye');
            moved = true;
          } else if (here.length <= 1) {
            // everyone else left; if all left, the first goes on and loses the next game the same way
            decide(g, here[0] ?? g.ids[0]!, 'walkover');
            moved = true;
          }
        }
        const seat = to[i];
        if (g.winner && seat) {
          const next = cup.rounds[r + 1][seat[0]];
          if (next.ids[seat[1]] !== g.winner) {
            next.ids[seat[1]] = g.winner;
            moved = true;
          }
        }
      });
    });
  }
  const final = cup.rounds[cup.rounds.length - 1][0];
  cup.championId = final.winner;
  cup.current = null;
  if (final.winner) return;
  for (let r = 0; r < cup.rounds.length && !cup.current; r++) {
    const i = cup.rounds[r].findIndex((g) => g.winner === null && g.ids.every((id) => id !== null));
    if (i >= 0) cup.current = { round: r, group: i };
  }
}
