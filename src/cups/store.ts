// Cups in MongoDB: one document per cup, every write guarded on its rev; trophies and cup counts on the accounts.
import { randomInt } from 'node:crypto';
import { MongoServerError, ObjectId, type AnyBulkWriteOperation } from 'mongodb';
import { istDay } from '../days.js';
import type { Collections, CupDoc, UserDoc } from '../db/documents.js';
import { coinLedger } from '../services/coinLedger.js';
import { CUP_FINISH_DAILY, CUP_PRIZE_DAILY, CUPS, type CupTrophy } from '../types.js';
import { entryIds } from './entry.js';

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

/** an entry no cup knows goes back once it is this old (its player is well past joining) */
export const ENTRY_ORPHAN_MS = 10 * 60_000;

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

  /** the rev of every unfinished cup as saved, by its id */
  async revs(): Promise<Map<string, number>> {
    const docs = await this.cols.cups.find({ status: { $in: ['lobby', 'running'] } }, { projection: { rev: 1 } }).toArray();
    return new Map(docs.map((d) => [d._id, d.rev]));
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

  /** takes a cup's entry in one guarded write, once per entry id, and keeps it on the account until it is settled; paid false: too few coins; have: the coins they have now */
  async payEntry(userId: string, cup: string, entry: string, coins: number, at = new Date()): Promise<{ paid: boolean; have: number }> {
    if (!isAccount(userId)) return { paid: false, have: 0 };
    const _id = new ObjectId(userId);
    const after = await this.cols.users.findOneAndUpdate(
      { _id, deletedAt: { $exists: false }, coins: { $gte: coins }, 'cupEntries.id': { $ne: entry } },
      { $inc: { coins: -coins }, $push: { cupEntries: { id: entry, cup, coins, at } } },
      { returnDocument: 'after', projection: { coins: 1 } },
    );
    if (after) {
      coinLedger.add('cup_entry', -coins, at);
      return { paid: true, have: after.coins };
    }
    const u = await this.cols.users.findOne({ _id }, { projection: { coins: 1, cupEntries: 1 } });
    return { paid: !!u?.cupEntries?.some((e) => e.id === entry), have: u?.coins ?? 0 };
  }

  /** settles one entry in one guarded write, so it can only happen once: the entry leaves the account and these coins come in (all of it back, a part of the pot, or 0); false: it was settled before */
  async settleEntry(userId: string, entry: string, coins: number, reason: 'cup_entry' | 'cup_pot' = 'cup_entry'): Promise<boolean> {
    if (!isAccount(userId)) return false;
    const res = await this.cols.users.updateOne({ _id: new ObjectId(userId), 'cupEntries.id': entry }, { $inc: { coins }, $pull: { cupEntries: { id: entry } } });
    if (res.modifiedCount !== 1) return false;
    coinLedger.add(reason, coins);
    return true;
  }

  /** cups with entries still on their way out (a restart came in between) */
  settleDue(): Promise<CupDoc[]> {
    return this.cols.cups.find({ 'settle.0': { $exists: true } }).toArray();
  }

  /** entries older than ENTRY_ORPHAN_MS that no cup knows go back (the server stopped between paying and joining); returns how many. owes: hears of each cup that still has entries to settle. Accounts are read first: an entry its cup settles meanwhile is gone from them, so it can't come back twice */
  async sweepEntries(now = Date.now(), owes: (cup: string) => void = () => {}): Promise<number> {
    const before = new Date(now - ENTRY_ORPHAN_MS);
    const users = await this.cols.users.find({ 'cupEntries.at': { $lt: before } }, { projection: { cupEntries: 1 } }).toArray();
    const old = users.flatMap((u) => (u.cupEntries ?? []).filter((e) => e.at < before).map((e) => ({ ...e, user: u._id.toHexString() })));
    if (old.length === 0) return 0;
    const cups = await this.cols.cups.find({ _id: { $in: [...new Set(old.map((e) => e.cup))] } }, { projection: { paid: 1, settle: 1 } }).toArray();
    for (const c of cups) if (c.settle?.length) owes(c._id);
    const known = new Set(cups.flatMap((c) => entryIds(c)));
    let n = 0;
    for (const e of old) {
      if (known.has(e.id)) continue;
      try {
        if (await this.settleEntry(e.user, e.id, e.coins)) n++;
      } catch (err) {
        // the others still get theirs; this one is looked for again next time
        console.error('[cups] could not give an entry back yet:', (err as Error).message);
      }
    }
    return n;
  }

  /** an account's trophies and its top-three prizes paid today (IST), in one read (the My Cups page) */
  async shelfOf(userId: string, now = new Date()): Promise<{ trophies: CupTrophy[]; prizesToday: number }> {
    if (!isAccount(userId)) return { trophies: [], prizesToday: 0 };
    const u = await this.cols.users.findOne({ _id: new ObjectId(userId) }, { projection: { trophies: 1, cupPrizes: 1 } });
    const day = istDay(now);
    return { trophies: u?.trophies ?? [], prizesToday: u?.cupPrizes?.filter((p) => p.day === day && !p.finish).length ?? 0 };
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
