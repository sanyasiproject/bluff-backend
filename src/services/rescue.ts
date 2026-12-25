import type { ObjectId, WithId } from 'mongodb';
import { istDay } from '../days.js';
import type { Collections, UserDoc } from '../db/documents.js';
import { RESCUE, type RescuePaid } from '../types.js';
import { coinLedger } from './coinLedger.js';

/** rescue coins an account can still get today */
export const rescuesLeftOf = (u: Pick<UserDoc, 'rescueDay' | 'rescues'>, today = istDay()): number =>
  u.rescueDay === today ? Math.max(0, RESCUE.perDay - (u.rescues ?? 0)) : RESCUE.perDay;

/** coins for accounts that ran low, so nobody is stuck without a game to play */
export class RescueService {
  constructor(private readonly cols: Collections) {}

  /** pays an account with fewer than RESCUE.below coins, at most RESCUE.perDay times a day; null: not due. One guarded update, so two at once pay once.
   * Not while a stake is held: that game is still on and may bring the coins back */
  async pay(userId: ObjectId, today = istDay()): Promise<{ user: WithId<UserDoc>; paid: RescuePaid } | null> {
    const user = await this.cols.users.findOneAndUpdate(
      {
        _id: userId, coins: { $lt: RESCUE.below }, held: { $exists: false }, deletedAt: { $exists: false }, blocked: { $ne: true },
        $or: [{ rescueDay: { $ne: today } }, { rescues: { $lt: RESCUE.perDay } }],
      },
      [{ $set: { coins: { $add: ['$coins', RESCUE.coins] }, rescues: { $cond: [{ $eq: ['$rescueDay', today] }, { $add: [{ $ifNull: ['$rescues', 0] }, 1] }, 1] }, rescueDay: today } }],
      { returnDocument: 'after' },
    );
    if (!user) return null;
    coinLedger.add('rescue', RESCUE.coins);
    return { user, paid: { coins: RESCUE.coins, left: rescuesLeftOf(user, today) } };
  }
}
