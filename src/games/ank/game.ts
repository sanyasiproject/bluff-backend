import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { AnkEvent, BetResult, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  ANK_COUNT, ANK_FIRST_BONUS, ANK_LARGE, ANK_ROUNDS, ANK_SMALL, ANK_TARGET_MAX, ANK_TARGET_MIN, ankPoints, ankRun, gameOpt, MAX_SEATS,
  type AnkAnswer, type AnkError, type AnkReveal, type AnkStep, type AnkView, type BotLevel, type Card, type GameConfig,
} from '../../types.js';
import { botAnswer } from './brain.js';
import { closest, solve, stepsFor } from './solver.js';

/** Ank Nishana's per-account counters (stats.perGame.ank) */
export type AnkTally = { exacts: number; bestScore: number };

/** the pause before the numbers show, and how long a round's reveal stays up */
export const ANK_COUNTDOWN_MS = 3_000;
export const ANK_REVEAL_MS = 8_000;
/** round lengths offered (s) */
export const ANK_TIMES = [45, 60, 90] as const;

/** what players read for each refused answer */
export const ANK_ERROR_TEXT: Record<AnkError, string> = {
  index: 'Use each number once',
  negative: 'No negatives',
  fraction: 'Only whole-number division',
  steps: 'Too many steps',
};

const emptyStats = (): PlayerStats & { tallies: AnkTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { exacts: 0, bestScore: 0 },
});

const ev = (e: AnkEvent): GameEvent => ({ kind: 'ank', ev: e });

