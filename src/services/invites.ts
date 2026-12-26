import { randomInt } from 'node:crypto';
import { ObjectId, type WithId } from 'mongodb';
import type { Collections, InviteDoc, UserDoc } from '../db/documents.js';
import { istDay } from '../days.js';
import { ApiError } from '../http/errors.js';
import { FRIEND_REWARD, FRIEND_SPIN_PRIZES, type FriendSpinEvent, type FriendSpinResponse, type MyInvitesResponse } from '../types.js';
import { coinLedger } from './coinLedger.js';
import { avatarOf, toPublicUser } from './users.js';

/** how many of the people I brought the list shows */
const SHOWN = 50;

/** the push for a closed app when a friend spin is ready */
export const friendSpinNotice = (e: FriendSpinEvent) => ({
  title: '🎁 Your friend spin is ready',
  body: `${e.name} has played ${FRIEND_REWARD.games} games. Spin for ${Math.min(...FRIEND_SPIN_PRIZES).toLocaleString('en-IN')} to ${Math.max(...FRIEND_SPIN_PRIZES).toLocaleString('en-IN')} coins`,
  url: '/',
  tag: 'friend-spin',
});

/** bringing a friend: sure coins for the new player after a first real game, then a friend spin for who brought them */
export class InviteService {
  /** a friend spin was just given (set by the server: tells the inviter's open apps, or their phone) */
  onSpin: (inviterId: string, event: FriendSpinEvent) => void = () => {};

  constructor(private readonly cols: Collections) {}

  /** whose link it was; null when nobody usable has that username (the sign-up goes on without a reward) */
  async inviterOf(username: string): Promise<{ id: ObjectId; username: string; name: string } | null> {
    const u = await this.cols.users.findOne({ username }, { projection: { username: 1, displayName: 1, blocked: 1, deletedAt: 1 } });
    return u && !u.blocked && !u.deletedAt ? { id: u._id, username: u.username, name: u.displayName } : null;
  }

  /** one real game (finished, long enough, 2+ logged-in people): pays new players their sure coins and counts them on; returns who was paid what */
  async count(people: ObjectId[], now = new Date(), loaded?: Pick<WithId<UserDoc>, '_id' | 'invite' | 'displayName'>[]): Promise<Map<string, { coins: number; from: string }>> {
    const paid = new Map<string, { coins: number; from: string }>();
    // only accounts that came through a link and aren't finished with it; loaded: the accounts as the game's end read them, so nothing is read again
    const fresh = loaded
      ? loaded.filter((u) => people.some((id) => id.equals(u._id)) && u.invite?.by !== undefined && u.invite.done === undefined)
      : await this.cols.users
          .find({ _id: { $in: people }, 'invite.by': { $exists: true }, 'invite.done': { $exists: false } }, { projection: { invite: 1, displayName: 1 } })
          .toArray();
    for (const u of fresh) {
      const invite = u.invite!;
      if (!invite.welcome && (await this.payWelcome(u._id, now))) paid.set(u._id.toHexString(), { coins: FRIEND_REWARD.welcome, from: invite.from });
      const after = await this.addGame(u._id, invite, istDay(now));
      if (!after || after.games < FRIEND_REWARD.games || after.days.length < FRIEND_REWARD.days) continue;
      const given = await this.giveSpin(after.by, u._id, now);
      // a full month waits: the next real game tries again
      if (given.how === 'full') continue;
      await this.cols.users.updateOne({ _id: u._id, 'invite.done': { $exists: false } }, { $set: { 'invite.done': now } });
      if (given.how === 'given') this.onSpin(after.by.toHexString(), { name: u.displayName, spins: given.spins });
    }
    return paid;
  }

  private async payWelcome(_id: ObjectId, now: Date): Promise<boolean> {
    const res = await this.cols.users.updateOne({ _id, 'invite.welcome': { $exists: false } }, { $inc: { coins: FRIEND_REWARD.welcome }, $set: { 'invite.welcome': now } });
    if (res.modifiedCount === 0) return false;
    coinLedger.add('invite', FRIEND_REWARD.welcome, now);
    return true;
  }

