import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, ChompEvent, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import { gameOpt, type Card, type ChompView, type GameConfig } from '../../types.js';
import { nextIn } from '../coinrow/standing.js';

/** Chomp's per-account counters (stats.perGame.chomp) */
export type ChompTally = { squares: number };

const emptyStats = (): PlayerStats & { tallies: ChompTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { squares: 0 },
});

const ev = (e: ChompEvent): GameEvent => ({ kind: 'chomp', ev: e });

/** the bar for a lobby choice: '4x5' = 4 rows, 5 columns (default '5x6') */
export function chompSize(board: unknown): { rows: number; cols: number } {
  const sizes: Record<string, [number, number]> = { '4x5': [4, 5], '5x6': [5, 6], '6x7': [6, 7], '7x8': [7, 8] };
  const [rows, cols] = sizes[String(board)] ?? sizes['5x6'];
  return { rows, cols };
}

/** only the poison square (row 0, col 0) is left */
export const onlyPoison = (widths: readonly number[]): boolean => widths[0] === 1 && widths.every((w, r) => r === 0 || w === 0);

/** squares a bite at (row, col) eats, and the widths after it */
export function bite(widths: readonly number[], row: number, col: number): { eaten: number; widths: number[] } {
  let eaten = 0;
  const next = widths.map((w, r) => {
    if (r < row || w <= col) return w;
    eaten += w - col;
    return col;
  });
  return { eaten, widths: next };
}

/** Chomp: eat a square and everything right of and below it; whoever has to eat the poison (top left) loses */
export class ChompGame implements TableGame<Card> {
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
  readonly rows: number;
  readonly cols: number;
  /** squares left in each row, row 0 first */
  widths: number[];
  /** players out (left or kicked), first out first */
  readonly out: string[] = [];
  /** who ate the poison, or walked out last */
  loser: string | null = null;
  starter: string;
  /** the game ended because everyone else walked out */
  walkout = false;
  moves = 0;
  /** bumps on every change (the turn timer's key) */
  stepSeq = 0;
  last: ChompView['last'] = null;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 4) throw new GameError('Chomp needs 2 to 4 players');
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    const { rows, cols } = chompSize(gameOpt<string>(config, 'board'));
    this.rows = rows;
    this.cols = cols;
    this.widths = new Array<number>(rows).fill(cols);
    this.starter = order[rand(order.length)];
    this.turnId = this.starter;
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

  /** players still in, in seat order */
  alive(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** Play again: this player eats first (before any move only) */
  startWith(id: string): void {
    if (this.moves > 0 || !this.order.includes(id) || this.isOut(id)) return;
    this.starter = id;
    this.turnId = id;
  }

  /** only the poison is left: the player to move has to eat it (the module's auto step) */
  poisonDue(): boolean {
    return !this.over && this.turnId !== null && onlyPoison(this.widths);
  }

  eat(id: string, row: number, col: number, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= this.rows || col < 0 || col >= this.widths[row]) {
      throw new GameError('Pick a square that is still there');
    }
    if (row === 0 && col === 0) {
      if (!onlyPoison(this.widths)) throw new GameError('The poison goes last');
      return this.eatPoison(id, auto);
    }
    const { eaten, widths } = bite(this.widths, row, col);
    this.widths = widths;
    (this.stats.get(id)!.tallies as ChompTally).squares += eaten;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, row, col, eaten };
    this.turnId = nextIn(this.order, id, (p) => this.isOut(p));
    return [ev({ type: 'eat', playerId: id, row, col, eaten, auto })];
  }

  /** the forced last bite: whoever eats the poison loses */
  eatPoison(id: string, auto = true): GameEvent[] {
    if (!this.poisonDue() || this.turnId !== id) return [];
    this.widths = this.widths.map(() => 0);
    this.loser = id;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, row: 0, col: 0, eaten: 1 };
    return [ev({ type: 'poison', playerId: id, auto }), ...this.end()];
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.stepSeq++;
    const places = this.standings();
    this.places = Object.keys(places).sort((a, b) => places[a] - places[b]);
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
    this.out.push(id);
    this.stepSeq++;
    const left = this.alive();
    if (left.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else {
        this.walkout = true;
        this.loser = id;
      }
      return this.end();
    }
    if (this.turnId === id) this.turnId = nextIn(this.order, id, (p) => this.isOut(p));
    return [];
  }

  /** everyone still in shares 1st but the poison eater (last of them); leavers below (the later out ranks better); kicked: none */
  private standings(): Record<string, number> {
    const places: Record<string, number> = {};
    const still = this.alive();
    for (const id of still) places[id] = id === this.loser ? still.length : 1;
    const leavers = [...this.out].reverse().filter((id) => !this.kicked.has(id));
    leavers.forEach((id, i) => (places[id] = still.length + 1 + i));
    return places;
  }

  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    return this.standings()[id] ?? null;
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    return this.alive().filter((id) => id !== this.loser);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  view(): ChompView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      seats: [...this.order],
      turnId: this.over ? null : this.turnId,
      rows: this.rows,
      cols: this.cols,
      widths: [...this.widths],
      last: this.last ? { ...this.last } : null,
      moves: this.moves,
      loser: this.loser,
      over: this.over,
      places,
    };
  }
}
