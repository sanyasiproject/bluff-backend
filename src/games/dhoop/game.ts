import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, DhoopEvent, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  DHOOP_LOCK_MS, DHOOP_PHASES, DHOOP_SIZE, DHOOP_START_SUN, DHOOP_SUN_PER_POINT, DHOOP_TARIFF, contestTeamIndex, contestTeamResult, contestTeams, contestTeamTotals, dhoopStarts,
  type Card, type DhoopAction, type DhoopView, type GameConfig,
} from '../../types.js';
import { dhoopCheck, dhoopResolve, type DhoopBoard, type DhoopPaid } from './rules.js';

/** Dhoop Chhaon's per-account counters (stats.perGame.dhoop) */
export type DhoopTally = { sold: number; bestScore: number };

/** a bot locks this long after a phase opens (ms, random in the range) */
export const DHOOP_BOT_MS: readonly [number, number] = [1200, 3600];

const emptyStats = (): PlayerStats & { tallies: DhoopTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { sold: 0, bestScore: 0 },
});

const ev = (e: DhoopEvent): GameEvent => ({ kind: 'dhoop', ev: e });

/** Dhoop Chhaon: 12 lock-in phases on a solar park; plant, grow and sell, earn sunshine unless shaded, score sales and leftover sun */
export class DhoopGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams); null solo */
  readonly teams: [string[], string[]] | null;
  /** 2v2: each seat index's team, the dhoopIncome team argument; null solo */
  readonly team: number[] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  readonly bots: Set<string>;
  readonly size: number;
  owner: number[];
  height: number[];
  readonly sun: Record<string, number> = {};
  /** sale points (the leftover sunshine joins at the end) */
  readonly scores: Record<string, number> = {};
  tariff = DHOOP_TARIFF;
  /** 0-based phase being locked */
  phase = 0;
  readonly phases = DHOOP_PHASES;
  /** this phase's locks (checked, with costs); auto: a stand-in */
  locks: Record<string, DhoopPaid[]> = {};
  autoLocks: string[] = [];
  endsAt: number;
  /** when each bot locks this phase (server time) */
  botAt: Record<string, number> = {};
  /** players who left or were removed, first out first */
  readonly out: string[] = [];
  /** phases played */
  moves = 0;
  last: DhoopView['last'] = null;
  /** the game ended because everyone else walked out */
  walkout = false;
  /** bumps on every change (timers are keyed on it) */
  stepSeq = 0;
  /** 2v2 once over: the winning team's players still in (a tie: everyone still in) */
  teamWinners: string[] = [];
  /** 2v2 once over: 1 the winning team, 2 the other; kicked players have none */
  teamPlaces: Record<string, number> = {};

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Dhoop Chhaon needs 2 to 5 players');
    this.bots = new Set(botIds.filter((b) => order.includes(b)));
    this.teams = contestTeams(order, config.teams);
    this.team = contestTeamIndex(config.teams, order.length);
    this.size = DHOOP_SIZE[order.length];
    this.owner = new Array<number>(this.size * this.size).fill(-1);
    this.height = new Array<number>(this.size * this.size).fill(0);
    dhoopStarts(order.length).forEach((s, seat) => {
      this.owner[s.array] = seat;
      this.height[s.array] = 2;
      this.owner[s.pole] = seat;
    });
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.sun[id] = DHOOP_START_SUN;
      this.scores[id] = 0;
    }
    this.endsAt = 0;
    this.openPhase();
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
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  seatOf(id: string): number {
    return this.order.indexOf(id);
  }

  /** players still in, in seat order */
  alive(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  board(): DhoopBoard {
    return { size: this.size, owner: this.owner, height: this.height };
  }

  /** in-play seats that have not locked this phase */
  waiting(): string[] {
    return this.alive().filter((p) => !this.locks[p]);
  }

  /** 2v2: each team's pooled points [seats 0 & 2, seats 1 & 3]; null solo */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(this.scores, this.teams) : null;
  }

  /** the points the table shows: 2v2, the player's team's pooled points; solo, their own */
  scoreOf(id: string): number {
    const t = this.teamScores();
    if (!t || !this.teams) return this.scores[id] ?? 0;
    return t[this.teams[0].includes(id) ? 0 : 1];
  }

  private tally(id: string): DhoopTally {
    return this.stats.get(id)!.tallies as DhoopTally;
  }

  private openPhase(): void {
    const t = this.now();
    this.locks = {};
    this.autoLocks = [];
    this.endsAt = t + DHOOP_LOCK_MS;
    const [lo, hi] = DHOOP_BOT_MS;
    this.botAt = {};
    for (const id of this.bots) if (!this.isOut(id)) this.botAt[id] = t + lo + this.rand(hi - lo + 1);
    this.stepSeq++;
  }

  /** a seat's actions for this phase; final once locked (a shared seat's first lock counts); the last lock resolves the phase */
  lock(id: string, actions: readonly DhoopAction[], auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.locks[id]) throw new GameError('Already locked');
    const paid = dhoopCheck(this.board(), this.seatOf(id), this.sun[id], actions);
    if (typeof paid === 'string') throw new GameError(paid);
    this.locks[id] = paid;
    if (auto) this.autoLocks.push(id);
    this.stepSeq++;
    const events = [ev({ type: 'lock', playerId: id, auto })];
    if (this.waiting().length === 0) events.push(...this.resolve());
    return events;
  }

  /** every seat's locks at once, then the phase's income; the last phase adds leftover sunshine and ends the game */
  private resolve(): GameEvent[] {
    const acts = this.order.map((id) => this.locks[id] ?? []);
    const res = dhoopResolve(this.board(), this.tariff, this.phase, acts, this.order.map((id) => !this.isOut(id)), this.team);
    const sold: Record<string, number> = {};
    const income: Record<string, number> = {};
    const actions: NonNullable<DhoopView['last']>['actions'] = {};
    this.order.forEach((id, s) => {
      this.sun[id] += res.income[s] - res.spent[s];
      this.scores[id] += res.sold[s];
      income[id] = res.income[s];
      if (res.sold[s] > 0) {
        sold[id] = res.sold[s];
        this.tally(id).sold += acts[s].filter((a, k) => a.kind === 'sell' && res.done[s][k]).length;
      }
      if (this.locks[id]) actions[id] = acts[s].map((a, k) => ({ kind: a.kind, cell: a.cell, done: res.done[s][k] }));
    });
    this.owner = res.owner;
    this.height = res.height;
    this.tariff = res.tariff;
    this.last = { phase: this.phase, actions, income, sold };
    const events = [ev({ type: 'reveal', phase: this.phase, sold, income })];
    this.phase++;
    this.moves++;
    if (this.phase >= this.phases) {
      for (const id of this.alive()) this.scores[id] += Math.floor(this.sun[id] / DHOOP_SUN_PER_POINT);
      return [...events, ...this.end()];
    }
    this.openPhase();
    return events;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.locks = {};
    this.botAt = {};
    this.stepSeq++;
    if (this.teams) return this.endTeams(this.teams);
    // by points (ties keep seat order), then the leavers, the later out first; kicked players get no place
    const still = this.alive().sort((a, b) => this.scores[b] - this.scores[a]);
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...still, ...gone];
    for (const p of still) {
      const t = this.tally(p);
      t.bestScore = Math.max(t.bestScore, this.scores[p]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the higher pooled score wins together (a team with nobody left loses); winners, the others still in, then leavers (the later out first) */
  private endTeams(teams: [string[], string[]]): GameEvent[] {
    const r = contestTeamResult(teams, this.teamScores()!, this.out, [...this.kicked]);
    this.teamWinners = this.aborted || this.closed ? [] : r.winnerIds;
    this.teamPlaces = r.places;
    const still = this.alive();
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...r.winnerIds, ...still.filter((p) => !r.winnerIds.includes(p)), ...gone];
    for (const p of still) {
      const t = this.tally(p);
      t.bestScore = Math.max(t.bestScore, this.scores[p]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.out.push(id);
    return this.dropOut(false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited stays as they were
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.out.push(id);
    return this.dropOut(true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** their pieces stay on the park (still casting shade) but earn and act no more; the phase resolves if everyone left has locked */
  private dropOut(kicked: boolean): GameEvent[] {
    this.stepSeq++;
    const left = this.alive();
    // 2v2: the game ends once a team has nobody still in
    if (this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : left.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    return this.waiting().length === 0 ? this.resolve() : [];
  }

  /** the most points among those still in; ties share */
  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    if (this.teams) return [...this.teamWinners];
    const still = this.alive();
    const best = Math.max(...still.map((p) => this.scores[p]));
    return still.filter((p) => this.scores[p] === best);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** once over: those still in by points (equal points share a place), then the leavers, the later out ranks better; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.teams) return this.teamPlaces[id] ?? null;
    const still = this.alive();
    if (still.includes(id)) return 1 + still.filter((p) => this.scores[p] > this.scores[id]).length;
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  /** the table as one member sees it: who locked, never what (only my own lock) */
  view(meId: string, seated: boolean): DhoopView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const mine = seated && this.order.includes(meId) ? this.locks[meId] : undefined;
    const last = this.last;
    return {
      seats: [...this.order],
      scores: this.teams ? Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])) : { ...this.scores },
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: this.teams ? { ...this.scores } : null,
      out: [...this.out],
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      size: this.size,
      owner: [...this.owner],
      height: [...this.height],
      sun: { ...this.sun },
      tariff: this.tariff,
      phase: Math.min(this.phase, this.phases - 1),
      phases: this.phases,
      lock: { locked: this.over ? [] : this.order.filter((p) => !!this.locks[p]), endsAt: this.over ? null : this.endsAt, now: this.now() },
      myLock: mine ? mine.map((a) => ({ kind: a.kind, cell: a.cell })) : null,
      last: last
        ? {
            phase: last.phase,
            actions: Object.fromEntries(Object.entries(last.actions).map(([id, list]) => [id, list.map((a) => ({ ...a }))])),
            income: { ...last.income },
            sold: { ...last.sold },
          }
        : null,
    };
  }
}
