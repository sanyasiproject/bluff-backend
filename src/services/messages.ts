import { ObjectId, type Filter, type WithId } from 'mongodb';
import type { Collections, MessageDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import {
  DM_KEEP_DAYS,
  DM_PAGE_SIZE,
  PASSWORD_REQUEST_EVERY_H,
  SUPPORT_ID,
  SUPPORT_OPEN_DAYS,
  type ContactKind,
  type DirectMessage,
  type DmDeletedEvent,
  type DmHistoryResponse,
  type DmReadEvent,
  type DmUnreadResponse,
  type SupportChat,
} from '../types.js';
import type { FriendService } from './friends.js';
import { avatarOf, istTimeText } from './users.js';

/** messages kept per pair; older ones are deleted as new ones arrive */
export const DM_KEEP = 200;

export const pairOf = (a: string, b: string) => [a, b].sort().join('_');

/** the game itself as a sender: notices in a Support thread come "from" this id, which is never an account */
export const SYSTEM_ID = new ObjectId('000000000000000000000001');

/** one live event for one account's open apps: a player's copy says 'support' wherever an admin's id would be */
export interface Live<T> {
  to: string;
  body: T;
}

export const messageView = (m: MessageDoc): DirectMessage => ({
  id: m._id.toHexString(),
  from: m.from.toHexString(),
  to: m.to.toHexString(),
  text: m.text,
  at: m.at.toISOString(),
  read: m.read,
});

/** a message as its Support thread's owner sees it: theirs go to 'support' (a passed-on one under its shared id), the rest come from 'support' */
export const supportView = (me: ObjectId, m: MessageDoc): DirectMessage =>
  m.from.equals(me)
    ? { ...messageView(m), id: (m.fan ?? m._id).toHexString(), to: SUPPORT_ID }
    : { ...messageView(m), from: SUPPORT_ID };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** matches no account: the same database work when there's nobody to update */
const NOBODY = new ObjectId('000000000000000000000000');

/** the fields a support chat needs from an account */
type Person = Pick<WithId<UserDoc>, '_id' | 'username' | 'displayName' | 'avatar' | 'role' | 'blocked' | 'deletedAt' | 'passwordRequestAt' | 'contactKind' | 'forgotAskAt'>;
const PERSON = { username: 1, displayName: 1, avatar: 1, role: 1, blocked: 1, deletedAt: 1, passwordRequestAt: 1, contactKind: 1, forgotAskAt: 1 } as const;

/** a player's password ask still showing (🔑): a message to the admins about the password, or a logged-out ask, within SUPPORT_OPEN_DAYS */
export function passwordAskOf(p: Pick<UserDoc, 'passwordRequestAt' | 'contactKind' | 'forgotAskAt'>, now = new Date()): string | null {
  const since = now.getTime() - SUPPORT_OPEN_DAYS * DAY_MS;
  const asked = (p.contactKind ?? 'password') === 'password' ? (p.passwordRequestAt?.getTime() ?? 0) : 0;
  const at = Math.max(asked, p.forgotAskAt?.getTime() ?? 0);
  return at > since ? new Date(at).toISOString() : null;
}

/** private 1:1 messages between accepted friends, and support chats between an admin and someone who isn't their friend */
export class MessageService {
  constructor(
    private readonly cols: Collections,
    private readonly friends: FriendService,
  ) {}

  /** the admins' shared inbox (Admin → Queries) changed: a player wrote or an admin answered; set by the server */
  onQueries: () => void = () => {};

  /** saves a message from me to a friend or in a support chat (an admin any time, the player while it's open); text is already checked */
  // since the one Support thread: a player never writes to an admin's id (POST /api/me/contact passes it on), and `live` says who hears what
  async send(me: string, friendId: string, text: string): Promise<{ message: DirectMessage; live: Live<DirectMessage>[] }> {
    if (me === friendId) throw new ApiError(400, "That's you!");
    let sup: ObjectId | undefined;
    if (!(await this.friends.areFriends(me, friendId))) {
      const s = await this.supportOf(me, friendId);
      if (!s) throw new ApiError(403, 'You can only message friends');
      // a chat that never started reads like any stranger's, so it never shows who is an admin
      // a started one reads the same now: every admin's id is a stranger's to a player
      if (!s.meAdmin) throw new ApiError(403, 'You can only message friends');
      // an admin to a player: it belongs to that player's Support thread
      sup = s.player?._id;
    }
    const to = await this.cols.users.findOne({ _id: new ObjectId(friendId), blocked: { $ne: true } }, { projection: { _id: 1 } });
    if (!to) throw new ApiError(404, "You can't message this player");
    const doc: MessageDoc = { _id: new ObjectId(), pair: pairOf(me, friendId), from: new ObjectId(me), to: to._id, text, at: new Date(), read: false, ...(sup && { sup }) };
    await this.cols.messages.insertOne(doc);
    await this.prune(doc.pair);
    if (sup) this.onQueries();
    const message = messageView(doc);
    // the player's apps get it from 'support', never from this admin's id
    return { message, live: [{ to: me, body: message }, { to: friendId, body: sup ? supportView(sup, doc) : message }] };
  }

  /** the newest page before a time (or now), oldest first */
  async history(me: string, friendId: string, before?: Date): Promise<DmHistoryResponse> {
    await this.requireChat(me, friendId);
    // what belongs to my own Support thread shows only there (an admin who is my friend stays just a friend here)
    const docs = await this.cols.messages
      .find({ pair: pairOf(me, friendId), sup: { $ne: new ObjectId(me) }, ...(before ? { at: { $lt: before } } : {}) })
      .sort({ at: -1, _id: -1 })
      .limit(DM_PAGE_SIZE + 1)
      .toArray();
    const more = docs.length > DM_PAGE_SIZE;
    return { messages: docs.slice(0, DM_PAGE_SIZE).reverse().map(messageView), more };
  }

  /** marks everything the friend sent me as read; returns how many changed */
  // now: the `dm:read` events to send, none when nothing changed. A player whose message to the admins I read hears it from 'support'
  async markRead(me: string, friendId: string): Promise<Live<DmReadEvent>[]> {
    const mine = { pair: pairOf(me, friendId), to: new ObjectId(me), read: false };
    const read = { $set: { read: true } };
    // never my own Support thread's messages: those are read under 'support'
    const plain = (await this.cols.messages.updateMany({ ...mine, sup: { $exists: false } }, read)).modifiedCount;
    const passed = (await this.cols.messages.updateMany({ ...mine, sup: new ObjectId(friendId) }, read)).modifiedCount;
    if (plain + passed === 0) return [];
    const event: DmReadEvent = { reader: me, other: friendId };
    return [
      { to: me, body: event },
      ...(plain > 0 ? [{ to: friendId, body: event }] : []),
      ...(passed > 0 ? [{ to: friendId, body: { reader: SUPPORT_ID, other: friendId } }] : []),
    ];
  }

  /** deletes my own message for both of us; only its sender may */
  // my own Support thread's messages are deleted under 'support', never here; a player hears an admin's delete from 'support'
  async unsend(me: string, friendId: string, messageId: string): Promise<Live<DmDeletedEvent>[]> {
    const _id = new ObjectId(messageId);
    const pair = pairOf(me, friendId);
    const mine = { $ne: new ObjectId(me) };
    const gone = await this.cols.messages.findOneAndDelete({ _id, pair, from: new ObjectId(me), sup: mine });
    if (!gone) {
      const theirs = await this.cols.messages.countDocuments({ _id, pair, sup: mine }, { limit: 1 });
      throw theirs > 0 ? new ApiError(403, 'You can only delete your own messages') : new ApiError(404, 'That message was already deleted');
    }
    const event: DmDeletedEvent = { id: messageId, from: me, to: friendId };
    return [{ to: me, body: event }, { to: friendId, body: gone.sup ? { ...event, from: SUPPORT_ID } : event }];
  }

  /** deletes every message between two accounts, both ways; returns how many */
  async clearChat(a: string, b: string): Promise<number> {
    // a Support thread's messages aren't the friendship's: they stay
    return (await this.cols.messages.deleteMany({ pair: pairOf(a, b), sup: { $exists: false } })).deletedCount;
  }

  /** unread counts from people who are still friends, and from support chats (one side an admin) */
  // my own Support thread (admins' messages to me as a player, the game's notices) counts as one: bySupport.support
  // admin: what the login check just read of my role; left out, it is looked up
  async unread(me: string, admin?: boolean): Promise<DmUnreadResponse> {
    const meId = new ObjectId(me);
    const mine = meId.toHexString();
    const rows = await this.cols.messages
      .aggregate<{ _id: ObjectId; n: number; friend: boolean }>([
        { $match: { to: meId, read: false } },
        { $group: { _id: { $cond: [{ $eq: ['$sup', meId] }, SYSTEM_ID, '$from'] }, n: { $sum: 1 } } },
        // in the same call: is each sender my friend (our link, by the pair's key: the two ids in order)
        { $set: { pair: { $let: { vars: { a: { $toString: '$_id' } }, in: { $cond: [{ $lt: ['$$a', mine] }, { $concat: ['$$a', '_', mine] }, { $concat: [mine, '_', '$$a'] }] } } } } },
        { $lookup: { from: this.cols.friends.collectionName, localField: 'pair', foreignField: 'pair', as: 'link' } },
        { $project: { n: 1, friend: { $in: ['accepted', '$link.status'] } } },
      ])
      .toArray();
    if (rows.length === 0) return { total: 0, byFriend: {}, bySupport: {} };
    const friends = new Set(rows.filter((r) => r.friend).map((r) => r._id.toHexString()));
    const others = rows.filter((r) => !friends.has(r._id.toHexString()) && !r._id.equals(SYSTEM_ID));
    // only an admin has chats with people who aren't friends; a player's are all in the Support thread
    const meAdmin = others.length > 0 && (admin ?? (await this.cols.users.countDocuments({ _id: meId, role: 'admin' }, { limit: 1 })) > 0);
    const byFriend: Record<string, number> = {};
    const bySupport: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      const id = r._id.toHexString();
      if (r._id.equals(SYSTEM_ID)) bySupport[SUPPORT_ID] = r.n;
      else if (friends.has(id)) byFriend[id] = r.n;
      else if (meAdmin) bySupport[id] = r.n;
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
        // my own Support thread's messages aren't a chat with a person (routes: a player gets the one 'support' chat instead of this list)
        { $match: { $or: [{ from: meId }, { to: meId }], sup: { $ne: meId }, at: { $gt: new Date(now.getTime() - DM_KEEP_DAYS * DAY_MS) } } },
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
        // only an ask about the password shows as one (a report or another message doesn't)
        passwordRequestAt: player ? passwordAskOf(player, now) : null,
        open: !player || (await this.isOpen(player, admin, now)),
      });
    }
    return chats.sort((a, b) => b.last!.at.localeCompare(a.last!.at));
  }

  /**
   * one ask for a password change per account every PASSWORD_REQUEST_EVERY_H hours: by id (logged in) or username (logged out).
   * Both lookups do the same database work whether or not the account exists; null when it doesn't, is blocked or asked too soon
   */
  // logged in it is the account's one message to the admins a day, whatever `kind` it is; the logged-out ask (`forgot`) has its
  // own mark, so a stranger who knows a username can't use up its owner's message
  async claimPasswordRequest(who: { id: ObjectId } | { username: string }, now = new Date(), kind: ContactKind | 'forgot' = 'password'): Promise<ObjectId | null> {
    const user = await this.cols.users.findOne('id' in who ? { _id: who.id } : { username: who.username }, { projection: { _id: 1, blocked: 1, deletedAt: 1 } });
    const usable = !!user && !user.blocked && !user.deletedAt;
    const since = new Date(now.getTime() - PASSWORD_REQUEST_EVERY_H * HOUR_MS);
    const free: Filter<UserDoc>[] =
      kind === 'forgot'
        ? [{ forgotAskAt: { $exists: false } }, { forgotAskAt: { $lte: since } }]
        : [{ passwordRequestAt: { $exists: false } }, { passwordRequestAt: { $lte: since } }];
    const claimed = await this.cols.users.findOneAndUpdate(
      {
        _id: usable ? user!._id : NOBODY,
        blocked: { $ne: true },
        deletedAt: { $exists: false },
        $or: free,
      },
      { $set: kind === 'forgot' ? { forgotAskAt: now } : { passwordRequestAt: now, contactKind: kind } },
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
  // the copies share `fan`; a player's (not an admin's) also carry `sup`: the player sees ONE message to 'support' (`mine`), each admin their own copy
  async sendPasswordRequest(from: ObjectId, text: string, now = new Date()): Promise<{ mine: DirectMessage | null; live: Live<DirectMessage>[] }> {
    const me = from.toHexString();
    const sender = await this.cols.users.findOne({ _id: from }, { projection: { role: 1 } });
    // since 2026-12-26 an admin who writes is treated like any player: it goes to the other admins and into Queries
    const player = true;
    const fan = new ObjectId();
    const mine: DirectMessage | null = player ? { id: fan.toHexString(), from: me, to: SUPPORT_ID, text, at: now.toISOString(), read: false } : null;
    const admins = await this.cols.users
      .find({ role: 'admin', blocked: { $ne: true }, deletedAt: { $exists: false }, _id: { $ne: from } }, { projection: { _id: 1 } })
      .toArray();
    // the only admin there is: one copy kept with the game itself, so the message still shows in Queries
    const to = admins.length === 0 && sender?.role === 'admin' ? [{ _id: SYSTEM_ID }] : admins;
    if (to.length === 0) return { mine, live: [] };
    const docs: MessageDoc[] = to.map((a) => ({
      _id: new ObjectId(), pair: pairOf(me, a._id.toHexString()), from, to: a._id, text, at: now, read: false, fan, ...(player && { sup: from }),
    }));
    await this.cols.messages.insertMany(docs);
    for (const d of docs) await this.prune(d.pair);
    if (player) this.onQueries();
    const live: Live<DirectMessage>[] = docs.filter((d) => !d.to.equals(SYSTEM_ID)).map((d) => ({ to: d.to.toHexString(), body: messageView(d) }));
    // the sender's own apps: a player hears it once, an admin once per chat as before
    if (mine) live.push({ to: me, body: mine });
    else for (const d of docs) live.push({ to: me, body: messageView(d) });
    return { mine, live };
  }

  /** reading a chat: friends, or a support chat (an admin any time, the player once there's a message in it) */
  private async requireChat(me: string, other: string): Promise<void> {
    if (me === other) throw new ApiError(400, "That's you!");
    if (await this.friends.areFriends(me, other)) return;
    const s = await this.supportOf(me, other);
    // the same answer whether or not the other one is an admin, until they've written
    // and after: a player reads what admins wrote in the Support thread, never under an admin's id
    const ok = !!s && s.meAdmin;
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
    if (this.recent(player.passwordRequestAt, now) || this.recent(player.forgotAskAt, now)) return true;
    const since = new Date(now.getTime() - SUPPORT_OPEN_DAYS * DAY_MS);
    const pair = pairOf(player._id.toHexString(), admin._id.toHexString());
    return (await this.cols.messages.countDocuments({ pair, from: admin._id, at: { $gt: since } }, { limit: 1 })) > 0;
  }

  private recent(at: Date | undefined, now: Date): boolean {
    return !!at && at.getTime() > now.getTime() - SUPPORT_OPEN_DAYS * DAY_MS;
  }

  /** keeps the newest DM_KEEP of a pair */
  async prune(pair: string): Promise<void> {
    const old = await this.cols.messages.find({ pair }, { projection: { _id: 1 } }).sort({ at: -1, _id: -1 }).skip(DM_KEEP).limit(100).toArray();
    if (old.length > 0) await this.cols.messages.deleteMany({ _id: { $in: old.map((m) => m._id) } });
  }
}
