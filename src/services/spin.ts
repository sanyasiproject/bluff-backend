import { randomInt } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import type { Collections } from '../db/documents.js';
import { istDay } from '../days.js';
import { coinLedger } from './coinLedger.js';
import { ApiError } from '../http/errors.js';
import { SPIN_PRIZES, type SpinResponse } from '../types.js';
import { toPublicUser } from './users.js';

/** chance of each SPIN_PRIZES slice, out of 100 (server only): 100 coins is rarer than 250, then bigger prizes are rarer */
export const SPIN_WEIGHTS = [15, 16, 33, 12, 10, 8, 5, 1] as const;
/** small prizes (100 coins, 50 XP): this many in a row makes the next spin a lucky one */
export const SPIN_SMALL_RUN = 3;
/** a lucky spin pays at least this many coins */
export const SPIN_LUCKY_MIN = 500;
/** spins remembered per account (for no-repeat and the lucky streak) */
export const SPIN_MEMORY = 7;

const isSmall = (i: number) => {
  const p = SPIN_PRIZES[i];
  return p !== undefined && (p.kind === 'coins' ? p.amount <= 100 : p.amount <= 50);
};

/** a slice of the wheel; pick is 0-99 (tests pass their own) */
export function spinSlice(pick = randomInt(100)): number {
  let left = pick;
  for (let i = 0; i < SPIN_WEIGHTS.length; i++) {
    if (left < SPIN_WEIGHTS[i]) return i;
    left -= SPIN_WEIGHTS[i];
  }
  return 0;
}

/** today's slice from the recent ones (oldest first): never yesterday's prize again, and a 500+ coin prize after a run of small ones */
export function chooseSlice(recent: readonly number[], rand: (n: number) => number = randomInt): { index: number; lucky: boolean } {
  const tail = recent.slice(-SPIN_SMALL_RUN);
  const lucky = tail.length === SPIN_SMALL_RUN && tail.every(isSmall);
  let allowed = SPIN_PRIZES.map((_, i) => i).filter((i) => !lucky || (SPIN_PRIZES[i].kind === 'coins' && SPIN_PRIZES[i].amount >= SPIN_LUCKY_MIN));
  const last = recent[recent.length - 1];
  if (allowed.length > 1) allowed = allowed.filter((i) => i !== last);
  const total = allowed.reduce((s, i) => s + SPIN_WEIGHTS[i], 0);
  let left = rand(total);
  for (const i of allowed) {
    if (left < SPIN_WEIGHTS[i]) return { index: i, lucky };
    left -= SPIN_WEIGHTS[i];
  }
  return { index: allowed[0], lucky };
}

/** one free spin of the daily wheel per IST day: coins or bonus XP */
export class SpinService {
  constructor(private readonly cols: Collections) {}

  /** pick forces a slice by its 0-99 weight position (tests); otherwise the fair rules above choose */
  async spin(userId: ObjectId, pick?: number): Promise<SpinResponse> {
    const today = istDay();
    const before = await this.cols.users.findOne({ _id: userId }, { projection: { spinRecent: 1, lastSpinDay: 1 } });
    if (before?.lastSpinDay === today) throw new ApiError(409, 'You already spun today. Come back tomorrow');
    const { index, lucky } = pick === undefined ? chooseSlice(before?.spinRecent ?? []) : { index: spinSlice(pick), lucky: false };
    const prize = SPIN_PRIZES[index];
    const inc = prize.kind === 'coins' ? { coins: prize.amount } : { 'stats.bonusXp': prize.amount };
    // the day check is in the update itself, so two taps can't spin twice
    const user = await this.cols.users.findOneAndUpdate(
      { _id: userId, lastSpinDay: { $ne: today } },
      { $inc: inc, $set: { lastSpinDay: today }, $push: { spinRecent: { $each: [index], $slice: -SPIN_MEMORY } } },
      { returnDocument: 'after' },
    );
    if (!user) throw new ApiError(409, 'You already spun today. Come back tomorrow');
    if (prize.kind === 'coins') coinLedger.add('spin', prize.amount);
    return { index, prize: { ...prize }, user: toPublicUser(user), ...(lucky && { lucky: true }) };
  }
}
