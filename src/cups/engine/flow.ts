// Moves a cup along: fills spots, decides free passes and walkovers, readies matches (their game and tables), leaving and no-shows, stages, the champion.
import { CUPS, type CupCore, type CupGamePick, type CupMatchView, type CupRow, type CupSrc, type GameKind } from '../../types.js';
import { choose, coinDecide, cutOf, decide, isDuel, liveSides, matchSides, nextSides, syncTables, withDropped, type CupEvent } from './match.js';
import { averaged, standings } from './table.js';

/** ranks sides by the cup's coin for ties nothing else settles (earlier in tossOrder first) */
const byCoin = (cup: CupCore) => {
  const at = (s: string) => {
    const i = cup.tossOrder.indexOf(s);
    return i < 0 ? cup.tossOrder.length : i;
  };
  return (a: string, b: string) => at(a) - at(b);
};

/** a decided match's sides best first, ties in the coin's order */
export function placeOrder(cup: CupCore, m: CupMatchView): string[] {
  return (m.result?.places ?? []).flatMap((g) => [...g].sort(byCoin(cup)));
}

/** the side a spot's source gives once it is known (done false while that match or table is still on) */
export function fromSrc(cup: CupCore, src: CupSrc, tables?: Map<string, CupRow[]>): { done: boolean; side: string | null } {
  if ('stage' in src) {
    const st = cup.stages.find((x) => x.id === src.stage);
    if (!st?.done) return { done: false, side: null };
    let rows = tables?.get(st.id);
    if (!rows) {
      rows = standings(cup, st.id);
      tables?.set(st.id, rows);
    }
    const row = rows.find((r) => r.rank === src.rank);
    return { done: true, side: row && !cup.gone.includes(row.side) ? row.side : null };
  }
  const m = cup.matches.find((x) => x.id === src.match);
  if (!m || m.status !== 'done') return { done: !m, side: null };
  const order = placeOrder(cup, m);
  // going-on places skip sides that didn't play it; losing places (third place, Qualifier 2) don't
  const absent = m.absent ?? [];
  const pool = src.place <= m.advance ? order.filter((s) => !absent.includes(s)) : order;
  return { done: true, side: pool[src.place - 1] ?? null };
}

/** decides a match nobody needs to play on: a free pass, nobody left (void), one side left, no more left than go on, or a game of 3+ settled by who's left */
function settle(cup: CupCore, m: CupMatchView, events: CupEvent[]): boolean {
  const live = liveSides(cup, m);
  const out = matchSides(m).filter((s) => !live.includes(s));
  if (m.slots.length === 1 && live.length === 1) return decide(m, [live], 'bye', events);
  if (!live.length) return decide(m, [], 'void', events, out);
  if (m.games.length && m.advance > 0 && m.slots.length > 2 && !isDuel(cup, m)) {
    // a game of 3 or more was played: who's through comes from it, and sides dropping out can settle a tiebreak
    const cut = cutOf(cup, m);
    if (cut.at < 0) return decide(m, withDropped(cut.places, cut.dropped), 'played', events, cut.dropped);
    m.tiebreak = { through: cut.through, tied: cut.tied, spots: cut.spots };
    return false;
  }
  if (live.length === 1 || (m.advance > 0 && live.length <= m.advance)) return decide(m, withDropped([live], out), 'walkover', events, out);
  return false;
}

/** a ready match gets a game that fits who plays next and tables to match; when no game fits, the coin decides it (true) */
function prepare(cup: CupCore, m: CupMatchView, rand: (n: number) => number, events: CupEvent[]): boolean {
  const before = m.game;
  if (!choose(cup, m, nextSides(cup, m).length, rand)) return coinDecide(cup, m, rand, events);
  syncTables(cup, m, m.game !== before);
  return false;
}

