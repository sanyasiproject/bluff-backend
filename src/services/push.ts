import { ObjectId } from 'mongodb';
import webpush from 'web-push';
import type { Collections } from '../db/documents.js';
import { gameInfo, type InviteEvent } from '../types.js';

/** an invite is useless after a while; the push service drops it if the phone stays offline longer */
const INVITE_TTL_SEC = 10 * 60;
/** phones kept per account; subscribing another drops the oldest */
export const PUSH_MAX_PHONES = 5;
/** sends running at once for one invite */
const PUSH_CONCURRENCY = 3;
/** failed sends in a row (not 404/410) before a phone is forgotten */
export const PUSH_MAX_FAILS = 3;

/** the browser push service's address and keys for one phone */
export interface PushTarget {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** sends one encrypted message; tests pass a fake */
export type PushSend = (target: PushTarget, payload: string, options: { TTL: number }) => Promise<unknown>;

export interface PushOptions {
  publicKey: string;
  privateKey: string;
  /** mailto:… or an https URL the push services can reach the owner at */
  subject: string;
  send?: PushSend;
}

/** what the notification shows; the app's service worker reads it */
export interface InvitePush {
  kind: 'invite';
  title: string;
  body: string;
  /** opened on tap */
  url: string;
  /** a newer invite from the same friend replaces the older one */
  tag: string;
}

/** a cup notice (match ready, cup invite); the service worker reads the same fields as an invite */
export interface NoticePush {
  kind: 'cup';
  title: string;
  body: string;
  url: string;
  tag: string;
}

/** friend-invite notifications: phones per account, and sending to them */
export class PushService {
  /** null when push isn't set up on this server */
  readonly publicKey: string | null = null;
  private readonly send: PushSend | null = null;

  constructor(
    private readonly cols: Collections,
    opts: PushOptions | null,
  ) {
    if (!opts?.publicKey || !opts.privateKey || !opts.subject) return;
    try {
      if (!opts.send) webpush.setVapidDetails(opts.subject, opts.publicKey, opts.privateKey);
      this.send = opts.send ?? ((target, payload, options) => webpush.sendNotification(target, payload, options));
      this.publicKey = opts.publicKey;
    } catch (err) {
      // a bad key or subject turns push off instead of stopping the server
      console.error('[push] keys not usable, notifications are off:', (err as Error).message);
    }
  }

  /** the server has push keys (an admin can still switch invites off) */
  get ready(): boolean {
    return this.send !== null;
  }

  /** this phone gets the account's invites; the same phone moves to whoever subscribes last */
  async subscribe(userId: ObjectId, sub: { endpoint: string; p256dh: string; auth: string }): Promise<void> {
    const now = new Date();
    await this.cols.push.updateOne(
      { endpoint: sub.endpoint },
      { $set: { userId, p256dh: sub.p256dh, auth: sub.auth, updatedAt: now }, $setOnInsert: { _id: new ObjectId(), createdAt: now } },
      { upsert: true },
    );
    // keep only the newest phones of this account
    const old = await this.cols.push.find({ userId }, { projection: { _id: 1 } }).sort({ updatedAt: -1, _id: -1 }).skip(PUSH_MAX_PHONES).toArray();
    if (old.length > 0) await this.cols.push.deleteMany({ _id: { $in: old.map((p) => p._id) } });
  }

  async unsubscribe(userId: ObjectId, endpoint: string): Promise<void> {
    await this.cols.push.deleteOne({ endpoint, userId });
  }

  /** sends the invite to every phone of that account; returns how many took it. Phones the service says are gone are forgotten */
  async sendInvite(toUserId: string, invite: InviteEvent): Promise<number> {
    const payload: InvitePush = {
      kind: 'invite',
      title: invite.game ? `${invite.fromName} invited you to play ${gameInfo(invite.game).name}` : `${invite.fromName} invited you to play`,
      body: `Tap to join room ${invite.code}`,
      url: `/?room=${invite.code}`,
      tag: `invite-${invite.fromId}`,
    };
    return this.deliver(toUserId, JSON.stringify(payload), INVITE_TTL_SEC);
  }

  /** any other notice (cups: a match is ready, a cup invite) to every phone of that account; returns how many took it */
  async sendNotice(toUserId: string, notice: { title: string; body: string; url: string; tag: string }, ttlSec: number): Promise<number> {
    const payload: NoticePush = { kind: 'cup', ...notice };
    return this.deliver(toUserId, JSON.stringify(payload), Math.max(60, Math.round(ttlSec)));
  }

  /** one message to each of the account's newest phones, a few at a time; returns how many took it */
  private async deliver(toUserId: string, text: string, ttl: number): Promise<number> {
    if (!this.send || !/^[a-f0-9]{24}$/i.test(toUserId)) return 0;
    const userId = new ObjectId(toUserId);
    // blocked accounts get nothing
    if ((await this.cols.users.countDocuments({ _id: userId, blocked: { $ne: true } }, { limit: 1 })) === 0) return 0;
    const phones = await this.cols.push.find({ userId }).sort({ updatedAt: -1 }).limit(PUSH_MAX_PHONES).toArray();
    const sendOne = async (p: (typeof phones)[number]): Promise<number> => {
      try {
        await this.send!({ endpoint: p.endpoint, keys: { p256dh: p.p256dh, auth: p.auth } }, text, { TTL: ttl });
        await this.cols.push.updateOne({ _id: p._id }, { $set: { lastSentAt: new Date() }, $unset: { fails: '' } });
        return 1;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        // the phone unsubscribed or the browser data was cleared
        if (status === 404 || status === 410) await this.cols.push.deleteOne({ _id: p._id });
        else {
          console.error('[push] could not send:', status ?? (err as Error).message);
          // a phone that keeps failing is forgotten too
          await this.cols.push.deleteOne({ _id: p._id, fails: { $gte: PUSH_MAX_FAILS - 1 } });
          await this.cols.push.updateOne({ _id: p._id }, { $inc: { fails: 1 } });
        }
        return 0;
      }
    };
    // a few sends at a time
    let sent = 0;
    let next = 0;
    const worker = async () => {
      while (next < phones.length) {
        const got = await sendOne(phones[next++]!);
        sent += got;
      }
    };
    await Promise.all(Array.from({ length: Math.min(PUSH_CONCURRENCY, phones.length) }, worker));
    return sent;
  }
}
