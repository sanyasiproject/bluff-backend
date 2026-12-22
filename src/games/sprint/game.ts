import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BetResult, GameEvent, PlayerStats, SprintEvent, TableGame } from '../../tableTypes.js';
import { gameOpt, SPRINT_BACKDATE, SPRINT_COUNTDOWN_MS, SPRINT_CRUISE, SPRINT_GRACE_MS, SPRINT_LENGTHS, sprintStartCar, sprintStartLane, sprintTickAt, sprintTrack, type BotLevel, type Card, type GameConfig, type SprintCar, type SprintCarView, type SprintItem, type SprintLength, type SprintMode, type SprintView } from '../../types.js';
import { BOT_STYLES, botDrive } from './brain.js';
import { addInput, carAt, clampTick, lastControls, newTrack, rankCars, type CarTrack } from './race.js';

/** Sadak Sprint's per-account counters (stats.perGame.sprint) */
export type SprintTally = { hits: number; cans: number };

/** while racing, a timed step this often (ms): bots look ahead, finishes settle, the end is checked and views go out */
export const SPRINT_STEP_MS = 200;
/** the race stops for everyone at this many times the steps a cruising car needs */
export const SPRINT_CAP = 2.5;

const emptyStats = (): PlayerStats & { tallies: SprintTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { hits: 0, cans: 0 },
});

const ev = (e: SprintEvent): GameEvent => ({ kind: 'sprint', ev: e });