/** fills spots from finished matches and tables, decides free passes and walkovers, readies matches (game, tables), finishes stages, crowns the champion; never moves a live match back */
export function refresh(cup: CupCore, rand: (n: number) => number): CupEvent[] {
  const events: CupEvent[] = [];
  const tables = new Map<string, CupRow[]>();
  for (let pass = 0; pass < 100; pass++) {
    let changed = false;
    // the earliest round each side still has to finish, by stage
    const busy = new Map<string, number>();
    for (const m of cup.matches) {
      if (m.status === 'done') continue;
      for (const side of liveSides(cup, m)) {
        const key = `${m.stage}|${side}`;
        busy.set(key, Math.min(busy.get(key) ?? m.round, m.round));
      }
    }
    for (const m of cup.matches) {
      if (m.status === 'done') continue;
      let open = false;
      for (const slot of m.slots) {
        if (slot.side || !slot.src) continue;
        const got = fromSrc(cup, slot.src, tables);
        if (!got.done) open = true;
        else if (got.side) {
          slot.side = got.side;
          changed = true;
        }
      }
      if (open) continue;
      if (settle(cup, m, events)) {
        changed = true;
        continue;
      }
      if (m.status === 'live') continue;
      if (m.status === 'ready') {
        if (prepare(cup, m, rand, events)) changed = true;
        continue;
      }
      // rolling: ready once every side has finished its earlier rounds of this stage
      if (!liveSides(cup, m).every((side) => (busy.get(`${m.stage}|${side}`) ?? m.round) >= m.round)) continue;
      m.status = 'ready';
      changed = true;
      if (!prepare(cup, m, rand, events)) events.push({ kind: 'ready', match: m.id });
    }
    // an open cup's table takes more games until it is closed
    const stillOpen = cup.settings.format === 'open' && !cup.closed;
    for (const st of cup.stages) {
      if (st.done || stillOpen || cup.matches.some((m) => m.stage === st.id && m.status !== 'done')) continue;
      st.done = true;
      if (st.kind === 'league' || st.kind === 'group') st.byAverage = cup.settings.format !== 'open' && averaged(cup, st.id);
      events.push({ kind: 'stageDone', stage: st.id });
      changed = true;
    }
    if (!changed) break;
  }
  crown(cup, events);
  return events;
}

/** every stage is done: the cup is over (championId stays null only if the final was void) */
export function cupOver(cup: CupCore): boolean {
  return cup.stages.length > 0 && cup.stages.every((st) => st.done);
}

/** the last match with phase 'final': the cup's final (none for a points table without playoffs) */
export function finalOf(cup: CupCore): CupMatchView | null {
  for (let i = cup.matches.length - 1; i >= 0; i--) if (cup.matches[i].phase === 'final') return cup.matches[i];
  return null;
}

/** the side placed just below those who go on (a semi-final's loser); none for free passes and void matches */
function loserOf(cup: CupCore, m: CupMatchView | undefined): string[] {
  if (!m?.result || m.result.how === 'void' || m.slots.length < 2) return [];
  const side = placeOrder(cup, m)[m.advance];
  return side ? [side] : [];
}

