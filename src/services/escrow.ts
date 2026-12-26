import { ObjectId } from 'mongodb';
import type { Collections } from '../db/documents.js';
import type { StakeHold } from '../models.js';
import type { AccountChange } from './accountChange.js';
import { coinLedger } from './coinLedger.js';

/** a held stake whose game isn't live goes back after this long */
export const HELD_ORPHAN_MS = 6 * 60 * 60_000;

/** shop buys and friend gifts while seated in a running staked game */
export const STAKED_GAME_TEXT = 'Finish your staked game first';

/** the game a room code is playing on this server right now; null if none */
export type LiveGameOf = (room: string) => string | null;

/** staked games: each account's stake is taken at the start and paid out or given back when the game is saved */
export class StakeEscrow {
  constructor(private readonly cols: Collections) {}

  /** takes the stake from each account in one guarded update each; if anyone can't pay, the ones taken go back. Returns who couldn't pay */
  async hold(h: StakeHold, liveGame: LiveGameOf = () => null): Promise<string[]> {
    const taken: string[] = [];
    const short: string[] = [];
    for (const id of h.userIds) {
      if (!ObjectId.isValid(id)) {
        short.push(id);
        continue;
      }
      const _id = new ObjectId(id);
      let ok = await this.take1(_id, h);
      // a hold left from this room's earlier game (its save failed) goes back first, then try again
      if (!ok && (await this.refundStale(_id, h.room, liveGame))) ok = await this.take1(_id, h);
      if (ok) taken.push(id);
      else short.push(id);
    }
    if (short.length > 0) await this.release({ ...h, userIds: taken });
    return short;
  }

  /** gives back every stake held for a game (it didn't start) */
  async release(h: StakeHold): Promise<void> {
    for (const id of h.userIds) if (ObjectId.isValid(id)) await this.refund(new ObjectId(id), h.gameId);
  }

  /** one held stake back to its account, once (guarded on the game); returns the coins given back */
  async refund(userId: ObjectId, game: string): Promise<number> {
    const before = await this.cols.users.findOneAndUpdate(
      { _id: userId, 'held.game': game },
      [{ $set: { coins: { $add: ['$coins', '$held.amount'] } } }, { $unset: 'held' }],
      { returnDocument: 'before', projection: { held: 1 } },
    );
    const amount = before?.held?.amount ?? 0;
    if (amount > 0) coinLedger.add('stake', amount);
    return amount;
  }

  /** the game settled: the held stake is paid in; 0 if it was already given back or settled */
  async take(userId: ObjectId, game: string): Promise<number> {
    const before = await this.cols.users.findOneAndUpdate({ _id: userId, 'held.game': game }, { $unset: { held: '' } }, { returnDocument: 'before', projection: { held: 1 } });
    return before?.held?.amount ?? 0;
  }

  /** refund as a part of the account's one write when its game is saved: guarded on the hold as it was read; returns the coins it gives back */
  refundInto(change: AccountChange, game: string): number {
    const amount = this.heldInto(change, game);
    if (amount === 0) return 0;
    change.inc('coins', amount);
    change.onSaved(() => coinLedger.add('stake', amount));
    return amount;
  }

  /** take as a part of the account's one write when its game is saved: guarded on the hold as it was read; returns the coins it pays in */
  takeInto(change: AccountChange, game: string): number {
    return this.heldInto(change, game);
  }

  /** the hold for this game leaves the account in its one write, only while it is still the one that was read; 0 if it was already given back or settled */
  private heldInto(change: AccountChange, game: string): number {
    const held = change.user.held;
    if (!held || held.game !== game) return 0;
    change.need({ 'held.game': game, 'held.amount': held.amount });
    change.unset('held');
    return held.amount;
  }

  /** held stakes older than HELD_ORPHAN_MS whose game isn't live here go back (at boot); returns how many */
  async refundOrphans(liveGame: LiveGameOf, now = Date.now()): Promise<number> {
    const users = await this.cols.users.find({ 'held.at': { $lt: new Date(now - HELD_ORPHAN_MS) } }, { projection: { held: 1 } }).toArray();
    let n = 0;
    for (const u of users) if (u.held && liveGame(u.held.room) !== u.held.game && (await this.refund(u._id, u.held.game)) > 0) n++;
    return n;
  }

  /** one account's orphan hold goes back (GET /api/me); returns the coins given back */
  async refundOrphanOf(userId: ObjectId, liveGame: LiveGameOf, now = Date.now()): Promise<number> {
    const u = await this.cols.users.findOne({ _id: userId, 'held.at': { $lt: new Date(now - HELD_ORPHAN_MS) } }, { projection: { held: 1 } });
    if (!u?.held || liveGame(u.held.room) === u.held.game) return 0;
    return this.refund(userId, u.held.game);
  }

  private async take1(_id: ObjectId, h: StakeHold): Promise<boolean> {
    const r = await this.cols.users.updateOne(
      { _id, coins: { $gte: h.amount }, held: { $exists: false } },
      { $inc: { coins: -h.amount }, $set: { held: { room: h.room, game: h.gameId, amount: h.amount, at: new Date() } } },
    );
    if (r.modifiedCount !== 1) return false;
    coinLedger.add('stake', -h.amount);
    return true;
  }

  /** a hold from this room's earlier game, which isn't live any more, goes back; true if it did */
  private async refundStale(_id: ObjectId, room: string, liveGame: LiveGameOf): Promise<boolean> {
    const u = await this.cols.users.findOne({ _id }, { projection: { held: 1 } });
    if (!u?.held || u.held.room !== room || liveGame(room) === u.held.game) return false;
    return (await this.refund(_id, u.held.game)) > 0;
  }
}
