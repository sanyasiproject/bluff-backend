import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { FibNimEvent, GameEvent, MindFormatEvent } from '../../tableTypes.js';
import { gameOpt, type FibNimView, type GameConfig } from '../../types.js';
import { between, MindDuel } from '../mindkit/duel.js';

/** the pile's coins by the coins option */
export const FIBNIM_SIZES: Record<string, [number, number]> = { small: [15, 25], medium: [25, 40], big: [40, 60] };

const ev = (e: FibNimEvent): GameEvent => ({ kind: 'fibnim', ev: e });

/** Fibonacci Nim: one pile; the first take leaves at least one coin, then each take is at most twice the last; the last coin wins */
export class FibNimGame extends MindDuel {
  coins = 0;
  /** the previous take (null before the first move) */
  lastTake: number | null = null;
  last: FibNimView['last'] = null;

  constructor(order: string[], config: GameConfig, rand: RandomInt = secureRandom, botIds: string[] = []) {
    super(order, config, rand, botIds, 'Fibonacci Nim');
    this.deal();
  }

  /** a fresh pile by the coins option; the next take is a first take again */
  protected deal(): void {
    const [lo, hi] = FIBNIM_SIZES[gameOpt<string>(this.config, 'coins')] ?? FIBNIM_SIZES.medium;
    this.coins = between(this.rand, lo, hi);
    this.lastTake = null;
    this.last = null;
  }

  protected wrap(e: MindFormatEvent): GameEvent {
    return ev(e);
  }

  /** the most the player to move may take now */
  maxTake(): number {
    if (this.over) return 0;
    return this.lastTake === null ? this.coins - 1 : Math.min(this.coins, 2 * this.lastTake);
  }

  take(id: string, count: number, auto = false): GameEvent[] {
    this.check(id);
    const max = this.maxTake();
    if (!Number.isInteger(count) || count < 1 || count > max) throw new GameError(max === 1 ? 'Take 1 coin' : `Take 1 to ${max} coins`);
    this.coins -= count;
    this.lastTake = count;
    this.played(id);
    this.last = { seq: this.moves, playerId: id, auto, count };
    const events = [ev({ type: 'take', playerId: id, count, left: this.coins, auto })];
    if (this.coins > 0) return events;
    return [...events, ...this.settle(id, true)];
  }

  view(): FibNimView {
    const h = this.head();
    return {
      seats: h.seats,
      turnId: h.turnId,
      coins: this.coins,
      maxTake: this.maxTake(),
      lastTake: this.lastTake,
      last: this.last ? { ...this.last } : null,
      moves: h.moves,
      winner: h.winner,
      places: h.places,
      ...this.sides(),
    };
  }
}
