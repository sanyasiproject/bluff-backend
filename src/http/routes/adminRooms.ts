import { Router, type Response } from 'express';
import type { AdminRoomOps } from '../../adminRooms.js';
import type { Store } from '../../services/store.js';
import { gameInfo, type AdminRoomsResponse } from '../../types.js';
import { asPayload, parseCode, parseMemberId } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser, requireAdmin } from '../middleware.js';

/** admin Rooms (/api/admin/rooms): every room open now, close one, remove a player; close and remove are audited */
export function adminRoomRoutes(store: Store, ops: () => AdminRoomOps | null): Router {
  const r = Router();
  const admin = requireAdmin(store);
  const live = () => {
    const o = ops();
    if (!o) throw new ApiError(503, 'Rooms are not available on this server');
    return o;
  };
  const log = (res: Response, change: string) => {
    const u = currentUser(res);
    return store.settings.logRoom(u._id, u.displayName, change);
  };

  r.get(
    '/',
    ...admin,
    (_req, res) => {
      const body: AdminRoomsResponse = { at: new Date().toISOString(), rooms: live().list() };
      res.set('Cache-Control', 'no-store');
      res.json(body);
    },
  );

  r.post(
    '/:code/close',
    ...admin,
    ah(async (req, res) => {
      const done = live().close(parseCode(req.params.code));
      if (!done) throw new ApiError(404, 'That room is not open any more');
      const stake = done.stake > 0 ? `, stake ${done.stake.toLocaleString('en-IN')}` : '';
      await log(res, `Closed room ${done.code} (${gameInfo(done.game).name}, ${done.phase}${stake}, ${done.people} people)`);
      res.json({ ok: true });
    }),
  );

  r.post(
    '/:code/remove',
    ...admin,
    ah(async (req, res) => {
      const code = parseCode(req.params.code);
      const done = live().remove(code, parseMemberId(asPayload(req.body).playerId));
      if (!done) throw new ApiError(404, 'That player is not in the room any more');
      const who = done.bot ? `${done.name} (bot)` : done.accountId ? `${done.name} (account ${done.accountId})` : `${done.name} (guest)`;
      await log(res, `Removed ${done.watcher ? 'watcher ' : ''}${who} from room ${done.code}`);
      res.json({ ok: true });
    }),
  );

  return r;
}
