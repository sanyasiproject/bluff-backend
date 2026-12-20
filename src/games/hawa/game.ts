import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BetResult, GameEvent, HawaEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  HAWA_BALLOONS, HAWA_LOCK_MS, HAWA_ROUNDS, HAWA_ROWS, HAWA_SHIFT_ROUND, contestTeamIndex, contestTeamResult, contestTeams, contestTeamTotals, hawaHolders, hawaStep,
  type BotLevel, type Card, type GameConfig, type HawaBalloon, type HawaView,
} from '../../types.js';
import { decide } from './brain.js';
import { makeMap } from './map.js';

/** Hawa Ka Rukh's per-account counters (stats.perGame.hawa): best score, village-rounds held */
export type HawaTally = { bestScore: number; held: number };

/** how long a reveal shows before the next round's clock starts counting (locks are taken at once) */
export const HAWA_REVEAL_MS = 1_500;
/** bots lock this long after a round opens (a random share of the span on top) */
const BOT_LOCK_MIN_MS = 1_500;
const BOT_LOCK_SPAN_MS = 2_500;

const emptyStats = (): PlayerStats & { tallies: HawaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { bestScore: 0, held: 0 },
});

const ev = (e: HawaEvent): GameEvent => ({ kind: 'hawa', ev: e });

