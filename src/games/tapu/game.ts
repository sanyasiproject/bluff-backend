import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, PlayerStats, TableGame, TapuEvent } from '../../tableTypes.js';
import { gameOpt, MAX_SEATS, tapuMoves, tapuSinkable, tapuSizeOf, tapuStarts, type Card, type GameConfig, type TapuView } from '../../types.js';

/** Tapu's per-account counters (stats.perGame.tapu) */
export type TapuTally = { tiles: number; trapped: number };

const emptyStats = (): PlayerStats & { tallies: TapuTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { tiles: 0, trapped: 0 },
});

const ev = (e: TapuEvent): GameEvent => ({ kind: 'tapu', ev: e });

/** Tapu: step one square, sink one empty tile; whoever can't step at the start of their turn is out, the last one left wins */
export class TapuGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  readonly teams = null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  readonly size: number;
  readonly bots: Set<string>;
  /** size × size, true while the tile is there */
  readonly tiles: boolean[];
  /** each seat's cell; -1 once off the board */
  readonly pieces: number[];
  starter: string;
  step: 'move' | 'sink' = 'move';
  /** players off the board, first out first (stuck, left or kicked) */
  readonly out: string[] = [];
  /** the place each stuck or leaving player got when they went out */
  readonly outPlace: Record<string, number> = {};
  winnerId: string | null = null;
  /** the game ended because everyone else walked out */
  walkout = false;
  /** turns played */
  moves = 0;
  last: TapuView['last'] = null;
  /** bumps when a turn ends (the turn timer's key) */
  turnSeq = 0;
  /** bumps on every change */
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > MAX_SEATS) throw new GameError(`Tapu needs 2 to ${MAX_SEATS} players`);
    this.size = tapuSizeOf(gameOpt<number>(config, 'size'), order.length);
    this.tiles = new Array<boolean>(this.size * this.size).fill(true);
    this.pieces = tapuStarts(this.size, order.length).slice(0, order.length);
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    this.turnId = order[rand(order.length)];
    this.starter = this.turnId;
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(_id: string): number {
    return 0;
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id) || this.out.includes(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  seatOf(id: string): number {
    return this.order.indexOf(id);
  }

  /** players still on the board, in seat order */
  alive(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** cells a player may step to now */
  stepsOf(id: string): number[] {
    const s = this.seatOf(id);
    return s < 0 ? [] : tapuMoves(this.tiles, this.pieces, this.size, this.pieces[s]);
  }

  /** Play again: the worst place last game starts */
  startWith(id: string): void {
    if (this.moves > 0 || this.step !== 'move' || !this.order.includes(id) || this.isOut(id)) return;
    this.turnId = id;
    this.starter = id;
  }

  private tally(id: string): TapuTally {
    return this.stats.get(id)!.tallies as TapuTally;
  }

  private checkTurn(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
  }

  private checkStep(id: string, to: number): void {
    if (this.step === 'sink') throw new GameError('Sink a tile first');
    if (!Number.isInteger(to) || !this.stepsOf(id).includes(to)) throw new GameError("You can't step there");
  }

  private doMove(id: string, to: number, auto: boolean): GameEvent {
    const s = this.seatOf(id);
    const from = this.pieces[s];
    this.pieces[s] = to;
    this.step = 'sink';
    this.stepSeq++;
    this.last = { seq: this.moves + 1, playerId: id, from, to, sunk: null, auto };
    return ev({ type: 'move', playerId: id, from, to, auto });
  }

  private canSink(at: number): boolean {
    return Number.isInteger(at) && at >= 0 && at < this.tiles.length && this.tiles[at] && !this.pieces.includes(at);
  }

  /** step 1: move the piece one square */
  move(id: string, to: number, auto = false): GameEvent[] {
    this.checkTurn(id);
    this.checkStep(id, to);
    const events = [this.doMove(id, to, auto)];
    // the tile just left is always there to sink, but stay safe
    if (tapuSinkable(this.tiles, this.pieces).length === 0) return [...events, ...this.endTurn(id)];
    return events;
  }

  /** step 2: sink one empty tile, which ends the turn */
  sink(id: string, at: number, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (this.step === 'move') throw new GameError('Step first');
    if (!this.canSink(at)) throw new GameError('Sink an empty tile');
    return [this.doSink(id, at, auto), ...this.endTurn(id)];
  }

  /** both steps at once (bots and timeouts); nothing changes unless both are fine */
  turn(id: string, to: number, sink: number, auto = false): GameEvent[] {
    this.checkTurn(id);
    this.checkStep(id, to);
    const s = this.seatOf(id);
    const from = this.pieces[s];
    // the sink is checked on the board after the step
    this.pieces[s] = to;
    const ok = this.canSink(sink);
    const none = tapuSinkable(this.tiles, this.pieces).length === 0;
    this.pieces[s] = from;
    if (!ok && !none) throw new GameError('Sink an empty tile');
    const events = [this.doMove(id, to, auto)];
    if (none) return [...events, ...this.endTurn(id)];
    return [...events, this.doSink(id, sink, auto), ...this.endTurn(id)];
  }

  private doSink(id: string, at: number, auto: boolean): GameEvent {
    this.tiles[at] = false;
    this.tally(id).tiles++;
    // a stand-in sink marks the whole turn as auto
    if (this.last) this.last = { ...this.last, sunk: at, auto: this.last.auto || auto };
    return ev({ type: 'sink', playerId: id, at, auto });
  }

  /** the turn is over: the next players who can't step go out, in turn order */
  private endTurn(id: string): GameEvent[] {
    this.moves++;
    this.turnSeq++;
    this.stepSeq++;
    this.step = 'move';
    return this.passTurn(id, id);
  }

  /** hands the turn on from `from`; outs are credited to `credit` (null: no one) */
  private passTurn(from: string, credit: string | null): GameEvent[] {
    const events: GameEvent[] = [];
    const n = this.order.length;
    const at = this.seatOf(from);
    for (let k = 1; k <= n; k++) {
      if (this.alive().length <= 1) break;
      const p = this.order[(at + k) % n];
      if (this.isOut(p)) continue;
      if (this.stepsOf(p).length > 0) {
        this.turnId = p;
        return events;
      }
      events.push(this.knockOut(p));
      if (credit) this.tally(credit).trapped++;
    }
    const left = this.alive();
    if (left.length === 1) this.winnerId = left[0];
    else this.aborted = true;
    return [...events, ...this.end()];
  }

  private knockOut(p: string): GameEvent {
    this.takeOff(p);
    const place = this.alive().length + 1;
    this.outPlace[p] = place;
    return ev({ type: 'out', playerId: p, place });
  }

  private takeOff(p: string): void {
    this.pieces[this.seatOf(p)] = -1;
    this.out.push(p);
    this.stepSeq++;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.step = 'move';
    this.turnSeq++;
    this.stepSeq++;
    // the winner, then the later out ranks better; kicked players get no place
    const ranked = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = this.winnerId ? [this.winnerId, ...ranked] : ranked;
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.takeOff(id);
    this.outPlace[id] = this.alive().length + 1;
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited or went out stays as they were
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.takeOff(id);
    return this.dropOut(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  private dropOut(id: string, kicked: boolean): GameEvent[] {
    const left = this.alive();
    if (left.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else {
        this.winnerId = left[0];
        this.walkout = true;
      }
      return this.end();
    }
    if (this.turnId !== id) return [];
    // the leaver's turn ends here (a half turn too)
    this.turnSeq++;
    this.step = 'move';
    return this.passTurn(id, null);
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed || !this.winnerId) return [];
    return [this.winnerId];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** the winner 1, then the later out ranks better; kicked players have none */  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    // closed with only bots playing: those still on the board share first
    if (this.closed) return this.isOut(id) ? null : 1;
    const i = this.places.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  view(): TapuView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const playing = !this.over && this.turnId !== null;
    return {
      size: this.size,
      tiles: [...this.tiles],
      seats: [...this.order],
      pieces: [...this.pieces],
      starter: this.starter,
      turnId: playing ? this.turnId : null,
      step: this.step,
      steps: playing && this.step === 'move' ? this.stepsOf(this.turnId!) : [],
      out: [...this.out],
      moves: this.moves,
      last: this.last ? { ...this.last } : null,
      winner: this.winners()[0] ?? null,
      places,
    };
  }
}
