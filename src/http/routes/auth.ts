import { Router, type RequestHandler } from 'express';
import { ObjectId } from 'mongodb';
import { LoginGuard } from '../../loginGuard.js';
import type { Store } from '../../services/store.js';
import { BLOCKED_NAME_TEXT, LOGIN_ALERT_TEXT, LOGIN_GUARD_TEXT, PASSWORD_FORGOT_TEXT, RESET_TEXT, type PasswordRequestResponse } from '../../types.js';
import { asPayload, parseName, parsePassword, parseUsername } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, clientNetOf, currentUser, requireUser, type rateLimit } from '../middleware.js';
import type { NotifyFriends } from './friends.js';
import type { DeliverDm } from './messages.js';

export function authRoutes(
  store: Store,
  limited: ReturnType<typeof rateLimit>,
  signOut: (userId: string, token?: string) => void = () => {},
  deliver: DeliverDm = () => {},
  // password-change asks per network: tighter than the other auth routes
  asks: ReturnType<typeof rateLimit> = limited,
  notifyFriends: NotifyFriends = () => {},
  // sign-ups: their own limits, apart from login's
  signUps: RequestHandler[] = [limited],
): Router {
  const r = Router();
  // wrong tries per username, on top of the per-network limit
  const guard = new LoginGuard();
  /** a try that didn't log in: at LOGIN_GUARD.alertAt in a day the account, if there is one, gets one notice in its Support thread */
  const missed = (username: string) => {
    if (!guard.missed(username)) return;
    store.users
      .claimLoginAlert(username)
      .then(async (id) => {
        if (!id) return;
        const notice = await store.support.notice(id, LOGIN_ALERT_TEXT);
        deliver(notice.body, notice.to);
      })
      .catch((err: unknown) => {
        guard.retry(username);
        console.error('[login-alert]', err);
      });
  };

  r.post(
    '/register',
    ...signUps,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const username = parseUsername(b.username);
      const password = parsePassword(b.password);
      // display name is what others see at the table; same rules as a guest name
      const displayName = parseName(b.displayName === undefined || b.displayName === '' ? username.slice(0, 16) : b.displayName);
      if (store.settings.switches.words.hasBlocked(displayName)) throw new ApiError(400, BLOCKED_NAME_TEXT);
      // a friend's link: an unknown name never stops the sign-up
      const by = typeof b.invitedBy === 'string' && b.invitedBy.length <= 20 ? await store.invites.inviterOf(b.invitedBy.trim().toLowerCase()) : null;
      const auth = await store.users.register(username, password, displayName, by ? { by: by.id, from: by.name, games: 0, days: [] } : undefined);
      // they get a friend request from the new player; accepting it stays their choice
      const asked = by && (await store.friends.request({ _id: new ObjectId(auth.user.id) }, by.username).then(() => true, () => false));
      if (by && asked) notifyFriends(by.id.toHexString());
      res.status(201).json(by ? { ...auth, invitedBy: by.name } : auth);
    }),
  );

  r.post(
    '/login',
    limited,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      if (typeof b.username !== 'string' || typeof b.password !== 'string' || b.password.length > 128) {
        throw new ApiError(400, 'Enter your username and password');
      }
      const username = b.username.trim().toLowerCase();
      // too many wrong tries for this username, real account or not: refused before the password is looked at
      const wait = guard.take(username);
      if (wait > 0) {
        // counted for the alert once the answer has gone, so its timing says nothing about the account
        res.once('finish', () => missed(username));
        res.setHeader('Retry-After', String(wait * 60));
        throw new ApiError(429, LOGIN_GUARD_TEXT(wait));
      }
      try {
        const auth = await store.users.login(username, b.password);
        guard.clear(username);
        res.json(auth);
      } catch (err) {
        // only a wrong username or password stays counted
        if (err instanceof ApiError && err.status === 401) res.once('finish', () => missed(username));
        else guard.undo(username);
        throw err;
      }
    }),
  );

  // forgot password: the admin's 6-digit code sets a new one and logs in; every failure reads the same
  r.post(
    '/reset',
    limited,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      if (typeof b.username !== 'string' || typeof b.code !== 'string') throw new ApiError(400, RESET_TEXT.wrong);
      const password = parsePassword(b.password);
      const code = b.code.trim();
      // wrong codes are counted per network, so a stranger's guesses can't end the owner's code
      const auth = await store.users.resetPassword(b.username.trim().toLowerCase(), code, password, new Date(), clientNetOf(req));
      // every app still logged in with the old password is cut off
      signOut(auth.user.id);
      res.json(auth);
    }),
  );

  // forgot password and can't log in: every admin gets a message from that account; the answer never says whether it exists
  r.post(
    '/password-request',
    limited,
    asks,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const username = typeof b.username === 'string' ? b.username.trim().toLowerCase() : '';
      if (!username || username.length > 64) throw new ApiError(400, 'Enter your username');
      const now = new Date();
      // the same database work whether or not the account exists
      // its own once-a-day mark: anyone can send this, so it never uses up the owner's own message to the admins
      const from = await store.messages.claimPasswordRequest({ username }, now, 'forgot');
      const body: PasswordRequestResponse = { ok: true };
      res.json(body);
      // the messages go out after the answer, so it takes as long either way
      if (from) {
        store.messages
          .sendPasswordRequest(from, PASSWORD_FORGOT_TEXT, now)
          .then((sent) => sent.live.forEach((l) => deliver(l.body, l.to)))
          .catch((err: unknown) => console.error('[password-request]', err));
      }
    }),
  );

  r.post(
    '/logout',
    requireUser(store),
    ah(async (_req, res) => {
      await store.users.logout(res.locals.token as string);
      // the game connection made with this login ends too
      signOut(currentUser(res)._id.toHexString(), res.locals.token as string);
      res.status(204).end();
    }),
  );

  return r;
}
