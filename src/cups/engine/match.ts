// A match's parts: its sides and their players, the game it plays, its tables (rooms), who is through in a game of 3 or more, and the coin.
import { MIN_REWARD_GAME_SEC, type CupCore, type CupGamePick, type CupGameResult, type CupHow, type CupMatchView, type CupTable, type GameKind } from '../../types.js';
import { cupPairsOn, cupTeamPlay, gameFits } from './settings.js';

/** what changed, for notes, alerts and pushes; 'ready' comes again before every further game of a match (series, replays, deciders, tiebreaks) */
export type CupEvent =
  | { kind: 'decided'; match: string; places: string[][]; how: CupHow }
  | { kind: 'ready'; match: string }
  | { kind: 'replay'; match: string; why: 'draw' | 'tie' | 'stopped' | 'host'; board?: number }
  | { kind: 'decider'; match: string }
  | { kind: 'toss'; match: string; side: string }
  | { kind: 'stageDone'; stage: string }
  | { kind: 'champion'; side: string };

export type Rand = (n: number) => number;

/** the sides placed in a match so far, in slot order */
export function matchSides(m: CupMatchView): string[] {
  return m.slots.flatMap((s) => (s.side ? [s.side] : []));
}

/** the sides still in a match: placed, still in the cup and not marked absent from it */
export function liveSides(cup: CupCore, m: CupMatchView): string[] {
  const absent = m.absent ?? [];
  return matchSides(m).filter((s) => !cup.gone.includes(s) && !absent.includes(s));
}

/** a side's players in seat order: solo [id], a team [captain, partner] */
export function membersOf(cup: CupCore, side: string): string[] {
  return cup.members?.[side] ?? (cup.settings.teams ? [] : [side]);
}

/** the side an account plays for (null: not in this cup) */
export function accountSide(cup: CupCore, accountId: string): string | null {
  return cup.sides.find((side) => membersOf(cup, side).includes(accountId)) ?? null;
}

/** a match's games this player really played to the end: they turned up, didn't walk out, and it was long enough (older games don't say, so they count) */
export function realGames(m: Pick<CupMatchView, 'games' | 'absent' | 'result'>, side: string, accountId = side): number {
  if (m.result?.how === 'void' || (m.absent ?? []).includes(side)) return 0;
  const real = (g: CupGameResult) => g.places.some((p) => p.includes(side)) && !(g.quit ?? []).includes(accountId) && (g.sec === undefined || g.sec >= MIN_REWARD_GAME_SEC);
  return m.games.filter(real).length;
}

/** a random order (Fisher-Yates with the caller's rand) */
export function shuffled<T>(xs: T[], rand: Rand): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** the sides the match's next game is for: the tied ones in a tiebreak, else everyone still in */
export function nextSides(cup: CupCore, m: CupMatchView): string[] {
  const live = liveSides(cup, m);
  return m.tiebreak ? m.tiebreak.tied.filter((s) => live.includes(s)) : live;
}

/** a one-against-one match: a series of games (best of 1, 3 or 5), draws played again */
export const isDuel = (cup: CupCore, m: CupMatchView): boolean => m.advance > 0 && m.slots.length === 2 && liveSides(cup, m).length === 2;

/** decides a match: the sides that didn't play it are marked absent, its open tables close */
export function decide(m: CupMatchView, places: string[][], how: CupHow, events: CupEvent[], dropped: string[] = []): true {
  if (dropped.length) m.absent = [...new Set([...(m.absent ?? []), ...dropped])];
  m.result = { places, how };
  m.status = 'done';
  m.deadline = null;
  m.tiebreak = null;
  m.hold = null;
  for (const t of m.tables) if (t.status !== 'done') t.status = 'done';
  events.push({ kind: 'decided', match: m.id, places, how });
  return true;
}

const pickCopy = (g: CupGamePick): CupGamePick => (g.opts ? { game: g.game, opts: { ...g.opts } } : { game: g.game });

/** the game for k sides: the match's own while it fits (and is allowed), else the first in the list that does (surprise: a random one); null: none */
export function choose(cup: CupCore, m: CupMatchView, k: number, rand: Rand, allowed?: (k: GameKind) => boolean): CupGamePick | null {
  const ok = (p: CupGamePick) => gameFits(p, k, cup.settings.teams) && (!allowed || allowed(p.game));
  if (m.game && ok(m.game)) return m.game;
  const fit = (cup.settings.games.list ?? []).filter(ok);
  if (!fit.length) return null;
  m.game = pickCopy(cup.settings.games.mode === 'surprise' ? fit[rand(fit.length)] : fit[0]);
  return m.game;
}

/** a team match of a 2-player game: two boards at once (then maybe the captains' decider) */
export const playsBoards = (cup: CupCore, m: CupMatchView): boolean => cup.settings.teams && !!m.game && cupTeamPlay(m.game, cupPairsOn(cup.settings)) === 'boards';

/** a team match played with Pair up: one game for 2 at one table, each team sharing a seat */
export const playsPairs = (cup: Pick<CupCore, 'settings'>, m: Pick<CupMatchView, 'game'>): boolean => !!m.game && cupTeamPlay(m.game, cupPairsOn(cup.settings)) === 'pairs';

const newTable = (board: number, players: string[]): CupTable => ({ board, players, room: null, status: 'waiting', places: null, gameId: null, here: [] });

