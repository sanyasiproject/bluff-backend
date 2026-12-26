import { createHash, randomInt } from 'node:crypto';
import { coinLedger } from './coinLedger.js';
import { rescuesLeftOf } from './rescue.js';
import { shopWearOf } from './shop.js';
import { MongoServerError, ObjectId, type AnyBulkWriteOperation, type Filter, type UpdateFilter, type WithId } from 'mongodb';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { hashToken, newToken } from '../auth/tokens.js';
import { istDay } from '../days.js';
import type { Actor, AuditDoc, Collections, InviteDoc, UserDoc } from '../db/documents.js';
import { habitsFrom } from '../habits.js';
import { ApiError } from '../http/errors.js';
import type { AccountInfo } from '../models.js';
import { rankBadgeOf, rankViewOf, seasonsPlayed } from './ranked.js';
import { featuredCupsOf, parseFeaturedKeys } from '../cups/featured.js';
import {
  cardBackOf,
  CONTACT_PER_DAY,
  DAILY_GIFT_LIMIT,
  DELETE_TEXT,
  DELETED_NAME,
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  FRIEND_REWARD,
  HISTORY_PAGE_SIZE,
  levelOf,
  LOGIN_BONUS,
  loginRewardOf,
  NAME_CHANGE_DAYS,
  parseAvatar,
  RESET_CODE,
  RESET_TEXT,
  type AdminResetCodeResponse,
  type AdminUser,
  type AuditEntry,
  type AuthResponse,
  type GameKind,
  type LifetimeStats,
  type ProfileOverview,
  type PublicUser,
  type Role,
  tableThemeOf,
} from '../types.js';

export interface UserServiceOptions {
  defaultCoins: number;
  sessionTtlDays: number;
}

const EMPTY_STATS: LifetimeStats = {
  gamesPlayed: 0,
  wins: 0,
  losses: 0,
  bluffs: 0,
  bluffsCaught: 0,
  goodCalls: 0,
  wrongCalls: 0,
  cardsPickedUp: 0,
  plays: 0,
  chances: 0,
  crazy7Games: 0,
  bonusXp: 0,
};

/** lifetime stats, with zeros for any an older account is missing */
export const statsOf = (u: Pick<UserDoc, 'stats'>): LifetimeStats => ({ ...EMPTY_STATS, ...u.stats });

/** the saved avatar if it's still in the catalog, else null (the first letter) */
export const avatarOf = (u: Pick<UserDoc, 'avatar'>): string | null => (parseAvatar(u.avatar) ? u.avatar! : null);

/** when an account was last online; accounts from before this was kept fall back to their last login */
export const lastSeenOf = (u: Pick<UserDoc, 'lastSeenAt' | 'lastLoginAt'>): string | null => (u.lastSeenAt ?? u.lastLoginAt)?.toISOString() ?? null;

/** the saved card back if it's still in the catalog, else null (the classic back) */
export const cardBackChoice = (u: Pick<UserDoc, 'cardBack'>): string | null => cardBackOf(u.cardBack)?.id ?? null;

/** the saved table theme if it's still in the catalog, else null (classic green) */
export const tableThemeChoice = (u: Pick<UserDoc, 'tableTheme'>): string | null => tableThemeOf(u.tableTheme)?.id ?? null;

/** coins an account can still give friends today */
export const giftLeftOf = (u: Pick<UserDoc, 'giftDay' | 'giftGiven'>, today = istDay()): number =>
  u.giftDay === today ? Math.max(0, DAILY_GIFT_LIMIT - (u.giftGiven ?? 0)) : DAILY_GIFT_LIMIT;

const DAY_MS = 86_400_000;

/** when a player may change their own name again (ISO), or null when they may now; admins never wait */
export function nextNameChangeOf(u: Pick<UserDoc, 'nameChangedAt' | 'role'>, now = Date.now()): string | null {
  if (!u.nameChangedAt || u.role === 'admin') return null;
  const at = u.nameChangedAt.getTime() + NAME_CHANGE_DAYS * DAY_MS;
  return at > now ? new Date(at).toISOString() : null;
}

/** messages to the admins an account may still send on this IST day */
export const contactLeftOf = (u: Pick<UserDoc, 'contactDay' | 'contactCount'>, now = new Date()): number =>
  u.contactDay === istDay(now) ? Math.max(0, CONTACT_PER_DAY - (u.contactCount ?? 0)) : CONTACT_PER_DAY;

export function toPublicUser(u: WithId<UserDoc>): PublicUser {
  return {
    id: u._id.toHexString(),
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    coins: u.coins,
    stats: statsOf(u),
    createdAt: u.createdAt.toISOString(),
    giftLeft: giftLeftOf(u),
    tutorials: u.tutorials ?? [],
    favGames: u.favGames ?? [],
    avatar: avatarOf(u),
    cardBack: cardBackChoice(u),
    tableTheme: tableThemeChoice(u),
    // this season's standing (Bronze 0 before any ranked game) and earlier seasons
    rank: rankViewOf(u.ranked, undefined, undefined, seasonsPlayed(u)),
    nameChangeAt: nextNameChangeOf(u),
    // on until RESET_CODE.maxTries wrong codes in all (a single network is refused sooner, the code stays)
    resetCodeOn: !!u.resetCode && u.resetCode.until.getTime() > Date.now() && u.resetCode.tries < RESET_CODE.maxTries,
    passwordRequestAt: u.passwordRequestAt?.toISOString() ?? null,
    contactLeft: contactLeftOf(u),
    loginStreak: loginStreakOf(u),
    spunToday: u.lastSpinDay === istDay(),
    friendSpins: u.friendSpin?.waiting ?? 0,
    rescuesLeft: rescuesLeftOf(u),
    welcomeGift: u.invite && !u.invite.welcome ? { coins: FRIEND_REWARD.welcome, from: u.invite.from } : null,
    // cups won, newest first, and the named cups pinned to the profile
    trophies: u.trophies ?? [],
    featuredCups: featuredCupsOf(u.featuredCups, u.trophies),
  };
}

/** yesterday in India (YYYY-MM-DD) */
const yesterday = () => istDay(new Date(Date.now() - 86_400_000));