/** Ank Nishana: everyone gets the same 6 numbers and a target at once; 5 rounds; closest answers score */
export class AnkGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  readonly teams = null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  /** real-time: nobody has a turn */
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  /** the game ended because everyone else walked out */
  walkout = false;
  readonly bots: Set<string>;
  readonly rounds = ANK_ROUNDS;
  readonly roundMs: number;
  /** big numbers per round: 1, 2 or a coin flip each round */
  readonly large: 1 | 2 | 'mix';
  phase: AnkView['phase'] = 'countdown';
  round = 1;
  startsAt: number;
  endsAt: number;
  nextAt: number | null = null;
  nums: number[] = [];
  target = 0;
  /** the solver's best answer for this round (server only until the reveal) */
  best: AnkStep[] = [];
  bestValue = 0;
  /** this round's locked answers, in the order they came */
  readonly answers = new Map<string, AnkAnswer>();
  firstExact: string | null = null;
  reveal: AnkReveal | null = null;
  readonly history: AnkReveal[] = [];
  readonly scores = new Map<string, number>();
  readonly exacts = new Map<string, number>();
  readonly times = new Map<string, number>();
  /** each bot's planned answer this round and when it locks */
  readonly botPlans = new Map<string, { at: number; steps: AnkStep[]; answer: number }>();
  winnerIds: string[] = [];
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    private readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly jitter: () => number = Math.random,
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > MAX_SEATS) throw new GameError(`Ank Nishana needs 2 to ${MAX_SEATS} players`);
    this.bots = new Set(botIds);
    const t = Number(gameOpt<number>(config, 'time'));
    this.roundMs = ((ANK_TIMES as readonly number[]).includes(t) ? t : 60) * 1000;
    const big = String(gameOpt<string | number>(config, 'large'));
    this.large = big === '1' ? 1 : big === '2' ? 2 : 'mix';
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.scores.set(id, 0);
      this.exacts.set(id, 0);
      this.times.set(id, 0);
    }
    this.startsAt = this.now() + ANK_COUNTDOWN_MS;
    this.endsAt = this.startsAt + this.roundMs;
    this.draw();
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

  private tallyOf(id: string): AnkTally {
    return this.stats.get(id)!.tallies as AnkTally;
  }

  /** the round's numbers and a target the solver can reach exactly, held back until play starts */
  private draw(): void {
    for (;;) {
      const bigCount = this.large === 'mix' ? 1 + this.rand(2) : this.large;
      const bigBag = [...ANK_LARGE];
      const smallBag = [...ANK_SMALL, ...ANK_SMALL];
      const nums: number[] = [];
      for (let i = 0; i < bigCount; i++) nums.push(bigBag.splice(this.rand(bigBag.length), 1)[0]);
      while (nums.length < ANK_COUNT) nums.push(smallBag.splice(this.rand(smallBag.length), 1)[0]);
      const solved = solve(nums);
      const span = ANK_TARGET_MAX - ANK_TARGET_MIN + 1;
      let reach = false;
      for (let v = ANK_TARGET_MIN; v <= ANK_TARGET_MAX && !reach; v++) reach = solved.values.has(v);
      if (!reach) continue;
      // re-draw the target until the solver reaches it exactly
      let target = ANK_TARGET_MIN + this.rand(span);
      for (let k = 0; k < 64 && !solved.values.has(target); k++) target = ANK_TARGET_MIN + this.rand(span);
      if (!solved.values.has(target)) {
        // a rare run of misses: one of the reachable targets instead
        const ok: number[] = [];
        for (let v = ANK_TARGET_MIN; v <= ANK_TARGET_MAX; v++) if (solved.values.has(v)) ok.push(v);
        target = ok[this.rand(ok.length)];
      }
      const bestValue = closest(solved, target)!;
      this.nums = nums;
      this.target = target;
      this.bestValue = bestValue;
      this.best = stepsFor(solved, bestValue)!.steps;
      return;
    }
  }

  /** the next timed step: play starts, a bot locks, the round ends, the next round's countdown */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over) return null;
    if (this.phase === 'countdown') return { at: this.startsAt, run: () => this.startPlay() };
    if (this.phase === 'reveal') return this.nextAt === null ? null : { at: this.nextAt, run: () => this.nextRound() };
    let step: { at: number; run: () => GameEvent[] } = { at: this.endsAt, run: () => this.endRound() };
    for (const [id, plan] of this.botPlans) {
      if (plan.at < step.at && this.inPlay(id) && !this.answers.has(id)) step = { at: plan.at, run: () => this.botLock(id) };
    }
    return step;
  }

  private startPlay(): GameEvent[] {
    this.stepSeq++;
    this.phase = 'play';
    const level = (this.config.botLevel ?? 'hard') as BotLevel;
    let solved = null;
    for (const id of this.order) {
      if (!this.bots.has(id) || !this.inPlay(id)) continue;
      // bots answer from what their own view shows
      const v = this.view(id, true);
      solved ??= solve(v.nums);
      const a = botAnswer(v.nums, v.target, level, this.jitter, solved);
      this.botPlans.set(id, { at: this.startsAt + Math.round(a.share * this.roundMs), steps: a.steps, answer: a.answer });
    }
    return [ev({ type: 'round', round: this.round })];
  }

  private botLock(id: string): GameEvent[] {
    const plan = this.botPlans.get(id);
    this.botPlans.delete(id);
    if (!plan || this.phase !== 'play' || !this.inPlay(id) || this.answers.has(id)) return [];
    return this.submit(id, this.round, plan.steps, plan.answer, false);
  }

  /** locks a player's answer for the round: the steps and the index of the value they give (late: refused after endsAt) */
  submit(id: string, round: number, steps: AnkStep[], answer: number, late = true): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    const now = this.now();
    if (this.phase !== 'play' || round !== this.round || (late && now > this.endsAt)) throw new GameError('This round is over');
    if (this.answers.has(id)) throw new GameError('You already locked your answer');
    const run = ankRun(this.nums, steps);
    if (run.error) throw new GameError(ANK_ERROR_TEXT[run.error]);
    if (!Number.isInteger(answer) || answer < 0 || answer >= run.values.length) throw new GameError('Pick the number you want to give');
    const value = run.values[answer];
    const diff = Math.abs(value - this.target);
    const first = diff === 0 && this.firstExact === null;
    if (first) this.firstExact = id;
    const ms = Math.min(this.roundMs, Math.max(0, now - this.startsAt));
    this.answers.set(id, { steps: steps.map((s) => ({ a: s.a, op: s.op, b: s.b })), answer, value, diff, points: ankPoints(diff) + (first ? ANK_FIRST_BONUS : 0), first, ms });
    this.botPlans.delete(id);
    this.stepSeq++;
    const events = [ev({ type: 'lock', playerId: id })];
    // everyone still in has locked: the round ends now
    if (this.still().every((p) => this.answers.has(p))) events.push(...this.endRound());
    return events;
  }

  private endRound(): GameEvent[] {
    this.stepSeq++;
    this.botPlans.clear();
    const answers: AnkReveal['answers'] = {};
    const exact: string[] = [];
    for (const id of this.order) {
      const a = this.answers.get(id) ?? null;
      answers[id] = a ? { ...a, steps: a.steps.map((s) => ({ ...s })) } : null;
      if (a && a.diff === 0) exact.push(id);
      if (this.isOut(id)) continue;
      this.scores.set(id, this.scores.get(id)! + (a?.points ?? 0));
      this.times.set(id, this.times.get(id)! + (a ? a.ms : this.roundMs));
      if (a && a.diff === 0) {
        this.exacts.set(id, this.exacts.get(id)! + 1);
        this.tallyOf(id).exacts++;
      }
    }
    this.reveal = { round: this.round, nums: [...this.nums], target: this.target, answers, best: this.best.map((s) => ({ ...s })), bestValue: this.bestValue };
    this.history.push(structuredClone(this.reveal));
    const events = [ev({ type: 'reveal', round: this.round, firstExact: this.firstExact, exact })];
    if (this.round >= this.rounds) return [...events, ...this.end()];
    this.phase = 'reveal';
    this.nextAt = this.now() + ANK_REVEAL_MS;
    return events;
  }

  private nextRound(): GameEvent[] {
    this.stepSeq++;
    this.round++;
    this.phase = 'countdown';
    this.nextAt = null;
    this.startsAt = this.now() + ANK_COUNTDOWN_MS;
    this.endsAt = this.startsAt + this.roundMs;
    this.answers.clear();
    this.firstExact = null;
    this.draw();
    return [];
  }

  /** final order: more points, more exact answers, less total time, earlier seat */
  private rank(ids: string[]): string[] {
    const seat = (p: string) => this.order.indexOf(p);
    return [...ids].sort((a, b) => this.scores.get(b)! - this.scores.get(a)! || this.exacts.get(b)! - this.exacts.get(a)! || this.times.get(a)! - this.times.get(b)! || seat(a) - seat(b));
  }

  private end(): GameEvent[] {
    this.over = true;
    this.phase = 'over';
    this.nextAt = null;
    this.botPlans.clear();
    this.stepSeq++;
    // walk-outs rank below everyone still in; kicked players get no place
    const quit = this.order.filter((p) => this.forfeited.has(p));
    this.places = [...this.rank(this.still()), ...this.rank(quit)];
    this.winnerIds = this.aborted || this.closed || this.still().length === 0 ? [] : [this.places[0]];
    for (const id of this.order) this.tallyOf(id).bestScore = this.scores.get(id)!;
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

  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    this.botPlans.delete(id);
    const still = this.still();
    if (still.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || still.length === 0;
      this.walkout = !this.aborted;
      return this.end();
    }
    // the rest have all locked: the round ends now
    if (this.phase === 'play' && still.every((p) => this.answers.has(p))) return this.endRound();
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

  /** once over: places are never shared; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted) return null;
    const i = this.places.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  /** what one member sees: the numbers once play starts, only their own answer until the reveal (watchers: none) */
  view(meId: string, seated: boolean): AnkView {
    const me = seated && this.order.includes(meId) ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const mine = me ? this.answers.get(me) : undefined;
    const shown = this.phase !== 'countdown';
    const rec = (m: Map<string, number>) => Object.fromEntries(this.order.map((id) => [id, m.get(id)!]));
    return {
      round: this.round,
      rounds: this.rounds,
      phase: this.phase,
      time: this.roundMs / 1000,
      nums: shown ? [...this.nums] : [],
      target: shown ? this.target : 0,
      startsAt: this.startsAt,
      endsAt: this.endsAt,
      nextAt: this.nextAt,
      seats: [...this.order],
      mine: mine ? { ...mine, steps: mine.steps.map((s) => ({ ...s })) } : null,
      locked: Object.fromEntries(this.order.map((id) => [id, this.answers.has(id)])),
      reveal: this.reveal && (this.phase === 'reveal' || this.phase === 'over') ? structuredClone(this.reveal) : null,
      history: structuredClone(this.history),
      scores: rec(this.scores),
      exacts: rec(this.exacts),
      timeMs: rec(this.times),
      winner: this.winners()[0] ?? null,
      places,
      now: this.now(),
    };
  }
}
