import { ObjectId, type Collection, type UpdateFilter, type WithId } from 'mongodb';
import type { Actor, Collections, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import {
  GIFT_ACTIVE_DAYS,
  GIFT_CLAIM_DAYS,
  GIFT_MAX_COINS,
  GIFT_MESSAGE_MAX,
  type AdminGift,
  type AdminGiftsResponse,
  type GiftActiveDays,
  type GiftAudience,
  type GiftClaim,
  type GiftRequest,
} from '../types.js';
import { asPayload } from '../validate.js';
import { coinLedger } from './coinLedger.js';

/** admin gift ids kept on each account (users.giftsClaimed), newest last; ended gifts are pruned first */
export const GIFT_KEEP_CLAIMED = 20;
/** gifts that can be claimable at once; below GIFT_KEEP_CLAIMED so a live gift never drops off an account's list */
export const MAX_LIVE_GIFTS = 10;
/** gifts in the admin list */
export const GIFT_LIST_SIZE = 20;
/** how long the live gifts stay in memory before they are read again */
export const GIFT_CACHE_MS = 30_000;
const DAY_MS = 86_400_000;

/** one admin gift to many accounts (collection `gifts`); accounts claim it on their next GET /api/me */
export interface GiftDoc {
  _id: ObjectId;
  coins: number;
  audience: GiftAudience;
  message: string;
  by: ObjectId | null;
  /** the admin's display name then */
  byName: string | null;
  sentAt: Date;
  expiresAt: Date;
  stoppedAt?: Date;
  stoppedBy?: ObjectId | null;
  /** 'active' only: the accounts seen in the window when it was sent; dropped once it stops or expires */
  ids?: ObjectId[];
  /** accounts that could claim it when it was sent */
  eligible: number;
  /** accounts paid so far */
  claimed: number;
}

/** a live gift as kept in memory */
interface LiveGift {
  id: ObjectId;
  coins: number;
  message: string;
  sentAt: number;
  expiresAt: number;
  /** null: every account that existed when it was sent */
  ids: Set<string> | null;
}

/** checks POST /api/admin/gifts; the message is plain text, trimmed */
export function parseGiftRequest(body: unknown): GiftRequest {
  const b = asPayload(body);
  const coins = b.coins;
  if (typeof coins !== 'number' || !Number.isInteger(coins) || coins < 1 || coins > GIFT_MAX_COINS) {
    throw new ApiError(400, `Coins must be a whole number from 1 to ${GIFT_MAX_COINS}`);
  }
  const a = b.audience as { kind?: unknown; days?: unknown } | null | undefined;
  let audience: GiftAudience;
  if (a && typeof a === 'object' && a.kind === 'all') audience = { kind: 'all' };
  else if (a && typeof a === 'object' && a.kind === 'active' && (GIFT_ACTIVE_DAYS as readonly unknown[]).includes(a.days)) {
    audience = { kind: 'active', days: a.days as GiftActiveDays };
  } else throw new ApiError(400, 'Pick everyone, or accounts active in the last 7 or 30 days');
  if (typeof b.message !== 'string') throw new ApiError(400, 'Write a short message');
  // one line of plain text: no markup or control characters
  const message = b.message.replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  if (message.length < 1 || message.length > GIFT_MESSAGE_MAX) throw new ApiError(400, `The message must be 1 to ${GIFT_MESSAGE_MAX} characters`);
  return { coins, audience, message };
}

/** who a gift is for, in words (audit lines) */
const audienceText = (a: GiftAudience) => (a.kind === 'all' ? 'every account' : `accounts active in the last ${a.days} days`);

/** gift to everyone: one small document per gift, paid lazily to each eligible account with one guarded write */
export class GiftService {
  private live: { at: number; gifts: LiveGift[] } | null = null;

  constructor(
    private readonly cols: Collections,
    private readonly gifts: Collection<GiftDoc>,
  ) {}

  /** the admin list, newest first */
  async ensureIndexes(): Promise<void> {
    await this.gifts.createIndex({ sentAt: -1 });
  }

  /** sends a gift; for 'active' the accounts seen in the window are kept on the gift, so later visits don't change who gets it */
  async send(req: GiftRequest, by: Actor, now = new Date()): Promise<AdminGiftsResponse> {
    const running = await this.gifts.countDocuments({ stoppedAt: { $exists: false }, expiresAt: { $gt: now } });
    if (running >= MAX_LIVE_GIFTS) throw new ApiError(409, `At most ${MAX_LIVE_GIFTS} gifts can run at once. Stop one first`);
    let ids: ObjectId[] | undefined;
    let eligible: number;
    if (req.audience.kind === 'active') {
      const since = new Date(now.getTime() - req.audience.days * DAY_MS);
      // along the lastSeenAt index; blocked accounts are left out
      const seen = await this.cols.users
        .find({ lastSeenAt: { $gte: since }, createdAt: { $lt: now }, blocked: { $ne: true } }, { projection: { _id: 1 } })
        .toArray();
      ids = seen.map((u) => u._id);
      eligible = ids.length;
    } else {
      eligible = await this.cols.users.countDocuments({ createdAt: { $lt: now }, blocked: { $ne: true } });
    }
    const admin = by.userId ? await this.cols.users.findOne({ _id: by.userId }, { projection: { displayName: 1 } }) : null;
    const doc: GiftDoc = {
      _id: new ObjectId(),
      coins: req.coins,
      audience: req.audience,
      message: req.message,
      by: by.userId,
      byName: admin?.displayName ?? null,
      sentAt: now,
      expiresAt: new Date(now.getTime() + GIFT_CLAIM_DAYS * DAY_MS),
      ...(ids ? { ids } : {}),
      eligible,
      claimed: 0,
    };
    await this.gifts.insertOne(doc);
    this.live = null;
    await this.log(by, admin?.displayName ?? null, [`Gift sent: 🪙 ${req.coins} to ${audienceText(req.audience)} (${eligible}) · "${req.message}"`], now);
    return this.list(now);
  }

  /** ends a gift early: accounts that haven't claimed it no longer get it */
  async stop(id: string, by: Actor, now = new Date()): Promise<AdminGiftsResponse> {
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, 'Gift not found');
    const _id = new ObjectId(id);
    const doc = await this.gifts.findOneAndUpdate(
      { _id, stoppedAt: { $exists: false }, expiresAt: { $gt: now } },
      { $set: { stoppedAt: now, stoppedBy: by.userId }, $unset: { ids: '' } },
      { returnDocument: 'after', projection: { ids: 0 } },
    );
    if (!doc) {
      const exists = await this.gifts.countDocuments({ _id }, { limit: 1 });
      throw exists ? new ApiError(409, 'That gift has already ended') : new ApiError(404, 'Gift not found');
    }
    this.live = null;
    const admin = by.userId ? await this.cols.users.findOne({ _id: by.userId }, { projection: { displayName: 1 } }) : null;
    await this.log(by, admin?.displayName ?? null, [`Gift stopped: 🪙 ${doc.coins} to ${audienceText(doc.audience)} · ${doc.claimed} of ${doc.eligible} claimed`], now);
    return this.list(now);
  }

  /** the latest gifts for the admin list; expired gifts drop their account list here */
  async list(now = new Date()): Promise<AdminGiftsResponse> {
    await this.gifts.updateMany({ expiresAt: { $lte: now }, ids: { $exists: true } }, { $unset: { ids: '' } });
    const docs = await this.gifts.find({}, { projection: { ids: 0 } }).sort({ sentAt: -1 }).limit(GIFT_LIST_SIZE).toArray();
    return { gifts: docs.map((d) => toAdminGift(d, now)) };
  }

  /** pays every gift this account can still claim, in one guarded write (two tabs at once pay once); [] when nothing is due */
  async claim(user: WithId<UserDoc>, now = new Date()): Promise<{ user: WithId<UserDoc>; paid: GiftClaim[] }> {
    const live = await this.liveGifts(now);
    if (live.length === 0) return { user, paid: [] };
    let me = user;
    // a second try only when another request changed the account's list in between
    for (let tries = 0; tries < 2; tries++) {
      if (me.blocked) return { user: me, paid: [] };
      const due = dueFor(me, live, now);
      if (due.length === 0) return { user: me, paid: [] };
      // ended gifts leave the list first, so only live ones fill it and none drops off while it can still pay
      await this.pruneClaimed(me, live, now);
      const ids = due.map((g) => g.id);
      const total = due.reduce((s, g) => s + g.coins, 0);
      const updated = await this.cols.users.findOneAndUpdate(
        { _id: me._id, blocked: { $ne: true }, giftsClaimed: { $nin: ids } },
        { $inc: { coins: total }, $push: { giftsClaimed: { $each: ids, $slice: -GIFT_KEEP_CLAIMED } } },
        { returnDocument: 'after' },
      );
      if (updated) {
        coinLedger.add('admin_gift', total, now);
        await this.gifts.updateMany({ _id: { $in: ids } }, { $inc: { claimed: 1 } });
        return { user: updated, paid: due.map((g) => ({ id: g.id.toHexString(), coins: g.coins, message: g.message })) };
      }
      const fresh = await this.cols.users.findOne({ _id: me._id });
      if (!fresh) return { user: me, paid: [] };
      me = fresh;
    }
    return { user: me, paid: [] };
  }

  /** drops claimed ids whose gift has stopped, expired or gone (checked in the database, never from memory alone) */
  private async pruneClaimed(user: WithId<UserDoc>, live: LiveGift[], now: Date): Promise<void> {
    const liveIds = new Set(live.map((g) => g.id.toHexString()));
    const unsure = (user.giftsClaimed ?? []).filter((x) => !liveIds.has(x.toHexString()));
    if (unsure.length === 0) return;
    const still = await this.gifts.find({ _id: { $in: unsure }, stoppedAt: { $exists: false }, expiresAt: { $gt: now } }, { projection: { _id: 1 } }).toArray();
    const keep = new Set(still.map((g) => g._id.toHexString()));
    const ended = unsure.filter((x) => !keep.has(x.toHexString()));
    if (ended.length > 0) await this.cols.users.updateOne({ _id: user._id }, { $pull: { giftsClaimed: { $in: ended } } } as UpdateFilter<UserDoc>);
  }

  /** gifts still claimable, from memory for GIFT_CACHE_MS */
  private async liveGifts(now: Date): Promise<LiveGift[]> {
    const t = now.getTime();
    if (this.live && t - this.live.at < GIFT_CACHE_MS && t >= this.live.at) return this.live.gifts.filter((g) => g.expiresAt > t);
    const docs = await this.gifts.find({ stoppedAt: { $exists: false }, expiresAt: { $gt: now } }).toArray();
    const gifts = docs.map((d) => ({
      id: d._id,
      coins: d.coins,
      message: d.message,
      sentAt: d.sentAt.getTime(),
      expiresAt: d.expiresAt.getTime(),
      ids: d.audience.kind === 'active' ? new Set((d.ids ?? []).map((x) => x.toHexString())) : null,
    }));
    this.live = { at: t, gifts };
    return gifts;
  }

  /** one line in admin_audit, shown with the settings changes */
  private async log(by: Actor, byName: string | null, changes: string[], at: Date): Promise<void> {
    await this.cols.adminAudit.insertOne({ _id: new ObjectId(), by: by.userId, byName, action: 'settings', changes, at });
  }
}

/** live gifts this account may claim: it existed when each was sent, was in its audience then and hasn't been paid it */
function dueFor(user: WithId<UserDoc>, live: LiveGift[], now: Date): LiveGift[] {
  const paid = new Set((user.giftsClaimed ?? []).map((x) => x.toHexString()));
  const me = user._id.toHexString();
  const created = user.createdAt.getTime();
  return live.filter((g) => g.expiresAt > now.getTime() && created < g.sentAt && !paid.has(g.id.toHexString()) && (g.ids === null || g.ids.has(me)));
}

function toAdminGift(d: GiftDoc, now: Date): AdminGift {
  const status: AdminGift['status'] = d.stoppedAt ? 'stopped' : d.expiresAt <= now ? 'expired' : 'live';
  return {
    id: d._id.toHexString(),
    coins: d.coins,
    audience: d.audience,
    message: d.message,
    by: d.byName,
    sentAt: d.sentAt.toISOString(),
    expiresAt: d.expiresAt.toISOString(),
    stoppedAt: d.stoppedAt?.toISOString() ?? null,
    eligible: d.eligible,
    claimed: d.claimed,
    status,
  };
}
