import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BarsaatEvent, BetResult, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  BARSAAT_BAANDH_BLOCKS, BARSAAT_BAANDH_FIELDS, BARSAAT_BAANDH_LAST_BLOCKS, BARSAAT_BAANDH_MONSOONS, BARSAAT_BAANDH_ROUNDS,
  BARSAAT_DELTA, BARSAAT_LOCK_MS, BARSAAT_MAX_HEIGHT, BARSAAT_NADI_ROUNDS, BARSAAT_ROCK_AFTER,
  barsaatDrain, barsaatFieldWater, barsaatLevels, contestTeamResult, contestTeamTotals, contestTeams, gameOpt,
  type BarsaatAction, type BarsaatMode, type BarsaatView, type BotLevel, type Card, type GameConfig,
} from '../../types.js';
import { decide } from './brain.js';
import { baandhHeights, nadiHeights } from './map.js';

/** Barsaat's per-account counters (stats.perGame.barsaat): best score, dams built */
export type BarsaatTally = { bestScore: number; dams: number };

/** how long a reveal (the rain) shows before the next round's clock starts */
export const BARSAAT_REVEAL_MS = 2_000;
const BOT_LOCK_MIN_MS = 2_000;
const BOT_LOCK_SPAN_MS = 4_000;
const ACTS = ['dig', 'pile', 'dam'] as const;

const emptyStats = (): PlayerStats & { tallies: BarsaatTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { bestScore: 0, dams: 0 },
});

const ev = (e: BarsaatEvent): GameEvent => ({ kind: 'barsaat', ev: e });
/** points to one decimal, so equal scores really are equal */
const tenth = (x: number) => Math.round(x * 10) / 10;

type Lock = { action: BarsaatAction | null; blocks: number[]; auto: boolean };