/** the tables a game needs: one room (solo in slot order; teams seated A0, B0, A1, B1, so partners sit 0 & 2 and 1 & 3; Pair up the same, team A sharing seat 0 and B seat 1), two boards, or the decider (board 3) */
export function tablesFor(cup: CupCore, m: CupMatchView, sides: string[], decider = false): CupTable[] {
  if (!cup.settings.teams || sides.length !== 2) return [newTable(0, sides.flatMap((s) => membersOf(cup, s)))];
  const [a, b] = sides.map((s) => membersOf(cup, s));
  const seats = (...xs: (string | undefined)[]) => xs.filter((x): x is string => !!x);
  if (decider) return [newTable(3, seats(a[0], b[0]))];
  if (playsBoards(cup, m)) return [newTable(1, seats(a[0], b[0])), newTable(2, seats(a[1], b[1]))];
  return [newTable(0, seats(a[0], b[0], a[1], b[1]))];
}

/** puts these tables on the match; a new table on a board that had a room keeps it (and who is there) unless the game changed */
export function setTables(m: CupMatchView, tables: CupTable[], keepRooms: boolean): void {
  const old = m.tables;
  m.tables = tables.map((t) => {
    const was = keepRooms ? old.find((o) => o.board === t.board) : undefined;
    if (was && was !== t && was.room) {
      t.room = was.room;
      t.here = (was.here ?? []).filter((id) => t.players.includes(id));
    }
    return t;
  });
}

/** a ready match whose tables all still wait follows who plays next and its game: the tables are rebuilt when that changes */
export function syncTables(cup: CupCore, m: CupMatchView, gameChanged: boolean): void {
  if (m.tables.some((t) => t.status !== 'waiting')) return;
  const want = tablesFor(cup, m, nextSides(cup, m));
  const same = want.length === m.tables.length && want.every((t, i) => t.board === m.tables[i].board && t.players.join() === m.tables[i].players.join());
  if (!same || gameChanged) setTables(m, want, !gameChanged);
}

/** where a game of 3 or more stands: the live sides best first (ties grouped), and a tie across the cut (at -1: none) with the spots left for it */
export interface CupCut {
  places: string[][];
  /** sides of the match that aren't in it any more (left or absent): placed last */
  dropped: string[];
  at: number;
  through: string[];
  tied: string[];
  spots: number;
}

/** a game of 3 or more so far: the first game's places, each tiebreak game reordering the tied group it was played for */
function standingOf(m: CupMatchView): string[][] {
  let st = (m.games[0]?.places ?? []).map((g) => [...g]);
  for (const game of m.games.slice(1)) {
    const sides = game.places.flat();
    const at = st.findIndex((g) => g.includes(sides[0]));
    if (at < 0) continue;
    const group = st[at];
    const inner = game.places.map((g) => g.filter((s) => group.includes(s))).filter((g) => g.length);
    const rest = group.filter((s) => !sides.includes(s));
    st = [...st.slice(0, at), ...inner, ...(rest.length ? [rest] : []), ...st.slice(at + 1)];
  }
  return st;
}

/** who is through after the games so far, and the tie across the cut if there is one */
export function cutOf(cup: CupCore, m: CupMatchView): CupCut {
  const live = liveSides(cup, m);
  const places = standingOf(m)
    .map((g) => g.filter((s) => live.includes(s)))
    .filter((g) => g.length);
  const missing = live.filter((s) => !places.some((g) => g.includes(s)));
  if (missing.length) places.push(missing);
  const dropped = matchSides(m).filter((s) => !live.includes(s));
  let count = 0;
  for (let i = 0; i < places.length; i++) {
    if (count < m.advance && count + places[i].length > m.advance) {
      return { places, dropped, at: i, through: places.slice(0, i).flat(), tied: places[i], spots: m.advance - count };
    }
    count += places[i].length;
  }
  return { places, dropped, at: -1, through: [], tied: [], spots: 0 };
}

export const withDropped = (places: string[][], dropped: string[]): string[][] => (dropped.length ? [...places, dropped] : places);

/** the coin picks who takes the spots left at the cut; the match is decided */
export function coinCut(m: CupMatchView, cut: CupCut, rand: Rand, events: CupEvent[]): true {
  const order = shuffled(cut.tied, rand);
  const goOn = order.slice(0, cut.spots);
  for (const s of goOn) events.push({ kind: 'toss', match: m.id, side: s });
  const places = [...cut.places.slice(0, cut.at), goOn, order.slice(cut.spots), ...cut.places.slice(cut.at + 1)];
  return decide(m, withDropped(places, cut.dropped), 'toss', events, cut.dropped);
}

/** nothing can be played (no game fits who's left): the coin decides the match among the sides it's between */
export function coinDecide(cup: CupCore, m: CupMatchView, rand: Rand, events: CupEvent[]): true {
  if (m.games.length && m.advance > 0 && !isDuel(cup, m)) {
    const cut = cutOf(cup, m);
    if (cut.at >= 0) return coinCut(m, cut, rand, events);
  }
  const live = liveSides(cup, m);
  const dropped = matchSides(m).filter((s) => !live.includes(s));
  const order = shuffled(live, rand);
  for (const s of order.slice(0, Math.max(1, m.advance))) events.push({ kind: 'toss', match: m.id, side: s });
  return decide(m, withDropped(order.map((s) => [s]), dropped), 'toss', events, dropped);
}
