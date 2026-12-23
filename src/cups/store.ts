// Cups in MongoDB: one document per cup, every write guarded on its rev; trophies and cup counts on the accounts.
import { randomInt } from 'node:crypto';
import { MongoServerError, ObjectId, type AnyBulkWriteOperation } from 'mongodb';
import { istDay } from '../days.js';
import type { Collections, CupDoc, UserDoc } from '../db/documents.js';
import { coinLedger } from '../services/coinLedger.js';
import { CUP_FINISH_DAILY, CUP_PRIZE_DAILY, CUPS, type CupTrophy } from '../types.js';

/** letters for cup codes (no I or O, like room codes) */
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
/** codes tried before giving up on a new cup */
const CODE_TRIES = 12;
/** room game ids kept per cup, so a game never counts twice */
export const CUP_APPLIED_KEEP = 200;
/** a finished cup stays this long, then MongoDB deletes it */
export const CUP_KEEP_MS = 60 * 86_400_000;

/** cup prizes remembered per account (well over a day's limit, so a retry never pays twice) */
export const CUP_PRIZES_KEEP = 50;

export const newCupCode = (): string => Array.from({ length: CUPS.codeLength }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');

const isDuplicate = (err: unknown) => err instanceof MongoServerError && err.code === 11000;
const isAccount = (id: string) => /^[a-f0-9]{24}$/i.test(id);

export class CupStore {
  constructor(private readonly cols: Collections) {}

  /** saves a new cup under a fresh code (another code on a clash) */
  async insert(make: (code: string) => CupDoc): Promise<CupDoc> {
    for (let i = 0; i < CODE_TRIES; i++) {
      const doc = make(newCupCode());
      try {
        await this.cols.cups.insertOne(doc);
        return doc;
      } catch (err) {
        if (!isDuplicate(err)) throw err;
      }
    }
    throw new Error('no free cup code');
  }

  load(id: string): Promise<CupDoc | null> {
    return this.cols.cups.findOne({ _id: id });
  }

  byCode(code: string): Promise<CupDoc | null> {
    return this.cols.cups.findOne({ code });
  }

  /** cups still in the lobby or running (the runner holds these) */
  unfinished(): Promise<CupDoc[]> {
    return this.cols.cups.find({ status: { $in: ['lobby', 'running'] } }).toArray();
  }

  /** writes the cup if nobody else did since it was read (its rev); false on a clash */
  async save(doc: CupDoc): Promise<boolean> {
    const res = await this.cols.cups.replaceOne({ _id: doc._id, rev: doc.rev }, { ...doc, rev: doc.rev + 1 });
    return res.matchedCount === 1;
  }

  /** an account's cups: unfinished ones and those that ended since `since`, newest first */
  mine(userId: string, since: Date, limit: number): Promise<CupDoc[]> {
    return this.cols.cups
      .find({ entrantIds: userId, $or: [{ status: { $in: ['lobby', 'running'] } }, { updatedAt: { $gte: since } }] })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .toArray();
  }

  /** unfinished cups an account is still in, and those it hosts */
  async counts(userId: string): Promise<{ member: number; host: number }> {
    const open = { status: { $in: ['lobby', 'running'] as CupDoc['status'][] } };
    const [member, host] = await Promise.all([
      this.cols.cups.countDocuments({ ...open, entrantIds: userId, entrants: { $elemMatch: { id: userId, left: false } } }),
      this.cols.cups.countDocuments({ ...open, hostId: userId }),
    ]);
    return { member, host };
  }

  /** a cup's end: every player still in counts a cup played; the champions count a win and get the trophy */
  async crown(players: string[], champions: string[], trophy: CupTrophy | ((userId: string) => CupTrophy)): Promise<void> {
    const ops: AnyBulkWriteOperation<UserDoc>[] = [];
    for (const id of new Set([...players, ...champions])) {
      if (!isAccount(id)) continue;
      const won = champions.includes(id);
      const inc: Record<string, number> = { 'stats.cupsPlayed': 1, ...(won ? { 'stats.cupsWon': 1 } : {}) };
      const mine = typeof trophy === 'function' ? trophy(id) : trophy;
      // the champion's count for this named cup
      if (won && mine.kind) inc[`stats.cupKinds.${mine.kind}`] = 1;
      ops.push({
        updateOne: {
          filter: { _id: new ObjectId(id) },
          update: won ? { $inc: inc, $push: { trophies: { $each: [mine], $position: 0, $slice: CUPS.trophiesKeep } } } : { $inc: inc },
        },
      });
    }
    if (ops.length > 0) await this.cols.users.bulkWrite(ops, { ordered: false });
  }

  /** finished cups with prizes still to pay (a restart came in between) */
  prizeDue(): Promise<CupDoc[]> {
    return this.cols.cups.find({ status: 'done', prizeDue: true }).toArray();
  }

  /** pays one cup prize in one guarded write: once per cup, at most CUP_PRIZE_DAILY a day (finish prizes: CUP_FINISH_DAILY of their own); already: paid by an earlier try */
  async payPrize(userId: string, cup: string, coins: number, at: Date, finish = false): Promise<'paid' | 'already' | 'limit' | 'gone'> {
    if (!isAccount(userId)) return 'gone';
    const _id = new ObjectId(userId);
    const day = istDay(at);
    const same = { $and: [{ $eq: ['$$this.day', day] }, { $eq: [{ $ifNull: ['$$this.finish', false] }, finish] }] };
    const today = { $size: { $filter: { input: { $ifNull: ['$cupPrizes', []] }, cond: same } } };
    const res = await this.cols.users.updateOne(
      { _id, deletedAt: { $exists: false }, 'cupPrizes.cup': { $ne: cup }, $expr: { $lt: [today, finish ? CUP_FINISH_DAILY : CUP_PRIZE_DAILY] } },
      { $inc: { coins }, $push: { cupPrizes: { $each: [{ cup, day, coins, ...(finish ? { finish } : {}) }], $slice: -CUP_PRIZES_KEEP } } },
    );
    if (res.modifiedCount === 1) {
      coinLedger.add(finish ? 'cup_finish' : 'cup_prize', coins, at);
      return 'paid';
    }
    const u = await this.cols.users.findOne({ _id }, { projection: { cupPrizes: 1, deletedAt: 1 } });
    if (!u || u.deletedAt) return 'gone';
    return u.cupPrizes?.some((p) => p.cup === cup) ? 'already' : 'limit';
  }

  async trophiesOf(userId: string): Promise<CupTrophy[]> {
    if (!isAccount(userId)) return [];
    const u = await this.cols.users.findOne({ _id: new ObjectId(userId) }, { projection: { trophies: 1 } });
    return u?.trophies ?? [];
  }

  /** top-three cup prizes paid to an account today (IST) */
  async prizesToday(userId: string, now = new Date()): Promise<number> {
    if (!isAccount(userId)) return 0;
    const u = await this.cols.users.findOne({ _id: new ObjectId(userId) }, { projection: { cupPrizes: 1 } });
    const day = istDay(now);
    return u?.cupPrizes?.filter((p) => p.day === day && !p.finish).length ?? 0;
  }
}
