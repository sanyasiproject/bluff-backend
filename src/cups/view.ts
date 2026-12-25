// What a cup looks like to apps: the full view (cup:update), its card in lists, and where an account stands in it.
import type { CupDoc } from '../db/documents.js';
import type { CupCard, CupCore, CupMatchView, CupTable, CupView } from '../types.js';
import { accountSide, allTables, cupKindOf, nextMatchOf, prizeSides, resultText, sideName, sideStatus } from './engine/index.js';

/** a cup's moving parts for the engine */
export const coreOf = (doc: CupDoc): CupCore => doc as unknown as CupCore;

/** the engine's view of names (entrants and teams) */
export function named(doc: CupDoc): CupCore & Pick<CupView, 'entrants' | 'teams'> {
  return { ...(doc as unknown as CupCore), entrants: doc.entrants.map((e) => ({ ...e, online: false })), teams: doc.teams };
}

/** a side's name: its team's, or the player's */
export const nameOf = (doc: CupDoc, side: string): string => sideName({ entrants: named(doc).entrants, teams: doc.teams }, side);

/** an account's display name in this cup */
export const playerName = (doc: CupDoc, accountId: string): string => doc.entrants.find((e) => e.id === accountId)?.name ?? 'Someone';

/** a decided match in one line ("Ravi beat Amit 2–1"); '' while it's on */
export const decidedText = (doc: CupDoc, m: CupMatchView): string => (m.status === 'done' ? resultText(named(doc), m) : '');

/** the side an account plays as (null: not in this cup or not placed yet) */
export function sideOf(doc: CupDoc, accountId: string): string | null {
  if (doc.status === 'lobby') return doc.settings.teams ? (doc.teams.find((t) => t.members.includes(accountId))?.id ?? null) : doc.entrants.some((e) => e.id === accountId) ? accountId : null;
  return accountSide(coreOf(doc), accountId);
}

/** entrants still in the cup */
export const activeEntrants = (doc: CupDoc) => doc.entrants.filter((e) => !e.left);

/** the entries paid in, all for the winners (0: a free cup, or they went back) */
export const potOf = (doc: Pick<CupDoc, 'paid'>): number => Object.values(doc.paid ?? {}).reduce((n, p) => n + p.coins, 0);

/** open cups: finished games sent to apps (an evening can have a hundred; the table has the points) */
const OPEN_GAMES_SENT = 12;

/** a match nobody can play or watch any more: its cup ended early */
const never = (m: CupMatchView): CupMatchView =>
  m.status === 'done' ? m : { ...m, status: 'waiting', tables: m.tables.map((t) => (t.status === 'done' ? t : { ...t, status: 'waiting' as const })) };

/** the matches apps get: all of them, or an open cup's games still on and its latest few */
function shownMatches(doc: CupDoc): CupMatchView[] {
  const ended = doc.status === 'ended';
  if (doc.settings.format !== 'open') return ended ? doc.matches.map(never) : doc.matches;
  const late = new Set(doc.matches.filter((m) => m.status === 'done').slice(-OPEN_GAMES_SENT));
  return doc.matches.filter((m) => (m.status === 'done' ? late.has(m) : !ended));
}

/** the full view every follower gets; here: who is seated and connected at a table's room */
export function viewOf(doc: CupDoc, online: (id: string) => boolean, here: (t: CupTable) => string[], now = Date.now()): CupView {
  const {
    _id,
    rev: _rev,
    applied: _applied,
    updatedAt: _u,
    purgeAt: _p,
    entrantIds: _e,
    nextAt: _n,
    crowned: _c,
    prizeDue: _d,
    lastGameAt: _l,
    voice: _v,
    reminded: _r,
    met: _m,
    closing: _cl,
    removed: _rm,
    paid,
    settle: _s,
    ...rest
  } = doc;
  const pot = potOf(doc);
  const matches = shownMatches(doc).map((m) => ({ ...m, tables: m.tables.map((t) => ({ ...t, here: t.room && t.status !== 'done' ? here(t) : [] })) }));
  return {
    ...rest,
    id: _id,
    matches,
    entrants: doc.entrants.map((e) => ({ ...e, online: online(e.id), ...(paid?.[e.id] ? { paid: true } : {}) })),
    tables: doc.stages.length > 0 ? allTables(coreOf(doc)) : {},
    ...(pot > 0 ? { pot } : {}),
    now,
  };
}

/** in the cup: its host, or an entrant who hasn't left (they alone see who is online) */
export const inCup = (c: { hostId: string; entrants: { id: string; left: boolean }[] }, accountId: string | null | undefined): boolean =>
  !!accountId && (c.hostId === accountId || c.entrants.some((e) => e.id === accountId && !e.left));

/** the view for a follower who isn't in the cup: nobody shown online or at a table */
export const outsideView = (v: CupView): CupView => ({
  ...v,
  entrants: v.entrants.map((e) => ({ ...e, online: false })),
  matches: v.matches.map((m) => ({ ...m, tables: m.tables.map((t) => ({ ...t, here: [] })) })),
});

/** the view as this account may see it */
export const viewFor = (v: CupView, accountId: string | null | undefined): CupView => (inCup(v, accountId) ? v : outsideView(v));

