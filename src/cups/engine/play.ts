// Results at a match's tables (by account → by side for solo, 2v2, a game of 4, boards and the decider), series, tiebreaks, stops and the coin.
import { CUPS, type CupCore, type CupGameResult, type CupHow, type CupMatchView, type CupTable } from '../../types.js';
import { refresh } from './flow.js';
import { accountSide, choose, coinCut, coinDecide, cutOf, decide, isDuel, liveSides, matchSides, nextSides, playsBoards, setTables, shuffled, syncTables, tablesFor, withDropped, type CupEvent, type Rand } from './match.js';
import { cupPairsOn, cupTeamPlay } from './settings.js';

const isOpen = (m: CupMatchView | undefined): m is CupMatchView => !!m && (m.status === 'ready' || m.status === 'live');

/** what the server knows about a finished game besides its places: its length and the accounts that walked out */
export interface CupGamePlayed {
  sec?: number;
  quit?: string[];
}

/** a match and one of its tables, if both exist */
function find(cup: CupCore, matchId: string, board: number): { m: CupMatchView; t: CupTable } | null {
  const m = cup.matches.find((x) => x.id === matchId);
  const t = m?.tables.find((x) => x.board === board);
  return m && t ? { m, t } : null;
}

/** this game was counted already (a table's game, or a whole game made of boards) */
function seen(m: CupMatchView, gameId: string): boolean {
  return m.games.some((g) => g.gameId.split('+').includes(gameId)) || m.tables.some((t) => t.status === 'done' && t.gameId === gameId);
}