  private async addGame(_id: ObjectId, invite: InviteDoc, today: string): Promise<InviteDoc | null> {
    // days past the ones needed aren't kept
    const newDay = !invite.days.includes(today) && invite.days.length < FRIEND_REWARD.days;
    const u = await this.cols.users.findOneAndUpdate(
      { _id, 'invite.done': { $exists: false } },
      { $inc: { 'invite.games': 1 }, ...(newDay ? { $addToSet: { 'invite.days': today } } : {}) },
      { returnDocument: 'after', projection: { invite: 1 } },
    );
    return u?.invite ?? null;
  }

  /** a friend spin for this friend: once ever, and at most FRIEND_REWARD.monthMax a month (IST), both checked in the write itself */
  private async giveSpin(inviter: ObjectId, friend: ObjectId, now: Date): Promise<{ how: 'given' | 'already' | 'full' | 'gone'; spins: number }> {
    const month = istDay(now).slice(0, 7);
    const open = { _id: inviter, deletedAt: { $exists: false }, 'friendSpin.for': { $ne: friend } };
    const add = { $push: { 'friendSpin.for': friend } } as const;
    const thisMonth = () =>
      this.cols.users.updateOne({ ...open, 'friendSpin.month': month, 'friendSpin.got': { $lt: FRIEND_REWARD.monthMax } }, { ...add, $inc: { 'friendSpin.waiting': 1, 'friendSpin.got': 1 } });
    const newMonth = () =>
      this.cols.users.updateOne({ ...open, 'friendSpin.month': { $ne: month } }, { ...add, $inc: { 'friendSpin.waiting': 1 }, $set: { 'friendSpin.month': month, 'friendSpin.got': 1 } });
    // the last try is for two friends finishing together as a month starts
    let given = false;
    for (const step of [thisMonth, newMonth, thisMonth]) if (!given) given = (await step()).modifiedCount === 1;
    const u = await this.cols.users.findOne({ _id: inviter }, { projection: { friendSpin: 1, deletedAt: 1 } });
    if (!u || u.deletedAt) return { how: 'gone', spins: 0 };
    const spins = u.friendSpin?.waiting ?? 0;
    if (given) return { how: 'given', spins };
    return { how: u.friendSpin?.for.some((id) => id.equals(friend)) ? 'already' : 'full', spins };
  }

  /** uses one friend spin; every slice has the same chance (pick: tests) */
  async spin(userId: ObjectId, pick = randomInt(FRIEND_SPIN_PRIZES.length)): Promise<FriendSpinResponse> {
    const coins = FRIEND_SPIN_PRIZES[pick];
    const user = await this.cols.users.findOneAndUpdate(
      { _id: userId, 'friendSpin.waiting': { $gt: 0 } },
      { $inc: { coins, 'friendSpin.waiting': -1 } },
      { returnDocument: 'after' },
    );
    if (!user) throw new ApiError(409, 'No friend spin right now. Bring a friend to get one');
    coinLedger.add('invite', coins);
    return { index: pick, coins, user: toPublicUser(user) };
  }

  /** the people I brought and what is still to come */
  async mine(userId: ObjectId, now = new Date()): Promise<MyInvitesResponse> {
    const [me, friends] = await Promise.all([
      this.cols.users.findOne({ _id: userId }, { projection: { friendSpin: 1 } }),
      this.cols.users
        .find({ 'invite.by': userId, deletedAt: { $exists: false } }, { projection: { displayName: 1, avatar: 1, invite: 1 } })
        .sort({ _id: -1 })
        .limit(SHOWN)
        .toArray(),
    ]);
    const got = me?.friendSpin?.month === istDay(now).slice(0, 7) ? me.friendSpin.got : 0;
    return {
      friends: friends.map((u) => ({
        id: u._id.toHexString(),
        name: u.displayName,
        avatar: avatarOf(u),
        games: Math.min(FRIEND_REWARD.games, u.invite!.games),
        days: u.invite!.days.length,
        done: !!u.invite!.done,
      })),
      spins: me?.friendSpin?.waiting ?? 0,
      monthLeft: Math.max(0, FRIEND_REWARD.monthMax - got),
    };
  }
}
