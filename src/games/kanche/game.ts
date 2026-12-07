import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, KancheEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  KANCHE_DIRS,
  KANCHE_EMPTY,
  KANCHE_GREY,
  KANCHE_PILLAR,
  gameOpt,
  kancheEdge,
  kancheFreeEdges,
  kancheKhatra,
  kancheLocks,
  kancheLockSizeOf,
  kanchePillarsOf,
  kancheSupplyOf,
  kancheTilt,
  type Card,
  type GameConfig,
  type KancheDir,
  type KancheGrow,
  type KancheView,
} from '../../types.js';

/** Kanche Jhatka's per-account counters (stats.perGame.kanche) */
export type KancheTally = { locked: number; gifts: number; bestGroup: number };

const emptyStats = (): PlayerStats & { tallies: KancheTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { locked: 0, gifts: 0, bestGroup: 0 },
});

const ev = (e: KancheEvent): GameEvent => ({ kind: 'kanche', ev: e });

/** the biggest group of locked marbles of one colour */
export function biggestLocked(cells: readonly number[], locked: readonly boolean[], size: number, colour: number): number {
  const seen = new Uint8Array(cells.length);
  let best = 0;
  for (let s = 0; s < cells.length; s++) {
    if (seen[s] || !locked[s] || cells[s] !== colour) continue;
    let n = 0;
    const stack = [s];
    seen[s] = 1;
    while (stack.length > 0) {
      const i = stack.pop()!;
      n++;
      const r = Math.floor(i / size);
      const c = i % size;
      for (const j of [r > 0 ? i - size : -1, r < size - 1 ? i + size : -1, c > 0 ? i - 1 : -1, c < size - 1 ? i + 1 : -1]) {
        if (j >= 0 && !seen[j] && locked[j] && cells[j] === colour) {
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    best = Math.max(best, n);
  }
  return best;
}

/** Kanche Jhatka: drop a marble on an edge, tilt the tray, lock groups of your colour; most locked marbles wins */
export class KancheGame implements TableGame<Card> {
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
  /** KANCHE_PILLAR, KANCHE_EMPTY, a seat's colour or KANCHE_GREY */
  readonly cells: number[];
  readonly locked: boolean[];
  readonly lockSize: number;
  readonly grow: KancheGrow;
  readonly supply: number;
  readonly preview: boolean;
  readonly glow: boolean;
  starter: string;
  step: 'place' | 'tilt' = 'place';
  placed: number | null = null;
  round = 1;
  readonly left = new Map<string, number>();
  readonly score = new Map<string, number>();
  readonly selfLocked = new Map<string, number>();
  readonly gifted = new Map<string, number>();
  readonly lost = new Map<string, number>();
  readonly biggest = new Map<string, number>();
  readonly lastDir = new Map<string, KancheDir | null>();
  /** players who left or were removed, in the order they went */
  gone: string[] = [];
  khatra: number[] = [];
  last: KancheView['last'] = null;
  winner: string | null = null;
  /** bumps when a turn ends (the turn timer's key) */
  turnSeq = 0;
  /** bumps on every change */
  stepSeq = 0;
  tilts = 0;
  /** Aakhri Chakkar was announced */
  lastRoundSaid = false;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 4) throw new GameError('Kanche Jhatka needs 2 to 4 players');
    const opt = <T extends string | number | boolean>(id: string) => gameOpt<T>({ ...config, game: 'kanche' }, id);
    this.size = opt<number>('tray');
    const pillars = opt<boolean>('pillars');
    this.lockSize = kancheLockSizeOf(order.length, opt<string | number>('lockSize'));
    this.grow = opt<KancheGrow>('grow');
    this.supply = kancheSupplyOf(this.size, order.length, pillars, opt<string>('marbles'));
    this.preview = opt<boolean>('preview');
    this.glow = opt<boolean>('glow');
    this.cells = new Array<number>(this.size * this.size).fill(KANCHE_EMPTY);
    if (pillars) for (const i of kanchePillarsOf(this.size)) this.cells[i] = KANCHE_PILLAR;
    this.locked = new Array<boolean>(this.cells.length).fill(false);
    this.bots = new Set(botIds);
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.left.set(id, this.supply);
      for (const m of [this.score, this.selfLocked, this.gifted, this.lost, this.biggest]) m.set(id, 0);
      this.lastDir.set(id, null);
    }
    this.starter = order[rand(order.length)];
    this.beginTurn(this.starter);
  }

  /** Play again: the worst last place starts (ties: the earliest seat) */
  restartFrom(id: string): void {
    if (!this.order.includes(id) || this.tilts > 0 || this.placed !== null) return;
    this.starter = id;
    this.beginTurn(id);
    this.stepSeq++;
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(id: string): number {
    return -(this.score.get(id) ?? 0);
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  colourOf(id: string): number {
    return this.order.indexOf(id);
  }

  /** players still in, in seat order */
  active(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** the next player still in with marbles to place, after id in seat order */
  nextAfter(id: string): string | null {
    const n = this.order.length;
    const at = this.order.indexOf(id);
    for (let s = 1; s <= n; s++) {
      const o = this.order[(at + s) % n];
      if (!this.isOut(o) && (this.left.get(o) ?? 0) > 0) return o;
    }
    return null;
  }

  private refreshKhatra(): void {
    this.khatra = this.glow && !this.over ? kancheKhatra(this.cells, this.locked, this.size, this.lockSize, this.grow) : [];
  }

  /** starts id's turn; a newRound event when the last round begins */
  private beginTurn(id: string): GameEvent[] {
    this.turnId = id;
    this.placed = null;
    this.round = this.supply - (this.left.get(id) ?? 0) + 1;
    this.step = kancheFreeEdges(this.cells, this.size).length === 0 ? 'tilt' : 'place';
    this.refreshKhatra();
    if (this.round === this.supply && !this.lastRoundSaid && this.tilts > 0) {
      this.lastRoundSaid = true;
      return [{ kind: 'newRound', starterId: id }];
    }
    return [];
  }

  private checkTurn(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
  }

  /** drop this turn's marble on an empty edge cell; again in the same turn: move it */
  place(id: string, cell: number): GameEvent[] {
    this.checkTurn(id);
    if (!Number.isInteger(cell) || cell < 0 || cell >= this.cells.length || !kancheEdge(cell, this.size)) throw new GameError('Drop it on an empty edge cell');
    if (cell === this.placed) return [];
    if (this.cells[cell] !== KANCHE_EMPTY) throw new GameError('Drop it on an empty edge cell');
    if (this.placed === null) {
      if (this.step !== 'place') throw new GameError('Drop it on an empty edge cell');
      this.left.set(id, (this.left.get(id) ?? 1) - 1);
    } else this.cells[this.placed] = KANCHE_EMPTY;
    this.cells[cell] = this.colourOf(id);
    this.placed = cell;
    this.step = 'tilt';
    this.stepSeq++;
    return [ev({ type: 'place', playerId: id, cell })];
  }

  /** tip the tray: everything loose rolls, then one lock check; ends the turn */
  tilt(id: string, dir: KancheDir, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (!KANCHE_DIRS.includes(dir)) throw new GameError('Invalid move');
    const lostOne = this.placed === null;
    if (lostOne && kancheFreeEdges(this.cells, this.size).length > 0) throw new GameError('Place a marble first');
    if (lostOne) {
      // no edge cell was free: this turn's marble is lost
      this.left.set(id, (this.left.get(id) ?? 1) - 1);
      this.lost.set(id, (this.lost.get(id) ?? 0) + 1);
    }
    const t = kancheTilt(this.cells, this.locked, this.size, dir);
    for (let i = 0; i < t.cells.length; i++) this.cells[i] = t.cells[i];
    const newly = kancheLocks(this.cells, this.locked, this.size, this.lockSize, this.grow);
    const gifts: Record<string, number> = {};
    const mine = this.stats.get(id)!.tallies as KancheTally;
    for (const i of newly) {
      this.locked[i] = true;
      const owner = this.order[this.cells[i]];
      if (!owner) continue;
      this.score.set(owner, (this.score.get(owner) ?? 0) + 1);
      const theirs = this.stats.get(owner)!.tallies as KancheTally;
      theirs.locked++;
      if (owner === id) this.selfLocked.set(id, (this.selfLocked.get(id) ?? 0) + 1);
      else {
        this.gifted.set(owner, (this.gifted.get(owner) ?? 0) + 1);
        gifts[owner] = (gifts[owner] ?? 0) + 1;
        mine.gifts++;
      }
    }
    if (newly.length > 0) {
      for (const p of this.order) {
        if (this.gone.includes(p)) continue;
        const big = biggestLocked(this.cells, this.locked, this.size, this.colourOf(p));
        this.biggest.set(p, big);
        const tally = this.stats.get(p)!.tallies as KancheTally;
        tally.bestGroup = Math.max(tally.bestGroup, big);
      }
    }
    this.tilts++;
    this.turnSeq++;
    this.stepSeq++;
    const placed = this.placed;
    this.last = { seq: this.tilts, playerId: id, placed, dir, moves: t.moves, locked: newly, gifts, auto };
    this.lastDir.set(id, dir);
    const events: GameEvent[] = [ev({ type: 'tilt', playerId: id, placed, dir, moves: t.moves, locked: newly, gifts, lost: lostOne, auto })];
    const next = this.nextAfter(id);
    if (!next) return [...events, ...this.end()];
    return [...events, ...this.beginTurn(next)];
  }

  /** place and tilt in one go (bots and timeouts); cell null only when no edge cell is free, or the marble is already placed */
  turn(id: string, cell: number | null, dir: KancheDir, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (!KANCHE_DIRS.includes(dir)) throw new GameError('Invalid move');
    if (cell !== null) this.place(id, cell);
    else if (this.placed === null && this.step === 'place') throw new GameError('Drop it on an empty edge cell');
    return this.tilt(id, dir, auto);
  }

  /** finish order: score, biggest group, self-locked, fewer lost, the later seat from the starter; who left goes below, the later leaver higher */
  ranking(): string[] {
    const n = this.order.length;
    const from = this.order.indexOf(this.starter);
    const pos = (id: string) => (this.order.indexOf(id) - from + n) % n;
    const val = (m: Map<string, number>, id: string) => m.get(id) ?? 0;
    const still = this.active().sort(
      (a, b) =>
        val(this.score, b) - val(this.score, a) ||
        val(this.biggest, b) - val(this.biggest, a) ||
        val(this.selfLocked, b) - val(this.selfLocked, a) ||
        val(this.lost, a) - val(this.lost, b) ||
        pos(b) - pos(a),
    );
    return [...still, ...[...this.gone].reverse()];
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.placed = null;
    this.step = 'place';
    this.round = this.supply;
    this.khatra = [];
    this.stepSeq++;
    this.places = this.ranking();
    if (!this.aborted && !this.closed) this.winner = this.places[0] ?? null;
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.drop(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited stays forfeited (their stake stays in the pot)
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.drop(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** a seat goes: its marbles turn grey (locked ones stay as walls), its supply is dropped, its turn passes on */
  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    this.gone.push(id);
    const colour = this.colourOf(id);
    for (let i = 0; i < this.cells.length; i++) if (this.cells[i] === colour) this.cells[i] = KANCHE_GREY;
    this.left.set(id, 0);
    const still = this.active();
    if (still.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || still.length === 0;
      return this.end();
    }
    if (this.turnId !== id) {
      this.refreshKhatra();
      return [];
    }
    this.turnSeq++;
    const next = this.nextAfter(id);
    return next ? this.beginTurn(next) : this.end();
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

  /** 1..n, never shared; who left ranks below everyone who finished; a removed player has none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.closed) return 1;
    const i = this.places.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  view(): KancheView {
    const per = (m: Map<string, number>) => Object.fromEntries(this.order.map((id) => [id, m.get(id) ?? 0]));
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const last = this.last;
    return {
      size: this.size,
      cells: [...this.cells],
      locked: this.locked.flatMap((l, i) => (l ? [i] : [])),
      seats: [...this.order],
      starter: this.starter,
      turnId: this.over ? null : this.turnId,
      step: this.step,
      placed: this.placed,
      lockSize: this.lockSize,
      grow: this.grow,
      supply: this.supply,
      left: per(this.left),
      round: this.round,
      score: per(this.score),
      selfLocked: per(this.selfLocked),
      gifted: per(this.gifted),
      lost: per(this.lost),
      biggest: per(this.biggest),
      gone: [...this.gone],
      preview: this.preview,
      glow: this.glow,
      khatra: [...this.khatra],
      last: last ? { ...last, moves: last.moves.map(([a, b]) => [a, b] as [number, number]), locked: [...last.locked], gifts: { ...last.gifts } } : null,
      lastDir: Object.fromEntries(this.order.map((id) => [id, this.lastDir.get(id) ?? null])),
      winner: this.winner,
      places,
    };
  }
}
