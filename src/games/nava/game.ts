import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, NavaEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import { gameOpt, NAVA_ADJ, NAVA_GOTIS, NAVA_POINTS, NAVA_QUIET_LIMIT, navaMillsAt, navaMoves, navaRemovable, type Card, type GameConfig, type NavaEnd, type NavaView } from '../../types.js';
import { navaKey, type Side } from './core.js';

/** Navakankari's per-account counters (stats.perGame.nava) */
export type NavaTally = { mills: number; taken: number };

const emptyStats = (): PlayerStats & { tallies: NavaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { mills: 0, taken: 0 },
});

const ev = (e: NavaEvent): GameEvent => ({ kind: 'nava', ev: e });

/** Navakankari (nine men's morris): place 9 gotis each, then slide; a line of three takes a rival goti */
export class NavaGame implements TableGame<Card> {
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
  /** NAVA_POINTS points: -1 empty, else the seat */
  readonly cells: number[] = Array(NAVA_POINTS).fill(-1);
  /** gotis not yet placed, by seat */
  readonly inHand: [number, number] = [NAVA_GOTIS, NAVA_GOTIS];
  /** gotis taken, by seat */
  readonly taken: [number, number] = [0, 0];
  readonly flying: boolean;
  readonly double: number;
  starter: string;
  step: 'play' | 'remove' = 'play';
  removeLeft = 0;
  quiet = 0;
  moves = 0;
  stepSeq = 0;
  /** moving-phase positions (with the side to move) since the last take */
  readonly seen = new Map<string, number>();
  last: NavaView['last'] = null;
  winner: string | null = null;
  draw = false;
  end: NavaEnd | null = null;
  /** players already told they can fly */
  readonly flown: string[] = [];
  /** who could fly for the first time after step seq (for the announcer) */
  flyNote: { seq: number; ids: string[] } | null = null;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length !== 2) throw new GameError('Navakankari needs 2 players');
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    this.flying = gameOpt<boolean>(config, 'flying') !== false;
    this.double = gameOpt<number>(config, 'doubleMill') === 2 ? 2 : 1;
    this.starter = order[rand(2)];
    this.turnId = this.starter;
  }

  /** Play again: this player places first (before any step only) */
  startWith(id: string): void {
    if (this.moves > 0 || !this.order.includes(id)) return;
    this.starter = id;
    this.turnId = id;
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(_id: string): number {
    return 0;
  }

  seatOf(id: string): Side {
    return this.order.indexOf(id) === 1 ? 1 : 0;
  }

  onBoard(s: Side): number {
    let n = 0;
    for (const v of this.cells) if (v === s) n++;
    return n;
  }

  total(s: Side): number {
    return this.inHand[s] + this.onBoard(s);
  }

  /** both hands empty: the sliding phase */
  moving(): boolean {
    return this.inHand[0] === 0 && this.inHand[1] === 0;
  }

  canFly(s: Side): boolean {
    return this.flying && this.inHand[s] === 0 && this.onBoard(s) === 3;
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  private check(id: string): Side {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    return this.seatOf(id);
  }

  /** the player to move's choices for this step */
  legal(): NavaView['legal'] {
    const none = { place: [] as number[], move: [] as [number, number][], remove: [] as number[] };
    if (this.over || !this.turnId) return none;
    const s = this.seatOf(this.turnId);
    if (this.step === 'remove') return { ...none, remove: navaRemovable(this.cells, 1 - s) };
    if (this.inHand[s] > 0) return { ...none, place: this.cells.flatMap((v, i) => (v === -1 ? [i] : [])) };
    return { ...none, move: navaMoves(this.cells, s, this.canFly(s)) };
  }

  place(id: string, to: number, auto = false): GameEvent[] {
    const s = this.check(id);
    if (this.step === 'remove') throw new GameError('Take one of their gotis first');
    if (this.inHand[s] === 0) throw new GameError('Placing is over');
    if (!Number.isInteger(to) || to < 0 || to >= NAVA_POINTS || this.cells[to] !== -1) throw new GameError('Place on an empty point');
    this.cells[to] = s;
    this.inHand[s]--;
    const mills = navaMillsAt(this.cells, to).length;
    this.played(id, mills);
    this.last = { seq: this.moves, playerId: id, type: 'place', from: null, to, mills, auto };
    return this.afterPlay(id, mills, [ev({ type: 'place', playerId: id, to, mills, auto })]);
  }

  slide(id: string, from: number, to: number, auto = false): GameEvent[] {
    const s = this.check(id);
    if (this.step === 'remove') throw new GameError('Take one of their gotis first');
    if (this.inHand[s] > 0) throw new GameError('Place all your gotis first');
    const fly = this.canFly(s);
    const ok = (p: number) => Number.isInteger(p) && p >= 0 && p < NAVA_POINTS;
    if (!ok(from) || !ok(to) || this.cells[from] !== s || this.cells[to] !== -1 || (!fly && !NAVA_ADJ[from].includes(to))) {
      throw new GameError(fly ? 'Move one of your gotis to an empty point' : 'Move one of your gotis to an empty point next to it');
    }
    this.cells[from] = -1;
    this.cells[to] = s;
    this.quiet++;
    const mills = navaMillsAt(this.cells, to).length;
    this.played(id, mills);
    const flew = fly && !NAVA_ADJ[from].includes(to);
    this.last = { seq: this.moves, playerId: id, type: 'move', from, to, mills, auto };
    return this.afterPlay(id, mills, [ev({ type: 'move', playerId: id, from, to, fly: flew, mills, auto })]);
  }

  remove(id: string, at: number, auto = false): GameEvent[] {
    const s = this.check(id);
    if (this.step !== 'remove') throw new GameError('Invalid move');
    const o = (1 - s) as Side;
    if (!Number.isInteger(at) || at < 0 || at >= NAVA_POINTS || this.cells[at] !== o) throw new GameError('Pick one of their gotis');
    if (!navaRemovable(this.cells, o).includes(at)) throw new GameError('That goti is in a line of three. Take another');
    this.cells[at] = -1;
    this.taken[s]++;
    (this.stats.get(id)!.tallies as NavaTally).taken++;
    this.quiet = 0;
    this.seen.clear();
    this.moves++;
    this.stepSeq++;
    this.removeLeft--;
    this.last = { seq: this.moves, playerId: id, type: 'remove', from: null, to: at, mills: 0, auto };
    const events = [ev({ type: 'remove', playerId: id, at, victim: this.order[o], auto })];
    if (this.total(o) < 3) return [...events, ...this.finish(id, 'two')];
    if (this.removeLeft > 0 && navaRemovable(this.cells, o).length > 0) return events;
    return [...events, ...this.endTurn(id)];
  }

  /** any time during the game, not only on your turn */
  resign(id: string): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id)) throw new GameError("You're not playing this game");
    this.stepSeq++;
    const other = this.order.find((p) => p !== id)!;
    return [ev({ type: 'resign', playerId: id }), ...this.finish(other, 'resign')];
  }

  // a place or slide counted
  private played(id: string, mills: number): void {
    this.moves++;
    this.stepSeq++;
    (this.stats.get(id)!.tallies as NavaTally).mills += mills;
  }

  // a line made: the remove step, unless nothing can be taken
  private afterPlay(id: string, mills: number, events: GameEvent[]): GameEvent[] {
    const k = mills === 0 ? 0 : mills >= 2 && this.double === 2 ? 2 : 1;
    if (k > 0 && navaRemovable(this.cells, 1 - this.seatOf(id)).length > 0) {
      this.step = 'remove';
      this.removeLeft = k;
      return events;
    }
    return [...events, ...this.endTurn(id)];
  }

  // the turn passes; then the blocked, repetition and quiet checks for the one to move
  private endTurn(id: string): GameEvent[] {
    const o = (1 - this.seatOf(id)) as Side;
    this.turnId = this.order[o];
    this.step = 'play';
    this.removeLeft = 0;
    this.noteFly();
    if (!this.moving()) return [];
    if (navaMoves(this.cells, o, this.canFly(o)).length === 0) return this.finish(id, 'blocked');
    const k = navaKey(this.cells, o);
    const n = (this.seen.get(k) ?? 0) + 1;
    this.seen.set(k, n);
    if (n >= 3) return this.finish(null, 'repetition');
    if (this.quiet >= NAVA_QUIET_LIMIT) return this.finish(null, 'quiet');
    return [];
  }

  // players who can fly for the first time (moving phase)
  private noteFly(): void {
    if (!this.moving()) return;
    const ids = this.order.filter((id, s) => !this.flown.includes(id) && this.canFly(s as Side));
    if (ids.length === 0) return;
    this.flown.push(...ids);
    this.flyNote = { seq: this.stepSeq, ids };
  }

  // winner null: a draw
  private finish(winner: string | null, end: NavaEnd): GameEvent[] {
    this.winner = winner;
    this.draw = winner === null;
    this.end = end;
    return this.stop();
  }

  private stop(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.step = 'play';
    this.removeLeft = 0;
    this.stepSeq++;
    const still = this.order.filter((p) => !this.isOut(p));
    this.places = this.winner ? [this.winner, ...still.filter((p) => p !== this.winner)] : still;
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.drop(true);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.drop(false);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.stop();
  }

  // a kick leaves no fair winner; a walk-out hands the game to the other
  private drop(left: boolean): GameEvent[] {
    const still = this.order.filter((p) => !this.isOut(p));
    this.aborted = !left || still.length === 0;
    if (!this.aborted) {
      this.winner = still[0];
      this.end = 'left';
    }
    return this.stop();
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

  /** winner 1, loser 2; a draw shares first */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.isOut(id) || !this.order.includes(id)) return null;
    return !this.winner || this.winner === id ? 1 : 2;
  }

  view(): NavaView {
    const per = (f: (s: Side) => number) => Object.fromEntries(this.order.map((id, s) => [id, f(s as Side)]));
    const places: Record<string, number> = {};
    for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const legal = this.legal();
    return {
      cells: [...this.cells],
      seats: [...this.order],
      starter: this.starter,
      turnId: this.over ? null : this.turnId,
      phase: this.over ? 'over' : this.moving() ? 'move' : 'place',
      step: this.step,
      removeLeft: this.removeLeft,
      inHand: per((s) => this.inHand[s]),
      onBoard: per((s) => this.onBoard(s)),
      flying: this.flying,
      legal: { place: legal.place, move: legal.move.map(([a, b]) => [a, b] as [number, number]), remove: legal.remove },
      quiet: this.quiet,
      quietLimit: NAVA_QUIET_LIMIT,
      moves: this.moves,
      last: this.last ? { ...this.last } : null,
      taken: per((s) => this.taken[s]),
      winner: this.winner,
      draw: this.draw,
      end: this.end,
      places,
    };
  }
}
