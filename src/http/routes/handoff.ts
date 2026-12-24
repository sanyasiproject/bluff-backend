import { Router } from 'express';
import { Handoffs } from '../../handoffs.js';
import type { Store } from '../../services/store.js';
import { HANDOFF_GONE, HANDOFF_KEY, type HandoffResponse, type HandoffSeat } from '../../types.js';
import { asPayload, parseCode, parseToken } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, bearerToken, rateLimit } from '../middleware.js';
import type { RoomOfUser } from './friends.js';

function parseKey(value: unknown): string {
  if (typeof value !== 'string' || !HANDOFF_KEY.test(value)) throw new ApiError(400, HANDOFF_GONE);
  return value;
}

function parseSeat(value: unknown): HandoffSeat | null {
  if (value === undefined || value === null) return null;
  const s = asPayload(value);
  return { code: parseCode(s.code), token: parseToken(s.token), name: typeof s.name === 'string' ? s.name.slice(0, 16) : '' };
}

/** the other app (Wide ↔ Upright) opens with the same login and seat (src/handoffs.ts) */
export function handoffRoutes(store: Store, roomOfUser: RoomOfUser): Router {
  const r = Router();
  const handoffs = new Handoffs();

  // the app being left: what the key in its link stands for
  r.post(
    '/',
    rateLimit(120, 15 * 60_000),
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const key = parseKey(b.key);
      const seat = parseSeat(b.seat);
      const login = bearerToken(req);
      if (login ? !(await store.users.userForToken(login)) : !seat) throw new ApiError(401, 'Log in first');
      if (!handoffs.put(key, { login, seat })) throw new ApiError(409, HANDOFF_GONE);
      res.status(204).end();
    }),
  );

  // the app that opens: a login of its own for that account (none when it has one already) and the seat
  r.post(
    '/use',
    // the first tries can come before the other app's call, so a few are normal
    rateLimit(600, 15 * 60_000),
    ah(async (req, res) => {
      const from = handoffs.take(parseKey(asPayload(req.body).key));
      // that login may have ended meanwhile: logged out, blocked or a new password
      const user = from?.login ? await store.users.userForToken(from.login) : null;
      if (!from || (from.login && !user)) throw new ApiError(404, HANDOFF_GONE);
      const mine = bearerToken(req);
      const here = mine ? await store.users.userForToken(mine) : null;
      const same = !!user && !!here && here._id.equals(user._id);
      const login = user && !same ? await store.users.loginElsewhere(user) : null;
      const room = here ? (roomOfUser(here._id.toHexString())?.code ?? null) : null;
      const body: HandoffResponse = {
        login,
        same,
        here: here && { name: here.displayName, username: here.username, room },
        // a guest's seat, maybe from a stranger's link, never takes an account away from the room it sits in
        seat: !user && room ? null : from.seat,
      };
      res.json(body);
    }),
  );

  return r;
}
