import { ObjectId, type Document, type WithId } from 'mongodb';
import type { Collections, MessageDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import {
  ADMIN_QUERIES_PAGE,
  CONTACT_KINDS,
  CONTACT_START,
  DM_PAGE_SIZE,
  levelOf,
  PASSWORD_FORGOT_TEXT,
  PASSWORD_REQUEST_TEXT,
  RESET_CODE,
  type AdminQueriesResponse,
  type AdminQuery,
  type AdminQueryMessage,
  type AdminQueryThreadResponse,
  type AdminQueryUser,
  type ContactKind,
  type DirectMessage,
} from '../types.js';
import { messageView, pairOf, supportView, SYSTEM_ID, type Live, type MessageService } from './messages.js';
import { keyOf } from './support.js';
import { avatarOf, statsOf } from './users.js';

/** the fields a thread's card needs from the player's account */
type Asker = Pick<WithId<UserDoc>, '_id' | 'username' | 'displayName' | 'avatar' | 'stats' | 'coins' | 'createdAt' | 'blocked' | 'resetCode' | 'deletedAt'>;
const ASKER = { username: 1, displayName: 1, avatar: 1, stats: 1, coins: 1, createdAt: 1, blocked: 1, 'resetCode.until': 1, 'resetCode.tries': 1, deletedAt: 1 } as const;

/** one thread as the list's aggregation gives it; asked / answered: the newest the player and an admin wrote, as [time, id, text] */
interface ThreadRow {
  _id: ObjectId;
  last: MessageDoc;
  asked: [Date, ObjectId, string] | null;
  answered: [Date, ObjectId] | null;
  waiting: boolean;
}

const userView = (u: Asker, now = Date.now()): AdminQueryUser => ({
  id: u._id.toHexString(),
  username: u.username,
  displayName: u.displayName,
  avatar: avatarOf(u),
  level: levelOf(statsOf(u)),
  coins: u.coins,
  createdAt: u.createdAt.toISOString(),
  blocked: u.blocked ?? false,
  resetCode: !!u.resetCode && u.resetCode.until.getTime() > now && u.resetCode.tries < RESET_CODE.maxTries,
});

/** a thread's message as every admin reads it: the player's under its shared id, an admin's with that admin's name */
const view = (player: ObjectId, m: MessageDoc, names: Map<string, string>): AdminQueryMessage => {
  const from = m.from.equals(player) ? 'player' : m.from.equals(SYSTEM_ID) ? 'game' : 'admin';
  return {
    id: (from === 'player' ? (m.fan ?? m._id) : m._id).toHexString(),
    from,
    adminName: from === 'admin' ? (names.get(m.from.toHexString()) ?? null) : null,
    text: m.text,
    at: m.at.toISOString(),
  };
};

/** what a player's message is about, from how it starts; null for a plain reply from before the starts */
const kindOf = (text: string | undefined): ContactKind | null => {
  if (!text) return null;
  if (text === PASSWORD_REQUEST_TEXT || text === PASSWORD_FORGOT_TEXT) return 'password';
  return CONTACT_KINDS.find((k) => text.startsWith(CONTACT_START[k])) ?? null;
};

/**
 * Admin → Queries: the ONE inbox all admins share, read from what is stored already. A thread is every message with `sup` = the
 * player's id: what they wrote (a copy per admin, shown once), any admin's answers and the game's own notices
 */
/** an admin opened their own message in Queries */
export const QUERY_OWN_TEXT = 'This is your own message. Another admin can answer it';

export class QueryService {
  constructor(
    private readonly cols: Collections,
    private readonly messages: MessageService,
  ) {}

  /** every thread, newest last message first, ADMIN_QUERIES_PAGE a page; `before`: threads whose last message is older */
  async list(before?: Date): Promise<AdminQueriesResponse> {
    const admin: Document = { $and: [{ $ne: ['$from', '$sup'] }, { $ne: ['$from', SYSTEM_ID] }] };
    const [found] = await this.cols.messages
      .aggregate<{ waiting: { n: number }[]; page: ThreadRow[] }>([
        { $match: { sup: { $exists: true } } },
        { $sort: { at: -1, _id: -1 } },
        {
          $group: {
            _id: '$sup',
            last: { $first: '$$ROOT' },
            asked: { $max: { $cond: [{ $eq: ['$from', '$sup'] }, ['$at', '$_id', '$text'], null] } },
            answered: { $max: { $cond: [admin, ['$at', '$_id'], null] } },
          },
        },
        // a thread with only the game's own notices is no query
        { $match: { $or: [{ asked: { $ne: null } }, { answered: { $ne: null } }] } },
        // threads of deleted accounts are left out
        {
          $lookup: {
            from: this.cols.users.collectionName,
            let: { id: '$_id' },
            pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$id'] }, deletedAt: { $exists: false } } }, { $project: { _id: 1 } }],
            as: 'owner',
          },
        },
        { $match: { 'owner.0': { $exists: true } } },
        // the last word is the player's; the game's notices are in neither side
        { $set: { waiting: { $gt: ['$asked', '$answered'] } } },
        {
          $facet: {
            waiting: [{ $match: { waiting: true } }, { $count: 'n' }],
            page: [
              ...(before ? [{ $match: { 'last.at': { $lt: before } } }] : []),
              { $sort: { 'last.at': -1, 'last._id': -1 } },
              { $limit: ADMIN_QUERIES_PAGE + 1 },
              { $project: { owner: 0 } },
            ],
          },
        },
      ])
      .toArray();
    const rows = (found?.page ?? []).slice(0, ADMIN_QUERIES_PAGE);
    const people = await this.people(rows.flatMap((r) => [r._id, r.last.from]));
    const names = new Map([...people].map(([id, u]) => [id, u.displayName]));
    const queries: AdminQuery[] = [];
    for (const r of rows) {
      const user = people.get(r._id.toHexString());
      if (!user || user.deletedAt) continue;
      queries.push({ user: userView(user), last: view(r._id, r.last, names), waiting: r.waiting, kind: kindOf(r.asked?.[2]) });
    }
    return { queries, waiting: found?.waiting[0]?.n ?? 0, more: (found?.page.length ?? 0) > ADMIN_QUERIES_PAGE };
  }

  /** one player's thread: the newest page before a time (or now), oldest first, each message once */
  async thread(player: ObjectId, before?: Date): Promise<AdminQueryThreadResponse> {
    const user = await this.asker(player);
    const page = new Map<string, MessageDoc>();
    const docs = this.cols.messages.find({ sup: player, ...(before ? { at: { $lt: before } } : {}) }).sort({ at: -1, _id: -1 });
    for await (const m of docs) {
      if (!page.has(keyOf(player, m))) page.set(keyOf(player, m), m);
      // one more than a page: there are older ones
      if (page.size > DM_PAGE_SIZE) break;
    }
    const list = [...page.values()];
    const shown = list.slice(0, DM_PAGE_SIZE).reverse();
    const names = new Map([...(await this.people(shown.map((m) => m.from)))].map(([id, u]) => [id, u.displayName]));
    return { user: userView(user), messages: shown.map((m) => view(player, m, names)), more: list.length > DM_PAGE_SIZE };
  }

  /**
   * an admin's answer from Queries: a message from that admin to the player in the player's thread (text already checked and masked).
   * A blocked player can be answered, a deleted account or the admin's own id can't; `live`: the player's apps hear it from 'support'
   */
  async reply(admin: Pick<WithId<UserDoc>, '_id' | 'displayName'>, player: ObjectId, text: string, now = new Date()): Promise<{ message: AdminQueryMessage; live: Live<DirectMessage>[] }> {
    if (admin._id.equals(player)) throw new ApiError(400, QUERY_OWN_TEXT);
    await this.asker(player);
    const [me, them] = [admin._id.toHexString(), player.toHexString()];
    const doc: MessageDoc = { _id: new ObjectId(), pair: pairOf(me, them), from: admin._id, to: player, sup: player, text, at: now, read: false };
    await this.cols.messages.insertOne(doc);
    await this.messages.prune(doc.pair);
    this.messages.onQueries();
    return {
      message: view(player, doc, new Map([[me, admin.displayName]])),
      live: [{ to: me, body: messageView(doc) }, { to: them, body: supportView(player, doc) }],
    };
  }

  /** which of these accounts are admins right now: read each time, so a role given or taken away counts at once */
  async adminsAmong(ids: string[]): Promise<string[]> {
    const _ids = ids.filter((id) => /^[a-f0-9]{24}$/i.test(id)).map((id) => new ObjectId(id));
    if (_ids.length === 0) return [];
    const admins = await this.cols.users.find({ _id: { $in: _ids }, role: 'admin', blocked: { $ne: true }, deletedAt: { $exists: false } }, { projection: { _id: 1 } }).toArray();
    return admins.map((a) => a._id.toHexString());
  }

  /** the account a thread belongs to, or 404 (a deleted account's thread is gone) */
  private async asker(id: ObjectId): Promise<Asker> {
    const user = (await this.cols.users.findOne({ _id: id, deletedAt: { $exists: false } }, { projection: ASKER })) as Asker | null;
    if (!user) throw new ApiError(404, 'User not found');
    return user;
  }

  /** accounts by id in one query (the game's own id is nobody's) */
  private async people(ids: ObjectId[]): Promise<Map<string, Asker>> {
    const wanted = [...new Set(ids.filter((id) => !id.equals(SYSTEM_ID)).map((id) => id.toHexString()))].map((id) => new ObjectId(id));
    if (wanted.length === 0) return new Map();
    const found = (await this.cols.users.find({ _id: { $in: wanted } }, { projection: ASKER }).toArray()) as Asker[];
    return new Map(found.map((u) => [u._id.toHexString(), u]));
  }
}
