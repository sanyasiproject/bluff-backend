// Cup match rooms: their settings, the link they show, who is here, seats before a start, and a finished game's places by account.
import type { CupDoc } from '../db/documents.js';
import { chessOf } from '../games/chess/settle.js';
import type { GameRecord, Member } from '../models.js';
import type { Room } from '../rooms.js';
import type { Switches } from '../switches.js';
import { GAME_CATALOG, gameInfo, isPlugged, type CupGamePick, type CupMatchLink, type CupMatchView, type CupTable, type GameConfig } from '../types.js';
import { parseConfig } from '../validate.js';
import { cupKindOf, cupPairsOn, cupTeamPlay, matchSides, playsPairs } from './engine/index.js';
import type { CupApp } from './model.js';
import { decidedText, nameOf, playerName } from './view.js';

/** a seated player counts as here this long after their connection dropped (a locked phone) */
export const CUP_SEEN_MS = 60_000;

/** a pick's options as the game's catalog has them (the cup keeps them as text); one that costs coins is left out */
export function typedOpts(pick: CupGamePick): Record<string, string | number | boolean> {
  const specs = GAME_CATALOG.find((g) => g.kind === pick.game)?.options ?? [];
  const out: Record<string, string | number | boolean> = {};
  for (const [id, v] of Object.entries(pick.opts ?? {})) {
    const choice = specs.find((o) => o.id === id)?.choices.find((c) => String(c.value) === v);
    if (choice && !choice.extra) out[id] = choice.value;
  }
  return out;
}

/** a 2v2 table: one team game in one room (partners at seats 0 & 2) */
export const isDuo = (doc: CupDoc, m: CupMatchView, t: CupTable): boolean =>
  doc.settings.teams && t.board === 0 && t.players.length === 4 && !!m.game && cupTeamPlay(m.game, cupPairsOn(doc.settings)) === 'duo';

/** a Pair up table: one game for 2 in one room, team A sharing seat 0 and team B seat 1 (players A0, B0, A1, B1) */
export const isPairs = (doc: CupDoc, m: CupMatchView, t: CupTable): boolean => t.board === 0 && playsPairs(doc, m);

/** a match room's settings: free, unranked, turn timer on, the cup's options over the admin's defaults */
export function matchConfig(doc: CupDoc, m: CupMatchView, t: CupTable, switches: Switches): GameConfig {
  const pick = m.game!;
  const duo = isDuo(doc, m, t);
  const pairs = isPairs(doc, m, t);
  const opts = {
    ...switches.defaultsOf(pick.game),
    ...typedOpts(pick),
    ...(pick.game === 'chess' ? { rated: 'no' } : {}),
    ...(pick.game === 'carrom' && duo ? { mode: 'classic' } : {}),
  };
  // Classic carrom with 4 is always partners; a solo table of 4 needs 4 places, so it plays Points (freestyle); Pair up has 2 seats
  if (pick.game === 'carrom' && !duo && !pairs && t.players.length > 2 && opts.mode !== 'freestyle') opts.mode = 'freestyle';
  return parseConfig({ decks: 1, bluffRule: 'one', game: pick.game, stake: 0, ranked: false, teams: duo, pairs, turnTimer: true, opts });
}

/** board points so far in this round of a boards match (a win 1, a draw ½) */
function boardPoints(m: CupMatchView, side: string): number {
  let pts = 0;
  for (const x of m.tables) {
    const first = x.status === 'done' ? (x.places?.[0] ?? []) : [];
    if (first.includes(side)) pts += first.length > 1 ? 0.5 : 1;
  }
  return pts;
}

/** what a match room shows about its cup match */
export function linkFor(doc: CupDoc, m: CupMatchView, t: CupTable, nextGameAt: number | null): CupMatchLink {
  const sides = matchSides(m);
  return {
    cupId: doc._id,
    code: doc.code,
    name: doc.settings.name,
    trophy: doc.settings.trophy,
    kind: cupKindOf(doc.settings),
    matchId: m.id,
    label: m.label,
    board: t.board,
    bestOf: m.bestOf,
    score: sides.map((s) => ({ name: nameOf(doc, s), wins: t.board > 0 ? boardPoints(m, s) : (m.score[s] ?? 0) })),
    players: [...t.players],
    expected: t.players.map((id) => ({ id, name: playerName(doc, id), avatar: doc.entrants.find((e) => e.id === id)?.avatar ?? null, member: null, here: false })),
    deadline: m.status === 'done' ? null : m.deadline,
    decided: m.status === 'done' ? decidedText(doc, m) || null : null,
    nextGameAt,
  };
}

/** an account's member in a room */
export const memberOf = (room: Room, accountId: string): Member | undefined => room.members.find((x) => x.userId === accountId);

/** seated and connected right now (the auto start) */
export function connectedAt(room: Room, accountId: string): boolean {
  const m = memberOf(room, accountId);
  return !!m && !m.watching && m.socketId !== null;
}

/** seated, and connected or seen in the last minute (a turn-up check) */
export function presentAt(room: Room, accountId: string, now: number): boolean {
  const m = memberOf(room, accountId);
  return !!m && !m.watching && (m.socketId !== null || now - m.lastSeen <= CUP_SEEN_MS);
}

/** the names of seated players whose app doesn't have this game */
export function missingApp(room: Room, players: string[], game: GameConfig['game']): Member[] {
  return players.flatMap((id) => {
    const m = memberOf(room, id);
    if (!m) return [];
    const lacks = game === 'rang' ? !m.hasRang : isPlugged(game) ? !m.games.includes(game) : false;
    return lacks ? [m] : [];
  });
}

