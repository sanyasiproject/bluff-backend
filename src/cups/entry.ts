// A cup's entries inside its document: what coming in costs, the ones that go back, and the winners' parts. The coins move later, one guarded write per entry (CupStore.settleEntry).
import type { CupDoc } from '../db/documents.js';
import type { CupEntryEvent, CupPrize } from '../types.js';
import { potWinners, sidePlayed } from './engine/index.js';
import { coreOf, potOf } from './view.js';

/** what coming in costs this account now; 0: a free cup, or their entry is still in (back into an open cup) */
export const entryDue = (d: CupDoc, userId: string): number => (d.paid?.[userId] ? 0 : (d.settings.entry ?? 0));

/** the entries a cup knows, by id: still in, or on their way out */
export const entryIds = (d: Pick<CupDoc, 'paid' | 'settle'>): string[] => [...Object.values(d.paid ?? {}).map((p) => p.id), ...(d.settle ?? []).map((s) => s.entry)];

/** this account's entry leaves the pot and goes back to them in full */
export function entryBack(d: CupDoc, userId: string, back: CupEntryEvent['why']): void {
  if (!d.paid?.[userId]) return;
  const { [userId]: mine, ...rest } = d.paid;
  if (Object.keys(rest).length > 0) d.paid = rest;
  else delete d.paid;
  d.settle = [...(d.settle ?? []), { user: userId, entry: mine.id, coins: mine.coins, back }];
}

/** the cup is over without a winner: every entry goes back, also of those who left */
export function allBack(d: CupDoc): void {
  for (const id of Object.keys(d.paid ?? {})) entryBack(d, id, 'ended');
}

/** open cups: they finished a game that counted, or were in one that really started (walking out decides it with no result) */
export const playedOpen = (d: CupDoc, userId: string): boolean =>
  sidePlayed(coreOf(d), userId) || d.matches.some((m) => m.result?.how !== 'void' && m.tables.some((t) => !!t.gameId && t.players.includes(userId)));

/** open cups at closing time: whoever never played gets their entry back; busy: in a game right now, looked at again once it is over */
export function unplayedBack(d: CupDoc, busy: ReadonlySet<string> = new Set()): void {
  for (const id of Object.keys(d.paid ?? {})) if (!busy.has(id) && !playedOpen(d, id)) entryBack(d, id, 'unplayed');
}

/** the cup has its winners: every entry is on its way out, theirs with their part of the pot, which also shows on their prize; nobody can take it: all of them go back */
export function sharePot(d: CupDoc): void {
  const paid = d.paid;
  if (!paid) return;
  // a part is paid through the winner's own entry, so it takes one that is still in
  const out = d.entrants.filter((e) => e.left || !paid[e.id]).map((e) => e.id);
  const parts = new Map(potWinners(coreOf(d), out, potOf(d)).map((w) => [w.id, w]));
  if (parts.size === 0) return allBack(d);
  d.settle = [...(d.settle ?? []), ...Object.entries(paid).map(([user, p]) => ({ user, entry: p.id, coins: parts.get(user)?.coins ?? 0 }))];
  const prizes = (d.prizes ?? []).map((p): CupPrize => (parts.has(p.id) ? { ...p, pot: parts.get(p.id)!.coins } : p));
  const only = [...parts.values()].filter((w) => !prizes.some((p) => p.id === w.id));
  d.prizes = [...prizes, ...only.map((w): CupPrize => ({ id: w.id, place: w.place, coins: 0, state: 'due', pot: w.coins }))];
}
