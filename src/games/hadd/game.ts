import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BetResult, GameEvent, HaddEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  HADD_LOCK_MS, HADD_MAX_VALUE, HADD_SIZE, HADD_TURNS, contestMate, contestTeamIndex, contestTeamResult, contestTeamSums, contestTeams,
  haddReach, haddResolve, haddScores, haddStarts,
  type BotLevel, type Card, type GameConfig, type HaddResult, type HaddView,
} from '../../types.js';
import { decide } from './brain.js';

/** Hadd's per-account counters (stats.perGame.hadd): best score, cells captured */
export type HaddTally = { bestScore: number; captures: number };

/** how long a reveal shows before the next turn's clock starts */
export const HADD_REVEAL_MS = 1_200;
/** bots lock this long after a turn opens (a random share of the span on top) */
const BOT_LOCK_MIN_MS = 1_200;
const BOT_LOCK_SPAN_MS = 2_500;

const emptyStats = (): PlayerStats & { tallies: HaddTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { bestScore: 0, captures: 0 },
});

const ev = (e: HaddEvent): GameEvent => ({ kind: 'hadd', ev: e });

/** cell values 1..5, mirrored on both axes; three players copy the first start's 3 x 3 round the bottom start; five: the centre 3 x 3 is all 1 */
export function haddValues(players: number, rand: RandomInt): number[] {
  const size = HADD_SIZE[players] ?? 8;
  const half = Math.ceil(size / 2);
  const q = Array.from({ length: half * half }, () => 1 + rand(HADD_MAX_VALUE));
  const value: number[] = [];
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) value.push(q[Math.min(r, size - 1 - r) * half + Math.min(c, size - 1 - c)]);
  const starts = haddStarts(players);
  if (players === 3) {
    const [a, , b] = starts;
    const ar = Math.floor(a / size);
    const ac = a % size;
    const br = Math.floor(b / size);
    const bc = b % size;
    // the bottom start sees the top-left start's field, flipped upside down
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) value[(br + dr) * size + bc + dc] = value[(ar - dr) * size + ac + dc];
  }
  if (players === 5) {
    const m = starts[4];
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) value[m + dr * size + dc] = 1;
  }
  return value;
}

