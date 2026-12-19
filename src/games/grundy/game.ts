import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { GameEvent, GrundyEvent, MindFormatEvent } from '../../tableTypes.js';
import { gameOpt, type GameConfig, type GrundyView } from '../../types.js';
import { between, MindDuel } from '../mindkit/duel.js';

/** the coins at the start by the size option */
export const GRUNDY_SIZES: Record<string, [number, number]> = { small: [8, 12], medium: [12, 18], big: [18, 25] };
/** each starting pile of a 2 or 3 pile start has at least this many */
export const GRUNDY_MIN_START = 3;

const ev = (e: GrundyEvent): GameEvent => ({ kind: 'grundy', ev: e });

/** a pile can be split into two unequal piles */
export const splittable = (n: number): boolean => n >= 3;

/** Grundy's game: split one pile into two unequal piles; whoever has no split left loses */
export class GrundyGame extends MindDuel {
  readonly piles: number[] = [];
  last: GrundyView['last'] = null;

  constructor(order: string[], config: GameConfig, rand: RandomInt = secureRandom, botIds: string[] = []) {
    super(order, config, rand, botIds, 'Grundy Split');
    this.deal();
  }

  /** fresh piles by the size and start options */
  protected deal(): void {
    const rand = this.rand;
    const [lo, hi] = GRUNDY_SIZES[gameOpt<string>(this.config, 'size')] ?? GRUNDY_SIZES.medium;
    this.last = null;
    if (gameOpt<string>(this.config, 'start') !== 'few') {
      this.piles.splice(0, this.piles.length, between(rand, lo, hi));
      return;
    }
    const k = 2 + rand(2);
    const total = between(rand, Math.max(lo, GRUNDY_MIN_START * k), hi);
    const piles: number[] = Array(k).fill(GRUNDY_MIN_START);
    for (let left = total - GRUNDY_MIN_START * k; left > 0; left--) piles[rand(k)]++;
    this.piles.splice(0, this.piles.length, ...piles);
  }

  protected wrap(e: MindFormatEvent): GameEvent {
    return ev(e);
  }

  /** some pile can still be split */
  canSplit(): boolean {
    return this.piles.some(splittable);
  }

  split(id: string, pile: number, take: number, auto = false): GameEvent[] {
    this.check(id);
    if (!Number.isInteger(pile) || pile < 0 || pile >= this.piles.length || !splittable(this.piles[pile])) throw new GameError('Pick a pile of 3 or more coins');
    const size = this.piles[pile];
    if (!Number.isInteger(take) || take < 1 || take >= size || take * 2 === size) throw new GameError('Split it into two unequal piles');
    const a = take;
    const b = size - take;
    this.piles.splice(pile, 1, a, b);
    this.played(id);
    this.last = { seq: this.moves, playerId: id, auto, pile, a, b };
    const events = [ev({ type: 'split', playerId: id, pile, a, b, auto })];
    // the next player has no split: they lose at once
    if (this.canSplit()) return events;
    return [...events, ...this.settle(id, true)];
  }

  view(): GrundyView {
    const h = this.head();
    return {
      seats: h.seats,
      turnId: h.turnId,
      piles: [...this.piles],
      last: this.last ? { ...this.last } : null,
      moves: h.moves,
      winner: h.winner,
      places: h.places,
      ...this.sides(),
    };
  }
}