/** places kept to these ids: each once, the missing ones tied last */
function keepTo(places: string[][], ids: string[]): string[][] {
  const seenIds = new Set<string>();
  const out: string[][] = [];
  for (const g of Array.isArray(places) ? places : []) {
    const keep: string[] = [];
    for (const id of Array.isArray(g) ? g : []) {
      if (!ids.includes(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      keep.push(id);
    }
    if (keep.length) out.push(keep);
  }
  const missing = ids.filter((id) => !seenIds.has(id));
  if (missing.length) out.push(missing);
  return out;
}

/** the live sides at a table, in seat order */
function tableSides(cup: CupCore, m: CupMatchView, t: CupTable): string[] {
  const live = liveSides(cup, m);
  const out: string[] = [];
  for (const a of t.players) {
    const side = accountSide(cup, a);
    if (side && live.includes(side) && !out.includes(side)) out.push(side);
  }
  return out;
}

/** a table's places by account → by side: solo as they are; teams 2v2, Pair up and boards by who came first; a game of 4 by team points 4/3/2/1, then the better best place */
function bySide(cup: CupCore, m: CupMatchView, t: CupTable, places: string[][]): { places: string[][]; pts?: Record<string, number> } {
  const sides = tableSides(cup, m, t);
  const seats = keepTo(places, t.players).map((g) => g.map((a) => accountSide(cup, a)).filter((s): s is string => !!s && sides.includes(s)));
  if (!cup.settings.teams) return { places: keepTo(seats, sides) };
  const [a, b] = sides;
  if (!b) return { places: [sides] };
  if (t.board === 0 && m.game && cupTeamPlay(m.game, cupPairsOn(cup.settings)) === 'four') {
    const pts: Record<string, number> = { [a]: 0, [b]: 0 };
    const best: Record<string, number> = { [a]: Infinity, [b]: Infinity };
    let place = 1;
    for (const g of seats) {
      for (const s of g) {
        pts[s] += t.players.length + 1 - place;
        best[s] = Math.min(best[s], place);
      }
      place += g.length;
    }
    const diff = pts[a] - pts[b] || best[b] - best[a];
    return { places: diff > 0 ? [[a], [b]] : diff < 0 ? [[b], [a]] : [[a, b]], pts };
  }
  // 2v2 in one room, Pair up (both partners of a seat), a board or the decider: the side that came first wins; both there is a draw
  const top = new Set(seats.find((g) => g.length) ?? []);
  return { places: top.size === 1 ? [[...top], sides.filter((s) => !top.has(s))] : [[a, b]] };
}

/** draws in a row at the end of the match's games (a series plays a draw again up to CUPS.maxReplays times) */
function drawsInARow(m: CupMatchView): number {
  let n = 0;
  for (let i = m.games.length - 1; i >= 0 && (m.games[i].places[0]?.length ?? 0) > 1; i--) n++;
  return n;
}

/** the match plays another game (the series goes on, a replay, a tiebreak or the decider): fresh tables, ready again; no game fits: the coin */
function nextRound(cup: CupCore, m: CupMatchView, rand: Rand, events: CupEvent[]): void {
  const sides = nextSides(cup, m);
  const before = m.game;
  if (!choose(cup, m, sides.length, rand)) {
    coinDecide(cup, m, rand, events);
    return;
  }
  // a drawn decider: the captains play it again; the boards stay as they were
  const boards = m.tables.filter((t) => t.board === 1 || t.board === 2);
  const drawn = (m.games[m.games.length - 1]?.places[0]?.length ?? 0) > 1;
  const decider = playsBoards(cup, m) && drawn && boards.length === 2 && boards.every((t) => t.status === 'done');
  const fresh = tablesFor(cup, m, sides, decider);
  setTables(m, decider ? [...boards, ...fresh] : fresh, m.game === before);
  m.status = 'ready';
  events.push({ kind: 'ready', match: m.id });
}

/** one game of a match by side: a table game decides at once, a series counts wins and replays draws, a game of 3+ replays only the sides tied at the cut */
function applyGame(cup: CupCore, m: CupMatchView, places: string[][], game: { gameId: string; at: number; pts?: Record<string, number> } & CupGamePlayed, coin: boolean, rand: Rand, events: CupEvent[]): void {
  const live = liveSides(cup, m);
  const sides = nextSides(cup, m);
  if (!sides.length) return;
  const played = keepTo(places, sides);
  const dropped = (m.tiebreak ? m.tiebreak.tied : matchSides(m)).filter((s) => !live.includes(s));
  m.games = [
    ...m.games,
    { places: withDropped(played, dropped), at: game.at, gameId: game.gameId, ...(game.pts ? { pts: game.pts } : {}), ...(game.sec !== undefined ? { sec: game.sec } : {}), ...(game.quit?.length ? { quit: game.quit } : {}) },
  ];
  const how: CupHow = coin ? 'toss' : 'played';
  if (m.advance === 0) {
    if (live.length === 2 && played[0].length === 1) m.score[played[0][0]] = (m.score[played[0][0]] ?? 0) + 1;
    decide(m, withDropped(played, dropped), how, events, dropped);
    return;
  }
  if (isDuel(cup, m)) {
    for (const s of live) m.score[s] = m.score[s] ?? 0;
    let winner = played[0].length === 1 ? played[0][0] : null;
    let won: CupHow = how;
    if (!winner) {
      if (drawsInARow(m) <= CUPS.maxReplays) {
        m.replays++;
        events.push({ kind: 'replay', match: m.id, why: 'draw' });
        nextRound(cup, m, rand, events);
        return;
      }
      // drawn again and again: the coin, tossed now, wins this game (kept as its result, so draws count afresh)
      const lucky = played[0][rand(played[0].length)];
      winner = lucky;
      won = 'toss';
      m.games[m.games.length - 1] = { ...m.games[m.games.length - 1], places: [[lucky], live.filter((s) => s !== lucky)] };
      events.push({ kind: 'toss', match: m.id, side: lucky });
    }
    m.score[winner]++;
    if (m.score[winner] >= Math.ceil(m.bestOf / 2)) decide(m, [[winner], live.filter((s) => s !== winner)], won, events);
    else nextRound(cup, m, rand, events);
    return;
  }
  const cut = cutOf(cup, m);
  if (cut.at < 0) {
    decide(m, withDropped(cut.places, cut.dropped), how, events, cut.dropped);
    return;
  }
  if (m.games.length <= CUPS.maxReplays) {
    m.replays++;
    m.tiebreak = { through: cut.through, tied: cut.tied, spots: cut.spots };
    events.push({ kind: 'replay', match: m.id, why: 'tie' });
    nextRound(cup, m, rand, events);
    return;
  }
  coinCut(m, cut, rand, events);
}

/** counts a table's game; two boards wait for each other, then the totals decide (level: the captains' decider); the match moves on */
function countTable(cup: CupCore, m: CupMatchView, t: CupTable, gameId: string, side: { places: string[][]; pts?: Record<string, number> }, coin: boolean, rand: Rand, at: number, how: CupGamePlayed = {}): CupEvent[] {
  const events: CupEvent[] = [];
  t.status = 'done';
  t.places = side.places;
  t.gameId = gameId;
  if (how.sec !== undefined) t.sec = how.sec;
  if (how.quit?.length) t.quit = how.quit;
  if (t.board === 0) {
    applyGame(cup, m, side.places, { gameId, at, pts: side.pts, ...how }, coin, rand, events);
    return [...events, ...refresh(cup, rand)];
  }
  const boards = m.tables.filter((x) => x.board === 1 || x.board === 2);
  if (boards.some((x) => x.status !== 'done')) {
    m.status = m.tables.some((x) => x.status === 'live') ? 'live' : 'ready';
    return events;
  }
  // board points: a win 1, a draw ½ each (the decider counts the same)
  const sides = liveSides(cup, m);
  const pts: Record<string, number> = Object.fromEntries(sides.map((s) => [s, 0]));
  for (const x of m.tables) {
    const first = x.status === 'done' ? (x.places?.[0] ?? []) : [];
    for (const s of first) if (s in pts) pts[s] += first.length > 1 ? 0.5 : 1;
  }
  const done = m.tables.filter((x) => x.status === 'done' && x.gameId);
  const ids = done.map((x) => x.gameId).join('+');
  // the boards are one game: as long as its longest board, and everyone who walked out of one
  const secs = done.flatMap((x) => (x.sec === undefined ? [] : [x.sec]));
  const played: CupGamePlayed = { ...(secs.length ? { sec: Math.max(...secs) } : {}), quit: done.flatMap((x) => x.quit ?? []) };
  const [a, b] = sides;
  if (t.board === 3 || !b || pts[a] !== pts[b]) {
    const places = t.board === 3 || !b ? side.places : pts[a] > pts[b] ? [[a], [b]] : [[b], [a]];
    applyGame(cup, m, places, { gameId: ids, at, pts, ...played }, coin && t.board === 3, rand, events);
    return [...events, ...refresh(cup, rand)];
  }
  setTables(m, [...boards, ...tablesFor(cup, m, sides, true)], true);
  m.status = 'ready';
  events.push({ kind: 'decider', match: m.id }, { kind: 'ready', match: m.id });
  return events;
}

/** a table's game finished: places best first by account id (ties grouped); a game other than the one the table is on doesn't count */
export function reportTable(cup: CupCore, matchId: string, board: number, gameId: string, places: string[][], rand: (n: number) => number, at = 0, how: CupGamePlayed = {}): CupEvent[] {
  const got = find(cup, matchId, board);
  if (!got || !isOpen(got.m) || got.t.status === 'done' || (got.t.gameId && got.t.gameId !== gameId) || seen(got.m, gameId)) return [];
  const { m, t } = got;
  if (liveSides(cup, m).length < 2 || !tableSides(cup, m, t).length) return refresh(cup, rand);
  return countTable(cup, m, t, gameId, bySide(cup, m, t, places), false, rand, at, how);
}

/** one game of a match given by side, all tables at once (tests and tools; rooms report through reportTable) */
export function reportGame(cup: CupCore, matchId: string, game: CupGameResult, rand: (n: number) => number): CupEvent[] {
  const m = cup.matches.find((x) => x.id === matchId);
  if (!isOpen(m) || seen(m, game.gameId)) return [];
  if (liveSides(cup, m).length < 2) return refresh(cup, rand);
  const events: CupEvent[] = [];
  applyGame(cup, m, game.places, game, false, rand, events);
  return [...events, ...refresh(cup, rand)];
}

/** a table's game ended early or aborted: absent players' sides lose the match (no-show rules), else it's played again, and after CUPS.maxStops the coin settles it */
export function stopTable(cup: CupCore, matchId: string, board: number, absent: string[], rand: (n: number) => number, at = 0): CupEvent[] {
  const got = find(cup, matchId, board);
  if (!got || !isOpen(got.m) || got.t.status === 'done') return [];
  const { m, t } = got;
  const sides = tableSides(cup, m, t);
  if (liveSides(cup, m).length < 2 || !sides.length) return refresh(cup, rand);
  t.status = 'waiting';
  t.gameId = null;
  if (!m.tables.some((x) => x.status === 'live')) m.status = 'ready';
  const out = sides.filter((s) => absent.some((a) => t.players.includes(a) && accountSide(cup, a) === s));
  const lose = m.advance > 0 && out.length >= sides.length ? [] : out;
  const again: CupEvent[] = [{ kind: 'replay', match: m.id, why: 'stopped', board }];
  // a team match's board: a walk-out loses only that board, the other board plays on
  if (lose.length && t.board > 0 && lose.length < sides.length) {
    const stay = sides.filter((s) => !lose.includes(s));
    return countTable(cup, m, t, `left-${m.id}-${board}-${m.games.length}`, { places: [stay, lose] }, false, rand, at);
  }
  if (lose.length) {
    m.absent = [...(m.absent ?? []), ...lose];
    const after = refresh(cup, rand);
    return m.status === 'ready' ? [...again, { kind: 'ready', match: m.id }, ...after] : after;
  }
  if ((m.stops ?? 0) < CUPS.maxStops) {
    m.stops = (m.stops ?? 0) + 1;
    m.replays++;
    if (m.status === 'ready') again.push({ kind: 'ready', match: m.id });
    return [...again, ...refresh(cup, rand)];
  }
  // stopped too often: the coin, tossed now, settles this table's game among the sides there
  const order = shuffled(sides, rand);
  const lucky = order.slice(0, Math.max(1, m.tiebreak?.spots ?? m.advance));
  const tosses: CupEvent[] = lucky.map((side) => ({ kind: 'toss', match: m.id, side }));
  return [...tosses, ...countTable(cup, m, t, `toss-${m.id}-${board}-${m.games.length}`, { places: order.map((s) => [s]) }, true, rand, at)];
}

/** a live table goes back to waiting (room lost, or the host's replay) and its game won't count; with rand the cup is refreshed too */
export function replayTable(cup: CupCore, matchId: string, board: number, why: 'stopped' | 'host', rand?: (n: number) => number): CupEvent[] {
  const got = find(cup, matchId, board);
  if (!got || !isOpen(got.m) || got.t.status !== 'live') return [];
  const { m, t } = got;
  t.status = 'waiting';
  t.gameId = null;
  m.replays++;
  const events: CupEvent[] = [{ kind: 'replay', match: m.id, why, board }];
  if (!m.tables.some((x) => x.status === 'live')) {
    m.status = 'ready';
    events.push({ kind: 'ready', match: m.id });
  }
  return [...events, ...settled(cup, m, rand)];
}

/** after a table or match went back to waiting: refresh (with rand), else at least seat who plays now */
function settled(cup: CupCore, m: CupMatchView, rand?: (n: number) => number): CupEvent[] {
  if (rand) return refresh(cup, rand);
  if (m.status === 'ready') syncTables(cup, m, false);
  return [];
}

/** the host restarts the match's current game: fresh waiting tables (rooms kept), series wins kept; with rand the cup is refreshed too */
export function replayMatch(cup: CupCore, matchId: string, why: 'stopped' | 'host', rand?: (n: number) => number): CupEvent[] {
  const m = cup.matches.find((x) => x.id === matchId);
  if (!isOpen(m) || (m.status === 'ready' && m.tables.every((t) => t.status === 'waiting'))) return [];
  m.replays++;
  setTables(m, tablesFor(cup, m, nextSides(cup, m)), true);
  m.status = 'ready';
  return [{ kind: 'replay', match: m.id, why }, { kind: 'ready', match: m.id }, ...settled(cup, m, rand)];
}

/** the server started a game at a table: the table and its match are live, and only this game's result counts there (false: not open) */
export function tableStarted(cup: CupCore, matchId: string, board: number, gameId: string): boolean {
  const got = find(cup, matchId, board);
  if (!got || !isOpen(got.m) || got.t.status === 'done') return false;
  got.t.status = 'live';
  got.t.gameId = gameId;
  got.m.status = 'live';
  return true;
}
