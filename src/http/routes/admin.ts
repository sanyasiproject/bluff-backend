import { Router, type Request, type Response } from 'express';
import { ObjectId } from 'mongodb';
import { sameSecret } from '../../auth/tokens.js';
import type { AdminLive } from '../../adminLive.js';
import type { Actor } from '../../db/documents.js';
import type { Store } from '../../services/store.js';
import { parseGiftRequest } from '../../services/gifts.js';
import type { SettingsChange } from '../../services/settings.js';
import type { UserChanges } from '../../services/users.js';
import { parseSettingsPatch } from '../../switches.js';
import { ANALYTICS_DAYS, type AdminSettingsResponse, type AdminStats, type AdminUserDetail, type AnalyticsDays, type AppSettings } from '../../types.js';
import {
  asPayload,
  parseCoinAmount,
  parseFlag,
  parseName,
  parsePassword,
  parseQueryInt,
  parseReason,
  parseRole,
  parseSearch,
  parseUsername,
} from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, bearerToken, currentUser, requireAdmin, type rateLimit } from '../middleware.js';

const actorOf = (res: Response): Actor => ({ userId: currentUser(res)._id, via: 'admin' });

export function adminRoutes(
  store: Store,
  adminApiKey: string,
  limited: ReturnType<typeof rateLimit>,
  onSettingsChanged: (settings: AppSettings) => void,
  signOut: (userId: string, token?: string) => void = () => {},
  adminLive?: () => AdminLive,
  onSwitchesChanged: () => void = () => {},
): Router {
  const r = Router();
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
      res.json(await store.users.list({ search: parseSearch(req.query.search), limit, skip: parseQueryInt(req.query.skip, 0, 1_000_000) }));
    }),
  );

  r.get(
    '/users/:id',
    ...admin,
    ah(async (req, res) => {
      const { user, history, historyTotal, activeSessions } = await store.users.adminView(String(req.params.id));
      const id = new ObjectId(user.id);
      const [games, friends] = await Promise.all([store.games.recentFor(id, 10), store.friends.countFor(id)]);
      const detail: AdminUserDetail = { user, games, history, historyTotal, friends, activeSessions };
      res.json(detail);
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
      const user = await store.users.update(String(req.params.id), changes, actorOf(res));
      // a blocked account's open apps are cut off at once
      if (changes.blocked) signOut(String(req.params.id));
      res.json({ user });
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

  r.post(
    '/users/:id/coins',
    ...admin,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const user = await store.users.adjustCoins(String(req.params.id), parseCoinAmount(b.amount), parseReason(b.reason), actorOf(res));
      res.json({ user });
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
