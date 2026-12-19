import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, PlayerStats, RastaEvent, TableGame } from '../../tableTypes.js';
import {
  RASTA_OPEN_SIDE,
  RASTA_TURN_LIMIT,
  rastaAtGoal,
  rastaCanWall,
  rastaDist,
  rastaOpen,
  rastaSideOf,
  rastaStart,
  rastaSteps,
  rastaWallFits,
  rastaWallsOf,
  type Card,
  type GameConfig,
  type RastaEnd,
  type RastaView,
  type RastaWall,
} from '../../types.js';

/** Rasta Rok's per-account counters (stats.perGame.rasta) */
export type RastaTally = { walls: number; jumps: number };

const emptyStats = (): PlayerStats & { tallies: RastaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { walls: 0, jumps: 0 },
});

const ev = (e: RastaEvent): GameEvent => ({ kind: 'rasta', ev: e });

/** Rasta Rok: race a pawn to the far side; step or place a wall each turn */
export class RastaGame implements TableGame<Card> {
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
  readonly bots: Set<string>;
  /** each seat's side (rastaSideOf) */
  readonly sides: number[];
  /** each seat's pawn cell; -1 once out */
  readonly pawns: number[];
  readonly walls: (RastaWall & { by: string })[] = [];
  /** walls each seat may still place */
  readonly wallsLeft: number[];
  /** walk-outs in the order they left */
  readonly leavers: string[] = [];
  starter: string;
  moves = 0;
  last: RastaView['last'] = null;
  winnerId: string | null = null;
  end: RastaEnd | null = null;
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 4) throw new GameError('Rasta Rok is for 2 to 4 players');
    this.bots = new Set(botIds);
    this.sides = order.map((_, i) => rastaSideOf(i, order.length));
    this.pawns = this.sides.map((s) => rastaStart(s));
    this.wallsLeft = this.sides.map((s) => rastaWallsOf(order.length, s));
    for (const id of order) this.stats.set(id, emptyStats());
    // with 3 players the open-run seat never starts
    const can = order.filter((_, i) => !this.openRun(i));
    this.turnId = can[rand(can.length)];
    this.starter = this.turnId;
  }

  /** with 3 players: the seat whose run is open (RASTA_OPEN_SIDE) */
  openRun(seat: number): boolean {
    return this.order.length === 3 && this.sides[seat] === RASTA_OPEN_SIDE;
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

  /** shortest path left for a player (pawns ignored); -1 once out */
  distOf(id: string): number {
    const s = this.seatOf(id);
    return s < 0 ? -1 : rastaDist(this.walls, this.pawns[s], this.sides[s]);
  }

  /** legal step targets for a player */
  stepsOf(id: string): number[] {
    const s = this.seatOf(id);
    return s < 0 || this.pawns[s] < 0 ? [] : rastaSteps(this.walls, this.pawns, s);
  }

  /** the player has some legal move (a step, or a wall that may go somewhere) */
  canMove(id: string): boolean {
    if (this.stepsOf(id).length > 0) return true;
    if (this.wallsLeft[this.seatOf(id)] <= 0) return false;
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) for (const o of ['h', 'v'] as const) {
      if (rastaCanWall(this.walls, { r, c, o }, this.pawns, this.sides)) return true;
    }
    return false;
  }

  /** Play again: the player who came last in this room's previous game starts */
  startWith(id: string): void {
    if (this.moves > 0 || !this.order.includes(id)) return;
    // the open-run seat never starts: the next seat does
    const s = this.seatOf(id);
    if (this.openRun(s)) id = this.order[(s + 1) % this.order.length];
    this.turnId = id;
    this.starter = id;
  }

  private check(id: string): number {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    return this.seatOf(id);
  }

  /** move the pawn to a cell from rastaSteps; auto marks a stand-in step */
  step(id: string, to: number, auto = false): GameEvent[] {
    const s = this.check(id);
    if (!Number.isInteger(to) || !rastaSteps(this.walls, this.pawns, s).includes(to)) throw new GameError("You can't step there");
    const from = this.pawns[s];
    const jump = !rastaOpen(this.walls, from).includes(to);
    this.pawns[s] = to;
    if (jump) (this.stats.get(id)!.tallies as RastaTally).jumps++;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, type: 'step', from, to, wall: null, jump, auto };
    const events = [ev({ type: 'step', playerId: id, from, to, jump, auto })];
    if (rastaAtGoal(this.sides[s], to)) {
      this.winnerId = id;
      this.end = 'goal';
      return [...events, ...this.finish()];
    }
    return [...events, ...this.afterTurn(id)];
  }

  /** place a wall; auto marks a stand-in wall */
  wall(id: string, w: RastaWall, auto = false): GameEvent[] {
    const s = this.check(id);
    if (this.wallsLeft[s] <= 0) throw new GameError('No walls left');
    const wall: RastaWall = { r: w.r, c: w.c, o: w.o };
    if (!rastaWallFits(this.walls, wall)) throw new GameError("That wall doesn't fit there");
    if (!rastaCanWall(this.walls, wall, this.pawns, this.sides)) throw new GameError('That wall would shut someone in');
    this.walls.push({ ...wall, by: id });
    this.wallsLeft[s]--;
    (this.stats.get(id)!.tallies as RastaTally).walls++;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, type: 'wall', from: null, to: null, wall: { ...wall }, jump: false, auto };
    return [ev({ type: 'wall', playerId: id, wall: { ...wall }, auto }), ...this.afterTurn(id)];
  }

  /** the turn limit, else the next player with a legal move */
  private afterTurn(id: string): GameEvent[] {
    if (this.moves >= RASTA_TURN_LIMIT) {
      this.end = 'limit';
      return this.finish();
    }
    return this.passTo(id);
  }

  /** hands the turn on; nobody able to move (never seen in play) ends it like the turn limit */
  private passTo(id: string): GameEvent[] {
    this.turnId = this.nextAfter(id);
    if (this.turnId) return [];
    this.end = 'limit';
    return this.finish();
  }

  /** the next seat still on the board that can move (a boxed-in pawn with no wall to place is skipped) */
  private nextAfter(id: string): string | null {
    const n = this.order.length;
    const at = this.seatOf(id);
    for (let k = 1; k <= n; k++) {
      const o = this.order[(at + k) % n];
      if (!this.isOut(o) && this.canMove(o)) return o;
    }
    return null;
  }

  /** seats still on the board ranked by shortest path, ties by seat order after `from` */
  private ranked(from: string): string[] {
    const n = this.order.length;
    const s = this.seatOf(from);
    const after = (p: string) => (this.seatOf(p) - s + n) % n;
    return this.order.filter((p) => !this.isOut(p)).sort((a, b) => this.distOf(a) - this.distOf(b) || after(a) - after(b));
  }

  private finish(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.stepSeq++;
    if (!this.aborted && !this.closed) {
      let still: string[] = [];
      if (this.end === 'goal' && this.winnerId) still = [this.winnerId, ...this.ranked(this.winnerId).filter((p) => p !== this.winnerId)];
      else if (this.end === 'limit') {
        still = this.ranked(this.starter);
        this.winnerId = still[0] ?? null;
      } else if (this.winnerId) still = [this.winnerId];
      // leavers last, a later leaver above an earlier one
      this.places = [...still, ...[...this.leavers].reverse()];
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.leavers.push(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.dropOut(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.finish();
  }

  private dropOut(id: string, kicked: boolean): GameEvent[] {
    // the pawn leaves the board, its walls stay
    this.pawns[this.seatOf(id)] = -1;
    this.stepSeq++;
    const left = this.order.filter((p) => !this.isOut(p));
    if (left.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || left.length === 0;
      if (!this.aborted) {
        this.winnerId = left[0];
        this.end = 'left';
      }
      return this.finish();
    }
    if (this.turnId === id) return this.passTo(id);
    return [];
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

  /** the winner 1, the rest by shortest path, leavers last; everyone still in 1 on a closed table */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.closed) return this.forfeited.has(id) ? null : 1;
    const i = this.places.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  view(): RastaView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const turn = this.over ? null : this.turnId;
    const done = this.over && !this.aborted && !this.closed;
    return {
      seats: [...this.order],
      sides: [...this.sides],
      pawns: [...this.pawns],
      walls: this.walls.map((w) => ({ ...w })),
      wallsLeft: Object.fromEntries(this.order.map((id, i) => [id, this.wallsLeft[i]])),
      starter: this.starter,
      turnId: turn,
      dist: Object.fromEntries(this.order.map((id) => [id, this.distOf(id)])),
      steps: turn ? this.stepsOf(turn) : [],
      moves: this.moves,
      last: this.last ? { ...this.last, wall: this.last.wall ? { ...this.last.wall } : null } : null,
      winner: done ? this.winnerId : null,
      end: done ? this.end : null,
      places,
    };
  }
}