/** Hawa Ka Rukh: every round each seat sets up, hold or down per balloon at once; the wind of the new layer carries it; villages score for the nearest balloon */
export class HawaGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams); null solo */
  readonly teams: [string[], string[]] | null;
  /** 2v2: each seat index's team, the hawaHolders team argument; null solo */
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
  /** the game ended because everyone else walked out */
  walkout = false;
  readonly bots: Set<string>;
  readonly rows = HAWA_ROWS;
  readonly cols: number;
  readonly sector: number;
  readonly per: number;
  readonly wind: [number, number][][];
  readonly villages: { cell: number; value: number }[];
  balloons: HawaBalloon[];
  readonly rounds = HAWA_ROUNDS;
  round = 1;
  holders: number[];
  /** this round's sets by seat (not locked) */
  readonly drafts = new Map<string, number[]>();
  /** this round's locked choices */
  readonly locks = new Map<string, { d: number[]; auto: boolean }>();
  /** when the round resolves anyway */
  endsAt: number;
  /** when each bot locks this round */
  readonly botPlans = new Map<string, number>();
  readonly scores = new Map<string, number>();
  /** rounds resolved */
  moves = 0;
  last: HawaView['last'] = null;
  winnerIds: string[] = [];
  /** finishing place by player once over (ties share) */
  placeRec: Record<string, number> = {};
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    private readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly jitter: () => number = Math.random,
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Hawa Ka Rukh needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.team = contestTeamIndex(config.teams, order.length);
    const map = makeMap(order.length, rand);
    this.cols = map.cols;
    this.sector = map.sector;
    this.wind = map.wind;
    this.villages = map.villages;
    this.balloons = map.balloons;
    this.per = HAWA_BALLOONS[order.length] ?? 2;
    this.holders = hawaHolders(this.villages, this.balloons, this.cols, this.team);
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.scores.set(id, 0);
    }
    this.endsAt = this.now() + HAWA_LOCK_MS;
    this.planBots(this.now());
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

  /** players still in, in seat order */
  still(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** 2v2: each team's pooled score [seats 0 & 2, seats 1 & 3]; null solo */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(Object.fromEntries(this.scores), this.teams) : null;
  }

  /** the score the table shows: 2v2, the player's team's pooled score; solo, their own */
  scoreOf(id: string): number {
    const t = this.teamScores();
    if (!t || !this.teams) return this.scores.get(id) ?? 0;
    return t[this.teams[0].includes(id) ? 0 : 1];
  }

  private tallyOf(id: string): HawaTally {
    return this.stats.get(id)!.tallies as HawaTally;
  }

  private planBots(from: number): void {
    this.botPlans.clear();
    for (const id of this.order) if (this.bots.has(id) && this.inPlay(id)) this.botPlans.set(id, from + BOT_LOCK_MIN_MS + Math.round(this.jitter() * BOT_LOCK_SPAN_MS));
  }

  /** the next timed step: a bot locks, or the round resolves at its deadline */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over) return null;
    let step: { at: number; run: () => GameEvent[] } = { at: this.endsAt, run: () => this.resolve() };
    for (const [id, at] of this.botPlans) {
      if (at < step.at && this.inPlay(id) && !this.locks.has(id)) step = { at, run: () => this.botLock(id) };
    }
    return step;
  }

  private botLock(id: string): GameEvent[] {
    this.botPlans.delete(id);
    if (!this.inPlay(id) || this.locks.has(id)) return [];
    const level = (this.config.botLevel ?? 'hard') as BotLevel;
    const m = decide(this.view(id, true), id, level, this.jitter);
    return this.lock(id, m.type === 'lock' ? m.d : undefined, false);
  }

  private check(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.locks.has(id)) throw new GameError('Already locked');
  }

  private choice(d: unknown): -1 | 0 | 1 {
    if (d !== -1 && d !== 0 && d !== 1) throw new GameError('Pick up, hold or down');
    return d;
  }

  /** one balloon's choice for this round, not locked (a partner sees it and may fly the other) */
  set(id: string, balloon: number, d: number): GameEvent[] {
    this.check(id);
    if (!Number.isInteger(balloon) || balloon < 0 || balloon >= this.per) throw new GameError('Pick one of your balloons');
    const draft = this.drafts.get(id) ?? new Array<number>(this.per).fill(0);
    draft[balloon] = this.choice(d);
    this.drafts.set(id, draft);
    this.stepSeq++;
    return [];
  }

  /** locks a seat's choices for the round (d overrides the sets; unset balloons hold); everyone locked: the round resolves */
  lock(id: string, d?: readonly number[], auto = false): GameEvent[] {
    this.check(id);
    let pick: number[];
    if (d !== undefined) {
      if (!Array.isArray(d) || d.length !== this.per) throw new GameError(`Pick a choice for each of your ${this.per} balloons`);
      pick = d.map((x) => this.choice(x));
    } else pick = [...(this.drafts.get(id) ?? new Array<number>(this.per).fill(0))];
    this.locks.set(id, { d: pick, auto });
    this.botPlans.delete(id);
    this.stepSeq++;
    const events = [ev({ type: 'lock', playerId: id, auto })];
    if (this.still().every((p) => this.locks.has(p))) events.push(...this.resolve());
    return events;
  }

  /** the deadline: seats still choosing get their sets, or with none the weakest bot's choice; then every balloon moves and villages score */
  resolve(): GameEvent[] {
    if (this.over) return [];
    const events: GameEvent[] = [];
    for (const id of this.still()) {
      if (this.locks.has(id)) continue;
      const draft = this.drafts.get(id);
      // a bot that missed its plan plays its own level; a person's stand-in is the weakest bot
      const level: BotLevel = this.bots.has(id) ? ((this.config.botLevel ?? 'hard') as BotLevel) : 'normal';
      const d = draft ? [...draft] : (decide(this.view(id, true), id, level, this.jitter) as { d: number[] }).d;
      this.locks.set(id, { d, auto: true });
      events.push(ev({ type: 'lock', playerId: id, auto: true }));
    }
    this.stepSeq++;
    const choices: Record<string, number[]> = {};
    for (const [id, l] of this.locks) choices[id] = [...l.d];
    const lost: { seat: number; k: number }[] = [];
    this.balloons = this.balloons.map((b) => {
      // blown off last round: back home on the middle layer, its choice ignored
      if (b.out) return { ...b, row: b.homeRow, col: b.homeCol, layer: 1, out: false };
      const d = this.locks.get(this.order[b.seat])?.d[b.k] ?? 0;
      const s = hawaStep(b, d, this.wind, this.round, this.cols);
      if (s.lost) lost.push({ seat: b.seat, k: b.k });
      return { ...b, row: Math.max(0, Math.min(this.rows - 1, s.row)), col: s.col, layer: s.layer, out: s.lost };
    });
    this.holders = hawaHolders(this.villages, this.balloons, this.cols, this.team);
    const gained: Record<string, number> = Object.fromEntries(this.still().map((id) => [id, 0]));
    this.holders.forEach((seat, i) => {
      if (seat < 0) return;
      const id = this.order[seat];
      if (this.isOut(id)) return;
      gained[id] += this.villages[i].value;
      this.tallyOf(id).held++;
    });
    for (const [id, g] of Object.entries(gained)) this.scores.set(id, this.scores.get(id)! + g);
    this.moves++;
    this.last = { round: this.round, choices, gained, lost };
    events.push(ev({ type: 'reveal', round: this.round, gained: { ...gained }, lost: lost.length }));
    this.locks.clear();
    this.drafts.clear();
    if (this.round >= this.rounds) return [...events, ...this.end()];
    this.round++;
    const open = this.now() + HAWA_REVEAL_MS;
    this.endsAt = open + HAWA_LOCK_MS;
    this.planBots(open);
    return events;
  }

  /** places by score, equal scores sharing one; leavers rank below everyone still in; kicked players get none */
  private end(): GameEvent[] {
    this.over = true;
    this.stepSeq++;
    this.botPlans.clear();
    this.locks.clear();
    this.drafts.clear();
    if (this.teams) return this.endTeams(this.teams);
    const byScore = (ids: string[]) => [...ids].sort((a, b) => this.scores.get(b)! - this.scores.get(a)! || this.order.indexOf(a) - this.order.indexOf(b));
    const still = byScore(this.still());
    const quit = byScore(this.order.filter((p) => this.forfeited.has(p)));
    this.places = [...still, ...quit];
    this.placeRec = {};
    const rank = (ids: string[], from: number) =>
      ids.forEach((id, i) => {
        const prev = ids[i - 1];
        this.placeRec[id] = prev !== undefined && this.scores.get(prev) === this.scores.get(id) ? this.placeRec[prev] : from + i;
      });
    rank(still, 1);
    rank(quit, still.length + 1);
    this.winnerIds = this.aborted || this.closed || still.length === 0 ? [] : still.filter((id) => this.placeRec[id] === 1);
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, this.scores.get(id)!);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the higher pooled score wins together (a team with nobody left loses); winners, the others still in, then leavers */
  private endTeams(teams: [string[], string[]]): GameEvent[] {
    const r = contestTeamResult(teams, this.teamScores()!, this.order.filter((p) => this.isOut(p)), [...this.kicked]);
    this.winnerIds = this.aborted || this.closed ? [] : r.winnerIds;
    this.placeRec = r.places;
    const still = this.still();
    this.places = [...r.winnerIds, ...still.filter((p) => !r.winnerIds.includes(p)), ...this.order.filter((p) => this.forfeited.has(p))];
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, this.scores.get(id)!);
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

  /** a player leaves: their balloons leave the sky, they keep their score; the rest locked: the round resolves now */
  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    const seat = this.order.indexOf(id);
    this.balloons = this.balloons.filter((b) => b.seat !== seat);
    this.holders = hawaHolders(this.villages, this.balloons, this.cols, this.team);
    this.botPlans.delete(id);
    this.locks.delete(id);
    this.drafts.delete(id);
    const still = this.still();
    // 2v2: the game ends once a team has nobody still in
    if (this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : still.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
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

  /** what one member sees: everything on the board; only their own seat's sets and lock (watchers: none) */
  view(meId: string, seated: boolean): HawaView {
    const me = seated && this.order.includes(meId) && !this.isOut(meId) && !this.over ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const lock = this.locks.get(me ?? '');
    return {
      seats: [...this.order],
      scores: Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])),
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: this.teams ? Object.fromEntries(this.order.map((id) => [id, this.scores.get(id)!])) : null,
      out: this.order.filter((id) => this.isOut(id)),
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      rows: this.rows,
      cols: this.cols,
      sector: this.sector,
      wind: this.wind.map((l) => l.map(([x, y]) => [x, y] as [number, number])),
      villages: this.villages.map((v) => ({ ...v })),
      balloons: this.balloons.map((b) => ({ ...b })),
      round: this.round,
      rounds: this.rounds,
      shiftRound: HAWA_SHIFT_ROUND,
      holders: [...this.holders],
      lock: { locked: this.still().filter((id) => this.locks.has(id)), endsAt: this.over ? null : this.endsAt, now: this.now() },
      myDraft: me ? [...(lock?.d ?? this.drafts.get(me) ?? new Array<number>(this.per).fill(0))] : null,
      myLock: me && lock ? [...lock.d] : null,
      last: this.last ? structuredClone(this.last) : null,
    };
  }
}