/** Barsaat: everyone secretly reshapes one shared island each round, then the rain scores what the water does */
export class BarsaatGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams): opposite coasts or pooled fields; null in solo play */
  readonly teams: [string[], string[]] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  /** Baandh's draft only: who picks a field */
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  walkout = false;
  readonly bots: Set<string>;
  readonly mode: BarsaatMode;
  readonly size: number;
  height: number[];
  readonly coast: number[];
  readonly changes: number[];
  readonly fields: number[];
  phase: 'draft' | 'build' | 'over';
  /** Baandh's draft: seat order of the picks still to come (snake order from the starter) */
  draftQueue: string[] = [];
  starter: string;
  round = 1;
  readonly rounds: number;
  damLeft: string[];
  blocks: Record<string, number> = {};
  readonly locks = new Map<string, Lock>();
  endsAt: number | null = null;
  readonly botPlans = new Map<string, number>();
  /** each player's own points (2v2: teamScores adds partners up) */
  readonly scores: Record<string, number>;
  moves = 0;
  last: BarsaatView['last'] = null;
  winnerIds: string[] = [];
  placeRec: Record<string, number> = {};
  /** bumps on every change (timers are keyed on it) */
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
    if (n < 2 || n > 5) throw new GameError('Barsaat needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.mode = gameOpt<string>(config, 'mode') === 'baandh' ? 'baandh' : 'nadi';
    for (const id of order) this.stats.set(id, emptyStats());
    this.scores = Object.fromEntries(order.map((id) => [id, 0]));
    this.starter = order[rand(n)];
    if (this.mode === 'nadi') {
      const m = nadiHeights(n, rand);
      this.size = m.size;
      this.height = m.height;
      this.coast = m.coast;
      this.rounds = BARSAAT_NADI_ROUNDS[n];
      this.damLeft = [...order];
      this.phase = 'build';
      this.openRound(this.now());
    } else {
      const m = baandhHeights(n, rand);
      this.size = m.size;
      this.height = m.height;
      this.coast = new Array<number>(m.size * m.size).fill(-1);
      this.rounds = BARSAAT_BAANDH_ROUNDS;
      this.damLeft = [];
      this.phase = 'draft';
      this.setDraft();
    }
    this.changes = new Array<number>(this.size * this.size).fill(0);
    this.fields = new Array<number>(this.size * this.size).fill(-1);
  }

  /** read out at the start */
  get opening(): GameEvent[] {
    return [ev({ type: 'start' })];
  }

  /** Baandh's snake-order draft from the starter: forward, back, forward... */
  private setDraft(): void {
    const n = this.order.length;
    const at = this.order.indexOf(this.starter);
    const fwd = Array.from({ length: n }, (_, k) => this.order[(at + k) % n]);
    this.draftQueue = [];
    for (let k = 0; k < BARSAAT_BAANDH_FIELDS[n]; k++) this.draftQueue.push(...(k % 2 === 0 ? fwd : [...fwd].reverse()));
    this.turnId = this.draftQueue[0];
  }

  /** Play again: the worst place last game starts (Baandh's draft) */
  startWith(id: string): void {
    if (this.moves > 0 || this.over || !this.order.includes(id)) return;
    this.starter = id;
    if (this.mode === 'baandh') this.setDraft();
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

  private tallyOf(id: string): BarsaatTally {
    return this.stats.get(id)!.tallies as BarsaatTally;
  }

  isRock(cell: number): boolean {
    return this.mode === 'nadi' && this.changes[cell] >= BARSAAT_ROCK_AFTER;
  }

  /** what each seat's coast drains now (Nadi Chor) or the water on each seat's fields (Baandh), by seat index */
  draining(): number[] {
    if (this.mode === 'nadi') return barsaatDrain(this.height, this.coast, this.size, this.order.length).drained.map(tenth);
    return barsaatFieldWater(this.height, this.fields, this.size, this.order.length);
  }

  /** 2v2: each team's pooled points, [seats 0 & 2, seats 1 & 3]; null solo */
  teamScores(): [number, number] | null {
    if (!this.teams) return null;
    const t = contestTeamTotals(this.scores, this.teams);
    return [tenth(t[0]), tenth(t[1])];
  }

  /** a player's points as shown: their own, or 2v2 their team's */
  pointsOf(id: string): number {
    const t = this.teamScores();
    return t ? t[this.teams![0].includes(id) ? 0 : 1] : this.scores[id];
  }

  /** a build round opens: its deadline, Baandh's blocks (one more for everyone tied last, unless all are tied), bots' plans */
  private openRound(from: number): void {
    this.endsAt = from + BARSAAT_LOCK_MS;
    if (this.mode === 'baandh' && this.teams) {
      // 2v2: both partners of the trailing team get the extra block; teams level: nobody does
      const t = this.teamScores()!;
      const low = t[0] === t[1] ? -1 : t[0] < t[1] ? 0 : 1;
      this.blocks = Object.fromEntries(this.order.map((id, i) => [id, i % 2 === low && !this.isOut(id) ? BARSAAT_BAANDH_LAST_BLOCKS : BARSAAT_BAANDH_BLOCKS]));
    } else if (this.mode === 'baandh') {
      const still = this.still();
      const low = Math.min(...still.map((id) => this.scores[id]));
      const allTied = still.every((id) => this.scores[id] === low);
      this.blocks = Object.fromEntries(this.order.map((id) => [id, !allTied && still.includes(id) && this.scores[id] === low ? BARSAAT_BAANDH_LAST_BLOCKS : BARSAAT_BAANDH_BLOCKS]));
    }
    this.botPlans.clear();
    for (const id of this.order) if (this.bots.has(id) && this.inPlay(id)) this.botPlans.set(id, from + BOT_LOCK_MIN_MS + Math.round(this.jitter() * BOT_LOCK_SPAN_MS));
  }

  /** the next timed build step: a bot locks, or the round resolves at its deadline (the draft runs on turns) */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over || this.phase !== 'build' || this.endsAt === null) return null;
    let step: { at: number; run: () => GameEvent[] } = { at: this.endsAt, run: () => this.resolve() };
    for (const [id, at] of this.botPlans) if (at < step.at && this.inPlay(id) && !this.locks.has(id)) step = { at, run: () => this.botLock(id) };
    return step;
  }

  private botLock(id: string): GameEvent[] {
    this.botPlans.delete(id);
    if (!this.inPlay(id) || this.locks.has(id)) return [];
    const m = decide(this.view(id, true), id, (this.config.botLevel ?? 'hard') as BotLevel, this.jitter);
    return m.type === 'lock' ? this.lock(id, m) : [];
  }

  private checkSeat(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
  }

  /** checks one Nadi Chor action for a seat */
  private checkAction(id: string, a: unknown): BarsaatAction {
    const p = a && typeof a === 'object' ? (a as Record<string, unknown>) : {};
    const cell = p.cell as number;
    if (!Number.isInteger(cell) || cell < 0 || cell >= this.height.length || this.height[cell] < 0) throw new GameError('Pick a land square');
    if (this.isRock(cell)) throw new GameError('That square has turned to rock');
    if (!ACTS.includes(p.act as BarsaatAction['act'])) throw new GameError('Dig, pile or dam');
    if (p.act === 'dam' && !this.damLeft.includes(id)) throw new GameError('You have used your dam');
    return { cell, act: p.act as BarsaatAction['act'] };
  }

  /** checks a Baandh drop: exactly my blocks' count of squares on the board (repeats stack) */
  private checkBlocks(id: string, b: unknown): number[] {
    const k = this.blocks[id] ?? BARSAAT_BAANDH_BLOCKS;
    if (!Array.isArray(b) || b.length !== k) throw new GameError(`Drop ${k} mud blocks`);
    for (const c of b) if (!Number.isInteger(c) || c < 0 || c >= this.height.length) throw new GameError('Pick squares on the hillside');
    return [...(b as number[])];
  }

  /** a seat's choice for this round; final (a shared seat's first lock counts); everyone locked: the round resolves */
  lock(id: string, move: { action?: unknown; blocks?: unknown }, auto = false): GameEvent[] {
    this.checkSeat(id);
    if (this.phase !== 'build') throw new GameError('Pick your fields first');
    if (this.locks.has(id)) throw new GameError('Already locked');
    const lock: Lock = this.mode === 'nadi' ? { action: this.checkAction(id, move.action), blocks: [], auto } : { action: null, blocks: this.checkBlocks(id, move.blocks), auto };
    this.locks.set(id, lock);
    this.botPlans.delete(id);
    this.stepSeq++;
    const events = [ev({ type: 'lock', playerId: id, auto })];
    if (this.still().every((p) => this.locks.has(p))) events.push(...this.resolve());
    return events;
  }

  /** Baandh's draft: the player on turn takes a square that is not a field yet */
  field(id: string, cell: number, auto = false): GameEvent[] {
    this.checkSeat(id);
    if (this.phase !== 'draft') throw new GameError('The fields are already picked');
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (!Number.isInteger(cell) || cell < 0 || cell >= this.fields.length) throw new GameError('Pick a square on the hillside');
    if (this.fields[cell] >= 0) throw new GameError('That square is a field already');
    this.fields[cell] = this.order.indexOf(id);
    this.moves++;
    this.stepSeq++;
    this.draftQueue.shift();
    return [ev({ type: 'field', playerId: id, cell, auto }), ...this.nextPicker()];
  }

  /** the next draft pick by someone still in; once all are picked the build rounds start */
  private nextPicker(): GameEvent[] {
    while (this.draftQueue.length > 0 && this.isOut(this.draftQueue[0])) this.draftQueue.shift();
    if (this.draftQueue.length > 0) {
      this.turnId = this.draftQueue[0];
      return [];
    }
    this.turnId = null;
    this.phase = 'build';
    this.openRound(this.now());
    return [];
  }

  /** the deadline: seats still choosing get the weakest bot's choice; then every change lands and the rain falls */
  resolve(): GameEvent[] {
    if (this.over || this.phase !== 'build') return [];
    const events: GameEvent[] = [];
    for (const id of this.still()) {
      if (this.locks.has(id)) continue;
      const level: BotLevel = this.bots.has(id) ? ((this.config.botLevel ?? 'hard') as BotLevel) : 'normal';
      const m = decide(this.view(id, true), id, level, this.jitter);
      const mv: { action?: unknown; blocks?: unknown } = m.type === 'lock' ? m : {};
      this.locks.set(id, this.mode === 'nadi' ? { action: this.checkAction(id, mv.action), blocks: [], auto: true } : { action: null, blocks: this.checkBlocks(id, mv.blocks), auto: true });
      events.push(ev({ type: 'lock', playerId: id, auto: true }));
    }
    this.stepSeq++;
    const sum = new Array<number>(this.height.length).fill(0);
    const touched = new Array<number>(this.height.length).fill(0);
    const actions: Record<string, BarsaatAction | null> = {};
    const blocks: Record<string, number[]> = {};
    for (const id of this.still()) {
      const l = this.locks.get(id)!;
      actions[id] = l.action ? { ...l.action } : null;
      blocks[id] = [...l.blocks];
      if (l.action) {
        sum[l.action.cell] += BARSAAT_DELTA[l.action.act];
        touched[l.action.cell]++;
        if (l.action.act === 'dam') {
          this.damLeft = this.damLeft.filter((p) => p !== id);
          this.tallyOf(id).dams++;
        }
      }
      for (const c of l.blocks) sum[c] += 1;
    }
    this.height = this.height.map((h, i) => (h < 0 || sum[i] === 0 ? h : Math.max(0, Math.min(BARSAAT_MAX_HEIGHT, h + sum[i]))));
    // every applied action counts one change (rock after BARSAAT_ROCK_AFTER, Nadi Chor only)
    if (this.mode === 'nadi') touched.forEach((k, i) => (this.changes[i] += k));
    const monsoon = this.mode === 'baandh' ? (BARSAAT_BAANDH_MONSOONS.find((m) => m.after === this.round)?.mult ?? 0) : 1;
    const gained: Record<string, number> = Object.fromEntries(this.still().map((id) => [id, 0]));
    if (monsoon > 0) {
      const d = this.draining();
      for (const id of this.still()) {
        const g = tenth(d[this.order.indexOf(id)] * monsoon);
        gained[id] = g;
        this.scores[id] = tenth(this.scores[id] + g);
      }
    }
    this.moves++;
    this.last = { round: this.round, actions, blocks, gained, monsoon: this.mode === 'baandh' && monsoon > 0 };
    events.push(ev({ type: 'reveal', round: this.round, gained: { ...gained }, monsoon: this.mode === 'baandh' ? monsoon : 0 }));
    this.locks.clear();
    if (this.round >= this.rounds) return [...events, ...this.end()];
    this.round++;
    this.openRound(this.now() + BARSAAT_REVEAL_MS);
    return events;
  }

  /** places by points, equal points sharing one; leavers rank below everyone still in; kicked players get none */
  private end(): GameEvent[] {
    this.over = true;
    this.phase = 'over';
    this.turnId = null;
    this.endsAt = null;
    this.stepSeq++;
    this.botPlans.clear();
    this.locks.clear();
    if (this.teams) return this.endTeams();
    const s = this.scores;
    const sorted = (ids: string[]) => [...ids].sort((a, b) => s[b] - s[a] || this.order.indexOf(a) - this.order.indexOf(b));
    const still = sorted(this.still());
    const quit = sorted(this.order.filter((p) => this.forfeited.has(p)));
    this.places = [...still, ...quit];
    this.placeRec = {};
    const rank = (ids: string[], from: number) =>
      ids.forEach((id, i) => {
        const prev = ids[i - 1];
        this.placeRec[id] = prev !== undefined && s[prev] === s[id] ? this.placeRec[prev] : from + i;
      });
    rank(still, 1);
    rank(quit, still.length + 1);
    this.winnerIds = this.aborted || this.closed || still.length === 0 ? [] : still.filter((id) => this.placeRec[id] === 1);
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, s[id]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the team with more pooled points wins (places 1 and 2); winners, then the rest still in, then leavers */
  private endTeams(): GameEvent[] {
    const out = this.order.filter((id) => this.isOut(id));
    const r = contestTeamResult(this.teams!, this.teamScores()!, out, [...this.kicked]);
    this.winnerIds = this.aborted || this.closed ? [] : r.winnerIds;
    this.placeRec = r.places;
    this.places = [...r.winnerIds, ...this.still().filter((id) => !r.winnerIds.includes(id)), ...this.order.filter((id) => this.forfeited.has(id))];
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, this.scores[id]);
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

  /** a player leaves: they keep their points and their coast or fields stay (scoring nothing); the rest locked: the round resolves */
  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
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
    if (this.phase === 'draft') return this.turnId === id ? this.nextPicker() : (this.draftQueue = this.draftQueue.filter((p) => p !== id), []);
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

  /** the island is public; only my own locked choice (watchers: none) */
  view(meId: string, seated: boolean): BarsaatView {
    const me = seated && this.inPlay(meId) ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const mine = me ? this.locks.get(me) : undefined;
    const team = this.teamScores();
    return {
      seats: [...this.order],
      // 2v2: both partners show their team's pooled points
      scores: team ? Object.fromEntries(this.order.map((id) => [id, this.pointsOf(id)])) : { ...this.scores },
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: team,
      ownScores: team ? { ...this.scores } : null,
      out: this.order.filter((id) => this.isOut(id)),
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      mode: this.mode,
      size: this.size,
      height: [...this.height],
      coast: [...this.coast],
      changes: [...this.changes],
      level: barsaatLevels(this.height, this.size),
      draining: this.draining(),
      fields: [...this.fields],
      phase: this.phase,
      turnId: this.phase === 'draft' ? this.turnId : null,
      round: this.round,
      rounds: this.rounds,
      damLeft: [...this.damLeft],
      blocks: { ...this.blocks },
      lock: { locked: this.still().filter((id) => this.locks.has(id)), endsAt: this.phase === 'build' ? this.endsAt : null, now: this.now() },
      myLock: mine ? { action: mine.action ? { ...mine.action } : null, blocks: [...mine.blocks] } : null,
      last: this.last ? structuredClone(this.last) : null,
    };
  }
}
