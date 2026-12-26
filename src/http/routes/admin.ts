import { Router, type Request, type Response } from 'express';
import { ObjectId } from 'mongodb';
import { sameSecret } from '../../auth/tokens.js';
import type { AdminLive } from '../../adminLive.js';
import type { Actor } from '../../db/documents.js';
import type { PlayerLook } from '../../models.js';
import type { Store } from '../../services/store.js';
import { parseGiftRequest } from '../../services/gifts.js';
import type { SettingsChange } from '../../services/settings.js';
import type { UserChanges } from '../../services/users.js';
import { parseSettingsPatch } from '../../switches.js';
import { ANALYTICS_DAYS, BLOCKED_NAME_WARNING, DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, GAME_PAGE_SIZE, type AdminQueriesResponse, type AdminQueryThreadResponse, type AdminResetCodeResponse, type AdminUser, type AdminUserChangeResponse, type AdminSettingsResponse, type AdminStats, type AdminUserDetail, type AnalyticsDays, type AppSettings, type AdminFriendsResponse, type GamePage } from '../../types.js';
import {
  asPayload,
  parseBefore,
  parseCoinAmount,
  parseDmText,
  parseFlag,
  parseGameFilter,
  parseName,
  parsePassword,
  parseQueryInt,
  parseReason,
  parseRole,
  parseSearch,
  parseUsername,
} from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, bearerToken, currentUser, requireAdmin, userRateLimit, type rateLimit } from '../middleware.js';
import type { NotifyFriends } from './friends.js';
import { DM_PER_MINUTE, type DeliverDm, type DmCleared } from './messages.js';

const actorOf = (res: Response): Actor => ({ userId: currentUser(res)._id, via: 'admin' });

/** friend changes made by an admin reach both people's open apps */
export interface FriendHooks {
  notify: NotifyFriends;
  onDmCleared: DmCleared;
}

/** a user id in the path, or 404 */
const pathId = (value: unknown): ObjectId => {
  const id = String(value);
  if (!/^[0-9a-f]{24}$/i.test(id)) throw new ApiError(404, 'User not found');
  return new ObjectId(id);
};

