import { adminUsageRoutes, newBuildRoutes } from './routes/usage.js';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { API_PER_MINUTE, SIGNUPS_PER_HOUR, isAllowedOrigin } from '../config.js';
import { GameError } from '../game.js';
import type { AdminLive } from '../adminLive.js';
import type { AdminRoomOps } from '../adminRooms.js';
import type { CupRunner } from '../cups/runner.js';
import type { Presence } from '../presence.js';
import type { Store } from '../services/store.js';
import type { PlayerLook } from '../models.js';
import type { Switches } from '../switches.js';
import type { AppSettings } from '../types.js';
import { ApiError } from './errors.js';
import { API_LIMIT_TEXT, rateLimit, signUpLimit, userRateLimit } from './middleware.js';
import { adminRoutes } from './routes/admin.js';
import { adminRoomRoutes } from './routes/adminRooms.js';
import { authRoutes } from './routes/auth.js';
import { chessRoutes } from './routes/chess.js';
import { cupRoutes } from './routes/cups.js';
import { friendRoutes, type NotifyFriends, type RoomOfUser } from './routes/friends.js';
import { handoffRoutes } from './routes/handoff.js';
import { meRoutes, type MeStakes } from './routes/me.js';
import { messageRoutes, type DeliverDm, type DmCleared, type DmDeleted, type DmRead } from './routes/messages.js';
import { playerRoutes } from './routes/players.js';
import { pushRoutes } from './routes/push.js';

export interface ApiOptions {
  adminApiKey: string;
  /** login, register and make-admin attempts per IP per 15 minutes */
  authAttempts?: number;
  /** logged-out password-change asks per IP per hour */
  passwordAsks?: number;
  /** every /api route together, per IP per minute (default API_PER_MINUTE, or authAttempts when a test raised that higher) */
  apiPerMinute?: number;
  /** new accounts per IP per hour (default SIGNUPS_PER_HOUR, or authAttempts when a test raised that higher) */
  signUps?: number;
  /** who is online, for the friends list */
  presence: Presence;
  /** live update to a user's open apps when their friends or requests change */
  notifyFriends?: NotifyFriends;
  /** which room a user is in, so friends already playing aren't offered an invite */
  roomOfUser?: RoomOfUser;
  /** staked games: shop buys refused mid-game, held stakes of games gone given back */
  stakes?: MeStakes;
  /** an admin changed an app-wide setting */
  onSettingsChanged?: (settings: AppSettings) => void;
  /** a player picked a new avatar, card back or table: rooms they're in show it at once */
  onLookChanged?: (userId: string, look: PlayerLook) => void;
  /** a private message was saved: both people's open apps get it */
  onDirectMessage?: DeliverDm;
  /** a thread was read: both people's open apps hear it */
  onDmRead?: DmRead;
  /** a sender deleted a private message: both people's open apps drop it */
  onDmDeleted?: DmDeleted;
  /** a friendship ended and its chat was deleted: both people's open apps drop it */
  onDmCleared?: DmCleared;
  /** an account was blocked or logged out: its open apps (or only the one using that token) are disconnected */
  onSignOut?: (userId: string, token?: string) => void;
  /** admin Stats from the server's memory */
  adminLive?: () => AdminLive;
  /** admin Rooms: the live server's rooms (null until the socket layer is up) */
  adminRooms?: () => AdminRoomOps | null;
  /** cups: the runner (null until the socket layer is up) */
  cups?: () => CupRunner | null;
  /** remote switches (the store's, or defaults on a guest-only server) */
  switches?: Switches;
  /** an admin saved the remote switches: every open app hears it */
  onSwitchesChanged?: () => void;
}

