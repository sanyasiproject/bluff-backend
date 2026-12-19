import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { GameEvent, MindFormatEvent, WythoffEvent } from '../../tableTypes.js';
import { gameOpt, type GameConfig, type WythoffView } from '../../types.js';
import { between, MindDuel } from '../mindkit/duel.js';

/** the most coins a pile starts with, by the size option */
export const WYTHOFF_SIZES: Record<string, number> = { small: 10, medium: 16, big: 25 };

export type WythoffFrom = 'a' | 'b' | 'both';
export const WYTHOFF_FROM: readonly WythoffFrom[] = ['a', 'b', 'both'];

const ev = (e: WythoffEvent): GameEvent => ({ kind: 'wythoff', ev: e });

/** Wythoff's game: take any number from one pile, or the same number from both; the last coin wins */
export class WythoffGame extends MindDuel {
  readonly piles: [number, number] = [0, 0];
  last: WythoffView['last'] = null;

  constructor(order: string[], config: GameConfig, rand: RandomInt = secureRandom, botIds: string[] = []) {
    super(order, config, rand, botIds, 'Wythoff');
    this.deal();
  }

  /** fresh piles by the size option */
  protected deal(): void {
    const n = WYTHOFF_SIZES[gameOpt<string>(this.config, 'size')] ?? WYTHOFF_SIZES.medium;
    this.piles[0] = between(this.rand, 1, n);
    this.piles[1] = between(this.rand, 1, n);
    this.last = null;
  }

  protected wrap(e: MindFormatEvent): GameEvent {
    return ev(e);
  }

  /** the most that may be taken this way now */
  limit(from: WythoffFrom): number {
    return from === 'a' ? this.piles[0] : from === 'b' ? this.piles[1] : Math.min(this.piles[0], this.piles[1]);
  }

  take(id: string, from: WythoffFrom, count: number, auto = false): GameEvent[] {
    this.check(id);
    if (!WYTHOFF_FROM.includes(from)) throw new GameError('Take from one pile or from both');
    const max = this.limit(from);
    if (max === 0) throw new GameError(from === 'both' ? 'Both piles need coins to take from both' : 'That pile is empty');
    if (!Number.isInteger(count) || count < 1 || count > max) throw new GameError(max === 1 ? 'Take 1 coin' : `Take 1 to ${max} coins`);
    if (from !== 'b') this.piles[0] -= count;
    if (from !== 'a') this.piles[1] -= count;
    this.played(id);
    this.last = { seq: this.moves, playerId: id, auto, from, count };
    const events = [ev({ type: 'take', playerId: id, from, count, auto })];
    if (this.piles[0] > 0 || this.piles[1] > 0) return events;
    return [...events, ...this.settle(id, true)];
  }

  view(): WythoffView {
    const h = this.head();
    return {
      seats: h.seats,
      turnId: h.turnId,
      piles: [this.piles[0], this.piles[1]],
      last: this.last ? { ...this.last } : null,
      moves: h.moves,
      winner: h.winner,
      places: h.places,
      ...this.sides(),
    };
  }
}
