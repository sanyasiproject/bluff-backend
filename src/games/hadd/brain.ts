import { HADD_MAX_LEVEL, contestMate, contestTeamIndex, gridNear4, haddReach, haddResolve, haddScores, type BotLevel, type HaddView } from '../../types.js';

/** class weights of AHC061's opponent policy: empty, own below the cap, rival at level 1, rival higher */
interface Style {
  empty: number;
  fortify: number;
  capture: number;
  chip: number;
  /** a random move now and then */
  slip: number;
  /** cells a rival can also reach are worth this share (a likely bounce) */
  contest: number;
  /** extra worth of open land beside the cell */
  room: number;
}
const STYLES: Record<'normal' | 'hard', Style> = {
  normal: { empty: 1, fortify: 0.5, capture: 1, chip: 0.2, slip: 0.2, contest: 1, room: 0 },
  hard: { empty: 1.1, fortify: 0.8, capture: 1.9, chip: 0.7, slip: 0.03, contest: 0.75, room: 0.15 },
};

interface Board {
  size: number;
  value: readonly number[];
  owner: readonly number[];
  level: readonly number[];
  pos: readonly number[];
  /** 2v2: each seat index's team (partners share land and never chip each other); null solo */
  team?: readonly number[] | null;
}

/** 2v2: a seat's partner seat index, -1 solo */
const mateOf = (b: Board, seat: number): number => (b.team ? contestMate(seat) : -1);

/** one seat's greedy worth of each cell it may pick */
function greedy(b: Board, seat: number, st: Style, rivalsReach: Set<number> | null): { cell: number; w: number }[] {
  const mate = mateOf(b, seat);
  const reach = haddReach(b.owner, b.size, b.pos[seat], seat, mate);
  return reach.map((t) => {
    // 2v2: a partner's cell counts as my own (fortify only)
    const o = mate >= 0 && b.owner[t] === mate ? seat : b.owner[t];
    const v = b.value[t];
    let w: number;
    if (o < 0) {
      w = v * st.empty;
      if (st.room > 0) w += st.room * gridNear4(b.size, t).filter((j) => b.owner[j] < 0).reduce((a, j) => a + b.value[j], 0) / 4;
    } else if (o === seat) w = b.level[t] >= HADD_MAX_LEVEL ? 0.01 : v * st.fortify;
    else if (b.pos.includes(t)) w = 0;
    else if (b.level[t] <= 1) w = v * st.capture;
    else w = v * st.chip;
    if (rivalsReach?.has(t) && o !== seat) w *= st.contest;
    return { cell: t, w };
  });
}

/** every cell some rival may pick this turn (2v2: the partner's too, so partners don't bounce each other) */
function rivalReach(b: Board, seat: number): Set<number> {
  const out = new Set<number>();
  b.pos.forEach((p, s) => {
    if (s !== seat && p >= 0) for (const c of haddReach(b.owner, b.size, p, s, mateOf(b, s))) out.add(c);
  });
  return out;
}

function pickBy(opts: { cell: number; w: number }[], st: Style, rand: () => number): number {
  if (opts.length === 0) return -1;
  if (rand() < st.slip) return opts[Math.floor(rand() * opts.length)].cell;
  let best = opts[0];
  for (const o of opts) if (o.w > best.w + 1e-9 || (Math.abs(o.w - best.w) <= 1e-9 && rand() < 0.5)) best = o;
  return best.cell;
}

/** the board after a turn, scored for a seat: own points against the rivals', plus open land next to its land while turns remain */
function worth(b: Board, seat: number, players: number, left: number): number {
  const s = haddScores(b.owner, b.level, b.value, players);
  if (b.team) return teamWorth(b, s.score, seat, players, left);
  let rivals = 0;
  let top = 0;
  let n = 0;
  for (let p = 0; p < players; p++) {
    if (p === seat || b.pos[p] < 0) continue;
    rivals += s.score[p];
    top = Math.max(top, s.score[p]);
    n++;
  }
  let open = 0;
  if (b.pos[seat] >= 0) {
    for (const c of haddReach(b.owner, b.size, b.pos[seat], seat)) if (b.owner[c] < 0) open += b.value[c];
  }
  return s.score[seat] - 0.5 * top - (n > 0 ? (0.5 * rivals) / n : 0) + Math.min(1, left / 6) * 0.35 * open;
}

/** 2v2: my team's points against the other team's, plus open land next to our network while turns remain */
function teamWorth(b: Board, score: readonly number[], seat: number, players: number, left: number): number {
  let d = 0;
  for (let p = 0; p < players; p++) d += b.team![p] === b.team![seat] ? score[p] : -score[p];
  let open = 0;
  if (b.pos[seat] >= 0) {
    for (const c of haddReach(b.owner, b.size, b.pos[seat], seat, mateOf(b, seat))) if (b.owner[c] < 0) open += b.value[c];
  }
  return d + Math.min(1, left / 6) * 0.35 * open;
}

/** a bot's (or a stand-in's) cell: normal and hard follow AHC061's greedy policy with their weights; expert samples rivals' picks */
export function decide(v: HaddView, id: string, level: BotLevel, rand: () => number): { type: 'lock'; cell: number } {
  const seat = v.seats.indexOf(id);
  const team = v.teams ? contestTeamIndex(true, v.seats.length) : null;
  const b: Board = { size: v.size, value: v.value, owner: v.owner, level: v.level, pos: v.pos, team };
  const reach = v.reach.length > 0 ? v.reach : haddReach(v.owner, v.size, v.pos[seat], seat, mateOf(b, seat));
  if (level !== 'expert') {
    const st = STYLES[level === 'hard' ? 'hard' : 'normal'];
    const cell = pickBy(greedy(b, seat, st, level === 'hard' ? rivalReach(b, seat) : null), st, rand);
    return { type: 'lock', cell: cell >= 0 ? cell : reach[0] };
  }
  const players = v.seats.length;
  const left = v.turns - v.turn;
  // rivals play hard's greedy with some noise; my candidates are the best few by that same measure
  const mine = greedy(b, seat, STYLES.hard, rivalReach(b, seat))
    .sort((a, c) => c.w - a.w)
    .slice(0, 14);
  const rivalOpts = v.pos.map((p, s) => (s === seat || p < 0 ? [] : greedy(b, s, STYLES.hard, null).sort((a, c) => c.w - a.w).slice(0, 4)));
  const samples = 16;
  const plans: number[][] = [];
  for (let k = 0; k < samples; k++) {
    plans.push(
      rivalOpts.map((opts) => {
        if (opts.length === 0) return -1;
        // the best pick most often, the next ones now and then
        const r = rand();
        const i = r < 0.55 ? 0 : r < 0.78 ? 1 : r < 0.92 ? 2 : 3;
        return opts[Math.min(i, opts.length - 1)].cell;
      }),
    );
  }
  let best = mine[0]?.cell ?? reach[0];
  let bestScore = -Infinity;
  for (const m of mine) {
    let total = 0;
    for (const plan of plans) {
      const picks = plan.slice();
      picks[seat] = m.cell;
      const r = haddResolve(v.owner, v.level, v.pos, picks, team);
      total += worth({ size: v.size, value: v.value, owner: r.owner, level: r.level, pos: r.pos, team }, seat, players, left);
    }
    if (total > bestScore + 1e-9) {
      bestScore = total;
      best = m.cell;
    }
  }
  return { type: 'lock', cell: best };
}
