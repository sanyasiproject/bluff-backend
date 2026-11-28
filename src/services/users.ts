import { coinLedger } from './coinLedger.js';
import { shopWearOf } from './shop.js';
import { MongoServerError, ObjectId, type AnyBulkWriteOperation, type Filter, type WithId } from 'mongodb';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { hashToken, newToken } from '../auth/tokens.js';
import { istDay } from '../days.js';
import type { Actor, AuditDoc, Collections, UserDoc } from '../db/documents.js';
import { habitsFrom } from '../habits.js';
import { ApiError } from '../http/errors.js';
import type { AccountInfo } from '../models.js';
import { rankBadgeOf, rankViewOf, seasonsPlayed } from './ranked.js';
import {
  cardBackOf,
  DAILY_GIFT_LIMIT,
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  HISTORY_PAGE_SIZE,
  levelOf,
  LOGIN_BONUS,
  loginRewardOf,
  NAME_CHANGE_DAYS,
  parseAvatar,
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
    avatar: avatarOf(u),
    cardBack: cardBackChoice(u),
    tableTheme: tableThemeChoice(u),
    // this season's standing (Bronze 0 before any ranked game) and earlier seasons
    rank: rankViewOf(u.ranked, undefined, undefined, seasonsPlayed(u)),
    nameChangeAt: nextNameChangeOf(u),
    loginStreak: loginStreakOf(u),
    spunToday: u.lastSpinDay === istDay(),
  };
}

/** yesterday in India (YYYY-MM-DD) */
const yesterday = () => istDay(new Date(Date.now() - 86_400_000));

/** the login streak still running: last bonus today or yesterday, else 0 */
export const loginStreakOf = (u: Pick<UserDoc, 'loginStreak' | 'lastLoginBonusDay'>): number =>
  u.lastLoginBonusDay === istDay() || u.lastLoginBonusDay === yesterday() ? (u.loginStreak ?? 1) : 0;

export function toAdminUser(u: WithId<UserDoc>): AdminUser {
  return { ...toPublicUser(u), lastLoginAt: u.lastLoginAt?.toISOString() ?? null, blocked: u.blocked ?? false };
}

/** fields an admin can change on an account */
export interface UserChanges {
  displayName?: string;
  /** already checked by parseUsername (lowercase); must not be taken */
  username?: string;
  role?: Role;
  blocked?: boolean;
}

const roleName = (r: Role) => (r === 'admin' ? 'admin' : 'player');

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function objectId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, 'User not found');
  return new ObjectId(id);
}

/** accounts, login sessions, coins and admin role */
/** a display name for player search: the whole name and each word, lower case ("Asha Rani" → "asha rani", "asha", "rani") */
export function nameWordsOf(name: string): string[] {
  const full = name.trim().toLowerCase().replace(/\s+/g, ' ');
  return full ? [...new Set([full, ...full.split(' ')])] : [];
}

export class UserService {
  // hashed once so a login for an unknown username takes as long as a wrong password
  private dummyHash = hashPassword('not-a-real-password');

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

  async register(username: string, password: string, displayName: string): Promise<AuthResponse> {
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
    if (!user || !ok) throw new ApiError(401, 'Wrong username or password');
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

  async logout(token: string): Promise<void> {
    await this.cols.sessions.deleteOne({ tokenHash: hashToken(token) });
  }

  async userForToken(token: string): Promise<WithId<UserDoc> | null> {
    const session = await this.cols.sessions.findOne({ tokenHash: hashToken(token), expiresAt: { $gt: new Date() } });
    return session ? this.cols.users.findOne({ _id: session.userId, blocked: { $ne: true } }) : null;
  }

  async list(q: { search: string; limit: number; skip: number }): Promise<{ users: AdminUser[]; total: number }> {
    const re = { $regex: escapeRegex(q.search), $options: 'i' };
    const filter: Filter<UserDoc> = q.search ? { $or: [{ username: re }, { displayName: re }] } : {};
    const [users, total] = await Promise.all([
      this.cols.users.find(filter).sort({ createdAt: -1 }).skip(q.skip).limit(q.limit).toArray(),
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
      notes.push(`Name: ${user.displayName} → ${changes.displayName}`);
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
    if (set.blocked) await this.cols.sessions.deleteMany({ userId: _id });
    await this.audit(_id, 'update', by, { detail: notes.join(' · ') });
    return toAdminUser(updated);
  }

  /** for players who forgot theirs; every device is logged out */
  async setPassword(userId: string, password: string, by: Actor): Promise<void> {
    const _id = objectId(userId);
    const res = await this.cols.users.updateOne({ _id }, { $set: { passwordHash: await hashPassword(password) } });
    if (res.matchedCount === 0) throw new ApiError(404, 'User not found');
    await this.cols.sessions.deleteMany({ userId: _id });
    await this.audit(_id, 'password', by, { detail: 'Password reset, logged out everywhere' });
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
    const before = await this.cols.users.findOneAndUpdate(
      { _id: new ObjectId(userId) },
      { $set: { lastSeenAt: new Date() } },
      { returnDocument: 'before', projection: { lastSeenAt: 1 } },
    );
    return before?.lastSeenAt ?? null;
  }

  /** the practice tutorial for a game is done (finished or skipped); shown once per account */
  async markTutorial(userId: ObjectId, game: GameKind): Promise<PublicUser> {
    const user = await this.cols.users.findOneAndUpdate({ _id: userId }, { $addToSet: { tutorials: game } }, { returnDocument: 'after' });
    if (!user) throw new ApiError(404, 'User not found');
    return toPublicUser(user);
  }

  /** an app-wide setting change goes in the admin's own history */
  async logSetting(by: Actor, detail: string): Promise<void> {
    if (by.userId) await this.audit(by.userId, 'settings', by, { detail });
  }

  async makeAdmin(username: string, by: Actor): Promise<PublicUser> {
    const user = await this.cols.users.findOneAndUpdate({ username }, { $set: { role: 'admin' } }, { returnDocument: 'after' });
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
