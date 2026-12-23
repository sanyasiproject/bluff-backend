import { Router } from 'express';
import { ObjectId } from 'mongodb';
import type { Store } from '../../services/store.js';
import { BLOCKED_NAME_TEXT, PASSWORD_FORGOT_TEXT, RESET_TEXT, type PasswordRequestResponse } from '../../types.js';
import { asPayload, parseName, parsePassword, parseUsername } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser, requireUser, type rateLimit } from '../middleware.js';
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
): Router {
  const r = Router();

  r.post(
    '/register',
    limited,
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
      res.json(await store.users.login(b.username.trim().toLowerCase(), b.password));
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
      const auth = await store.users.resetPassword(b.username.trim().toLowerCase(), code, password);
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
      const from = await store.messages.claimPasswordRequest({ username }, now);
      const body: PasswordRequestResponse = { ok: true };
      res.json(body);
      // the messages go out after the answer, so it takes as long either way
      if (from) {
        store.messages
          .sendPasswordRequest(from, PASSWORD_FORGOT_TEXT, now)
          .then((sent) => sent.forEach(deliver))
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
