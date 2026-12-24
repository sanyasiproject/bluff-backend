import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { GameEvent, MindFormatEvent, NimEvent } from '../../tableTypes.js';
import { gameOpt, NIM_ONE_PILE_TAKE, type GameConfig, type NimView } from '../../types.js';
import { between, MindDuel } from '../mindkit/duel.js';

/** each pile's coins by the size option */
export const NIM_SIZES: Record<string, [number, number]> = { small: [1, 7], medium: [1, 12], big: [5, 20] };
/** the same for a single pile: more coins, so it lasts */
export const NIM_ONE_PILE_SIZES: Record<string, [number, number]> = { small: [10, 15], medium: [15, 25], big: [25, 40] };

const ev = (e: NimEvent): GameEvent => ({ kind: 'nim', ev: e });

/** Nim, your rules: take from one pile; the last coin wins (or loses) */
export class NimGame extends MindDuel {
  readonly piles: number[] = [];
  /** null: any number */
  readonly maxTake: number | null;
  readonly lastWins: boolean;
  last: NimView['last'] = null;

  constructor(order: string[], config: GameConfig, rand: RandomInt = secureRandom, botIds: string[] = []) {
    super(order, config, rand, botIds, 'Nim');
    const take = gameOpt<number>(config, 'take');
    this.maxTake = take > 0 ? take : gameOpt<number>(config, 'piles') === 1 ? NIM_ONE_PILE_TAKE : null;
    this.lastWins = gameOpt<string>(config, 'last') !== 'loses';
    this.deal();
  }

  /** fresh piles by the options */
  protected deal(): void {
    const count = gameOpt<number>(this.config, 'piles');
    const sizes = count === 1 ? NIM_ONE_PILE_SIZES : NIM_SIZES;
    const [lo, hi] = sizes[gameOpt<string>(this.config, 'size')] ?? sizes.medium;
    const piles = Array.from({ length: count }, () => between(this.rand, lo, hi));
    this.piles.splice(0, this.piles.length, ...piles);
    this.last = null;
  }

  protected wrap(e: MindFormatEvent): GameEvent {
    return ev(e);
  }

  /** the most that may be taken from a pile now */
  limit(pile: number): number {
    const n = this.piles[pile] ?? 0;
    return Math.min(n, this.maxTake ?? n);
  }

  take(id: string, pile: number, count: number, auto = false): GameEvent[] {
    this.check(id);
    if (!Number.isInteger(pile) || pile < 0 || pile >= this.piles.length || this.piles[pile] === 0) throw new GameError('Pick a pile with coins');
    const max = this.limit(pile);
    if (!Number.isInteger(count) || count < 1 || count > max) throw new GameError(max === 1 ? 'Take 1 coin' : `Take 1 to ${max} coins`);
    this.piles[pile] -= count;
    this.played(id);
    this.last = { seq: this.moves, playerId: id, auto, pile, count };
    const events = [ev({ type: 'take', playerId: id, pile, count, left: this.piles[pile], auto })];
    if (this.piles.some((n) => n > 0)) return events;
    return [...events, ...this.settle(id, this.lastWins)];
  }

  view(): NimView {
    const h = this.head();
    return {
      seats: h.seats,
      turnId: h.turnId,
      piles: [...this.piles],
      maxTake: this.maxTake,
      lastWins: this.lastWins,
      last: this.last ? { ...this.last } : null,
      moves: h.moves,
      winner: h.winner,
      places: h.places,
      ...this.sides(),
    };
  }
}
