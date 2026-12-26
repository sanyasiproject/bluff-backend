import { ObjectId, type WithId } from 'mongodb';
import { istDay, nextIstDay } from '../days.js';
import type { Collections, MessageDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import {
  CONTACT_LIMIT_TEXT,
  CONTACT_PER_DAY,
  CONTACT_START,
  DM_PAGE_SIZE,
  PASSWORD_REQUEST_TEXT,
  SUPPORT_ID,
  SUPPORT_NAME,
  type ContactKind,
  type ContactResponse,
  type DirectMessage,
  type DmDeletedEvent,
  type DmHistoryResponse,
  type DmReadEvent,
  type SupportChat,
} from '../types.js';
import type { FriendService } from './friends.js';
import { pairOf, passwordAskOf, supportView, SYSTEM_ID, type Live, type MessageService } from './messages.js';
import { contactLeftOf } from './users.js';

/** what a Support thread shows once: a passed-on message by its shared id (older ones: same time and text), anything else by itself */
export const keyOf = (me: ObjectId, m: MessageDoc): string =>
  !m.from.equals(me) ? m._id.toHexString() : m.fan ? m.fan.toHexString() : `${m.at.getTime()}|${m.text}`;

/**
 * a player's ONE Support thread, so they never learn who the admins are: every message with `sup` = their id.
 * That is what they sent the admins (one copy per admin in storage, shown once), what any admin wrote to them and the game's
 * own notices. Admins keep their chat per player (services/messages.ts); an admin's own thread holds only notices
 */
export class SupportService {
  constructor(
    private readonly cols: Collections,
    private readonly friends: FriendService,
    private readonly messages: MessageService,
  ) {}

  /**
   * one message from an account to every admin, at most one every PASSWORD_REQUEST_EVERY_H hours whatever it is about
   * (429 with the time when too soon); text is already checked and masked, '' only for a password ask
   */
  // since 2026-12-26: CONTACT_PER_DAY an IST day (429 CONTACT_LIMIT_TEXT past it); `nextAt` is now while some are left
  async contact(from: ObjectId, kind: ContactKind, text: string, now = new Date()): Promise<ContactResponse & { live: Live<DirectMessage>[] }> {
    const left = await this.claimContact(from, kind, now);
    if (left === null) throw new ApiError(429, CONTACT_LIMIT_TEXT);
    const sent = await this.messages.sendPasswordRequest(from, text ? CONTACT_START[kind] + text : PASSWORD_REQUEST_TEXT, now);
    return { ok: true, nextAt: (left > 0 ? now : nextIstDay(now)).toISOString(), message: sent.mine, live: sent.live, left };
  }

  /** counts one more message to the admins for this IST day in ONE guarded write; how many are left after it, null when the day's are used up */
  private async claimContact(from: ObjectId, kind: ContactKind, now: Date): Promise<number | null> {
    const today = istDay(now);
    const claimed = await this.cols.users.findOneAndUpdate(
      { _id: from, blocked: { $ne: true }, deletedAt: { $exists: false }, $or: [{ contactDay: { $ne: today } }, { contactCount: { $lt: CONTACT_PER_DAY } }] },
      // a new day starts at 1; the last message's time and kind stay as the apps and the 🔑 tag read them
      [{ $set: { contactCount: { $cond: [{ $eq: ['$contactDay', today] }, { $add: ['$contactCount', 1] }, 1] }, contactDay: today, passwordRequestAt: now, contactKind: kind } }],
      { returnDocument: 'after', projection: { contactCount: 1 } },
    );
    return claimed ? Math.max(0, CONTACT_PER_DAY - (claimed.contactCount ?? CONTACT_PER_DAY)) : null;
  }

  /** a message from the game itself to one account: stored so no admin sees it, shown in that account's Support thread, counted as unread */
  async notice(to: ObjectId, text: string, now = new Date()): Promise<Live<DirectMessage>> {
    const me = to.toHexString();
    const doc: MessageDoc = { _id: new ObjectId(), pair: pairOf(SYSTEM_ID.toHexString(), me), from: SYSTEM_ID, to, sup: to, text, at: now, read: false };
    await this.cols.messages.insertOne(doc);
    await this.messages.prune(doc.pair);
    return { to: me, body: supportView(to, doc) };
  }

  /** my Support thread: the newest page before a time (or now), oldest first; a message passed on to every admin shows once */
  async history(me: string, before?: Date): Promise<DmHistoryResponse> {
    const meId = new ObjectId(me);
    const page = new Map<string, DirectMessage>();
    const docs = this.cols.messages.find({ sup: meId, ...(before ? { at: { $lt: before } } : {}) }).sort({ at: -1, _id: -1 });
    for await (const m of docs) {
      const shown = page.get(keyOf(meId, m));
      // another admin's copy of one I have: read once any admin read it
      if (shown) shown.read ||= m.read;
      else page.set(keyOf(meId, m), supportView(meId, m));
      // one more than a page: there are older ones (copies come one after another, so the page is whole)
      if (page.size > DM_PAGE_SIZE) break;
    }
    const list = [...page.values()];
    return { messages: list.slice(0, DM_PAGE_SIZE).reverse(), more: list.length > DM_PAGE_SIZE };
  }

  /** the Support chat in my list: none while the thread is empty. A player may write when their last message is PASSWORD_REQUEST_EVERY_H hours old; an admin's holds notices only */
  async chats(user: WithId<UserDoc>, now = new Date()): Promise<SupportChat[]> {
    // one call along the thread's index: its newest message, and how many of those sent to me are unread
    const [thread] = await this.cols.messages
      .aggregate<{ last: MessageDoc; unread: number }>([
        { $match: { sup: user._id } },
        { $sort: { at: -1, _id: -1 } },
        { $group: { _id: null, last: { $first: '$$ROOT' }, unread: { $sum: { $cond: [{ $and: [{ $eq: ['$to', user._id] }, { $eq: ['$read', false] }] }, 1, 0] } } } },
      ])
      .toArray();
    if (!thread) return [];
    const { last, unread } = thread;
    return [
      {
        id: SUPPORT_ID,
        username: SUPPORT_ID,
        displayName: SUPPORT_NAME,
        avatar: null,
        admin: true,
        last: supportView(user._id, last),
        unread,
        passwordRequestAt: passwordAskOf(user, now),
        // now: while some of the day's CONTACT_PER_DAY messages are left
        open: contactLeftOf(user, now) > 0,
      },
    ];
  }

  /** marks my Support thread read; the `dm:read` events: mine says 'support', each admin whose messages I read hears it as before */
  async markRead(me: string): Promise<Live<DmReadEvent>[]> {
    const meId = new ObjectId(me);
    const unread = { sup: meId, to: meId, read: false };
    const senders = await this.cols.messages.distinct('from', unread);
    if (senders.length === 0) return [];
    await this.cols.messages.updateMany(unread, { $set: { read: true } });
    const admins = senders.filter((id) => !id.equals(SYSTEM_ID)).map((id) => id.toHexString());
    return [{ to: me, body: { reader: me, other: SUPPORT_ID } }, ...admins.map((id) => ({ to: id, body: { reader: me, other: id } }))];
  }

  /** deletes my own message from my Support thread: every admin's copy goes. Mine hears 'support', each admin their own copy's id */
  async unsend(me: string, messageId: string): Promise<Live<DmDeletedEvent>[]> {
    const meId = new ObjectId(me);
    const id = new ObjectId(messageId);
    let copies = await this.cols.messages.find({ sup: meId, from: meId, fan: id }).toArray();
    if (copies.length === 0) {
      // from before messages were passed on under one id: the copies share their time and text
      const one = await this.cols.messages.findOne({ _id: id, sup: meId });
      if (!one) throw new ApiError(404, 'That message was already deleted');
      if (!one.from.equals(meId)) throw new ApiError(403, 'You can only delete your own messages');
      copies = await this.cols.messages.find({ sup: meId, from: meId, ...(one.fan ? { fan: one.fan } : { at: one.at, text: one.text, fan: { $exists: false } }) }).toArray();
    }
    await this.cols.messages.deleteMany({ _id: { $in: copies.map((c) => c._id) } });
    return [
      { to: me, body: { id: messageId, from: me, to: SUPPORT_ID } },
      ...copies.map((c) => ({ to: c.to.toHexString(), body: { id: c._id.toHexString(), from: me, to: c.to.toHexString() } })),
    ];
  }

  /**
   * messages from before the Support thread: those between an admin and a player who isn't their friend get the player's `sup`,
   * so they show in that player's thread. After the first run this finds nothing; returns how many it marked
   */
  async backfill(): Promise<number> {
    const admins = (await this.cols.users.find({ role: 'admin' }, { projection: { _id: 1 } }).toArray()).map((a) => a._id);
    const isAdmin = new Set(admins.map((a) => a.toHexString()));
    const old = { sup: { $exists: false } };
    let done = 0;
    for (const a of admins) {
      const others = [...(await this.cols.messages.distinct('to', { from: a, ...old })), ...(await this.cols.messages.distinct('from', { to: a, ...old }))];
      if (others.length === 0) continue;
      const friends = new Set(await this.friends.friendIdsOf(a.toHexString()));
      for (const hex of new Set(others.map((o) => o.toHexString()))) {
        if (isAdmin.has(hex) || friends.has(hex)) continue;
        const res = await this.cols.messages.updateMany({ pair: pairOf(a.toHexString(), hex), ...old }, { $set: { sup: new ObjectId(hex) } });
        done += res.modifiedCount;
      }
    }
    return done;
  }
}
