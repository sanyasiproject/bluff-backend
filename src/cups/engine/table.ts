// Points tables: points per game, then rows ranked by points (or points per game; open cups: the best few games), firsts, head-to-head, seconds and the cup's coin.
import { CUPS, type CupCore, type CupMatchView, type CupPointsRule, type CupRow, type CupView } from '../../types.js';
import { realGames } from './match.js';

/** points for a place in a game of size sides (tied sides share the better place): classic round(3(size - place) / (size - 1)), winner only 1st */
export function pointsFor(rule: CupPointsRule, size: number, place: number, sharedWith: number): number {
  if (place === 1 && sharedWith > 1 && (rule === 'winner' || size <= 2)) return 1;
  if (place === 1) return 3;
  if (rule === 'winner' || size <= 2) return 0;
  return Math.max(0, Math.round((3 * (size - place)) / (size - 1)));
}

/** one side's part in one decided game */
interface Outcome {
  side: string;
  place: number;
  shared: number;
  size: number;
  /** left the cup or didn't turn up: placed last, no points */
  dropped: boolean;
}

/** every side's place in a decided, not void match */
function outcomes(m: CupMatchView): Outcome[] {
  if (!m.result || m.result.how === 'void') return [];
  const absent = m.absent ?? [];
  const size = m.result.places.reduce((n, g) => n + g.length, 0);
  const out: Outcome[] = [];
  let place = 1;
  for (const g of m.result.places) {
    for (const side of g) out.push({ side, place, shared: g.length, size, dropped: absent.includes(side) });
    place += g.length;
  }
  return out;
}

const scoreOf = (rule: CupPointsRule, o: Outcome) => (o.dropped ? 0 : pointsFor(rule, o.size, o.place, o.shared));

/** the sides of a league or group stage: everyone for the league, dealt in draw order for groups (A first) */
export function stageMembers(cup: CupCore, stageId: string): string[] {
  if (stageId === 'league') return [...cup.sides];
  const at = 'ABCD'.indexOf(stageId.slice(1));
  const count = cup.settings.groupCount === 4 ? 4 : 2;
  if (!stageId.startsWith('g') || at < 0) return [];
  return cup.sides.filter((_, i) => i % count === at);
}

/** the counted games of a table stage (decided, not void) and every member's row from them, unranked */
function rowsOf(cup: CupCore, stageId: string): { games: CupMatchView[]; rows: CupRow[] } {
  const rule = cup.settings.points;
  const open = cup.settings.format === 'open';
  const each = new Map<string, number[]>();
  const games = cup.matches.filter((m) => m.stage === stageId && m.status === 'done' && m.result && m.result.how !== 'void');
  const rows = new Map<string, CupRow>();
  for (const side of stageMembers(cup, stageId)) {
    rows.set(side, { side, rank: 0, played: 0, won: 0, drawn: 0, lost: 0, firsts: 0, seconds: 0, points: 0, form: [], toss: false, goesOn: false });
  }
  for (const m of games) {
    for (const o of outcomes(m)) {
      const row = rows.get(o.side);
      if (!row) continue;
      row.played++;
      row.points += scoreOf(rule, o);
      if (open) {
        each.set(o.side, [...(each.get(o.side) ?? []), scoreOf(rule, o)]);
        row.real = (row.real ?? 0) + realGames(m, o.side);
      }
      const first = !o.dropped && o.place === 1;
      if (first && o.shared === 1) row.won++;
      else if (first) row.drawn++;
      else row.lost++;
      if (first && (o.shared === 1 || o.size > 2)) row.firsts++;
      if (!o.dropped && o.place === 2 && o.size > 2) row.seconds++;
      row.form.push(o.dropped ? 'L' : first ? (o.shared === 1 ? 'W' : 'D') : o.size > 2 ? String(o.place) : 'L');
      if (row.form.length > 5) row.form.shift();
    }
  }
  // an open cup counts each player's best games, so more time doesn't simply win
  if (open) for (const row of rows.values()) row.points = (each.get(row.side) ?? []).sort((a, b) => b - a).slice(0, CUPS.openBest).reduce((a, b) => a + b, 0);
  return { games, rows: [...rows.values()] };
}

/** sides still in a table stage played different numbers of games (rests, void games): it ranks by points per game */
export function averaged(cup: CupCore, stageId: string): boolean {
  const played = new Set(rowsOf(cup, stageId).rows.filter((r) => !cup.gone.includes(r.side)).map((r) => r.played));
  return played.size > 1;
}

