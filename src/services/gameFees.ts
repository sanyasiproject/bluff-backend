import { ObjectId } from 'mongodb';
import type { Collections, UserDoc } from '../db/documents.js';
import type { StakeHold } from '../models.js';
import type { AccountChange } from './accountChange.js';
import { coinLedger } from './coinLedger.js';
import { HELD_ORPHAN_MS, type LiveGameOf } from './escrow.js';

/** games that cost coins: each payer's coins are taken at the start, then spent or given back when the game is saved.
 * Whoever leaves a running game can start another one, so an account keeps a list, one entry a game */
export class GameFees {
  constructor(private readonly cols: Collections) {}

  /** takes the fee from every account at once, one guarded update each; if anyone can't pay, the ones taken go back. Returns who couldn't pay */
  async take(h: StakeHold): Promise<string[]> {
    const tries = await Promise.allSettled(h.userIds.map((id) => this.take1(id, h)));
    const failed = tries.find((t) => t.status === 'rejected');
    const short = h.userIds.filter((_, i) => (tries[i] as { value?: boolean }).value === false);
    if (failed || short.length > 0) await this.giveBack(h);
    if (failed) throw failed.reason;
    return short;
  }

  /** gives a game's fee back to each account (it didn't start, or they were removed from it); one that never paid it gets nothing. Returns the coins given back */
  async giveBack(h: StakeHold): Promise<number> {
    const tries = await Promise.allSettled(h.userIds.filter((id) => ObjectId.isValid(id)).map((id) => this.settle(new ObjectId(id), h.gameId, h.amount, true)));
    const failed = tries.find((t) => t.status === 'rejected');
    // what didn't go back stays on the account's list and goes back as an orphan
    if (failed) console.error('[fees] could not give a game price back:', (failed.reason as Error).message);
    return tries.reduce((sum, t) => sum + (t.status === 'fulfilled' ? t.value : 0), 0);
  }

  /** the game is over: its fee leaves the account's list, once, and back also gives the coins; returns the coins, 0 when it was settled before */
  async settle(userId: ObjectId, game: string, amount: number, back: boolean, into?: AccountChange): Promise<number> {
    // when the game is saved it rides in the account's one write, guarded on the fee as it was read
    if (into) return this.settleInto(into, game, amount, back);
    const r = await this.cols.users.updateOne(
      { _id: userId, gameFees: { $elemMatch: { game, amount } } },
      { $pull: { gameFees: { game } }, ...(back && { $inc: { coins: amount } }) },
    );
    if (r.modifiedCount !== 1) return 0;
    if (back) coinLedger.add('game_fee', amount);
    return amount;
  }

  /** settle as a part of the account's one write: nothing is written here; 0 when the account as read holds no such fee */
  private settleInto(into: AccountChange, game: string, amount: number, back: boolean): number {
    if (!(into.user.gameFees ?? []).some((f) => f.game === game && f.amount === amount)) return 0;
    into.need({ gameFees: { $elemMatch: { game, amount } } });
    into.expr('gameFees', { $filter: { input: '$gameFees', cond: { $ne: ['$$this.game', { $literal: game }] } } });
    if (!back) return amount;
    into.inc('coins', amount);
    into.onSaved(() => coinLedger.add('game_fee', amount));
    return amount;
  }

  /** fees older than HELD_ORPHAN_MS whose game isn't live here go back (at boot and on a timer); returns how many */
  async refundOrphans(liveGame: LiveGameOf, now = Date.now()): Promise<number> {
    const users = await this.cols.users.find({ 'gameFees.at': { $lt: new Date(now - HELD_ORPHAN_MS) } }, { projection: { gameFees: 1 } }).toArray();
    let n = 0;
    for (const u of users) n += (await this.refundOld(u, liveGame, now)).length;
    return n;
  }

  /** one account's orphan fees go back (GET /api/me); returns the coins given back */
  async refundOrphanOf(userId: ObjectId, liveGame: LiveGameOf, now = Date.now()): Promise<number> {
    const u = await this.cols.users.findOne({ _id: userId, 'gameFees.at': { $lt: new Date(now - HELD_ORPHAN_MS) } }, { projection: { gameFees: 1 } });
    return u ? (await this.refundOld(u, liveGame, now)).reduce((sum, coins) => sum + coins, 0) : 0;
  }

  /** the coins of each old fee that went back to one account; the fee of a game still on stays */
  private async refundOld(u: Pick<UserDoc, '_id' | 'gameFees'>, liveGame: LiveGameOf, now: number): Promise<number[]> {
    const out: number[] = [];
    for (const f of u.gameFees ?? []) {
      if (f.at.getTime() >= now - HELD_ORPHAN_MS || liveGame(f.room) === f.game) continue;
      const coins = await this.settle(u._id, f.game, f.amount, true);
      if (coins > 0) out.push(coins);
    }
    return out;
  }

  private async take1(id: string, h: StakeHold): Promise<boolean> {
    if (!ObjectId.isValid(id)) return false;
    const r = await this.cols.users.updateOne(
      { _id: new ObjectId(id), coins: { $gte: h.amount }, 'gameFees.game': { $ne: h.gameId } },
      { $inc: { coins: -h.amount }, $push: { gameFees: { room: h.room, game: h.gameId, amount: h.amount, at: new Date() } } },
    );
    if (r.modifiedCount !== 1) return false;
    coinLedger.add('game_fee', -h.amount);
    return true;
  }
}
