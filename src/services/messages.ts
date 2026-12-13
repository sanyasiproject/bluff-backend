import { ObjectId, type WithId } from 'mongodb';
import type { Collections, MessageDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import {
  DM_KEEP_DAYS,
  DM_PAGE_SIZE,
  PASSWORD_REQUEST_EVERY_H,
  SUPPORT_OPEN_DAYS,
  type DirectMessage,
  type DmDeletedEvent,
  type DmHistoryResponse,
  type DmUnreadResponse,
  type SupportChat,
} from '../types.js';
import type { FriendService } from './friends.js';
import { avatarOf, istTimeText } from './users.js';

/** messages kept per pair; older ones are deleted as new ones arrive */
export const DM_KEEP = 200;

const pairOf = (a: string, b: string) => [a, b].sort().join('_');

export const messageView = (m: MessageDoc): DirectMessage => ({
  id: m._id.toHexString(),
  from: m.from.toHexString(),
  to: m.to.toHexString(),
  text: m.text,
  at: m.at.toISOString(),
  read: m.read,
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** matches no account: the same database work when there's nobody to update */
const NOBODY = new ObjectId('000000000000000000000000');
const SUPPORT_CLOSED = 'This help chat has closed. Ask for help again from Settings';

/** the fields a support chat needs from an account */
type Person = Pick<WithId<UserDoc>, '_id' | 'username' | 'displayName' | 'avatar' | 'role' | 'blocked' | 'deletedAt' | 'passwordRequestAt'>;
const PERSON = { username: 1, displayName: 1, avatar: 1, role: 1, blocked: 1, deletedAt: 1, passwordRequestAt: 1 } as const;

/** private 1:1 messages between accepted friends, and support chats between an admin and someone who isn't their friend */
export class MessageService {
  constructor(
    private readonly cols: Collections,
    private readonly friends: FriendService,
  ) {}

  /** saves a message from me to a friend or in a support chat (an admin any time, the player while it's open); text is already checked */
  async send(me: string, friendId: string, text: string): Promise<DirectMessage> {
    if (me === friendId) throw new ApiError(400, "That's you!");
    if (!(await this.friends.areFriends(me, friendId))) {
      const s = await this.supportOf(me, friendId);
      if (!s) throw new ApiError(403, 'You can only message friends');
      if (!s.meAdmin && !(await this.isOpen(s.player!, s.admin))) {
        // a chat that never started reads like any stranger's, so it never shows who is an admin
        const started = (await this.cols.messages.countDocuments({ pair: pairOf(me, friendId) }, { limit: 1 })) > 0;
        throw new ApiError(403, started ? SUPPORT_CLOSED : 'You can only message friends');
      }
    }
    const to = await this.cols.users.findOne({ _id: new ObjectId(friendId), blocked: { $ne: true } }, { projection: { _id: 1 } });
    if (!to) throw new ApiError(404, "You can't message this player");
    const doc: MessageDoc = { _id: new ObjectId(), pair: pairOf(me, friendId), from: new ObjectId(me), to: to._id, text, at: new Date(), read: false };
    await this.cols.messages.insertOne(doc);
    await this.prune(doc.pair);
    return messageView(doc);
  }

  /** the newest page before a time (or now), oldest first */
  async history(me: string, friendId: string, before?: Date): Promise<DmHistoryResponse> {
    await this.requireChat(me, friendId);
    const docs = await this.cols.messages
      .find({ pair: pairOf(me, friendId), ...(before ? { at: { $lt: before } } : {}) })
      .sort({ at: -1, _id: -1 })
      .limit(DM_PAGE_SIZE + 1)
      .toArray();
    const more = docs.length > DM_PAGE_SIZE;
    return { messages: docs.slice(0, DM_PAGE_SIZE).reverse().map(messageView), more };
  }

  /** marks everything the friend sent me as read; returns how many changed */
  async markRead(me: string, friendId: string): Promise<number> {
    const res = await this.cols.messages.updateMany(
      { pair: pairOf(me, friendId), to: new ObjectId(me), read: false },
      { $set: { read: true } },
    );
    return res.modifiedCount;
  }

  /** deletes my own message for both of us; only its sender may */
  async unsend(me: string, friendId: string, messageId: string): Promise<DmDeletedEvent> {
    const _id = new ObjectId(messageId);
    const pair = pairOf(me, friendId);
    const res = await this.cols.messages.deleteOne({ _id, pair, from: new ObjectId(me) });
    if (res.deletedCount === 0) {
      const theirs = await this.cols.messages.countDocuments({ _id, pair }, { limit: 1 });
      throw theirs > 0 ? new ApiError(403, 'You can only delete your own messages') : new ApiError(404, 'That message was already deleted');
    }
    return { id: messageId, from: me, to: friendId };
  }

  /** deletes every message between two accounts, both ways; returns how many */
  async clearChat(a: string, b: string): Promise<number> {
    return (await this.cols.messages.deleteMany({ pair: pairOf(a, b) })).deletedCount;
  }

  /** unread counts from people who are still friends, and from support chats (one side an admin) */
  async unread(me: string): Promise<DmUnreadResponse> {
    const rows = await this.cols.messages
      .aggregate<{ _id: ObjectId; n: number }>([{ $match: { to: new ObjectId(me), read: false } }, { $group: { _id: '$from', n: { $sum: 1 } } }])
      .toArray();
    if (rows.length === 0) return { total: 0, byFriend: {}, bySupport: {} };
    const friends = new Set(await this.friends.friendIdsOf(me));
    const others = rows.filter((r) => !friends.has(r._id.toHexString())).map((r) => r._id);
    const meAdmin = others.length > 0 && (await this.cols.users.countDocuments({ _id: new ObjectId(me), role: 'admin' }, { limit: 1 })) > 0;
    const admins = new Set(
      others.length === 0 ? [] : (await this.cols.users.find({ _id: { $in: others }, role: 'admin' }, { projection: { _id: 1 } }).toArray()).map((u) => u._id.toHexString()),
    );
    const byFriend: Record<string, number> = {};
    const bySupport: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      const id = r._id.toHexString();
      if (friends.has(id)) byFriend[id] = r.n;
      else if (meAdmin || admins.has(id)) bySupport[id] = r.n;
      else continue;
      total += r.n;
    }
    return { total, byFriend, bySupport };
  }

  /** my support chats: anyone I've messaged with in the last DM_KEEP_DAYS who isn't a friend, where one of us is an admin; newest first */
  async supportChats(me: string, now = new Date()): Promise<SupportChat[]> {
    const meId = new ObjectId(me);
    const rows = await this.cols.messages
      .aggregate<{ _id: ObjectId; last: MessageDoc; unread: number }>([
        { $match: { $or: [{ from: meId }, { to: meId }], at: { $gt: new Date(now.getTime() - DM_KEEP_DAYS * DAY_MS) } } },
        { $sort: { at: -1, _id: -1 } },
        {
          $group: {
            _id: { $cond: [{ $eq: ['$from', meId] }, '$to', '$from'] },
            last: { $first: '$$ROOT' },
            unread: { $sum: { $cond: [{ $and: [{ $eq: ['$to', meId] }, { $eq: ['$read', false] }] }, 1, 0] } },
          },
        },
      ])
      .toArray();
    if (rows.length === 0) return [];
    const friends = new Set(await this.friends.friendIdsOf(me));
    const ids = rows.map((r) => r._id).filter((id) => !friends.has(id.toHexString()));
    const people = new Map(
      (await this.cols.users.find({ _id: { $in: [meId, ...ids] }, deletedAt: { $exists: false } }, { projection: PERSON }).toArray()).map((u) => [u._id.toHexString(), u as Person]),
    );
    const mine = people.get(me);
    if (!mine) return [];
    const chats: SupportChat[] = [];
    for (const r of rows) {
      const other = people.get(r._id.toHexString());
      if (!other || friends.has(other._id.toHexString())) continue;
      if (mine.role !== 'admin' && other.role !== 'admin') continue;
      // the player in the chat (none when both are admins)
      const player = mine.role !== 'admin' ? mine : other.role !== 'admin' ? other : null;
      const admin = player === mine ? other : mine;
      chats.push({
        id: other._id.toHexString(),
        username: other.username,
        displayName: other.displayName,
        avatar: avatarOf(other),
        admin: other.role === 'admin',
        last: messageView(r.last),
        unread: r.unread,
        passwordRequestAt: player && this.recent(player.passwordRequestAt, now) ? player.passwordRequestAt!.toISOString() : null,
        open: !player || (await this.isOpen(player, admin, now)),
      });
    }
    return chats.sort((a, b) => b.last!.at.localeCompare(a.last!.at));
  }

  /**
   * one ask for a password change per account every PASSWORD_REQUEST_EVERY_H hours: by id (logged in) or username (logged out).
   * Both lookups do the same database work whether or not the account exists; null when it doesn't, is blocked or asked too soon
   */
  async claimPasswordRequest(who: { id: ObjectId } | { username: string }, now = new Date()): Promise<ObjectId | null> {
    const user = await this.cols.users.findOne('id' in who ? { _id: who.id } : { username: who.username }, { projection: { _id: 1, blocked: 1, deletedAt: 1 } });
    const usable = !!user && !user.blocked && !user.deletedAt;
    const since = new Date(now.getTime() - PASSWORD_REQUEST_EVERY_H * HOUR_MS);
    const claimed = await this.cols.users.findOneAndUpdate(
      {
        _id: usable ? user!._id : NOBODY,
        blocked: { $ne: true },
        deletedAt: { $exists: false },
        $or: [{ passwordRequestAt: { $exists: false } }, { passwordRequestAt: { $lte: since } }],
      },
      { $set: { passwordRequestAt: now } },
      { projection: { _id: 1 } },
    );
    return claimed?._id ?? null;
  }

  /** a logged-in ask that came too soon: when the next one may be made */
  async passwordRequestWait(userId: ObjectId): Promise<ApiError> {
    const u = await this.cols.users.findOne({ _id: userId }, { projection: { passwordRequestAt: 1 } });
    const next = new Date((u?.passwordRequestAt?.getTime() ?? Date.now()) + PASSWORD_REQUEST_EVERY_H * HOUR_MS);
    return new ApiError(429, `You asked already. Try again after ${istTimeText(next)}`);
  }

  /** the ask itself: one private message from the player to every admin (not blocked or deleted, never themselves) */
  async sendPasswordRequest(from: ObjectId, text: string, now = new Date()): Promise<DirectMessage[]> {
    const admins = await this.cols.users
      .find({ role: 'admin', blocked: { $ne: true }, deletedAt: { $exists: false }, _id: { $ne: from } }, { projection: { _id: 1 } })
      .toArray();
    if (admins.length === 0) return [];
    const me = from.toHexString();
    const docs: MessageDoc[] = admins.map((a) => ({ _id: new ObjectId(), pair: pairOf(me, a._id.toHexString()), from, to: a._id, text, at: now, read: false }));
    await this.cols.messages.insertMany(docs);
    for (const d of docs) await this.prune(d.pair);
    return docs.map(messageView);
  }

  /** reading a chat: friends, or a support chat (an admin any time, the player once there's a message in it) */
  private async requireChat(me: string, other: string): Promise<void> {
    if (me === other) throw new ApiError(400, "That's you!");
    if (await this.friends.areFriends(me, other)) return;
    const s = await this.supportOf(me, other);
    // the same answer whether or not the other one is an admin, until they've written
    const ok = !!s && (s.meAdmin || (await this.cols.messages.countDocuments({ pair: pairOf(me, other) }, { limit: 1 })) > 0);
    if (!ok) throw new ApiError(403, 'You can only message friends');
  }

  /** two accounts that aren't friends, one of them an admin: who's who; null otherwise */
  private async supportOf(me: string, other: string): Promise<{ meAdmin: boolean; player: Person | null; admin: Person } | null> {
    if (!/^[a-f0-9]{24}$/i.test(other)) return null;
    const people = await this.cols.users.find({ _id: { $in: [new ObjectId(me), new ObjectId(other)] } }, { projection: PERSON }).toArray();
    const mine = people.find((u) => u._id.toHexString() === me) as Person | undefined;
    const theirs = people.find((u) => u._id.toHexString() === other) as Person | undefined;
    if (!mine || !theirs || theirs.deletedAt) return null;
    if (mine.role !== 'admin' && theirs.role !== 'admin') return null;
    const player = mine.role !== 'admin' ? mine : theirs.role !== 'admin' ? theirs : null;
    return { meAdmin: mine.role === 'admin', player, admin: player === mine ? theirs : mine };
  }

  /** the player may write back: their password request, or this admin's last message to them, is within SUPPORT_OPEN_DAYS */
  private async isOpen(player: Person, admin: Person, now = new Date()): Promise<boolean> {
    if (this.recent(player.passwordRequestAt, now)) return true;
    const since = new Date(now.getTime() - SUPPORT_OPEN_DAYS * DAY_MS);
    const pair = pairOf(player._id.toHexString(), admin._id.toHexString());
    return (await this.cols.messages.countDocuments({ pair, from: admin._id, at: { $gt: since } }, { limit: 1 })) > 0;
  }

  private recent(at: Date | undefined, now: Date): boolean {
    return !!at && at.getTime() > now.getTime() - SUPPORT_OPEN_DAYS * DAY_MS;
  }

  /** keeps the newest DM_KEEP of a pair */
  private async prune(pair: string): Promise<void> {
    const old = await this.cols.messages.find({ pair }, { projection: { _id: 1 } }).sort({ at: -1, _id: -1 }).skip(DM_KEEP).limit(100).toArray();
    if (old.length > 0) await this.cols.messages.deleteMany({ _id: { $in: old.map((m) => m._id) } });
  }
}
