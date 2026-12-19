import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, PlayerStats, StoneRowEvent, TableGame } from '../../tableTypes.js';
import { gameOpt, type Card, type GameConfig, type StoneRowView } from '../../types.js';
import { coinMax } from '../coinrow/game.js';
import { nextIn, totalPlaces } from '../coinrow/standing.js';

/** Row of Piles' per-account counters (stats.perGame.stonerow) */
export type StoneRowTally = { coins: number; bestCoins: number };

const emptyStats = (): PlayerStats & { tallies: StoneRowTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { coins: 0, bestCoins: 0 },
});

const ev = (e: StoneRowEvent): GameEvent => ({ kind: 'stonerow', ev: e });

/** Row of Piles: take the first X piles from the left, 1 <= X <= 2M, then M = max(M, X); the most coins wins, equal totals share */
export class StoneRowGame implements TableGame<Card> {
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
  /** the piles still in the row, left to right */
  readonly row: number[];
  /** the biggest take so far (1 at the start) */
  m = 1;
  /** the move that last raised M (0: none yet) */
  mRaised = 0;
  readonly totals: Record<string, number> = {};
  /** players out (left or kicked), first out first */
  readonly out: string[] = [];
  starter: string;
  /** the game ended because everyone else walked out */
  walkout = false;
  moves = 0;
  /** bumps on every change (the turn timer's key) */
  stepSeq = 0;
  last: StoneRowView['last'] = null;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 4) throw new GameError('Row of Piles needs 2 to 4 players');
    this.bots = new Set(botIds);
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.totals[id] = 0;
    }
    const piles = Number(gameOpt<number>(config, 'piles'));
    const max = coinMax(gameOpt<string>(config, 'values'));
    this.row = Array.from({ length: [8, 10, 12].includes(piles) ? piles : 10 }, () => 1 + rand(max));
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

  /** Play again: this player takes first (before any move only) */
  startWith(id: string): void {
    if (this.moves > 0 || !this.order.includes(id) || this.isOut(id)) return;
    this.starter = id;
    this.turnId = id;
  }

  /** min(2M, piles left) */
  maxTake(): number {
    return Math.min(2 * this.m, this.row.length);
  }

  take(id: string, count: number, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    const max = this.maxTake();
    if (!Number.isInteger(count) || count < 1 || count > max) throw new GameError(max === 1 ? 'Take 1 pile' : `Take 1 to ${max} piles`);
    const values = this.row.splice(0, count);
    const sum = values.reduce((a, b) => a + b, 0);
    this.totals[id] += sum;
    (this.stats.get(id)!.tallies as StoneRowTally).coins += sum;
    this.moves++;
    if (count > this.m) {
      this.m = count;
      this.mRaised = this.moves;
    }
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, count, values: [...values] };
    const events = [ev({ type: 'take', playerId: id, count, values, auto })];
    if (this.row.length === 0) return [...events, ...this.end()];
    this.turnId = nextIn(this.order, id, (p) => this.isOut(p));
    return events;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.stepSeq++;
    const places = totalPlaces(this.order, this.out, this.kicked, this.totals);
    this.places = Object.keys(places).sort((a, b) => places[a] - places[b]);
    for (const id of this.alive()) {
      const t = this.stats.get(id)!.tallies as StoneRowTally;
      t.bestCoins = Math.max(t.bestCoins, this.totals[id]);
    }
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
      else this.walkout = true;
      return this.end();
    }
    if (this.turnId === id) this.turnId = nextIn(this.order, id, (p) => this.isOut(p));
    return [];
  }

  /** once over: by total (equal totals share), leavers below everyone still in; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    return totalPlaces(this.order, this.out, this.kicked, this.totals)[id] ?? null;
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    return this.alive().filter((id) => this.placeOf(id) === 1);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  view(): StoneRowView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      seats: [...this.order],
      turnId: this.over ? null : this.turnId,
      row: [...this.row],
      m: this.m,
      maxTake: this.over ? 0 : this.maxTake(),
      totals: { ...this.totals },
      last: this.last ? { ...this.last, values: [...this.last.values] } : null,
      moves: this.moves,
      over: this.over,
      places,
    };
  }
}