/** a league or group table, best first (per game when byAverage); sides that left go to the bottom */
export function standings(cup: CupCore, stageId: string): CupRow[] {
  const stage = cup.stages.find((st) => st.id === stageId);
  if (!stage || (stage.kind !== 'league' && stage.kind !== 'group')) return [];
  const { games, rows } = rowsOf(cup, stageId);
  const gone = new Set(cup.gone);
  const live = rows.filter((r) => !gone.has(r.side));
  // set by refresh when the stage finished; worked out here for tables made by hand
  const perGame = stage.done && (stage.byAverage ?? new Set(live.map((r) => r.played)).size > 1);
  const score = (r: CupRow) => (perGame ? (r.played ? r.points / r.played : 0) : r.points);
  const level = (a: CupRow, b: CupRow) => Math.abs(score(a) - score(b)) < 1e-9;
  const coin = new Map(cup.tossOrder.map((side, i) => [side, i]));
  const coinOf = (side: string) => coin.get(side) ?? cup.tossOrder.length;
  // a closed open cup: people short of CUPS.openMin real games go below everyone in the running
  const short = (r: CupRow) => Number(cup.settings.format === 'open' && stage.done && (r.real ?? 0) < CUPS.openMin);
  const list = rows.sort((a, b) => Number(gone.has(a.side)) - Number(gone.has(b.side)) || short(a) - short(b) || (level(a, b) ? 0 : score(b) - score(a)) || b.firsts - a.firsts);
  // runs still level on (left, points, firsts): head-to-head among them, then seconds, then the coin
  const out: CupRow[] = [];
  for (let i = 0; i < list.length; ) {
    let j = i + 1;
    const same = (a: CupRow, b: CupRow) => gone.has(a.side) === gone.has(b.side) && short(a) === short(b) && level(a, b) && a.firsts === b.firsts;
    while (j < list.length && same(list[i], list[j])) j++;
    const run = list.slice(i, j);
    if (run.length > 1) {
      const h2h = headToHead(cup, games, run.map((r) => r.side));
      run.sort((a, b) => (h2h.get(b.side) ?? 0) - (h2h.get(a.side) ?? 0) || b.seconds - a.seconds || coinOf(a.side) - coinOf(b.side));
      if (stage.done) {
        run.forEach((r, k) => {
          const tie = (o?: CupRow) => !!o && (h2h.get(o.side) ?? 0) === (h2h.get(r.side) ?? 0) && o.seconds === r.seconds;
          if (tie(run[k - 1]) || tie(run[k + 1])) r.toss = true;
        });
      }
    }
    out.push(...run);
    i = j;
  }
  out.forEach((r, i) => {
    r.rank = i + 1;
    r.goesOn = !gone.has(r.side) && r.rank <= stage.cut;
  });
  return out;
}

/** points the tied sides took off each other: every game where two or more of them met, scored as if only they had played */
function headToHead(cup: CupCore, games: CupMatchView[], tied: string[]): Map<string, number> {
  const rule = cup.settings.points;
  const out = new Map<string, number>(tied.map((s) => [s, 0]));
  for (const m of games) {
    const mine = outcomes(m).filter((o) => tied.includes(o.side));
    if (mine.length < 2) continue;
    let place = 1;
    for (const g of m.result?.places ?? []) {
      const here = mine.filter((o) => g.includes(o.side));
      const playing = here.filter((o) => !o.dropped);
      for (const o of playing) out.set(o.side, (out.get(o.side) ?? 0) + pointsFor(rule, mine.length, place, playing.length));
      place += here.length;
    }
  }
  return out;
}

/** a stage's table: the server's when the view has it (apps only get an open cup's latest games), else worked out here */
export function tableOf(cup: CupCore & Partial<Pick<CupView, 'tables'>>, stageId: string): CupRow[] {
  const sent = cup.tables?.[stageId];
  return sent?.length ? sent : standings(cup, stageId);
}

/** every league and group table by stage id */
export function allTables(cup: CupCore): Record<string, CupRow[]> {
  const out: Record<string, CupRow[]> = {};
  for (const st of cup.stages) if (st.kind === 'league' || st.kind === 'group') out[st.id] = standings(cup, st.id);
  return out;
}
