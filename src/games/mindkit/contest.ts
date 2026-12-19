import type { AnnounceKind } from '../../types.js';

// Lines the contest tables (Hadd, Barsaat, Mela Maidan) share.

/** "1 point", "12.5 points" */
export const points = (k: number, unit = 'point'): string => `${k} ${unit}${k === 1 ? '' : 's'}`;

/** "A", "A and B", "A, B and C" */
export const names = (xs: string[]): string => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** the end-of-game line the contest tables share */
export function contestOver(
  g: { aborted: boolean; closed: boolean; walkout: boolean; winners(): string[] },
  score: (id: string) => number,
  n: (id: string | null) => string,
  unit = 'point',
  extra = '',
): [AnnounceKind, string] {
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  const won = g.winners();
  if (g.closed || won.length === 0) return ['over', 'Game over. Only bots are left playing'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  const k = points(score(won[0]), unit);
  if (won.length > 1) return ['over', `Game over. ${names(won.map((id) => n(id)))} share first with ${k} 🎉`];
  return ['over', `Game over. ${n(won[0])} wins with ${k}${extra} 🎉`];
}