/** Sadak Sprint: a ghost race on one seeded road; the server replays every car from its inputs, so its numbers are the truth */
export class SprintGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  readonly teams = null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  /** finishing order once over (leavers last) */
  places: string[] = [];
  /** nobody has a turn: everyone drives at once */
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  phase: SprintView['phase'] = 'countdown';
  readonly seed: number;
  readonly length: number;
  readonly traffic: 'normal' | 'heavy';
  /** Normal (no cans, no Nitro) or Super powers */
  readonly mode: SprintMode;
  /** the road, built once from the seed */
  readonly items: SprintItem[];
  /** when step 0 starts (server ms) */
  startsAt: number;
  /** once the first finish settles: when the race ends for everyone (server ms) */
  endsAt: number | null = null;
  /** the server's race step as far as worked out; never goes back */
  tick = 0;
  /** when the next timed step runs (server ms) */
  nextAt: number;
  /** goes up with every timed step (not with people's inputs): drivers key their timers on it */
  stepSeq = 0;
  readonly bots: Set<string>;
  readonly level: BotLevel;
  /** each car's inputs and replay */
  readonly tracks = new Map<string, CarTrack>();
  /** finishes no input can change any more: id → the step it crossed the line */
  readonly settled = new Map<string, number>();
  /** places once the race is over (leavers after everyone, removed players none) */
  readonly placeMap = new Map<string, number>();
  /** players who walked out or were removed, first gone first */
  readonly gone: string[] = [];
  /** each bot's own number for which rows it notices too late */
  readonly botSalt = new Map<string, number>();

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly now: () => number = Date.now,
    private readonly jitter: () => number = Math.random,
  ) {
    if (order.length < 2 || order.length > 4) throw new GameError('Sadak Sprint needs 2 to 4 players');
    this.length = SPRINT_LENGTHS[gameOpt<SprintLength>(config, 'length')] ?? SPRINT_LENGTHS.normal;
    this.traffic = gameOpt<string>(config, 'traffic') === 'heavy' ? 'heavy' : 'normal';
    this.mode = gameOpt<string>(config, 'mode') === 'powers' ? 'powers' : 'normal';
    this.seed = rand(2 ** 32);
    this.items = sprintTrack(this.seed, this.length, this.traffic === 'heavy', this.mode === 'powers');
    this.startsAt = this.now() + SPRINT_COUNTDOWN_MS;
    this.nextAt = this.startsAt;
    this.bots = new Set(botIds);
    this.level = (config.botLevel ?? 'hard') as BotLevel;
    for (const [i, id] of order.entries()) {
      this.stats.set(id, emptyStats());
      this.tracks.set(id, newTrack(sprintStartCar(sprintStartLane(i, order.length), this.mode)));
      if (this.bots.has(id)) this.botSalt.set(id, rand(2 ** 31));
    }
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

  /** still on the road: seated, not gone, and no settled finish yet */
  racing(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.settled.has(id);
  }

  inPlay(id: string): boolean {
    return !this.over && this.racing(id);
  }

  /** the race stops here for everyone: SPRINT_CAP times the steps a cruising car needs */
  get capTick(): number {
    return Math.ceil((SPRINT_CAP * this.length) / SPRINT_CRUISE);
  }

  /** one car as the server last worked it out */
  car(id: string): SprintCar {
    return this.tracks.get(id)!.cur;
  }

  private tally(id: string): SprintTally {
    return this.stats.get(id)!.tallies as SprintTally;
  }

  /** the server step at `ms` while racing, never behind one already worked out */
  private advance(ms: number): number {
    if (this.phase === 'race') this.tick = Math.max(this.tick, sprintTickAt(this.startsAt, ms));
    return this.tick;
  }

  /** every car still in the race worked out to step `to` (gone cars stay where they stopped) */
  private refresh(to: number): void {
    for (const id of this.order) {
      if (this.isOut(id)) continue;
      const c = carAt(this.items, this.length, this.tracks.get(id)!, to);
      Object.assign(this.tally(id), { hits: c.hits, cans: c.cans });
    }
  }

  /** a person's controls from step `tick` on: never in the future, never before their last input, at most SPRINT_BACKDATE back */
  input(id: string, tick: number, lane: number, boost: boolean, gas = false, use = false): GameEvent[] {
    if (this.over) throw new GameError('The race is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not in this race");
    if (this.settled.has(id)) throw new GameError("You've already finished");
    const now = this.advance(this.now());
    const track = this.tracks.get(id)!;
    const at = clampTick(tick, now, track.inputs[track.inputs.length - 1]?.tick ?? 0);
    addInput(track, { tick: at, lane, boost, gas, use });
    return [ev({ type: 'input', playerId: id, tick: at })];
  }

  /** the lights go green: step 0 starts */
  go(): GameEvent[] {
    if (this.over || this.phase !== 'countdown') return [];
    const t = Math.max(this.now(), this.startsAt);
    this.phase = 'race';
    this.stepSeq++;
    this.nextAt = t + SPRINT_STEP_MS;
    this.driveBots(this.advance(t));
    return [ev({ type: 'go' })];
  }

  /** a timed step while racing: cars worked out to now, bots look ahead, old finishes placed, then the end checked */
  step(): GameEvent[] {
    if (this.over || this.phase !== 'race') return [];
    // a timer that fires a touch early counts as on time
    const t = Math.max(this.now(), this.nextAt);
    this.stepSeq++;
    this.nextAt = t + SPRINT_STEP_MS;
    const to = this.advance(t);
    this.refresh(to);
    this.driveBots(to);
    const events = this.settle(to, t);
    if (!this.order.some((id) => this.racing(id))) return [...events, ...this.end(false)];
    if ((this.endsAt !== null && t >= this.endsAt) || to >= this.capTick) return [...events, ...this.end(true)];
    return events;
  }

  /** the next timed step: the green light, or the next race step */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over) return null;
    if (this.phase === 'countdown') return { at: this.startsAt, run: () => this.go() };
    return { at: this.nextAt, run: () => this.step() };
  }

  /** each bot still racing picks its controls from its car now, dated at the server step (never back) */
  private driveBots(to: number): void {
    const style = BOT_STYLES[this.level] ?? BOT_STYLES.hard;
    for (const [id, salt] of this.botSalt) {
      if (!this.racing(id)) continue;
      const track = this.tracks.get(id)!;
      const car = carAt(this.items, this.length, track, to);
      if (car.finish !== null) continue;
      const want = botDrive(this.items, this.length, car, style, salt, this.jitter);
      const was = lastControls(track);
      // a Power press always goes in; otherwise only a change
      if (want.use || want.lane !== was.lane || want.boost !== was.boost || want.gas !== was.gas) addInput(track, { tick: to, ...want });
    }
  }

  /** finishes more than SPRINT_BACKDATE steps old are final: placed in finish order, the same step sharing */
  private settle(to: number, t: number): GameEvent[] {
    const due = this.order
      .filter((id) => this.racing(id) && this.car(id).finish !== null && to - this.car(id).finish! > SPRINT_BACKDATE)
      .sort((a, b) => this.car(a).finish! - this.car(b).finish!);
    const events: GameEvent[] = [];
    for (const id of due) {
      const finish = this.car(id).finish!;
      this.settled.set(id, finish);
      events.push(ev({ type: 'finish', playerId: id, place: this.settledPlace(id), tick: finish }));
    }
    if (due.length > 0 && this.endsAt === null) this.endsAt = t + SPRINT_GRACE_MS;
    return events;
  }

  /** a car already settled 1st while others still race (Room.firstPlaced): ending the race now can't void that win */
  firstPlaced(): boolean {
    return [...this.settled.keys()].some((id) => !this.isOut(id) && this.settledPlace(id) === 1);
  }

  /** a settled car's place: 1 + the settled cars still in the race that crossed on an earlier step */
  private settledPlace(id: string): number {
    const mine = this.settled.get(id)!;
    return 1 + [...this.settled].filter(([o, f]) => !this.isOut(o) && f < mine).length;
  }

  /** the race is over: home cars by finish step, the rest by distance, leavers after them (a later leaver higher) */
  private end(timeUp: boolean): GameEvent[] {
    this.over = true;
    this.phase = 'over';
    this.stepSeq++;
    const events: GameEvent[] = [];
    if (!this.aborted) {
      const left = this.order.filter((id) => !this.isOut(id));
      for (const [id, place] of rankCars(left.map((id): [string, SprintCar] => [id, this.car(id)]))) this.placeMap.set(id, place);
      const walked = this.gone.filter((id) => !this.kicked.has(id)).reverse();
      walked.forEach((id, i) => this.placeMap.set(id, left.length + 1 + i));
      this.places = [...this.placeMap].sort((a, b) => a[1] - b[1]).map(([id]) => id);
      // finishes not settled yet are final now: nothing can change them any more
      const late = left.filter((id) => !this.settled.has(id) && this.car(id).finish !== null).sort((a, b) => this.car(a).finish! - this.car(b).finish!);
      for (const id of late) events.push(ev({ type: 'finish', playerId: id, place: this.placeMap.get(id)!, tick: this.car(id).finish! }));
      if (timeUp && left.some((id) => this.car(id).finish === null)) events.push(ev({ type: 'timeUp' }));
    }
    return [...events, { kind: 'gameOver', loserId: null }];
  }

  /** a player walks out mid-race: their car stops where it is and they rank last; a settled finish stands */
  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id) || this.settled.has(id)) return [];
    this.stopCar(id);
    this.forfeited.add(id);
    return this.drop(id, true);
  }

  /** the host removed a player: no place, nothing won; a settled finish stands */
  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.kicked.has(id) || this.settled.has(id)) return [];
    if (!this.isOut(id)) this.stopCar(id);
    this.kicked.add(id);
    return this.drop(id, false);
  }

  /** no person is left racing: everyone still on the road is placed by where they are now */
  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    this.refresh(this.advance(this.now()));
    return this.end(false);
  }

  /** works a car out to the server step now; it stays there from then on */
  private stopCar(id: string): void {
    carAt(this.items, this.length, this.tracks.get(id)!, this.advance(this.now()));
  }

  private drop(id: string, walked: boolean): GameEvent[] {
    this.stepSeq++;
    if (!this.gone.includes(id)) this.gone.push(id);
    const left = this.order.filter((p) => !this.isOut(p));
    if (left.length >= 2) return left.some((p) => this.racing(p)) ? [] : this.end(false);
    // a walk-out hands the race to whoever is left; a kick leaves no fair winner
    if (!walked || left.length === 0) this.aborted = true;
    return this.end(false);
  }

  /** first place (shared on the same finish step, or the same distance); nobody if stopped */
  winners(): string[] {
    if (this.aborted || !this.over) return [];
    return this.order.filter((id) => !this.isOut(id) && this.placeMap.get(id) === 1);
  }

  /** everyone who didn't win (walk-outs included, removed players not) */
  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** the final place; leavers after everyone still in (a later leaver higher), removed players none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id)) return null;
    return this.placeMap.get(id) ?? null;
  }

  /** after a server restart: every car back on the line of the same road, a fresh countdown to `at` (at least SPRINT_COUNTDOWN_MS) */
  restart(at: number): void {
    if (this.over) return;
    for (const [i, id] of this.order.entries()) {
      this.tracks.set(id, newTrack(sprintStartCar(sprintStartLane(i, this.order.length), this.mode)));
      Object.assign(this.tally(id), { hits: 0, cans: 0 });
    }
    this.settled.clear();
    this.endsAt = null;
    this.tick = 0;
    this.phase = 'countdown';
    this.startsAt = Math.max(at, this.now() + SPRINT_COUNTDOWN_MS);
    this.nextAt = this.startsAt;
    this.stepSeq++;
  }

  /** the same for everyone (nothing is hidden): every car at the server step; `now` lines up the apps' clocks */
  view(): SprintView {
    if (!this.over) this.refresh(this.advance(this.now()));
    const cars: Record<string, SprintCarView> = {};
    for (const id of this.order) {
      const { next: _next, ...car } = this.car(id);
      cars[id] = car;
    }
    const places: [string, number][] = this.over ? [...this.placeMap] : [...this.settled.keys()].map((id) => [id, this.settledPlace(id)]);
    return {
      phase: this.phase,
      seed: this.seed,
      length: this.length,
      traffic: this.traffic,
      // a room saved before race types came back without one: it races as Normal
      mode: this.mode ?? 'normal',
      startsAt: this.startsAt,
      tick: this.tick,
      cars,
      start: Object.fromEntries(this.order.map((id, i) => [id, sprintStartLane(i, this.order.length)])),
      places: Object.fromEntries(places.filter(([id]) => !this.isOut(id))),
      endsAt: this.endsAt,
      now: this.now(),
    };
  }
}