export function adminRoutes(
  store: Store,
  adminApiKey: string,
  limited: ReturnType<typeof rateLimit>,
  onSettingsChanged: (settings: AppSettings) => void,
  signOut: (userId: string, token?: string) => void = () => {},
  adminLive?: () => AdminLive,
  onSwitchesChanged: () => void = () => {},
  friendHooks: FriendHooks = { notify: () => {}, onDmCleared: () => {} },
  /** a renamed player's seat in a live room shows the new name at once */
  onLookChanged: (userId: string, look: PlayerLook) => void = () => {},
  /** whether an account has the app open right now (live presence) */
  isOnline: (userId: string) => boolean = () => false,
  /** the accounts online now, so the users list can put them first */
  onlineIds: () => string[] = () => [],
  /** an admin's answer from Queries goes live like any message (the player's copy says 'support') */
  deliver: DeliverDm = () => {},
): Router {
  const r = Router();
  /** an admin user with the live parts: online now, and no last-seen time while online */
  const live = (u: AdminUser): AdminUser => {
    const online = isOnline(u.id);
    return { ...u, online, lastSeen: online ? null : (u.lastSeen ?? null) };
  };
  const admin = requireAdmin(store);

  r.get(
    '/settings',
    ...admin,
    ah(async (_req, res) => {
      const body: AdminSettingsResponse = { settings: await store.settings.view(), audit: await store.settings.auditLog() };
      res.json(body);
    }),
  );

  // remote switches: games on/off, hidden, NEW, option defaults, banner, maintenance; audited, every open app hears at once
  r.put(
    '/settings',
    ...admin,
    ah(async (req, res) => {
      const patch = parseSettingsPatch(req.body);
      const changes = await store.settings.saveSwitches(patch, actorOf(res).userId);
      if (changes.length > 0) onSwitchesChanged();
      const body: AdminSettingsResponse = { settings: await store.settings.view(), audit: await store.settings.auditLog() };
      res.json(body);
    }),
  );

  // games loved and games nobody plays: counts only, no names or IDs
  r.get(
    '/analytics',
    ...admin,
    ah(async (req, res) => {
      const days = Number(req.query.days ?? 30);
      if (!(ANALYTICS_DAYS as readonly number[]).includes(days)) throw new ApiError(400, 'days must be 7, 30 or 90');
      const sw = store.settings.switches;
      res.set('Cache-Control', 'no-store');
      res.json(await store.gameStats.report(days as AnalyticsDays, (k) => sw.gameOf(k).hidden));
    }),
  );

  // coins in and out by day and reason, balances held, warnings
  r.get(
    '/economy',
    ...admin,
    ah(async (req, res) => {
      const days = Number(req.query.days ?? 30);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new ApiError(400, 'days must be 1 to 90');
      res.set('Cache-Control', 'no-store');
      res.json(await store.economy.report(days));
    }),
  );

  // gift to everyone: one gift document, each eligible account claims it on its next GET /api/me
  r.get(
    '/gifts',
    ...admin,
    ah(async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await store.gifts.list());
    }),
  );

  r.post(
    '/gifts',
    ...admin,
    ah(async (req, res) => {
      res.json(await store.gifts.send(parseGiftRequest(req.body), actorOf(res)));
    }),
  );

  // ends a gift early; accounts that haven't claimed it get nothing
  r.post(
    '/gifts/:id/stop',
    ...admin,
    ah(async (req, res) => {
      res.json(await store.gifts.stop(String(req.params.id), actorOf(res)));
    }),
  );

  // likely coin farming over the last 7 days; read only, cached 5 minutes
  r.get(
    '/alerts',
    ...admin,
    ah(async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await store.alerts.report());
    }),
  );

  // guest play and invite notifications, on or off for the whole app; open apps update at once
  r.post(
    '/settings',
    ...admin,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const change: SettingsChange = {};
      if (b.guestsAllowed !== undefined) change.guestsAllowed = parseFlag(b.guestsAllowed, 'Guest play');
      if (b.pushInvites !== undefined) change.pushInvites = parseFlag(b.pushInvites, 'Invite notifications');
      if (Object.keys(change).length === 0) throw new ApiError(400, 'Nothing to change');
      const by = actorOf(res);
      const settings = await store.settings.update(change, by.userId);
      if (change.guestsAllowed !== undefined) await store.users.logSetting(by, change.guestsAllowed ? 'Guest play turned on' : 'Guest play turned off');
      if (change.pushInvites !== undefined) {
        await store.users.logSetting(by, change.pushInvites ? 'Invite notifications turned on' : 'Invite notifications turned off');
      }
      onSettingsChanged(settings);
      res.json({ settings });
    }),
  );

  // how the app is doing: counts only; the database part is cached for a minute
  r.get(
    '/stats',
    ...admin,
    ah(async (_req, res) => {
      const live = adminLive?.() ?? null;
      const db = await store.adminStats.get(live?.openCodes ?? []);
      const { savedRoomsWaiting, ...rest } = db;
      const stats: AdminStats = {
        at: new Date().toISOString(),
        ...rest,
        now: { ...(live?.now ?? EMPTY_NOW), savedRoomsWaiting },
        server: live?.server ?? emptyServer(),
      };
      res.set('Cache-Control', 'no-store');
      res.json(stats);
    }),
  );

  r.get(
    '/users',
    ...admin,
    ah(async (req, res) => {
      const limit = parseQueryInt(req.query.limit, 50, 100) || 50;
      const page = await store.users.list({ search: parseSearch(req.query.search), limit, skip: parseQueryInt(req.query.skip, 0, 1_000_000), online: onlineIds() });
      res.json({ ...page, users: page.users.map(live) });
    }),
  );

  r.get(
    '/users/:id',
    ...admin,
    ah(async (req, res) => {
      const { user, history, historyTotal, activeSessions } = await store.users.adminView(String(req.params.id));
      const id = new ObjectId(user.id);
      const [gamePage, friends] = await Promise.all([store.games.pageFor(id, 1, GAME_PAGE_SIZE, null), store.friends.countFor(id)]);
      const detail: AdminUserDetail = { user: live(user), games: gamePage.games, gamePage, history, historyTotal, friends, activeSessions };
      res.json(detail);
    }),
  );

  // an account's friends, open requests and friend bans
  r.get(
    '/users/:id/friends',
    ...admin,
    ah(async (req, res) => {
      const body: AdminFriendsResponse = await store.friends.adminList(pathId(req.params.id));
      res.json(body);
    }),
  );

  /** a name for the history line */
  const nameOf = async (id: ObjectId) => (await store.users.usernameOf(id)) ?? 'someone';

  // ends a friendship or request between the account and another; their chat goes too, as when a player unfriends
  r.post(
    '/users/:id/friends/:otherId/remove',
    ...admin,
    ah(async (req, res) => {
      const id = pathId(req.params.id);
      const other = pathId(req.params.otherId);
      if (!(await store.friends.adminRemove(id, other))) throw new ApiError(404, 'They are not friends');
      await store.messages.clearChat(id.toHexString(), other.toHexString());
      friendHooks.onDmCleared({ by: id.toHexString(), other: other.toHexString() });
      friendHooks.notify(id.toHexString());
      friendHooks.notify(other.toHexString());
      const detail = `Friend removed: @${await nameOf(other)}`;
      await store.users.logAdmin(id, 'friends', actorOf(res), detail);
      await store.users.logAdmin(other, 'friends', actorOf(res), `Friend removed: @${await nameOf(id)}`);
      res.status(204).end();
    }),
  );

  // no new friends for this account (friends it has stay); its open requests are dropped
  r.post(
    '/users/:id/friend-ban',
    ...admin,
    ah(async (req, res) => {
      const id = pathId(req.params.id);
      const on = parseFlag(asPayload(req.body).on, 'on');
      const dropped = await store.friends.setFriendBan(id, on);
      friendHooks.notify(id.toHexString());
      for (const other of dropped) friendHooks.notify(other.toHexString());
      await store.users.logAdmin(id, 'friends', actorOf(res), on ? 'Friend requests turned off' : 'Friend requests turned on');
      res.json(await store.friends.adminList(id));
    }),
  );

  // these two can never be friends (or may again); blocking ends their friendship or request and its chat
  r.post(
    '/users/:id/friend-blocks',
    ...admin,
    ah(async (req, res) => {
      const id = pathId(req.params.id);
      const b = asPayload(req.body);
      const other = pathId(b.otherId);
      const block = parseFlag(b.block, 'block');
      const { hadLink } = await store.friends.setFriendBlock(id, other, block);
      if (hadLink) {
        await store.messages.clearChat(id.toHexString(), other.toHexString());
        friendHooks.onDmCleared({ by: id.toHexString(), other: other.toHexString() });
      }
      friendHooks.notify(id.toHexString());
      friendHooks.notify(other.toHexString());
      const [mine, theirs] = [await nameOf(id), await nameOf(other)];
      const what = block ? "Can't be friends with" : 'May be friends again with';
      await store.users.logAdmin(id, 'friends', actorOf(res), `${what} @${theirs}`);
      await store.users.logAdmin(other, 'friends', actorOf(res), `${what} @${mine}`);
      res.json(await store.friends.adminList(id));
    }),
  );

  // one page of an account's saved games, optionally one game only
  r.get(
    '/users/:id/games',
    ...admin,
    ah(async (req, res) => {
      const id = String(req.params.id);
      if (!/^[0-9a-f]{24}$/i.test(id)) throw new ApiError(404, 'User not found');
      const page = parseQueryInt(req.query.page, 1, 100_000) || 1;
      const result: GamePage = await store.games.pageFor(new ObjectId(id), page, GAME_PAGE_SIZE, parseGameFilter(req.query.game));
      res.json(result);
    }),
  );

  r.get(
    '/users/:id/history',
    ...admin,
    ah(async (req, res) => {
      const page = parseQueryInt(req.query.page, 1, 100_000) || 1;
      res.json(await store.users.history(String(req.params.id), page));
    }),
  );

  // only the fields sent are changed
  r.post(
    '/users/:id',
    ...admin,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const changes: UserChanges = {};
      if (b.displayName !== undefined) changes.displayName = parseName(b.displayName);
      if (b.username !== undefined) changes.username = parseUsername(b.username);
      if (b.role !== undefined) changes.role = parseRole(b.role);
      if (b.blocked !== undefined) changes.blocked = parseFlag(b.blocked, 'Blocked');
      if (Object.keys(changes).length === 0) throw new ApiError(400, 'Nothing to change');
      if (b.lockName !== undefined && parseFlag(b.lockName, 'Lock name') && changes.displayName !== undefined) changes.lockName = true;
      const user = await store.users.update(String(req.params.id), changes, actorOf(res));
      // a blocked account's open apps are cut off at once
      if (changes.blocked) signOut(String(req.params.id));
      if (changes.displayName !== undefined) {
        onLookChanged(user.id, { avatar: user.avatar, back: user.cardBack ?? DEFAULT_CARD_BACK, table: user.tableTheme ?? DEFAULT_TABLE_THEME, name: user.displayName });
      }
      // admins may use any name; they're only told when it has a blocked word
      const body: AdminUserChangeResponse = { user: live(user) };
      if (changes.displayName !== undefined && store.settings.switches.words.hasBlocked(changes.displayName)) body.warning = BLOCKED_NAME_WARNING;
      res.json(body);
    }),
  );

  // books a new ranked season to start in SEASON_START_DELAY_DAYS; open apps hear when it's coming
  r.post(
    '/ranked/season',
    ...admin,
    ah(async (req, res) => {
      const from = asPayload(req.body).from;
      if (from !== undefined && !Number.isInteger(from)) throw new ApiError(400, 'Which season is it now?');
      const booked = await store.ranked.newSeason(actorOf(res), from as number | undefined);
      onSettingsChanged(await store.settings.view());
      res.json(booked);
    }),
  );

  // calls off a booked season before it starts
  r.post(
    '/ranked/season/cancel',
    ...admin,
    ah(async (_req, res) => {
      await store.ranked.cancelNewSeason(actorOf(res));
      onSettingsChanged(await store.settings.view());
      res.status(204).end();
    }),
  );

  r.post(
    '/users/:id/password',
    ...admin,
    ah(async (req, res) => {
      await store.users.setPassword(String(req.params.id), parsePassword(asPayload(req.body).password), actorOf(res));
      // logged out everywhere, game connections too
      signOut(String(req.params.id));
      res.status(204).end();
    }),
  );

  // forgot password: a 6-digit code for one player, shown once to send on WhatsApp; off deletes it
  r.post(
    '/users/:id/reset-code',
    ...admin,
    ah(async (req, res) => {
      const on = parseFlag(asPayload(req.body).on, 'on');
      const body: AdminResetCodeResponse = await store.users.setResetCode(String(req.params.id), on, actorOf(res));
      // the player's open app reloads their account, so Profile shows or hides Change password at once
      friendHooks.notify(String(req.params.id));
      res.set('Cache-Control', 'no-store');
      res.json(body);
    }),
  );

  // erases a player's personal data for good; the username typed again confirms it
  r.post(
    '/users/:id/delete',
    ...admin,
    ah(async (req, res) => {
      const confirm = asPayload(req.body).confirm;
      const user = await store.users.deleteAccount(String(req.params.id), typeof confirm === 'string' ? confirm : '', actorOf(res));
      // every open app of theirs is cut off, and a seat they still hold shows the deleted name
      signOut(user.id);
      onLookChanged(user.id, { avatar: null, back: DEFAULT_CARD_BACK, table: DEFAULT_TABLE_THEME, name: user.displayName });
      res.json({ user: live(user) });
    }),
  );

  r.post(
    '/users/:id/coins',
    ...admin,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const user = await store.users.adjustCoins(String(req.params.id), parseCoinAmount(b.amount), parseReason(b.reason), actorOf(res));
      res.json({ user });
    }),
  );

  // Queries: the one inbox all admins share, a thread per player who wrote in (or got a notice), newest first
  r.get(
    '/queries',
    ...admin,
    ah(async (req, res) => {
      const body: AdminQueriesResponse = await store.queries.list(parseBefore(req.query.before));
      res.set('Cache-Control', 'no-store');
      res.json(body);
    }),
  );

  // one player's thread, oldest first: what they wrote once, every admin's answers by name, the game's notices
  r.get(
    '/queries/:userId',
    ...admin,
    ah(async (req, res) => {
      const body: AdminQueryThreadResponse = await store.queries.thread(pathId(req.params.userId), parseBefore(req.query.before));
      res.set('Cache-Control', 'no-store');
      res.json(body);
    }),
  );

  // any admin answers; the player hears it from 'support', and it shows in every admin's Queries
  const replyLimit = userRateLimit(DM_PER_MINUTE, 60_000, "You're sending messages too fast. Wait a minute and try again");
  r.post(
    '/queries/:userId/reply',
    ...admin,
    replyLimit,
    ah(async (req, res) => {
      // blocked words are saved and sent as ***
      const text = store.settings.switches.words.mask(parseDmText(asPayload(req.body).text));
      const { message, live } = await store.queries.reply(currentUser(res), pathId(req.params.userId), text);
      for (const l of live) deliver(l.body, l.to);
      res.status(201).json({ message });
    }),
  );

  // an admin can promote anyone; the very first admin is made with the X-Admin-Key header
  r.post(
    '/make-admin',
    limited,
    ah(async (req, res) => {
      const actor = await adminActor(req);
      const user = await store.users.makeAdmin(parseUsername(asPayload(req.body).username), actor);
      res.json({ user });
    }),
  );

  async function adminActor(req: Request): Promise<Actor> {
    const key = req.header('x-admin-key');
    if (key !== undefined) {
      if (!adminApiKey || !sameSecret(key, adminApiKey)) throw new ApiError(403, 'Wrong admin key');
      return { userId: null, via: 'api_key' };
    }
    const token = bearerToken(req);
    if (!token) throw new ApiError(401, 'Log in first');
    const user = await store.users.userForToken(token);
    if (!user) throw new ApiError(401, 'Session expired, log in again');
    if (user.role !== 'admin') throw new ApiError(403, 'Admins only');
    return { userId: user._id, via: 'admin' };
  }

  return r;
}

/** without a live server (API only): nothing open */
const EMPTY_NOW: AdminLive['now'] = { sockets: 0, users: 0, guests: 0, rooms: { total: 0, playing: 0, lobby: 0, byGame: [] }, players: 0, watchers: 0, bots: 0 };

const emptyServer = (): AdminStats['server'] => ({
  startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  uptimeSec: Math.round(process.uptime()),
  rssMb: 0,
  heapUsedMb: 0,
  heapTotalMb: 0,
  node: process.version,
  commit: null,
  roomsRestored: 0,
  caughtErrors: 0,
  maxSocketsPerIp: 0,
});