/** Pair up: the players whose app can't show a shared seat */
export const missingPairs = (room: Room, players: string[]): Member[] => players.flatMap((id) => memberOf(room, id) ?? []).filter((m) => !m.hasPairs);

/** an app that can play this game (cup:play) */
export const appHas = (app: CupApp, game: GameConfig['game']): boolean => (game === 'rang' ? app.hasRang : isPlugged(game) ? app.games.includes(game) : true);

/** before a start: the table's players sit in its seat order (2v2: partners at 0 & 2), everyone else watches */
export function arrangeSeats(room: Room, players: string[], duo: boolean): void {
  for (const m of room.members) {
    const seat = m.userId ? players.indexOf(m.userId) : -1;
    m.watching = seat < 0;
    m.watchByChoice = seat < 0;
    m.slot = duo && seat >= 0 ? seat : null;
    if (seat >= 0) m.ready = true;
  }
  const at = (m: Member) => (m.userId && players.includes(m.userId) ? players.indexOf(m.userId) : players.length);
  room.members.sort((a, b) => at(a) - at(b));
}

/** one player's line in a finished game */
interface SeatResult {
  account: string | null;
  won: boolean;
  place: number | null;
  /** left, forfeited or removed */
  out: boolean;
  /** when they walked out: 0 for the first to go */
  outAt: number;
}

/** each player's result, from the room's table while it still has this game, else from the saved record; a shared seat's people all get the seat's result */
function seatsOf(room: Room, record: GameRecord): { seats: SeatResult[]; teams: boolean } {
  const account = new Map(record.players.map((p) => [p.memberId, p.userId]));
  const g = room.table;
  if (g && room.gameId && room.gameId === record.gameId) {
    const winners = new Set(g.winners());
    const gone = [...g.kicked, ...g.forfeited];
    // g.order has only seat owners; a partner who left while the seat played on still counts with it
    const seats = g.order.flatMap((seat) =>
      room.seatMembers(seat).map((id) => ({ account: account.get(id) ?? null, won: winners.has(seat), place: g.placeOf(seat), out: gone.includes(seat), outAt: gone.indexOf(seat) })),
    );
    return { seats, teams: !!g.teams };
  }
  // the record has one player per person; a shared seat's line is the one of a person who stayed (side: the seat's index)
  const seatLine = new Map<number, GameRecord['players'][number]>();
  for (const p of record.players) if (p.side !== undefined && !p.kicked && (p.won || p.place !== null) && !seatLine.has(p.side)) seatLine.set(p.side, p);
  const lineOf = (p: GameRecord['players'][number]) => (p.side !== undefined ? (seatLine.get(p.side) ?? p) : p);
  return {
    seats: record.players.map((p) => ({ account: p.userId, won: lineOf(p).won, place: lineOf(p).place, out: lineOf(p).kicked, outAt: 0 })),
    teams: !!record.config.teams && gameInfo(record.config.game).teams,
  };
}

/** a finished game's places by account id, best first (ties grouped; 2v2: the winning pair first; walk-outs last, the first to go lowest) */
export function accountPlaces(room: Room, record: GameRecord): string[][] {
  const { seats, teams } = seatsOf(room, record);
  const people = seats.filter((s): s is SeatResult & { account: string } => !!s.account);
  if (teams) {
    const won = people.filter((s) => s.won && !s.out).map((s) => s.account);
    const rest = people.filter((s) => !won.includes(s.account)).map((s) => s.account);
    return won.length > 0 && rest.length > 0 ? [won, rest] : [people.map((s) => s.account)];
  }
  const key = (s: SeatResult) => (s.out ? 2e9 - s.outAt : s.won ? 0 : (s.place ?? 1e6));
  const sorted = [...people].sort((a, b) => key(a) - key(b));
  const out: string[][] = [];
  let last = NaN;
  for (const s of sorted) {
    if (key(s) !== last) out.push([]);
    out[out.length - 1].push(s.account);
    last = key(s);
  }
  return out;
}

/** a game that ended early or aborted: who didn't play it out (left, forfeited, removed; chess: the side that never made a first move) */
export function absentAccounts(room: Room, record: GameRecord): string[] {
  const { seats } = seatsOf(room, record);
  const out = seats.filter((s) => s.out && s.account).map((s) => s.account!);
  const chess = room.gameId === record.gameId ? chessOf(room) : null;
  if (out.length === 0 && chess?.aborted && chess.result?.reason === 'abort' && chess.uci.length < 2 && !chess.closed) {
    const id = chess.colors[chess.turn];
    const acct = record.players.find((p) => p.memberId === id)?.userId;
    if (acct) out.push(acct);
  }
  return out;
}

/** who walked out of a game before its end (left, or was removed); resigning at chess is a normal end */
export function walkedOut(room: Room, record: GameRecord): string[] {
  const resigned = room.cupResign && room.cupResign.gameId === record.gameId ? room.cupResign.userId : null;
  return seatsOf(room, record).seats.flatMap((s) => (s.out && s.account && s.account !== resigned ? [s.account] : []));
}

/** the game finished with a result (not stopped, abandoned or aborted) */
export function finishedGame(room: Room, record: GameRecord, abandoned: boolean): boolean {
  if (abandoned || record.status !== 'finished') return false;
  const g = room.gameId === record.gameId ? room.table : null;
  return !g?.aborted;
}
