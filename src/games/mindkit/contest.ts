import type { AnnounceKind } from '../../types.js';

// Lines the contest tables (Hadd, Barsaat, Mela Maidan) share.

/** "1 point", "12.5 points" */
export const points = (k: number, unit = 'point'): string => `${k} ${unit}${k === 1 ? '' : 's'}`;

/** "A", "A and B", "A, B and C" */
export const names = (xs: string[]): string => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** the end-of-game line the contest tables share (2v2: `teams` set, score() gives the team's score) */
export function contestOver(
  g: { aborted: boolean; closed: boolean; walkout: boolean; winners(): string[]; teams?: readonly (readonly string[])[] | null },
  score: (id: string) => number,
  n: (id: string | null) => string,
  unit = 'point',
  extra = '',
): [AnnounceKind, string] {
  if (g.aborted) return ['over', g.teams ? 'Game stopped, a team lost its players. No coins moved' : 'Game stopped, not enough players left. No coins moved'];
  const won = g.winners();
  if (g.closed || won.length === 0) return ['over', 'Game over. Only bots are left playing'];
  if (g.teams) {
    // both teams among the winners: a tie
    const tied = g.teams.every((t) => t.some((id) => won.includes(id)));
    if (tied) return ['over', `Game over. Both teams tie with ${points(score(won[0]), unit)} 🤝`];
    const w = names(won.map((id) => n(id)));
    const verb = won.length > 1 ? 'win' : 'wins';
    if (g.walkout) return ['over', `Game over. ${w} ${verb} 🎉`];
    return ['over', `Game over. ${w} ${verb} with ${points(score(won[0]), unit)}${extra} 🎉`];
  }
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  const k = points(score(won[0]), unit);
  if (won.length > 1) return ['over', `Game over. ${names(won.map((id) => n(id)))} share first with ${k} 🎉`];
  return ['over', `Game over. ${n(won[0])} wins with ${k}${extra} 🎉`];
}