/** places 1 to 3 once every stage is done; ties share a place */
function podiumOf(cup: CupCore): string[][] {
  const s = cup.settings;
  if (s.format === 'open') {
    // only people who played enough real games are in the running, and it takes two of them
    const able = standings(cup, 'league').filter((r) => !cup.gone.includes(r.side) && (r.real ?? 0) >= CUPS.openMin);
    return able.length < 2 ? [] : able.slice(0, 3).map((r) => [r.side]);
  }
  if (s.format === 'league' && s.playoff === 'none') {
    return standings(cup, 'league')
      .filter((r) => !cup.gone.includes(r.side))
      .slice(0, 3)
      .map((r) => [r.side]);
  }
  const fin = finalOf(cup);
  if (!fin?.result || fin.result.how === 'void') return [];
  const top = fin.result.places.filter((g) => g.length);
  if (fin.slots.length > 2) return top.slice(0, 3).map((g) => [...g]);
  const out = top.slice(0, 2).map((g) => [...g]);
  const named = (label: string) => cup.matches.find((m) => m.stage === fin.stage && m.label === label);
  const third = named('Third place');
  let bronze: string[] = [];
  if (third) bronze = third.result && third.result.how !== 'void' ? [...(third.result.places[0] ?? [])] : [];
  else if (fin.stage === 'po' && s.playoff === 'ladder3') bronze = loserOf(cup, named('Semi-final'));
  else if (fin.stage === 'po' && s.playoff === 'ipl4') bronze = loserOf(cup, named('Qualifier 2'));
  else if (fin.stage === 'po' && s.playoff === 'final') {
    const rows = standings(cup, 'league').filter((r) => !cup.gone.includes(r.side) && !matchSides(fin).includes(r.side));
    bronze = rows[0] ? [rows[0].side] : [];
  } else {
    // both semi-final losers share 3rd
    bronze = cup.matches.filter((m) => m.stage === fin.stage && m.round === fin.round - 1).flatMap((m) => loserOf(cup, m));
    // straight from two groups to the final: the best of each group who didn't play it share it
    if (!bronze.length && s.format === 'groups') {
      const placed = out.flat();
      bronze = cup.stages.filter((st) => st.kind === 'group').flatMap((st) => standings(cup, st.id).map((r) => r.side).filter((side) => !placed.includes(side) && !cup.gone.includes(side)).slice(0, 1));
    }
  }
  if (bronze.length) out.push(bronze);
  return out;
}

/** sets the champion and podium once, when the last stage is done */
function crown(cup: CupCore, events: CupEvent[]): void {
  if (cup.championId !== null || !cupOver(cup)) return;
  const podium = podiumOf(cup);
  const champ = podium[0]?.length === 1 ? podium[0][0] : null;
  if (!champ) return;
  cup.podium = podium;
  cup.championId = champ;
  events.push({ kind: 'champion', side: champ });
}

/** a side leaves the cup: out from now on; its matches ahead go to the others (walkovers), past results stay */
export function sideLeft(cup: CupCore, side: string, rand: (n: number) => number): CupEvent[] {
  if (!cup.sides.includes(side) || cup.gone.includes(side)) return [];
  cup.gone.push(side);
  return refresh(cup, rand);
}

/** absent sides didn't come: they lose this match only (a bigger game goes on without them); nobody there makes it void */
export function noShow(cup: CupCore, matchId: string, absent: string[], rand: (n: number) => number): CupEvent[] {
  const m = cup.matches.find((x) => x.id === matchId);
  if (!m || (m.status !== 'ready' && m.status !== 'live')) return [];
  const missing = liveSides(cup, m).filter((s) => absent.includes(s));
  if (!missing.length) return [];
  m.absent = [...(m.absent ?? []), ...missing];
  return refresh(cup, rand);
}

/** the host gives a ready or live match to one side; the others are marked absent from it */
export function giveWalkover(cup: CupCore, matchId: string, side: string, rand: (n: number) => number): CupEvent[] {
  const m = cup.matches.find((x) => x.id === matchId);
  if (!m || (m.status !== 'ready' && m.status !== 'live')) return [];
  const live = liveSides(cup, m);
  if (!live.includes(side)) return [];
  m.absent = [...(m.absent ?? []), ...live.filter((s) => s !== side)];
  return refresh(cup, rand);
}

/** the game this match plays next (set on the match): its own if it fits who plays and is allowed, else the first in the list that is; null: none (the server pauses it) */
export function pickGame(cup: CupCore, matchId: string, rand: (n: number) => number, allowed?: (k: GameKind) => boolean): CupGamePick | null {
  const m = cup.matches.find((x) => x.id === matchId);
  if (!m) return null;
  const k = nextSides(cup, m).length;
  if (k < 2 || m.status === 'done') return m.game;
  const before = m.game;
  const pick = choose(cup, m, k, rand, allowed);
  if (pick && m.status === 'ready') syncTables(cup, m, m.game !== before);
  return pick;
}

/** matches waiting for their players to join */
export function readyMatches(cup: CupCore): CupMatchView[] {
  return cup.matches.filter((m) => m.status === 'ready');
}
