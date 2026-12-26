import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { WithId } from 'mongodb';
import type { UserDoc } from '../db/documents.js';
import type { Store } from '../services/store.js';
import { KNOWN_MS, SEEN_MS } from '../services/users.js';
import { clientIpOf } from '../clientIp.js';
import { ApiError } from './errors.js';

/** passes errors from async handlers to the error handler (Express 4 doesn't) */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function bearerToken(req: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return match ? match[1] : null;
}

/** sets res.locals.user and res.locals.token, or answers 401 */
export function requireUser(store: Store): RequestHandler {
  return ah(async (req, res, next) => {
    const token = bearerToken(req);
    if (!token) throw new ApiError(401, 'Log in first');
    // requests that only read share one login check when they arrive together (an app opening sends a dozen at once);
    // the account's own page (GET /api/me) and every request that changes something read it fresh
    const page = req.method === 'GET' && req.baseUrl === '/api/me' && req.path === '/';
    const reads = req.method === 'GET' && !page;
    // the page's check also counts its friend requests, in the same one call
    const mine = page ? await store.users.userForTokenPage(token) : null;
    if (mine) res.locals.friendRequests = mine.friendRequests;
    // the friends list (the apps ask every 20 s to show who is online) needs only who is asking: a check made in the last minute will do
    const poll = req.method === 'GET' && req.baseUrl === '/api/friends' && req.path === '/';
    const user = page ? (mine?.user ?? null) : reads ? await store.users.userForTokenShared(token, Date.now(), poll ? KNOWN_MS : SEEN_MS) : await store.users.userForToken(token);
    if (!user) throw new ApiError(401, 'Session expired, log in again');
    // the page drops the shared check itself, and only when it changed the account (routes/me.ts)
    if (!reads && !page) {
      // and what it changes is seen by the next request, whoever sends it
      store.users.forgetUser(user._id);
      res.once('finish', () => store.users.forgetUser(user._id));
    }
    res.locals.user = user;
    res.locals.token = token;
    next();
  });
}

export function requireAdmin(store: Store): RequestHandler[] {
  const adminOnly: RequestHandler = (_req, res, next) =>
    next(currentUser(res).role === 'admin' ? undefined : new ApiError(403, 'Admins only'));
  return [requireUser(store), adminOnly];
}

export const currentUser = (res: Response) => res.locals.user as WithId<UserDoc>;

/** friend requests waiting for the account, counted by the login check of GET /api/me (undefined on every other route) */
export const friendRequestsOf = (res: Response) => res.locals.friendRequests as number | undefined;

/** fixed window per logged-in user (use after requireUser), for features a script could spam */
export function userRateLimit(max: number, windowMs: number, message = 'Too many requests, try again in a minute'): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (_req, res, next) => {
    const now = Date.now();
    const key = currentUser(res)._id.toHexString();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (++entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      next(new ApiError(429, message));
      return;
    }
    next();
  };
}

/** the caller's network, as the limits below count it */
export const clientNetOf = (req: Request): string => clientIpOf(req.headers, req.socket.remoteAddress ?? req.ip ?? 'unknown');

/** fixed window per client IP; enough for a single small server */
// message: the 429 text when it isn't about login tries
export function rateLimit(max: number, windowMs: number, message = 'Too many attempts, try again in a few minutes'): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const now = Date.now();
    // the same address the game socket's limits use
    const key = clientIpOf(req.headers, req.socket.remoteAddress ?? req.ip ?? 'unknown');
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (++entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      next(new ApiError(429, message));
      return;
    }
    next();
  };
}

/** the 429 text of the backstop over every /api route */
export const API_LIMIT_TEXT = 'Too many requests, try again in a minute';
/** the 429 text once a network made its new accounts for the hour */
export const SIGNUP_LIMIT_TEXT = 'Too many new accounts from your network. Try again later';

/** new accounts per network in a fixed window; a sign-up that made no account is given back */
export function signUpLimit(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const now = Date.now();
    const key = clientNetOf(req);
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (entry.count >= max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      next(new ApiError(429, SIGNUP_LIMIT_TEXT));
      return;
    }
    // counted now, so many at once can't slip past; taken back when no account was made
    entry.count++;
    const mine = entry;
    res.once('finish', () => {
      if (res.statusCode !== 201) mine.count = Math.max(0, mine.count - 1);
    });
    next();
  };
}
