import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, BingoEvent, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  BINGO_CALL_SEC, BINGO_GOAL, BINGO_MAX, bingoDoneLines, bingoFill, bingoFull, bingoPartialOk, gameOpt, MAX_SEATS,
  type BingoView, type Card, type GameConfig,
} from '../../types.js';

/** Bingo's per-account counters (stats.perGame.bingo) */
export type BingoTally = { lines: number; calls: number };

/** a Normal or Hard bot gets ready this long after the start (ms, random in the range); Expert at once */
export const BINGO_BOT_READY_MS: readonly [number, number] = [1000, 3000];

const emptyStats = (): PlayerStats & { tallies: BingoTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { lines: 0, calls: 0 },
});

const ev = (e: BingoEvent): GameEvent => ({ kind: 'bingo', ev: e });

/** Bingo: everyone arranges 1–25 in secret, then turns calling numbers; the first to 5 lines wins */
export class BingoGame implements TableGame<Card> {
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
  phase: BingoView['phase'] = 'setup';
  readonly bots: Set<string>;
  /** each player's grid (0 empty during setup) */
  readonly grids = new Map<string, number[]>();
  readonly ready = new Set<string>();
  /** when each bot gets ready (server time) */
  readonly botReadyAt = new Map<string, number>();
  readonly setupSec: number;
  readonly setupEndsAt: number;
  readonly callSec: number;
  callEndsAt: number | null = null;
  called: number[] = [];
  /** completed lines per player */
  readonly lineCount = new Map<string, number>();
  starter: string;
  last: BingoView['last'] = null;
  /** players who reached the goal on the winning call */
  bingo: string[] = [];
  winner: string | null = null;
  /** players who left or were kicked, in that order */
  readonly outOrder: string[] = [];
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > MAX_SEATS) throw new GameError(`Bingo needs 2 to ${MAX_SEATS} players`);
    const setup = Number(gameOpt<number>(config, 'setup'));
    this.setupSec = setup === 30 || setup === 90 ? setup : 60;
    this.callSec = config.turnTimer && Number(config.turnSec) > 0 ? Number(config.turnSec) : BINGO_CALL_SEC;
    this.bots = new Set(botIds.filter((b) => order.includes(b)));
    const t = this.now();
    this.setupEndsAt = t + this.setupSec * 1000;
    const [lo, hi] = BINGO_BOT_READY_MS;
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.grids.set(id, Array<number>(BINGO_MAX).fill(0));
      this.lineCount.set(id, 0);
      if (this.bots.has(id)) this.botReadyAt.set(id, config.botLevel === 'expert' ? t : t + lo + rand(hi - lo + 1));
    }
    this.starter = order[rand(order.length)];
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

  linesOf(id: string): number {
    return this.lineCount.get(id) ?? 0;
  }

  /** a player's lines just before num was called */
  linesBefore(id: string, num: number): number {
    const at = this.called.indexOf(num);
    return bingoDoneLines(this.grids.get(id) ?? [], at < 0 ? this.called : this.called.slice(0, at)).length;
  }

  /** players still in, in seat order */
  still(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** seats still playing, in turn order starting after id */
  othersAfter(id: string): string[] {
    const n = this.order.length;
    const at = this.order.indexOf(id);
    const out: string[] = [];
    for (let s = 1; s < n; s++) {
      const o = this.order[(at + s) % n];
      if (!this.isOut(o)) out.push(o);
    }
    return out;
  }

  /** Play again: the given player calls first (only before play starts) */
  startWith(id: string): void {
    if (this.phase !== 'setup' || !this.order.includes(id)) return;
    this.starter = id;
  }

  private player(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
  }

  private setupOnly(id: string): void {
    this.player(id);
    if (this.phase !== 'setup') throw new GameError('Setup is over');
    if (this.ready.has(id)) throw new GameError('Your grid is locked');
  }

  /** setup: saves my layout so far (0 empty) */
  setGrid(id: string, grid: number[]): GameEvent[] {
    this.setupOnly(id);
    if (!Array.isArray(grid) || !bingoPartialOk(grid)) throw new GameError('Put each number 1 to 25 once');
    this.grids.set(id, [...grid]);
    this.stepSeq++;
    return [];
  }

  /** setup: fills my empty cells at random */
  autoFill(id: string): GameEvent[] {
    this.setupOnly(id);
    this.grids.set(id, bingoFill(this.grids.get(id)!, this.rand));
    this.stepSeq++;
    return [];
  }

  /** setup: fills the empties and locks my grid; play starts once everyone still in is ready */
  markReady(id: string, auto = false): GameEvent[] {
    this.setupOnly(id);
    const grid = this.grids.get(id)!;
    if (!bingoFull(grid)) this.grids.set(id, bingoFill(grid, this.rand));
    this.ready.add(id);
    this.stepSeq++;
    const events = [ev({ type: 'ready', playerId: id, auto })];
    if (this.still().every((p) => this.ready.has(p))) return [...events, ...this.startPlay()];
    return events;
  }

  /** everyone ready or setup time up: grids completed at random, the starter calls first */
  startPlay(): GameEvent[] {
    if (this.phase !== 'setup' || this.over) return [];
    const events: GameEvent[] = [];
    for (const id of this.order) {
      const grid = this.grids.get(id)!;
      if (!bingoFull(grid)) this.grids.set(id, bingoFill(grid, this.rand));
      if (!this.isOut(id) && !this.ready.has(id)) {
        this.ready.add(id);
        events.push(ev({ type: 'ready', playerId: id, auto: true }));
      }
    }
    this.phase = 'play';
    if (this.isOut(this.starter)) this.starter = this.othersAfter(this.starter)[0] ?? this.starter;
    this.turnId = this.starter;
    this.stepSeq++;
    this.callEndsAt = this.now() + this.callSec * 1000;
    events.push(ev({ type: 'start', starter: this.starter }));
    return events;
  }

  /** play: call a number on my turn; auto marks a timed-out or stand-in call */
  call(id: string, num: number, auto = false): GameEvent[] {
    this.player(id);
    if (this.phase === 'setup') throw new GameError('Arrange your grid first');
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (!Number.isInteger(num) || num < 1 || num > BINGO_MAX) throw new GameError('Pick a number from 1 to 25');
    if (this.called.includes(num)) throw new GameError('That number was already called');
    this.called.push(num);
    this.stepSeq++;
    (this.stats.get(id)!.tallies as BingoTally).calls++;
    this.last = { seq: this.called.length, playerId: id, num, auto };
    for (const p of this.order) this.lineCount.set(p, bingoDoneLines(this.grids.get(p)!, this.called).length);
    const lines = Object.fromEntries(this.order.map((p) => [p, this.linesOf(p)]));
    const events: GameEvent[] = [ev({ type: 'call', playerId: id, num, lines, auto })];
    const reached = this.still().filter((p) => this.linesOf(p) >= BINGO_GOAL);
    if (reached.length > 0) {
      // the caller wins if among them, else the first after the caller in seat order
      this.bingo = reached;
      this.winner = reached.includes(id) ? id : this.othersAfter(id).find((p) => reached.includes(p))!;
      return [...events, ...this.end()];
    }
    this.turnId = this.othersAfter(id)[0] ?? null;
    this.callEndsAt = this.now() + this.callSec * 1000;
    return events;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.phase = 'over';
    this.turnId = null;
    this.callEndsAt = null;
    this.stepSeq++;
    for (const p of this.order) (this.stats.get(p)!.tallies as BingoTally).lines = this.linesOf(p);
    // winner first, then lines, then seat order after the winning caller; out players last (later out higher)
    const s = this.seatOf(this.last?.playerId ?? this.starter);
    const n = this.order.length;
    const after = (p: string) => (this.seatOf(p) - s + n) % n;
    const w = this.winner;
    const still = this.still().sort((a, b) => (a === w ? -1 : b === w ? 1 : 0) || this.linesOf(b) - this.linesOf(a) || after(a) - after(b));
    this.places = [...still, ...[...this.outOrder].reverse()];
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited stays forfeited
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.dropOut(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  private dropOut(id: string, kicked: boolean): GameEvent[] {
    this.outOrder.push(id);
    this.stepSeq++;
    const still = this.still();
    if (still.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || still.length === 0;
      if (!this.aborted) this.winner = still[0];
      return this.end();
    }
    if (this.phase === 'setup') return still.every((p) => this.ready.has(p)) ? this.startPlay() : [];
    if (this.turnId === id) {
      this.turnId = this.othersAfter(id)[0] ?? null;
      this.callEndsAt = this.now() + this.callSec * 1000;
    }
    return [];
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed || !this.winner) return [];
    return [this.winner];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** winner 1; then by lines; leavers last; a closed game shares first */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || !this.order.includes(id) || this.kicked.has(id)) return null;
    if (this.closed) return this.isOut(id) ? null : 1;
    const i = this.places.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  /** the table as one member sees it: grids stay with their owners until the game is over */
  view(meId: string, seated: boolean): BingoView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const mine = seated && this.order.includes(meId) ? [...this.grids.get(meId)!] : null;
    return {
      phase: this.phase,
      seats: [...this.order],
      setupSec: this.setupSec,
      setupEndsAt: this.setupEndsAt,
      ready: Object.fromEntries(this.order.map((id) => [id, this.ready.has(id)])),
      mine,
      grids: this.over ? Object.fromEntries(this.order.map((id) => [id, [...this.grids.get(id)!]])) : {},
      called: [...this.called],
      starter: this.starter,
      turnId: this.over ? null : this.turnId,
      callSec: this.callSec,
      callEndsAt: this.phase === 'play' ? this.callEndsAt : null,
      lines: Object.fromEntries(this.order.map((id) => [id, this.linesOf(id)])),
      last: this.last ? { ...this.last } : null,
      bingo: [...this.bingo],
      winner: this.winners()[0] ?? null,
      places,
      now: this.now(),
    };
  }
}
