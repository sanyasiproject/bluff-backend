import { Router } from 'express';
import type { Store } from '../../services/store.js';
import { BLOCKED_NAME_TEXT, RESET_TEXT } from '../../types.js';
import { asPayload, parseName, parsePassword, parseUsername } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser, requireUser, type rateLimit } from '../middleware.js';

export function authRoutes(store: Store, limited: ReturnType<typeof rateLimit>, signOut: (userId: string, token?: string) => void = () => {}): Router {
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
      res.status(201).json(await store.users.register(username, password, displayName));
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
