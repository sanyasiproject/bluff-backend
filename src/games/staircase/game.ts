import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { GameEvent, MindFormatEvent, StaircaseEvent } from '../../tableTypes.js';
import { gameOpt, type GameConfig, type StaircaseView } from '../../types.js';
import { between, MindDuel } from '../mindkit/duel.js';

/** each step's coins at the start by the coins option */
export const STAIRCASE_COINS: Record<string, [number, number]> = { few: [1, 4], more: [2, 7] };

const ev = (e: StaircaseEvent): GameEvent => ({ kind: 'staircase', ev: e });

/** Staircase Nim: move coins from a step one step down (from step 1 to the ground); whoever moves last wins */
export class StaircaseGame extends MindDuel {
  /** steps[0] is step 1, the lowest */
  readonly steps: number[] = [];
  ground = 0;
  last: StaircaseView['last'] = null;

  constructor(order: string[], config: GameConfig, rand: RandomInt = secureRandom, botIds: string[] = []) {
    super(order, config, rand, botIds, 'Staircase Nim');
    this.deal();
  }

  /** fresh steps by the options, nothing on the ground */
  protected deal(): void {
    const [lo, hi] = STAIRCASE_COINS[gameOpt<string>(this.config, 'coins')] ?? STAIRCASE_COINS.few;
    const steps = Array.from({ length: gameOpt<number>(this.config, 'steps') }, () => between(this.rand, lo, hi));
    this.steps.splice(0, this.steps.length, ...steps);
    this.ground = 0;
    this.last = null;
  }

  protected wrap(e: MindFormatEvent): GameEvent {
    return ev(e);
  }

  /** step is 1-based */
  move(id: string, step: number, count: number, auto = false): GameEvent[] {
    this.check(id);
    if (!Number.isInteger(step) || step < 1 || step > this.steps.length || this.steps[step - 1] === 0) throw new GameError('Pick a step with coins');
    const max = this.steps[step - 1];
    if (!Number.isInteger(count) || count < 1 || count > max) throw new GameError(max === 1 ? 'Move 1 coin' : `Move 1 to ${max} coins`);
    this.steps[step - 1] -= count;
    if (step > 1) this.steps[step - 2] += count;
    else this.ground += count;
    this.played(id);
    this.last = { seq: this.moves, playerId: id, auto, step, count };
    const events = [ev({ type: 'move', playerId: id, step, count, auto })];
    if (this.steps.some((n) => n > 0)) return events;
    return [...events, ...this.settle(id, true)];
  }

  view(): StaircaseView {
    const h = this.head();
    return {
      seats: h.seats,
      turnId: h.turnId,
      steps: [...this.steps],
      ground: this.ground,
      last: this.last ? { ...this.last } : null,
      moves: h.moves,
      winner: h.winner,
      places: h.places,
      ...this.sides(),
    };
  }
}