/** Hadd: one surveyor each; every turn all seats lock one cell at once and haddResolve plays them together */
export class HaddGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams); null in solo play */
  readonly teams: [string[], string[]] | null;
  /** 2v2: each seat index's team (contestTeamIndex), the helpers' team argument; null in solo play */
  readonly team: number[] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  /** lock-in: nobody has a turn */
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  walkout = false;
  readonly bots: Set<string>;
  readonly size: number;
  readonly turns: number;
  readonly value: number[];
  owner: number[];
  level: number[];
  pos: number[];
  /** 1-based */
  turn = 1;
  /** this turn's locked cells */
  readonly locks = new Map<string, { cell: number; auto: boolean }>();
  endsAt: number;
  readonly botPlans = new Map<string, number>();
  /** turns resolved */
  moves = 0;
  last: HaddView['last'] = null;
  winnerIds: string[] = [];
  placeRec: Record<string, number> = {};
  /** the end was settled on cells (equal points) */
  byCells = false;
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    private readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly jitter: () => number = Math.random,
    readonly now: () => number = Date.now,
  ) {
    const n = order.length;
    if (n < 2 || n > 5) throw new GameError('Hadd needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.team = this.teams ? contestTeamIndex(config.teams, n) : null;
    this.size = HADD_SIZE[n];
    this.turns = HADD_TURNS[n];
    this.value = haddValues(n, rand);
    this.owner = new Array<number>(this.size * this.size).fill(-1);
    this.level = new Array<number>(this.size * this.size).fill(0);
    this.pos = haddStarts(n);
    this.pos.forEach((c, s) => {
      this.owner[c] = s;
      this.level[c] = 1;
    });
    for (const id of order) this.stats.set(id, emptyStats());
    this.endsAt = this.now() + HADD_LOCK_MS;
    this.planBots(this.now());
  }

  /** read out at the start */
  get opening(): GameEvent[] {
    return [ev({ type: 'start' })];
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(_id: string): number {
    return 0;
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return !this.over && this.order.includes(id) && !this.isOut(id);
  }

  still(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  private tallyOf(id: string): HaddTally {
    return this.stats.get(id)!.tallies as HaddTally;
  }

  /** 2v2: each team's pooled points and cells, [seats 0 & 2, seats 1 & 3] */
  teamTally(): { score: [number, number]; cells: [number, number] } {
    const s = haddScores(this.owner, this.level, this.value, this.order.length);
    return { score: contestTeamSums(s.score), cells: contestTeamSums(s.cells) };
  }

  /** a player's points as shown: their own, or 2v2 their team's pooled points */
  pointsOf(id: string): number {
    if (!this.teams) return this.tally().score[id] ?? 0;
    return this.teamTally().score[this.teams[0].includes(id) ? 0 : 1];
  }

  /** score and cells per player (own, also in 2v2) */
  tally(): { score: Record<string, number>; cells: Record<string, number> } {
    const s = haddScores(this.owner, this.level, this.value, this.order.length);
    return { score: Object.fromEntries(this.order.map((id, i) => [id, s.score[i]])), cells: Object.fromEntries(this.order.map((id, i) => [id, s.cells[i]])) };
  }

  reachOf(id: string): number[] {
    const seat = this.order.indexOf(id);
    if (seat < 0 || !this.inPlay(id)) return [];
    // 2v2: the partner's land is part of my network
    return haddReach(this.owner, this.size, this.pos[seat], seat, this.team ? contestMate(seat) : -1);
  }

  private planBots(from: number): void {
    this.botPlans.clear();
    for (const id of this.order) if (this.bots.has(id) && this.inPlay(id)) this.botPlans.set(id, from + BOT_LOCK_MIN_MS + Math.round(this.jitter() * BOT_LOCK_SPAN_MS));
  }

  /** the next timed step: a bot locks, or the turn resolves at its deadline */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over) return null;
    let step: { at: number; run: () => GameEvent[] } = { at: this.endsAt, run: () => this.resolve() };
    for (const [id, at] of this.botPlans) if (at < step.at && this.inPlay(id) && !this.locks.has(id)) step = { at, run: () => this.botLock(id) };
    return step;
  }

  private botLock(id: string): GameEvent[] {
    this.botPlans.delete(id);
    if (!this.inPlay(id) || this.locks.has(id)) return [];
    return this.lock(id, decide(this.view(id, true), id, (this.config.botLevel ?? 'hard') as BotLevel, this.jitter).cell);
  }

  /** a seat's cell for this turn; final (a shared seat's first lock counts); everyone locked: the turn resolves */
  lock(id: string, cell: number, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.locks.has(id)) throw new GameError('Already locked');
    if (!Number.isInteger(cell) || !this.reachOf(id).includes(cell)) throw new GameError('Pick a cell in your land or one step outside it');
    this.locks.set(id, { cell, auto });
    this.botPlans.delete(id);
    this.stepSeq++;
    const events = [ev({ type: 'lock', playerId: id, auto })];
    if (this.still().every((p) => this.locks.has(p))) events.push(...this.resolve());
    return events;
  }

  /** the deadline: seats still choosing get the weakest bot's pick; then all picks play together */
  resolve(): GameEvent[] {
    if (this.over) return [];
    const events: GameEvent[] = [];
    for (const id of this.still()) {
      if (this.locks.has(id)) continue;
      const level: BotLevel = this.bots.has(id) ? ((this.config.botLevel ?? 'hard') as BotLevel) : 'normal';
      this.locks.set(id, { cell: decide(this.view(id, true), id, level, this.jitter).cell, auto: true });
      events.push(ev({ type: 'lock', playerId: id, auto: true }));
    }
    this.stepSeq++;
    const picks = this.order.map((id) => (this.isOut(id) ? -1 : (this.locks.get(id)?.cell ?? -1)));
    const before = this.owner.slice();
    const r = haddResolve(this.owner, this.level, this.pos, picks, this.team);
    this.owner = r.owner;
    this.level = r.level;
    this.pos = r.pos;
    const takes: { by: string; from: string; cell: number }[] = [];
    const results: Record<string, HaddResult> = {};
    const pickRec: Record<string, number> = {};
    r.results.forEach((res, s) => {
      const id = this.order[s];
      if (this.isOut(id)) return;
      results[id] = res;
      pickRec[id] = picks[s];
      if (res === 'capture') {
        takes.push({ by: id, from: this.order[before[picks[s]]], cell: picks[s] });
        this.tallyOf(id).captures++;
      }
    });
    this.moves++;
    this.last = { turn: this.turn, picks: pickRec, results };
    events.push(ev({ type: 'reveal', turn: this.turn, takes }));
    this.locks.clear();
    if (this.turn >= this.turns) return [...events, ...this.end()];
    this.turn++;
    const open = this.now() + HADD_REVEAL_MS;
    this.endsAt = open + HADD_LOCK_MS;
    this.planBots(open);
    return events;
  }

  /** places by score, then cells; equal on both share; leavers rank below everyone still in; kicked players get none */
  private end(): GameEvent[] {
    this.over = true;
    this.stepSeq++;
    this.botPlans.clear();
    this.locks.clear();
    const { score, cells } = this.tally();
    if (this.teams) return this.endTeams(score);
    const cmp = (a: string, b: string) => score[b] - score[a] || cells[b] - cells[a];
    const sorted = (ids: string[]) => [...ids].sort((a, b) => cmp(a, b) || this.order.indexOf(a) - this.order.indexOf(b));
    const still = sorted(this.still());
    const quit = sorted(this.order.filter((p) => this.forfeited.has(p)));
    this.places = [...still, ...quit];
    this.placeRec = {};
    const rank = (ids: string[], from: number) =>
      ids.forEach((id, i) => {
        const prev = ids[i - 1];
        this.placeRec[id] = prev !== undefined && cmp(prev, id) === 0 ? this.placeRec[prev] : from + i;
      });
    rank(still, 1);
    rank(quit, still.length + 1);
    this.winnerIds = this.aborted || this.closed || still.length === 0 ? [] : still.filter((id) => this.placeRec[id] === 1);
    this.byCells = this.winnerIds.length === 1 && still.length > 1 && score[still[1]] === score[still[0]];
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, score[id]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the team with more pooled points wins, then more cells; places 1 and 2; winners, then the rest still in, then leavers */
  private endTeams(own: Record<string, number>): GameEvent[] {
    const teams = this.teams!;
    const t = this.teamTally();
    const out = this.order.filter((id) => this.isOut(id));
    const r = contestTeamResult(teams, t.score, out, [...this.kicked], t.cells);
    this.winnerIds = this.aborted || this.closed ? [] : r.winnerIds;
    this.placeRec = r.places;
    const still = this.still();
    this.places = [...r.winnerIds, ...still.filter((id) => !r.winnerIds.includes(id)), ...this.order.filter((id) => this.forfeited.has(id))];
    this.byCells = r.team !== null && this.winnerIds.length > 0 && !this.walkout && t.score[0] === t.score[1];
    for (const id of this.order) {
      const tl = this.tallyOf(id);
      tl.bestScore = Math.max(tl.bestScore, own[id]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.drop(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.drop(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** a player leaves: their piece goes (their cells stay and can be chipped); the rest locked: the turn resolves now */
  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    this.pos[this.order.indexOf(id)] = -1;
    this.botPlans.delete(id);
    this.locks.delete(id);
    const still = this.still();
    // 2v2: the game ends once a whole team is gone
    if (this.teams && this.teams.some((t) => t.every((p) => this.isOut(p)))) {
      this.aborted = kicked;
      this.walkout = !kicked;
      return this.end();
    }
    if (!this.teams && still.length <= 1) {
      this.aborted = kicked || still.length === 0;
      this.walkout = !this.aborted;
      return this.end();
    }
    if (still.every((p) => this.locks.has(p))) return this.resolve();
    return [];
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    return [...this.winnerIds];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  placeOf(id: string): number | null {
    if (!this.over || this.aborted) return null;
    return this.placeRec[id] ?? null;
  }

  /** the whole board is public; only my own lock and reach (watchers: none) */
  view(meId: string, seated: boolean): HaddView {
    const me = seated && this.inPlay(meId) ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const { score, cells } = this.tally();
    // 2v2: both partners show their team's pooled points
    const team = this.teams ? this.teamTally().score : null;
    const shown = team ? Object.fromEntries(this.order.map((id, i) => [id, team[i % 2]])) : score;
    return {
      seats: [...this.order],
      scores: shown,
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: team,
      ownScores: team ? { ...score } : null,
      out: this.order.filter((id) => this.isOut(id)),
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      size: this.size,
      value: [...this.value],
      owner: [...this.owner],
      level: [...this.level],
      pos: [...this.pos],
      cells,
      turn: this.turn,
      turns: this.turns,
      lock: { locked: this.still().filter((id) => this.locks.has(id)), endsAt: this.over ? null : this.endsAt, now: this.now() },
      reach: me ? this.reachOf(me) : [],
      myLock: me ? (this.locks.get(me)?.cell ?? null) : null,
      last: this.last ? structuredClone(this.last) : null,
    };
  }
}
