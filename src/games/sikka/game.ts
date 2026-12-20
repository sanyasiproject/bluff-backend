import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, PlayerStats, SikkaEvent, TableGame } from '../../tableTypes.js';
import { gameOpt, MAX_SEATS, sikkaSizeOf, type Card, type GameConfig, type SikkaView } from '../../types.js';
import { dropRowOf, lengthAt, longestAt } from './core.js';

/** Sikka Line's per-account counters (stats.perGame.sikka) */
export type SikkaTally = { lines: number; blocks: number };

const emptyStats = (): PlayerStats & { tallies: SikkaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { lines: 0, blocks: 0 },
});

const ev = (e: SikkaEvent): GameEvent => ({ kind: 'sikka', ev: e });

/** Sikka Line: drop coins into columns; the first line of `line` or more of one colour wins */
export class SikkaGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** Jodi (2v2): [[A1, A2], [B1, B2]], partners share a colour */
  readonly teams: [string[], string[]] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  readonly cols: number;
  readonly rows: number;
  readonly line: number;
  readonly bots: Set<string>;
  /** -1 empty, else the colour */
  readonly cells: Int8Array;
  /** each seat's colour, in seat order */
  readonly colors: number[];
  starter: string;
  moves = 0;
  last: SikkaView['last'] = null;
  win: number[] | null = null;
  winnerIds: string[] = [];
  draw = false;
  /** the board filled up with no line */
  full = false;
  /** each colour's longest line so far */
  readonly bestOf = new Map<number, number>();
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > MAX_SEATS) throw new GameError(`Sikka Line needs 2 to ${MAX_SEATS} players`);
    this.line = Number(gameOpt<number>(config, 'line')) >= 5 ? 5 : 4;
    const jodi = !!config.teams && order.length === 4;
    this.teams = jodi ? [[order[0], order[2]], [order[1], order[3]]] : null;
    const size = sikkaSizeOf(order.length, this.line, jodi, gameOpt<string>(config, 'board') === 'big');
    this.cols = size.cols;
    this.rows = size.rows;
    this.cells = new Int8Array(this.cols * this.rows).fill(-1);
    this.colors = order.map((_, i) => (jodi ? i % 2 : i));
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    for (const c of this.colors) this.bestOf.set(c, 0);
    this.turnId = order[rand(order.length)];
    this.starter = this.turnId;
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(id: string): number {
    return -this.bestOfPlayer(id);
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

  colorOf(id: string): number {
    return this.colors[this.seatOf(id)];
  }

  bestOfPlayer(id: string): number {
    return this.bestOf.get(this.colorOf(id)) ?? 0;
  }

  /** the Jodi team (0 or 1) a player is on */
  teamOf(id: string): number {
    return this.seatOf(id) % 2;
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

  /** colours of the players still in, other than c */
  rivalColors(c: number): number[] {
    const out = new Set<number>();
    for (const id of this.order) if (!this.isOut(id) && this.colorOf(id) !== c) out.add(this.colorOf(id));
    return [...out];
  }

  /** Play again: the player who came last in this room's previous game starts (ties: the earliest seat) */
  startWith(id: string): void {
    if (this.moves > 0 || !this.order.includes(id)) return;
    this.turnId = id;
    this.starter = id;
  }

  /** drop a coin in col; auto: a stand-in drop for a player whose time ran out */
  drop(id: string, col: number, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (!Number.isInteger(col) || col < 0 || col >= this.cols) throw new GameError('Pick a column on the board');
    const row = dropRowOf(this.cells, this.cols, this.rows, col);
    if (row < 0) throw new GameError('That column is full');
    const at = row * this.cols + col;
    const c = this.colorOf(id);
    // a block: this cell would have given another colour its line on their next drop
    const blocked = this.rivalColors(c).some((o) => lengthAt(this.cells, this.cols, this.rows, at, o) >= this.line);
    const tally = this.stats.get(id)!.tallies as SikkaTally;
    if (blocked) tally.blocks++;
    this.cells[at] = c;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, col, row, auto };
    const run = longestAt(this.cells, this.cols, this.rows, at, c);
    if (run.length > (this.bestOf.get(c) ?? 0)) this.bestOf.set(c, run.length);
    const events: GameEvent[] = [ev({ type: 'drop', playerId: id, col, row, auto, blocked })];
    if (run.length >= this.line) {
      tally.lines++;
      this.win = run;
      this.winnerIds = this.teams ? this.teams[this.teamOf(id)].filter((p) => !this.isOut(p)) : [id];
      return [...events, ...this.end()];
    }
    if (this.moves === this.cells.length) {
      this.full = true;
      if (this.order.length === 2 || this.teams) this.draw = true;
      else {
        // the longest line wins, then turn order from the starter
        const s = this.seatOf(this.starter);
        const n = this.order.length;
        const ranked = this.order.filter((p) => !this.isOut(p)).sort((a, b) => this.bestOfPlayer(b) - this.bestOfPlayer(a) || ((this.seatOf(a) - s + n) % n) - ((this.seatOf(b) - s + n) % n));
        this.winnerIds = [ranked[0]];
      }
      return [...events, ...this.end()];
    }
    this.turnId = this.othersAfter(id)[0] ?? null;
    return events;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.stepSeq++;
    const still = this.order.filter((p) => !this.isOut(p));
    const w = this.winnerIds[0];
    if (w === undefined || this.teams) this.places = still;
    else {
      // the winner first, the rest by their longest line, then turn order after the winner (after the starter on a full board)
      const s = this.seatOf(this.full ? this.starter : w);
      const n = this.order.length;
      const after = (p: string) => (this.seatOf(p) - s + n) % n;
      this.places = [...still].sort((a, b) => (a === w ? -1 : b === w ? 1 : 0) || this.bestOfPlayer(b) - this.bestOfPlayer(a) || after(a) - after(b));
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.stepSeq++;
    if (this.teams) {
      // Jodi: a partner walking out ends the game; the other team wins
      this.winnerIds = this.teams[1 - this.teamOf(id)].filter((p) => !this.isOut(p));
      if (this.winnerIds.length === 0) this.aborted = true;
      return this.end();
    }
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited stays forfeited (their stake stays in the pot)
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.stepSeq++;
    return this.dropOut(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** sides still playing: players, or Jodi teams with someone left */
  private sidesLeft(): string[][] {
    if (this.teams) return this.teams.map((t) => t.filter((p) => !this.isOut(p))).filter((t) => t.length > 0);
    return this.order.filter((p) => !this.isOut(p)).map((p) => [p]);
  }

  private dropOut(id: string, kicked: boolean): GameEvent[] {
    const sides = this.sidesLeft();
    if (sides.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || sides.length === 0;
      if (!this.aborted) this.winnerIds = sides[0];
      return this.end();
    }
    if (this.turnId === id) this.turnId = this.othersAfter(id)[0] ?? null;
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

  /** winner 1; the rest by longest line then turn order; Jodi: winners 1, the others 2; a draw shares first */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.isOut(id) || !this.order.includes(id)) return null;
    if (this.draw || this.closed) return 1;
    if (this.teams) return this.winnerIds.includes(id) ? 1 : 2;
    const i = this.places.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  view(): SikkaView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      cols: this.cols,
      rows: this.rows,
      line: this.line,
      cells: Array.from(this.cells),
      seats: [...this.order],
      colors: [...this.colors],
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      starter: this.starter,
      turnId: this.over ? null : this.turnId,
      moves: this.moves,
      last: this.last ? { ...this.last } : null,
      win: this.win ? [...this.win] : null,
      winners: this.winners(),
      draw: this.draw,
      best: Object.fromEntries(this.order.map((id) => [id, this.bestOfPlayer(id)])),
      places,
    };
  }
}