/** HTTP side of the server: health check and the /api routes */
export function createApi(store: Store | null, opts: ApiOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // Render puts one proxy in front; this makes req.ip the player's address for rate limits
  app.set('trust proxy', 1);
  app.use(cors);
  // a backstop under every limit below: one network's calls to /api per minute, counted before a body is read
  app.use('/api', rateLimit(opts.apiPerMinute ?? Math.max(API_PER_MINUTE, opts.authAttempts ?? 0), 60_000, API_LIMIT_TEXT));
  app.use(express.json({ limit: '10kb' }));

  app.get('/health', (_req, res) => {
    // never served from a cache: the guest switch can change at any time
    res.set('Cache-Control', 'no-store');
    // guests can always play on a guest-only server
    res.json({ ok: true, accounts: store ? 'on' : 'off', guests: store ? store.settings.guestsAllowed : true });
  });
  app.get('/', (_req, res) => {
    res.type('text').send('Bluff game server is running');
  });

  // games on or off, hidden, banner and maintenance: every app reads this at start (also on a guest-only server)
  app.get('/api/settings', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(opts.switches?.publicView() ?? null);
  });

  if (store) {
    const limited = rateLimit(opts.authAttempts ?? 20, 15 * 60_000);
    const signOut = opts.onSignOut ?? (() => {});
    // sign-ups: their own tries (not login's), and only so many new accounts per network an hour
    const signUps = [rateLimit(opts.authAttempts ?? 20, 15 * 60_000), signUpLimit(opts.signUps ?? Math.max(SIGNUPS_PER_HOUR, opts.authAttempts ?? 0), 60 * 60_000)];
    // the other app (Wide ↔ Upright) opens with the same login and seat
    app.use('/api/auth/handoff', handoffRoutes(store, opts.roomOfUser ?? (() => null)));
    app.use('/api/auth', authRoutes(store, limited, signOut, opts.onDirectMessage ?? (() => {}), rateLimit(opts.passwordAsks ?? 5, 60 * 60_000), opts.notifyFriends ?? (() => {}), signUps));
    // cups: my cups (logged in) and a cup's card by code (logged out too, for invite links)
    app.use('/api', cupRoutes(store, opts.cups ?? (() => null)));
    app.use('/api/me', meRoutes(store, opts.onLookChanged ?? (() => {}), opts.stakes, opts.onDirectMessage ?? (() => {}), signOut));
    // search, profiles and friend requests: 20 a minute per user, shared
    const social = userRateLimit(20, 60_000);
    app.use('/api/friends', friendRoutes(store, opts.presence, opts.notifyFriends ?? (() => {}), opts.roomOfUser ?? (() => null), social, opts.onDmCleared ?? (() => {})));
    app.use('/api/friends', messageRoutes(store, opts.onDirectMessage ?? (() => {}), opts.onDmRead ?? (() => {}), opts.onDmDeleted ?? (() => {})));
    app.use('/api/players', playerRoutes(store, opts.presence, social));
    app.use('/api/push', pushRoutes(store, social));
    app.use('/api/chess', chessRoutes(store));
    app.use('/api/admin/usage', adminUsageRoutes(store));
    app.use('/api/usage', newBuildRoutes(store));
    app.use('/api/admin', adminRoutes(store, opts.adminApiKey, limited, opts.onSettingsChanged ?? (() => {}), signOut, opts.adminLive, opts.onSwitchesChanged ?? (() => {}), { notify: opts.notifyFriends ?? (() => {}), onDmCleared: opts.onDmCleared ?? (() => {}) }, opts.onLookChanged ?? (() => {}), (id) => opts.presence.isOnline(id), () => opts.presence.ids(), opts.onDirectMessage ?? (() => {})));
    app.use('/api/admin/rooms', adminRoomRoutes(store, opts.adminRooms ?? (() => null)));
  } else {
    app.use('/api', (_req, _res, next) => next(new ApiError(503, 'Accounts are not set up on this server')));
  }

  app.use((_req, _res, next) => next(new ApiError(404, 'Not found')));
  app.use(errorHandler);
  return app;
}

// same allowed sites as the game socket; the API uses bearer tokens, not cookies
const cors: RequestHandler = (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
};

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof GameError) {
    res.status(400).json({ error: err.message });
    return;
  }
  // express.json() rejects broken or oversized bodies with these
  const status = (err as { status?: number }).status;
  if (status === 400 || status === 413) {
    res.status(status).json({ error: 'Invalid request body' });
    return;
  }
  console.error('[api]', err);
  res.status(500).json({ error: 'Something went wrong' });
};
