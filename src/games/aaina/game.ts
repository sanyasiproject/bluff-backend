import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { AainaEvent, BetResult, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  AAINA_PUSH_LINES, aainaOpposite, aainaPush, aainaTrace, gameOpt, sameAainaSlot,
  type AainaMural, type AainaSide, type AainaSlot, type AainaTile, type AainaView, type Card, type GameConfig,
} from '../../types.js';
import { AAINA_LANTERNS, AAINA_SIDES, aainaSetup, litValue, muralTable, type AainaMirrors } from './core.js';

/** Aaina Mahal's per-account counters (stats.perGame.aaina) */
export type AainaTally = { lit: number; points: number; bestScore: number };

const emptyStats = (): PlayerStats & { tallies: AainaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { lit: 0, points: 0, bestScore: 0 },
});

const ev = (e: AainaEvent): GameEvent => ({ kind: 'aaina', ev: e });

const ROUNDS = [6, 8, 10];

/** Aaina Mahal: push the spare tile into a row or column; every beam that ends on a mural scores it; most points after the last round wins */
export class AainaGame implements TableGame<Card> {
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
  readonly rounds: number;
  /** AAINA_SIZE * AAINA_SIZE tiles, row-major */
  tiles: number[];
  /** the tile in hand for the player to move */
  spare: AainaTile;
  /** each seat's lantern */
  readonly lanterns: Record<string, AainaSlot>;
  murals: AainaMural[];
  readonly scores: Record<string, number>;
  /** 1-based */
  round = 1;
  /** players who have pushed this round */
  pushed: string[] = [];
  /** the far end of the last push: nobody may push there next */
  blocked: AainaSlot | null = null;
  starter: string;
  /** players out (left or kicked), first out first */
  readonly out: string[] = [];
  /** the game ended because everyone else walked out */
  walkout = false;
  /** pushes played */
  moves = 0;
  last: AainaView['last'] = null;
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
    if (order.length < 2 || order.length > 4) throw new GameError('Aaina Mahal needs 2 to 4 players');
    const rounds = Number(gameOpt<number>(config, 'rounds'));
    this.rounds = ROUNDS.includes(rounds) ? rounds : 8;
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    this.turnId = order[rand(order.length)];
    this.starter = this.turnId;
    const setup = aainaSetup(order.length, gameOpt<string>(config, 'mirrors') as AainaMirrors, rand);
    this.tiles = setup.tiles;
    this.spare = setup.spare;
    this.murals = setup.murals;
    const slots = AAINA_LANTERNS[order.length];
    this.lanterns = Object.fromEntries(order.map((id, i) => [id, { ...slots[i] }]));
    this.scores = Object.fromEntries(order.map((id) => [id, 0]));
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

  /** pushes still to come in the game, the one on turn included */
  pushesLeft(): number {
    if (this.over) return 0;
    const alive = this.alive();
    return (this.rounds - this.round) * alive.length + alive.filter((p) => !this.pushed.includes(p)).length;
  }

  /** Play again: the worst place last game starts */
  startWith(id: string): void {
    if (this.moves > 0 || this.over || !this.order.includes(id) || this.isOut(id)) return;
    this.turnId = id;
    this.starter = id;
  }

  private tally(id: string): AainaTally {
    return this.stats.get(id)!.tallies as AainaTally;
  }

  private checkTurn(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
  }

  /** checks a push without playing it */
  checkPush(side: AainaSide, index: number, tile: number): void {
    if (!AAINA_SIDES.includes(side) || !(AAINA_PUSH_LINES as readonly number[]).includes(index)) throw new GameError("That row can't be pushed");
    if (sameAainaSlot({ side, index }, this.blocked)) throw new GameError("You can't push back the line just pushed");
    const ok = this.spare === 0 ? tile === 0 : tile === 1 || tile === 2;
    if (!ok) throw new GameError("Turn the mirror or keep it: plain tiles can't turn");
  }

  /** a turn: push the spare (as it is or turned) in at a slot on a push line */
  push(id: string, side: AainaSide, index: number, tile: AainaTile, auto = false): GameEvent[] {
    this.checkTurn(id);
    this.checkPush(side, index, tile);
    const at: AainaSlot = { side, index };
    const { tiles, out } = aainaPush(this.tiles, at, tile);
    this.tiles = tiles;
    this.spare = out;
    this.blocked = aainaOpposite(at);
    const gained = this.score();
    this.moves++;
    this.pushed.push(id);
    this.turnSeq++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, at, tile, gained: { ...gained } };
    return [ev({ type: 'push', playerId: id, side, index, tile, gained, auto }), ...this.advance(id)];
  }

  /** every beam still in play that ends on a mural scores it for its lantern's owner */
  private score(): Record<string, number> {
    const table = muralTable(this.murals);
    const gained: Record<string, number> = {};
    for (const p of this.alive()) {
      const v = litValue(this.tiles, this.lanterns[p], table);
      gained[p] = v;
      if (v === 0) continue;
      this.scores[p] += v;
      const t = this.tally(p);
      t.lit++;
      t.points += v;
    }
    return gained;
  }

  /** hands the turn on from `from`; a round ends once everyone still in has pushed, the game after the last round */
  private advance(from: string): GameEvent[] {
    const alive = this.alive();
    if (alive.every((p) => this.pushed.includes(p))) {
      if (this.round >= this.rounds) return this.end();
      this.round++;
      this.pushed = [];
    }
    const n = this.order.length;
    const at = this.order.indexOf(from);
    for (let k = 1; k <= n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p)) {
        this.turnId = p;
        break;
      }
    }
    return [];
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.turnSeq++;
    this.stepSeq++;
    // by points (ties keep seat order), then the leavers, the later out first; kicked players get no place
    const still = this.alive().sort((a, b) => this.scores[b] - this.scores[a]);
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...still, ...gone];
    for (const p of still) {
      const t = this.tally(p);
      t.bestScore = Math.max(t.bestScore, this.scores[p]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.out.push(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited stays as they were
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.out.push(id);
    return this.dropOut(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  private dropOut(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    const left = this.alive();
    if (left.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    if (this.turnId !== id) return [];
    // the leaver's turn ends here
    this.turnSeq++;
    return this.advance(id);
  }

  /** the most points among those still in; ties share */
  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    const still = this.alive();
    const best = Math.max(...still.map((p) => this.scores[p]));
    return still.filter((p) => this.scores[p] === best);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** once over: those still in by points (equal points share a place), then the leavers, the later out ranks better; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    const still = this.alive();
    if (still.includes(id)) return 1 + still.filter((p) => this.scores[p] > this.scores[id]).length;
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  view(): AainaView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      seats: [...this.order],
      turnId: this.over ? null : this.turnId,
      tiles: [...this.tiles],
      spare: this.spare,
      lanterns: Object.fromEntries(this.order.map((id) => [id, { ...this.lanterns[id] }])),
      murals: this.murals.map((m) => ({ ...m })),
      beams: Object.fromEntries(this.order.map((id) => [id, aainaTrace(this.tiles, this.lanterns[id])])),
      scores: { ...this.scores },
      out: [...this.out],
      round: Math.min(this.round, this.rounds),
      rounds: this.rounds,
      blocked: this.blocked ? { ...this.blocked } : null,
      last: this.last ? { ...this.last, at: { ...this.last.at }, gained: { ...this.last.gained } } : null,
      moves: this.moves,
      over: this.over,
      places,
    };
  }
}