/** the login streak still running: last bonus today or yesterday, else 0 */
export const loginStreakOf = (u: Pick<UserDoc, 'loginStreak' | 'lastLoginBonusDay'>): number =>
  u.lastLoginBonusDay === istDay() || u.lastLoginBonusDay === yesterday() ? (u.loginStreak ?? 1) : 0;

export function toAdminUser(u: WithId<UserDoc>, now = Date.now()): AdminUser {
  const until = u.resetCode?.until;
  return {
    ...toPublicUser(u),
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    // online is filled in by the admin routes from live presence
    online: false,
    lastSeen: lastSeenOf(u),
    blocked: u.blocked ?? false,
    resetCodeUntil: until && until.getTime() > now ? until.toISOString() : null,
    deleted: !!u.deletedAt,
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** a time in India for history lines: "8 Dec, 9:30 pm" */
export function istTimeText(d: Date): string {
  const t = new Date(d.getTime() + 330 * 60_000);
  const h = t.getUTCHours();
  const m = String(t.getUTCMinutes()).padStart(2, '0');
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}, ${h % 12 || 12}:${m} ${h < 12 ? 'am' : 'pm'}`;
}

/** what a reset code is hashed with: tied to the account, so one hash can't be tried on another */
const codeSecret = (userId: ObjectId, code: string) => `${userId.toHexString()}:${code}`;

/** a network's key in resetCode.nets: a short hash, so no address is stored and no dot ends up in a field name */
const netKey = (net: string) => createHash('sha256').update(net).digest('hex').slice(0, 16);

/** fields an admin can change on an account */
export interface UserChanges {
  displayName?: string;
  /** already checked by parseUsername (lowercase); must not be taken */
  username?: string;
  role?: Role;
  blocked?: boolean;
  /** with a new displayName: the player can't change it for NAME_CHANGE_DAYS */
  lockName?: boolean;
}

const roleName = (r: Role) => (r === 'admin' ? 'admin' : 'player');

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function objectId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, 'User not found');
  return new ObjectId(id);
}

/** how long requests that only read share one login check, and how many are kept */
export const SEEN_MS = 1_000;
/** how long a login check is good for a read that needs only who is asking (the friends list poll); every logout, block, new password and deleted account drops it at once */
export const KNOWN_MS = 60_000;
const SEEN_MAX = 5_000;

/** accounts, login sessions, coins and admin role */
/** a display name for player search: the whole name and each word, lower case ("Asha Rani" → "asha rani", "asha", "rani") */
export function nameWordsOf(name: string): string[] {
  const full = name.trim().toLowerCase().replace(/\s+/g, ' ');
  return full ? [...new Set([full, ...full.split(' ')])] : [];
}

export class UserService {
  // hashed once so a login for an unknown username takes as long as a wrong password
  private dummyHash = hashPassword('not-a-real-password');
  // the same for a reset code that can't be right (no account, no code, expired)
  private dummyCodeHash = hashPassword('000000000000000000000000:000000');

  constructor(
    private readonly cols: Collections,
    private readonly opts: UserServiceOptions,
  ) {}

  /** accounts from before name search used nameWords get them; after the first run this finds nothing, along the index */
  async backfillNameWords(): Promise<number> {
    let done = 0;
    let batch: AnyBulkWriteOperation<UserDoc>[] = [];
    for await (const u of this.cols.users.find({ nameWords: { $exists: false } }, { projection: { displayName: 1 } })) {
      batch.push({ updateOne: { filter: { _id: u._id }, update: { $set: { nameWords: nameWordsOf(u.displayName ?? '') } } } });
      if (batch.length === 500) {
        await this.cols.users.bulkWrite(batch, { ordered: false });
        done += batch.length;
        batch = [];
      }
    }
    if (batch.length > 0) await this.cols.users.bulkWrite(batch, { ordered: false });
    return done + batch.length;
  }

  /** invite: whose link brought them (services/invites.ts) */
  async register(username: string, password: string, displayName: string, invite?: InviteDoc): Promise<AuthResponse> {
    // sign-up counts as the first login of the day
    const doc: Omit<UserDoc, '_id'> = {
      username,
      displayName,
      nameWords: nameWordsOf(displayName),
      passwordHash: await hashPassword(password),
      role: 'user',
      coins: this.opts.defaultCoins + LOGIN_BONUS,
      stats: { ...EMPTY_STATS },
      createdAt: new Date(),
      lastLoginAt: new Date(),
      lastLoginBonusDay: istDay(),
      loginStreak: 1,
      ...(invite && { invite }),
    };
    let insertedId: ObjectId;
    try {
      ({ insertedId } = await this.cols.users.insertOne(doc as UserDoc));
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) throw new ApiError(409, 'That username is taken');
      throw err;
    }
    coinLedger.add('start', this.opts.defaultCoins);
    coinLedger.add('login', LOGIN_BONUS);
    return {
      token: await this.createSession(insertedId),
      user: toPublicUser({ ...doc, _id: insertedId }),
      bonus: LOGIN_BONUS,
    };
  }

  async login(username: string, password: string): Promise<AuthResponse> {
    const user = await this.cols.users.findOne({ username });
    const ok = await verifyPassword(password, user?.passwordHash ?? (await this.dummyHash));
    // one message for both cases, so nobody can probe which usernames exist
    if (!user || !ok || user.deletedAt) throw new ApiError(401, 'Wrong username or password');
    if (user.blocked) throw new ApiError(403, 'This account is blocked. Ask an admin');
    await this.cols.users.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    const daily = await this.claimLoginBonus(user);
    return { token: await this.createSession(user._id), user: toPublicUser(daily.user), bonus: daily.bonus };
  }

  /** the day's login reward once per IST day, growing with the login streak; the date check is in the update itself, so it can't pay twice */
  async claimLoginBonus(user: WithId<UserDoc>): Promise<{ user: WithId<UserDoc>; bonus: number }> {
    const today = istDay();
    if (user.lastLoginBonusDay === today) return { user, bonus: 0 };
    // yesterday too: the streak goes on; a missed day starts it again
    const streak = user.lastLoginBonusDay === yesterday() ? (user.loginStreak ?? 0) + 1 : 1;
    const bonus = loginRewardOf(streak);
    const updated = await this.cols.users.findOneAndUpdate(
      { _id: user._id, lastLoginBonusDay: { $ne: today } },
      { $inc: { coins: bonus }, $set: { lastLoginBonusDay: today, loginStreak: streak } },
      { returnDocument: 'after' },
    );
    if (updated) coinLedger.add('login', bonus);
    return updated ? { user: updated, bonus } : { user, bonus: 0 };
  }

  async getAccounts(userIds: string[]): Promise<Map<string, AccountInfo>> {
    const ids = userIds.filter((id) => /^[a-f0-9]{24}$/i.test(id)).map((id) => new ObjectId(id));
    const users = await this.cols.users
      .find({ _id: { $in: ids } }, { projection: { coins: 1, stats: 1, avatar: 1, cardBack: 1, tableTheme: 1, habits: 1, shop: 1, ranked: 1, winStreak: 1 } })
      .toArray();
    return new Map(
      users.map((u) => [
        u._id.toHexString(),
        { coins: u.coins, level: levelOf(statsOf(u)), stats: statsOf(u), avatar: avatarOf(u),
          back: cardBackChoice(u) ?? DEFAULT_CARD_BACK,
          table: tableThemeChoice(u) ?? DEFAULT_TABLE_THEME,
          // server-side only: the bots' read on how this player really plays
          habits: habitsFrom(u.habits),
          shop: shopWearOf(u),
          // this season's division, for seats and lobby rows
          rank: rankBadgeOf(u.ranked),
          streak: u.winStreak ?? 0,
        },
      ]),
    );
  }

  /** the same account logs in on the other app too (routes/handoff.ts); the day's reward comes with /me there */
  async loginElsewhere(user: WithId<UserDoc>): Promise<AuthResponse> {
    return { token: await this.createSession(user._id), user: toPublicUser(user), bonus: 0 };
  }

  async logout(token: string): Promise<void> {
    this.seen.delete(hashToken(token));
    await this.cols.sessions.deleteOne({ tokenHash: hashToken(token) });
  }

  async userForToken(token: string): Promise<WithId<UserDoc> | null> {
    return (await this.checkToken(token, false))?.user ?? null;
  }

  /** the login check in ONE database call: the session with its account joined on (and, when asked, the friend requests waiting for it) */
  private async checkToken(token: string, requests: boolean): Promise<{ user: WithId<UserDoc>; friendRequests: number } | null> {
    const rows = await this.cols.sessions
      .aggregate<{ user: WithId<UserDoc>; friendRequests?: number }>([
        // along the unique tokenHash index
        { $match: { tokenHash: hashToken(token), expiresAt: { $gt: new Date() } } },
        { $limit: 1 },
        // along the accounts' _id
        { $lookup: { from: this.cols.users.collectionName, localField: 'userId', foreignField: '_id', as: 'user' } },
        { $unwind: '$user' },
        { $match: { 'user.blocked': { $ne: true } } },
        ...(requests
          ? [
              // along the friends' recipient index
              { $lookup: { from: this.cols.friends.collectionName, localField: 'userId', foreignField: 'recipient', as: 'asked' } },
              { $set: { friendRequests: { $size: { $filter: { input: '$asked', cond: { $eq: ['$$this.status', 'pending'] } } } } } },
            ]
          : []),
        { $project: { _id: 0, user: 1, friendRequests: 1 } },
      ])
      .toArray();
    return rows[0] ? { user: rows[0].user, friendRequests: rows[0].friendRequests ?? 0 } : null;
  }

  /** login checks of the last SEEN_MS, by token hash: an app that opens sends a dozen requests at once, and they share one */
  private seen = new Map<string, { at: number; userId: string | null; user: Promise<WithId<UserDoc> | null> }>();

  /**
   * userForToken for requests that only read: ones that arrive together (within SEEN_MS) share one look at the database.
   * Each caller gets a copy of its own; forgetUser and logout drop it at once
   */
  userForTokenShared(token: string, now = Date.now(), maxAgeMs = SEEN_MS): Promise<WithId<UserDoc> | null> {
    const key = hashToken(token);
    const hit = this.seen.get(key);
    // maxAgeMs above SEEN_MS: only for a read that uses nothing of the account but its id (the friends list the apps poll)
    if (hit && now - hit.at < maxAgeMs) return hit.user.then((u) => (u ? { ...u } : null));
    return this.share(key, now, this.userForToken(token)).then((u) => (u ? { ...u } : null));
  }

  /** keeps a login check just made for the reads of the next SEEN_MS */
  private share(key: string, now: number, user: Promise<WithId<UserDoc> | null>): Promise<WithId<UserDoc> | null> {
    if (this.seen.size >= SEEN_MAX) for (const [k, v] of this.seen) if (now - v.at >= KNOWN_MS || this.seen.size >= SEEN_MAX) this.seen.delete(k);
    const entry = { at: now, userId: null as string | null, user };
    this.seen.set(key, entry);
    entry.user.then(
      (u) => (entry.userId = u?._id.toHexString() ?? null),
      // a failed look is never shared
      () => this.seen.get(key) === entry && this.seen.delete(key),
    );
    return entry.user;
  }

  /**
   * the account's own page (GET /api/me): always a fresh login check, with the friend requests waiting, in the same one call.
   * The reads that come with it (an app opening) share this check; the page calls forgetUser when it changed the account
   */
  async userForTokenPage(token: string, now = Date.now()): Promise<{ user: WithId<UserDoc>; friendRequests: number } | null> {
    const page = this.checkToken(token, true);
    await this.share(hashToken(token), now, page.then((p) => p?.user ?? null));
    const got = await page;
    return got ? { user: { ...got.user }, friendRequests: got.friendRequests } : null;
  }

  /** this account just changed (its own request, a block, a new password): the next request reads it fresh */
  forgetUser(userId: ObjectId | string): void {
    const id = typeof userId === 'string' ? userId : userId.toHexString();
    for (const [k, v] of this.seen) if (v.userId === id || v.userId === null) this.seen.delete(k);
    this.onChanged?.(id);
  }

  /** told about every account that changed, so other copies that show it (friends lists) drop it too; set by the store */
  onChanged: ((userId: string) => void) | null = null;

  /** the same for several accounts at once (a game ended, coins moved at a table); guests (null) are skipped */
  forgetUsers(userIds: Iterable<string | null | undefined>): void {
    const ids = new Set<string>();
    for (const id of userIds) if (id) ids.add(id);
    if (ids.size === 0) return;
    for (const [k, v] of this.seen) if (v.userId === null || ids.has(v.userId)) this.seen.delete(k);
    for (const id of ids) this.onChanged?.(id);
  }

  /** admins' list: accounts online now first, then the most recently seen (or signed in), then the newest */
  async list(q: { search: string; limit: number; skip: number; online?: string[] }): Promise<{ users: AdminUser[]; total: number }> {
    const re = { $regex: escapeRegex(q.search), $options: 'i' };
    const filter: Filter<UserDoc> = q.search ? { $or: [{ username: re }, { displayName: re }] } : {};
    const online = (q.online ?? []).filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    const [users, total] = await Promise.all([
      this.cols.users
        .aggregate<WithId<UserDoc>>(
          [
            { $match: filter },
            { $addFields: { _online: { $in: ['$_id', online] }, _seen: { $ifNull: ['$lastSeenAt', '$lastLoginAt'] } } },
            { $sort: { _online: -1, _seen: -1, createdAt: -1, _id: -1 } },
            { $skip: q.skip },
            { $limit: q.limit },
            { $project: { _online: 0, _seen: 0 } },
          ],
          { allowDiskUse: true },
        )
        .toArray(),
      this.cols.users.countDocuments(filter),
    ]);
    return { users: users.map(toAdminUser), total };
  }

  /** coin rank and today's rewards, for the player's own profile page */
  async overview(user: WithId<UserDoc>): Promise<Omit<ProfileOverview, 'friends'>> {
    const today = istDay();
    const [richer, players] = await Promise.all([
      this.cols.users.countDocuments({ coins: { $gt: user.coins } }),
      this.cols.users.estimatedDocumentCount(),
    ]);
    return {
      coinRank: richer + 1,
      players,
      loginBonusToday: user.lastLoginBonusDay === today,
      gamesToday: user.gamesTodayDay === today ? (user.gamesToday ?? 0) : 0,
    };
  }

  /** an account as admins see it, with its admin history and logged-in devices */
  async adminView(
    userId: string,
  ): Promise<{ user: AdminUser; history: AuditEntry[]; historyTotal: number; activeSessions: number }> {
    const _id = objectId(userId);
    const [user, page, activeSessions] = await Promise.all([
      this.cols.users.findOne({ _id }),
      this.history(userId, 1),
      this.cols.sessions.countDocuments({ userId: _id, expiresAt: { $gt: new Date() } }),
    ]);
    if (!user) throw new ApiError(404, 'User not found');
    return { user: toAdminUser(user), history: page.history, historyTotal: page.total, activeSessions };
  }

  /** one page of admin changes to an account, newest first; page 1 is the newest */
  async history(userId: string, page: number): Promise<{ history: AuditEntry[]; total: number }> {
    const _id = objectId(userId);
    const [audit, total] = await Promise.all([
      this.cols.audit
        .find({ targetUserId: _id })
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * HISTORY_PAGE_SIZE)
        .limit(HISTORY_PAGE_SIZE)
        .toArray(),
      this.cols.audit.countDocuments({ targetUserId: _id }),
    ]);
    const adminIds = [...new Set(audit.flatMap((a) => (a.byUserId ? [a.byUserId.toHexString()] : [])))].map((id) => new ObjectId(id));
    const admins = await this.cols.users.find({ _id: { $in: adminIds } }, { projection: { displayName: 1 } }).toArray();
    const nameOf = new Map(admins.map((a) => [a._id.toHexString(), a.displayName]));
    const history = audit.map((a: AuditDoc) => ({
      id: a._id.toHexString(),
      action: a.action,
      by: a.byUserId ? (nameOf.get(a.byUserId.toHexString()) ?? 'Deleted admin') : null,
      amount: a.amount,
      balanceAfter: a.balanceAfter,
      reason: a.reason,
      detail: a.detail,
      createdAt: a.createdAt.toISOString(),
    }));
    return { history, total };
  }

  /** rename, change role, block or unblock; blocking logs the user out everywhere */
  async update(userId: string, changes: UserChanges, by: Actor): Promise<AdminUser> {
    const _id = objectId(userId);
    const self = by.userId?.equals(_id) ?? false;
    if (self && (changes.role !== undefined || changes.blocked !== undefined)) {
      throw new ApiError(400, "You can't change your own role or block yourself");
    }
    const user = await this.cols.users.findOne({ _id });
    if (!user) throw new ApiError(404, 'User not found');

    const set: Partial<UserDoc> = {};
    const notes: string[] = [];
    if (changes.displayName !== undefined && changes.displayName !== user.displayName) {
      set.displayName = changes.displayName;
      set.nameWords = nameWordsOf(changes.displayName);
      // a locked name: the player waits NAME_CHANGE_DAYS as after their own change
      if (changes.lockName) set.nameChangedAt = new Date();
      notes.push(`Name: ${user.displayName} → ${changes.displayName}${changes.lockName ? ` (locked ${NAME_CHANGE_DAYS} days)` : ''}`);
    }
    // everything links accounts by id, so a new username only changes how they log in and are found
    if (changes.username !== undefined && changes.username !== user.username) {
      set.username = changes.username;
      notes.push(`Username: @${user.username} → @${changes.username}`);
    }
    if (changes.role !== undefined && changes.role !== user.role) {
      set.role = changes.role;
      notes.push(`Role: ${roleName(user.role)} → ${roleName(changes.role)}`);
    }
    if (changes.blocked !== undefined && changes.blocked !== (user.blocked ?? false)) {
      set.blocked = changes.blocked;
      notes.push(changes.blocked ? 'Blocked' : 'Unblocked');
    }
    if (notes.length === 0) return toAdminUser(user);

    let updated: WithId<UserDoc> | null;
    try {
      updated = await this.cols.users.findOneAndUpdate({ _id }, { $set: set }, { returnDocument: 'after' });
    } catch (err) {
      // the unique index on username
      if (err instanceof MongoServerError && err.code === 11000) throw new ApiError(409, 'That username is taken');
      throw err;
    }
    if (!updated) throw new ApiError(404, 'User not found');
    // a new name, role or block shows at once
    this.forgetUser(_id);
    if (set.blocked) await this.cols.sessions.deleteMany({ userId: _id });
    await this.audit(_id, 'update', by, { detail: notes.join(' · ') });
    return toAdminUser(updated);
  }

  /** for players who forgot theirs; every device is logged out */
  async setPassword(userId: string, password: string, by: Actor): Promise<void> {
    const _id = objectId(userId);
    const res = await this.cols.users.updateOne({ _id }, { $set: { passwordHash: await hashPassword(password) } });
    if (res.matchedCount === 0) throw new ApiError(404, 'User not found');
    this.forgetUser(_id);
    await this.cols.sessions.deleteMany({ userId: _id });
    await this.audit(_id, 'password', by, { detail: 'Password reset, logged out everywhere' });
  }

  /** forgot password: an admin turns a one-time 6-digit code on (any old one ends) or off; the code is answered once and only its hash is kept */
  async setResetCode(userId: string, on: boolean, by: Actor, now = new Date()): Promise<AdminResetCodeResponse> {
    const _id = objectId(userId);
    const user = await this.cols.users.findOne({ _id }, { projection: { role: 1, deletedAt: 1 } });
    if (!user || user.deletedAt) throw new ApiError(404, 'User not found');
    if (user.role === 'admin') throw new ApiError(400, RESET_TEXT.adminOnly);
    if (!on) {
      await this.cols.users.updateOne({ _id }, { $unset: { resetCode: '' } });
      await this.audit(_id, 'password', by, { detail: RESET_TEXT.off });
      return { code: null, until: null };
    }
    const code = String(randomInt(0, 10 ** RESET_CODE.digits)).padStart(RESET_CODE.digits, '0');
    const until = new Date(now.getTime() + RESET_CODE.hours * 3_600_000);
    const hash = await hashPassword(codeSecret(_id, code));
    const res = await this.cols.users.updateOne({ _id, deletedAt: { $exists: false } }, { $set: { resetCode: { hash, until, tries: 0 } } });
    if (res.matchedCount === 0) throw new ApiError(404, 'User not found');
    await this.audit(_id, 'password', by, { detail: RESET_TEXT.made(istTimeText(until)) });
    return { code, until: until.toISOString() };
  }

  /**
   * a player sets a new password with the admin's code. Every failure is the same text and about the same time;
   * a wrong code counts a try and the code ends at RESET_CODE.tries. Success logs out every device and logs in here
   */
  // since 2026-12-25: RESET_CODE.tries is per network (`net`, the rate limiter's client address): past it that network is
  // refused with the same text and the code stays, so a stranger can't end it; RESET_CODE.maxTries wrong codes in all end it
  async resetPassword(username: string, code: string, password: string, now = new Date(), net = ''): Promise<AuthResponse> {
    const user = /^\d{6}$/.test(code) ? await this.cols.users.findOne({ username }) : null;
    const rc = user?.resetCode;
    const usable = !!user && !!rc && !user.blocked && !user.deletedAt && user.role !== 'admin' && rc.until > now && rc.tries < RESET_CODE.maxTries;
    // the try is counted before the check, so guesses sent at once can't go past the limit; no code: the same write, matching nothing
    const zero = new ObjectId('000000000000000000000000');
    const mine = `resetCode.nets.${netKey(net)}`;
    const counted = await this.cols.users.findOneAndUpdate(
      {
        _id: usable ? user!._id : zero,
        'resetCode.hash': usable ? rc!.hash : '',
        'resetCode.tries': { $lt: RESET_CODE.maxTries },
        'resetCode.until': { $gt: now },
        // this network's own tries so far (none yet matches too)
        [mine]: { $not: { $gte: RESET_CODE.tries } },
      },
      { $inc: { 'resetCode.tries': 1, [mine]: 1 } },
      { returnDocument: 'after', projection: { resetCode: 1 } },
    );
    const ok = await verifyPassword(codeSecret(user?._id ?? zero, code), usable && counted ? rc!.hash : await this.dummyCodeHash);
    if (!usable || !user || !rc || !counted?.resetCode) throw new ApiError(400, RESET_TEXT.wrong);
    if (!ok) {
      // too many wrong tries: the code ends; the admin makes a new one
      if (counted.resetCode.tries >= RESET_CODE.maxTries) {
        await this.cols.users.updateOne({ _id: user._id, 'resetCode.hash': rc.hash }, { $unset: { resetCode: '' } });
      }
      throw new ApiError(400, RESET_TEXT.wrong);
    }
    // one guarded write: the same code can't be used twice, and a code turned off or used up meanwhile fails
    const done = await this.cols.users.findOneAndUpdate(
      {
        _id: user._id,
        'resetCode.hash': rc.hash,
        'resetCode.until': { $gt: now },
        // this try is already counted
        'resetCode.tries': { $lte: RESET_CODE.maxTries },
        blocked: { $ne: true },
        deletedAt: { $exists: false },
      },
      { $set: { passwordHash: await hashPassword(password), lastLoginAt: now }, $unset: { resetCode: '' } },
      { returnDocument: 'after' },
    );
    if (!done) throw new ApiError(400, RESET_TEXT.wrong);
    this.forgetUser(user._id);
    await this.cols.sessions.deleteMany({ userId: user._id });
    await this.cols.audit.insertOne({ _id: new ObjectId(), action: 'password', targetUserId: user._id, byUserId: user._id, via: 'player', detail: RESET_TEXT.audit, createdAt: now });
    const daily = await this.claimLoginBonus(done);
    return { token: await this.createSession(user._id), user: toPublicUser(daily.user), bonus: daily.bonus };
  }

  /**
   * today's "many login tries" notice is due for this username: one guarded write, so it goes once an IST day.
   * The same database work for a made-up username; null when there's no usable account or today's went already
   */
  async claimLoginAlert(username: string, today = istDay()): Promise<ObjectId | null> {
    const claimed = await this.cols.users.findOneAndUpdate(
      { username, blocked: { $ne: true }, deletedAt: { $exists: false }, loginAlertDay: { $ne: today } },
      { $set: { loginAlertDay: today } },
      { projection: { _id: 1 } },
    );
    return claimed?._id ?? null;
  }

  /**
   * erases an account's personal data for good: name, password, looks, friends, messages, phones, presets; login is blocked.
   * Saved games keep their rows, coins and stats with the name taken out; the coin ledger is untouched
   */
  async deleteAccount(userId: string, confirm: string, by: Actor, now = new Date()): Promise<AdminUser> {
    const _id = objectId(userId);
    if (by.userId?.equals(_id)) throw new ApiError(400, DELETE_TEXT.self);
    const user = await this.cols.users.findOne({ _id });
    if (!user) throw new ApiError(404, 'User not found');
    if (user.deletedAt) return toAdminUser(user);
    if (user.role === 'admin') throw new ApiError(400, DELETE_TEXT.admin);
    if (confirm.trim().toLowerCase() !== user.username) throw new ApiError(400, DELETE_TEXT.confirm);
    const hex = _id.toHexString();
    const erase = (username: string): UpdateFilter<UserDoc> => ({
      $set: { username, displayName: DELETED_NAME, nameWords: [], blocked: true, deletedAt: now },
      $unset: {
        passwordHash: '', avatar: '', cardBack: '', tableTheme: '', habits: '', shop: '', giftsClaimed: '', cupPrizes: '', resetCode: '',
        tutorials: '', favGames: '', friendBan: '', friendBlocks: '', leagueHidden: '', nameChangedAt: '', passwordRequestAt: '', invite: '', friendSpin: '',
        contactKind: '', forgotAskAt: '', loginAlertDay: '',
        contactDay: '', contactCount: '',
        gameFees: '', cupEntries: '',
      },
    });
    let updated: WithId<UserDoc> | null;
    try {
      updated = await this.cols.users.findOneAndUpdate({ _id, role: { $ne: 'admin' } }, erase(`deleted_${hex.slice(-6)}`), { returnDocument: 'after' });
    } catch (err) {
      // two ids ending alike: the whole id keeps it unique
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
      updated = await this.cols.users.findOneAndUpdate({ _id, role: { $ne: 'admin' } }, erase(`deleted_${hex}`), { returnDocument: 'after' });
    }
    if (!updated) throw new ApiError(400, DELETE_TEXT.admin);
    this.forgetUser(_id);
    await Promise.all([
      this.cols.sessions.deleteMany({ userId: _id }),
      this.cols.friends.deleteMany({ $or: [{ requester: _id }, { recipient: _id }] }),
      this.cols.users.updateMany({ friendBlocks: _id }, { $pull: { friendBlocks: _id } }),
      this.cols.messages.deleteMany({ $or: [{ from: _id }, { to: _id }] }),
      this.cols.push.deleteMany({ userId: _id }),
      this.cols.presets.deleteMany({ userId: _id }),
      // saved games: their seat, and lines that named them, show the deleted name
      this.scrubGames(_id),
      this.cols.chessGames.updateMany({ 'players.w.userId': hex }, { $set: { 'players.w.name': DELETED_NAME } }),
      this.cols.chessGames.updateMany({ 'players.b.userId': hex }, { $set: { 'players.b.name': DELETED_NAME } }),
    ]);
    await this.audit(_id, 'delete', by, { detail: DELETE_TEXT.audit });
    return toAdminUser(updated);
  }

  /** a deleted account's saved games: its seats, winner/loser lines, awards and replay (players and step lines) show DELETED_NAME;
   * a name another seat in that game also has is left in awards and replay, since it can't be told apart */
  private async scrubGames(_id: ObjectId): Promise<void> {
    const games = this.cols.games.find({ 'players.userId': _id }, { projection: { players: 1, winnerName: 1, loserName: 1, awards: 1, replay: 1 } });
    for await (const g of games) {
      const mine = g.players.flatMap((p, i) => (p.userId?.equals(_id) ? [i] : []));
      const shared = (n: string) => g.players.some((p, i) => !mine.includes(i) && p.name === n);
      const clear = [...new Set(mine.map((i) => g.players[i].name))].filter((n) => n !== DELETED_NAME && !shared(n));
      const swap = (line: string) => clear.reduce((t, n) => t.replace(nameInText(n), DELETED_NAME), line);
      const set: Record<string, unknown> = {};
      for (const i of mine) set[`players.${i}.name`] = DELETED_NAME;
      if (mine.includes(g.players.findIndex((p) => p.won))) set.winnerName = DELETED_NAME;
      if (mine.includes(g.players.findIndex((p) => p.loser))) set.loserName = DELETED_NAME;
      if (clear.length > 0) {
        set.awards = (g.awards ?? []).map((a) => ({ ...a, names: a.names.map((n) => (clear.includes(n) ? DELETED_NAME : n)) }));
        if (g.replay) {
          set.replay = {
            ...g.replay,
            players: g.replay.players.map((p) => (clear.includes(p.name) ? { ...p, name: DELETED_NAME } : p)),
            steps: g.replay.steps.map((st) => ({ ...st, lines: st.lines.map(swap) })),
          };
        }
      }
      await this.cols.games.updateOne({ _id: g._id }, { $set: set });
    }
  }

  /** positive gives coins, negative takes them; never below zero; every change is audited */
  async adjustCoins(userId: string, amount: number, reason: string, by: Actor): Promise<PublicUser> {
    const _id = objectId(userId);
    const filter: Filter<UserDoc> = amount < 0 ? { _id, coins: { $gte: -amount } } : { _id };
    const user = await this.cols.users.findOneAndUpdate(filter, { $inc: { coins: amount } }, { returnDocument: 'after' });
    if (!user) {
      const exists = await this.cols.users.countDocuments({ _id }, { limit: 1 });
      throw exists ? new ApiError(400, 'User does not have that many coins') : new ApiError(404, 'User not found');
    }
    coinLedger.add('admin', amount);
    // the player's next read shows the new balance
    this.forgetUser(_id);
    await this.cols.audit.insertOne({
      _id: new ObjectId(),
      action: 'coins',
      targetUserId: _id,
      byUserId: by.userId,
      via: by.via,
      amount,
      balanceAfter: user.coins,
      reason: reason || undefined,
      createdAt: new Date(),
    });
    return toPublicUser(user);
  }

  /** the price of a room message or an extra leaves the account in one guarded update; resolves with the coins left, or null when there aren't enough */
  async payTalk(userId: string, coins: number, why: 'chat' | 'extras' = 'chat'): Promise<number | null> {
    const user = await this.cols.users.findOneAndUpdate(
      { _id: objectId(userId), coins: { $gte: coins } },
      { $inc: { coins: -coins } },
      { returnDocument: 'after', projection: { coins: 1 } },
    );
    if (!user) return null;
    coinLedger.add(why, -coins);
    return user.coins;
  }

  /** a message that wasn't sent after all, or an extra that came too late: its price goes back */
  async returnTalk(userId: string, coins: number, why: 'chat' | 'extras' = 'chat'): Promise<void> {
    const r = await this.cols.users.updateOne({ _id: objectId(userId) }, { $inc: { coins } });
    if (r.modifiedCount === 1) coinLedger.add(why, coins);
  }

  /** gives a friend coins; one atomic update checks the sender's balance and daily gift limit */
  async giftCoins(fromId: string, toId: string, amount: number): Promise<{ from: WithId<UserDoc>; to: WithId<UserDoc> }> {
    const fromOid = objectId(fromId);
    const toOid = objectId(toId);
    if (fromOid.equals(toOid)) throw new ApiError(400, "You can't send coins to yourself");
    const today = istDay();
    const from = await this.cols.users.findOneAndUpdate(
      { _id: fromOid, coins: { $gte: amount }, $or: [{ giftDay: { $ne: today } }, { giftGiven: { $lte: DAILY_GIFT_LIMIT - amount } }] },
      [
        {
          $set: {
            coins: { $subtract: ['$coins', amount] },
            giftGiven: { $cond: [{ $eq: ['$giftDay', today] }, { $add: [{ $ifNull: ['$giftGiven', 0] }, amount] }, amount] },
            giftDay: today,
          },
        },
      ],
      { returnDocument: 'after' },
    );
    if (!from) {
      const me = await this.cols.users.findOne({ _id: fromOid }, { projection: { coins: 1, giftDay: 1, giftGiven: 1 } });
      if (!me) throw new ApiError(404, 'User not found');
      if (me.coins < amount) throw new ApiError(400, "You don't have that many coins");
      throw new ApiError(400, `You can give ${DAILY_GIFT_LIMIT} coins a day. ${giftLeftOf(me, today)} left today`);
    }
    const to = await this.cols.users.findOneAndUpdate({ _id: toOid, blocked: { $ne: true } }, { $inc: { coins: amount } }, { returnDocument: 'after' });
    if (!to) {
      // the friend can't get coins (account gone or blocked): give them back
      await this.cols.users.updateOne({ _id: fromOid }, { $inc: { coins: amount, giftGiven: -amount } });
      throw new ApiError(404, "Your friend can't get coins right now");
    }
    const at = new Date();
    coinLedger.add('gift', -amount, at);
    coinLedger.add('gift', amount, at);
    await this.cols.audit.insertMany([
      { _id: new ObjectId(), action: 'gift', targetUserId: fromOid, byUserId: fromOid, via: 'player', amount: -amount, balanceAfter: from.coins, detail: `Gift to ${to.displayName}`, createdAt: at },
      { _id: new ObjectId(), action: 'gift', targetUserId: toOid, byUserId: fromOid, via: 'player', amount, balanceAfter: to.coins, detail: `Gift from ${from.displayName}`, createdAt: at },
    ]);
    return { from, to };
  }

  /**
   * a player changes their own display name: the first time whenever they like, then once every NAME_CHANGE_DAYS; admins any time.
   * One guarded write, so two taps can't both get through; logged in their history
   */
  async changeOwnName(userId: ObjectId, name: string, now = new Date()): Promise<PublicUser> {
    const user = await this.cols.users.findOne({ _id: userId });
    if (!user) throw new ApiError(404, 'User not found');
    if (name === user.displayName) throw new ApiError(400, "That's already your name");
    const wait = nextNameChangeOf(user, now.getTime());
    if (wait) throw new ApiError(409, `You can change your name again on ${new Date(wait).toDateString().slice(4)}`);
    const since = new Date(now.getTime() - NAME_CHANGE_DAYS * DAY_MS);
    // admins aren't held to the wait; everyone else only when the last change is old enough
    const guard: Filter<UserDoc> =
      user.role === 'admin' ? { _id: userId } : { _id: userId, $or: [{ nameChangedAt: { $exists: false } }, { nameChangedAt: { $lte: since } }] };
    const updated = await this.cols.users.findOneAndUpdate(
      guard,
      { $set: { displayName: name, nameWords: nameWordsOf(name), nameChangedAt: now } },
      { returnDocument: 'after' },
    );
    if (!updated) throw new ApiError(409, 'Your name was just changed. Try again later');
    await this.cols.audit.insertOne({
      _id: new ObjectId(),
      action: 'update',
      targetUserId: userId,
      byUserId: userId,
      via: 'player',
      detail: `Name: ${user.displayName} → ${name} (by the player)`,
      createdAt: now,
    });
    return toPublicUser(updated);
  }

  /** picks an avatar (or null for the first letter); faces and backgrounds above the account's level are refused */
  async setAvatar(userId: ObjectId, avatar: string | null): Promise<PublicUser> {
    if (avatar === null) {
      const cleared = await this.cols.users.findOneAndUpdate({ _id: userId }, { $unset: { avatar: '' } }, { returnDocument: 'after' });
      if (!cleared) throw new ApiError(404, 'User not found');
      return toPublicUser(cleared);
    }
    const parts = parseAvatar(avatar);
    if (!parts) throw new ApiError(400, 'Pick one of the avatars');
    const user = await this.cols.users.findOne({ _id: userId });
    if (!user) throw new ApiError(404, 'User not found');
    const need = Math.max(parts.face.level, parts.bg.level);
    if (levelOf(statsOf(user)) < need) throw new ApiError(400, `Reach level ${need} for that avatar`);
    const updated = await this.cols.users.findOneAndUpdate({ _id: userId }, { $set: { avatar } }, { returnDocument: 'after' });
    return toPublicUser(updated!);
  }

  /** picks the card back everyone sees on this player's cards (null for the classic one); backs above the account's level are refused */
  setCardBack(userId: ObjectId, back: string | null): Promise<PublicUser> {
    return this.setLookItem(userId, 'cardBack', back === null ? null : (cardBackOf(back) ?? undefined), 'card back');
  }

  /** picks the table theme: their felt, and the seat box everyone sees (null for classic green); tables above the account's level are refused */
  setTableTheme(userId: ObjectId, table: string | null): Promise<PublicUser> {
    return this.setLookItem(userId, 'tableTheme', table === null ? null : (tableThemeOf(table) ?? undefined), 'table');
  }

  /** the named cups shown on the profile, in order (empty: none picked); each must be a cup this player won */
  async setFeaturedCups(userId: ObjectId, raw: unknown): Promise<PublicUser> {
    const user = await this.cols.users.findOne({ _id: userId }, { projection: { trophies: 1 } });
    if (!user) throw new ApiError(404, 'User not found');
    const keys = parseFeaturedKeys(raw, user.trophies);
    const update = keys.length > 0 ? { $set: { featuredCups: keys } } : { $unset: { featuredCups: '' as const } };
    const updated = await this.cols.users.findOneAndUpdate({ _id: userId }, update, { returnDocument: 'after' });
    if (!updated) throw new ApiError(404, 'User not found');
    return toPublicUser(updated);
  }

  /** saves one look choice after the level check; pick is null to clear it, undefined for an unknown id */
  private async setLookItem(
    userId: ObjectId,
    field: 'cardBack' | 'tableTheme',
    pick: { id: string; level: number } | null | undefined,
    what: string,
  ): Promise<PublicUser> {
    if (pick === null) {
      const cleared = await this.cols.users.findOneAndUpdate({ _id: userId }, { $unset: { [field]: '' } }, { returnDocument: 'after' });
      if (!cleared) throw new ApiError(404, 'User not found');
      return toPublicUser(cleared);
    }
    if (!pick) throw new ApiError(400, `Pick one of the ${what}s`);
    const user = await this.cols.users.findOne({ _id: userId });
    if (!user) throw new ApiError(404, 'User not found');
    if (levelOf(statsOf(user)) < pick.level) throw new ApiError(400, `Reach level ${pick.level} for that ${what}`);
    const updated = await this.cols.users.findOneAndUpdate({ _id: userId }, { $set: { [field]: pick.id } }, { returnDocument: 'after' });
    return toPublicUser(updated!);
  }

  /** the app opened or closed on this account: kept as their last online time; returns the time it replaced */
  async markSeen(userId: string): Promise<Date | null> {
    if (!/^[a-f0-9]{24}$/i.test(userId)) return null;
    // dropped before the write too: a copy kept through it would show the time before this one
    this.onChanged?.(userId);
    const before = await this.cols.users.findOneAndUpdate(
      { _id: new ObjectId(userId) },
      { $set: { lastSeenAt: new Date() } },
      { returnDocument: 'before', projection: { lastSeenAt: 1 } },
    );
    // friends who show this account's last seen time read it fresh
    this.onChanged?.(userId);
    return before?.lastSeenAt ?? null;
  }

  /** the practice tutorial for a game is done (finished or skipped); shown once per account */
  async markTutorial(userId: ObjectId, game: GameKind): Promise<PublicUser> {
    const user = await this.cols.users.findOneAndUpdate({ _id: userId }, { $addToSet: { tutorials: game } }, { returnDocument: 'after' });
    if (!user) throw new ApiError(404, 'User not found');
    return toPublicUser(user);
  }

  /** stars or unstars a game for this account; any number of games can be favourites */
  async setFavGame(userId: ObjectId, game: GameKind, on: boolean): Promise<PublicUser> {
    const user = await this.cols.users.findOneAndUpdate({ _id: userId }, on ? { $addToSet: { favGames: game } } : { $pull: { favGames: game } }, { returnDocument: 'after' });
    if (!user) throw new ApiError(404, 'User not found');
    return toPublicUser(user);
  }

  /** an app-wide setting change goes in the admin's own history */
  async logSetting(by: Actor, detail: string): Promise<void> {
    if (by.userId) await this.audit(by.userId, 'settings', by, { detail });
  }

  async makeAdmin(username: string, by: Actor): Promise<PublicUser> {
    const user = await this.cols.users.findOneAndUpdate({ username }, { $set: { role: 'admin' } }, { returnDocument: 'after' });
    if (user) this.forgetUser(user._id);
    if (!user) throw new ApiError(404, 'User not found');
    await this.cols.audit.insertOne({
      _id: new ObjectId(),
      action: 'make_admin',
      targetUserId: user._id,
      byUserId: by.userId,
      via: by.via,
      createdAt: new Date(),
    });
    return toPublicUser(user);
  }

  /** an account's username, or null when there is none */
  async usernameOf(userId: ObjectId): Promise<string | null> {
    return (await this.cols.users.findOne({ _id: userId }, { projection: { username: 1 } }))?.username ?? null;
  }

  /** writes an admin change made elsewhere (friends) to the account's history */
  async logAdmin(targetUserId: ObjectId, action: AuditDoc['action'], by: Actor, detail: string): Promise<void> {
    await this.audit(targetUserId, action, by, { detail });
  }

  private async audit(targetUserId: ObjectId, action: AuditDoc['action'], by: Actor, extra: Partial<AuditDoc> = {}) {
    await this.cols.audit.insertOne({
      _id: new ObjectId(),
      action,
      targetUserId,
      byUserId: by.userId,
      via: by.via,
      ...extra,
      createdAt: new Date(),
    });
  }

  private async createSession(userId: ObjectId): Promise<string> {
    const { token, hash } = newToken();
    const now = Date.now();
    await this.cols.sessions.insertOne({
      _id: new ObjectId(),
      userId,
      tokenHash: hash,
      createdAt: new Date(now),
      expiresAt: new Date(now + this.opts.sessionTtlDays * 86_400_000),
    });
    return token;
  }
}

/** a whole name inside a line of text (not part of a longer word) */
function nameInText(name: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu');
}