/** where an account stands: ready, playing, waiting, out, champion, lobby; null when not in it */
export function mineOf(doc: CupDoc, accountId: string): CupCard['mine'] {
  const me = doc.entrants.find((e) => e.id === accountId);
  if (!me) return null;
  if (doc.status === 'lobby') return 'lobby';
  const side = sideOf(doc, accountId);
  if (!side) return 'out';
  if (doc.championId === side) return 'champion';
  if (doc.status !== 'running' || me.left) return 'out';
  const st = sideStatus(coreOf(doc), side);
  if (st.state === 'ready') return readyMatchOf(doc, accountId) ? 'ready' : 'waiting';
  if (st.state === 'live') return readyMatchOf(doc, accountId) ? 'ready' : 'playing';
  if (st.state === 'waiting') return 'waiting';
  return st.state === 'champion' ? 'champion' : 'out';
}

/** a match of mine I can join now: ready (or live with my board waiting), not paused, with my table waiting */
export function readyMatchOf(doc: CupDoc, accountId: string): CupMatchView | null {
  if (doc.status !== 'running') return null;
  return (
    doc.matches.find(
      (m) => (m.status === 'ready' || m.status === 'live') && !m.hold && m.tables.some((t) => t.status === 'waiting' && t.players.includes(accountId)),
    ) ?? null
  );
}

/** how many of my matches are ready now, and whether this is a lobby I'm in (cup:mine counts) */
export function myCounts(doc: CupDoc, accountId: string): { ready: number; lobby: number } {
  const me = doc.entrants.find((e) => e.id === accountId && !e.left);
  if (!me) return { ready: 0, lobby: 0 };
  if (doc.status === 'lobby') return { ready: 0, lobby: 1 };
  const ready = doc.status === 'running' ? doc.matches.filter((m) => (m.status === 'ready' || m.status === 'live') && !m.hold && m.tables.some((t) => t.status === 'waiting' && t.players.includes(accountId))).length : 0;
  return { ready, lobby: 0 };
}

/** a card's prize: the sides it counts, and what I won (cups that ended without one: neither) */
function prizeOf(doc: CupDoc, accountId: string | null, sides: number): Pick<CupCard, 'prizeSides' | 'won'> {
  if (doc.status === 'lobby') return { prizeSides: sides };
  if (doc.status === 'running') return { prizeSides: prizeSides(coreOf(doc)) };
  if (!doc.prizes) return {};
  // over the day's limit only the prize itself isn't paid: a part of the entries always is
  const mine = doc.prizes.find((p) => p.id === accountId);
  const won = mine ? (mine.state === 'limit' ? 0 : mine.coins) + (mine.pot ?? 0) : 0;
  return { prizeSides: prizeSides(coreOf(doc)), ...(won ? { won } : {}) };
}

/** an open cup people can still come into */
export const openNow = (doc: CupDoc): boolean => doc.settings.format === 'open' && doc.status === 'running' && !doc.closing;

/** faces on a cup's card for people who aren't in it yet */
const CARD_PEOPLE = 8;

/** the first people in the cup by first name: all a link shows before someone logs in */
export const peopleOf = (doc: CupDoc): NonNullable<CupCard['people']> =>
  activeEntrants(doc)
    .slice(0, CARD_PEOPLE)
    .map((e) => ({ name: e.name.trim().split(/\s+/)[0] || 'Player', avatar: e.avatar }));

/** the cup in a list: my place in it (accountId null: the public card); friend: whose cup it is on my Home */
export function cardOf(doc: CupDoc, accountId: string | null, friend?: CupCard['friend']): CupCard {
  const active = activeEntrants(doc);
  const now = doc.status === 'lobby' || doc.settings.format === 'open';
  const sides = doc.settings.teams ? (now ? Math.floor(active.length / 2) : doc.sides.length) : now ? active.length : doc.sides.length;
  const side = accountId ? sideOf(doc, accountId) : null;
  const next = side && doc.status === 'running' ? nextMatchOf(coreOf(doc), side) : null;
  const ready = accountId ? readyMatchOf(doc, accountId) : null;
  const shown = ready ?? next;
  const pot = potOf(doc);
  return {
    id: doc._id,
    code: doc.code,
    name: doc.settings.name,
    trophy: doc.settings.trophy,
    kind: cupKindOf(doc.settings),
    format: doc.settings.format,
    teams: doc.settings.teams,
    status: doc.status,
    sides,
    maxSides: doc.settings.maxSides,
    games: [...new Set(doc.settings.games.list.map((p) => p.game))],
    hostName: playerName(doc, doc.hostId),
    championName: doc.championId ? nameOf(doc, doc.championId) : null,
    mine: accountId ? mineOf(doc, accountId) : null,
    next: shown ? { label: shown.label, deadline: shown.status === 'done' ? null : shown.deadline } : null,
    ...prizeOf(doc, accountId, sides),
    ...(doc.settings.entry ? { entry: doc.settings.entry } : {}),
    ...(pot > 0 ? { pot } : {}),
    startAt: doc.settings.startAt ?? null,
    closeAt: doc.settings.closeAt ?? null,
    ...(openNow(doc) ? { waiting: doc.waiting?.length ?? 0 } : {}),
    ...(friend ? { friend } : {}),
    updatedAt: doc.updatedAt.getTime(),
  };
}
