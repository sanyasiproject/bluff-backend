import { Router } from 'express';
import type { CupRunner } from '../../cups/runner.js';
import { CUP_TEXT } from '../../cups/text.js';
import type { Store } from '../../services/store.js';
import { CUPS, type AdminCupsResponse, type CupCard, type MyCupsResponse } from '../../types.js';
import { ApiError } from '../errors.js';
import { ah, bearerToken, currentUser, rateLimit, requireAdmin, requireUser, userRateLimit } from '../middleware.js';

/** cups over HTTP (mounted on /api): my cups, and a cup's card by its code */
export function cupRoutes(store: Store, cups: () => CupRunner | null): Router {
  const r = Router();
  const runner = () => {
    const c = cups();
    if (!c) throw new ApiError(503, CUP_TEXT.noAccounts);
    return c;
  };
  const mine = userRateLimit(60, 60_000);
  const cards = rateLimit(60, 60_000);

  // admin 🏆 Cups: every cup in the lobby or running, to open and watch (each cup's page then works like any player's, no host needed)
  r.get('/admin/cups', ...requireAdmin(store), (_req, res) => {
    const body: AdminCupsResponse = { at: new Date().toISOString(), cups: runner().adminList() };
    res.set('Cache-Control', 'no-store');
    res.json(body);
  });

  // my unfinished cups and those that ended in the last 30 days (newest first), with my trophies
  r.get(
    '/me/cups',
    requireUser(store),
    mine,
    ah(async (_req, res) => {
      const body: MyCupsResponse = await runner().myCups(currentUser(res)._id.toHexString());
      res.json(body);
    }),
  );

  // logged out too (a WhatsApp link): the cup's card; logged in, it also says where I stand in it
  r.get(
    '/cups/:code',
    cards,
    ah(async (req, res) => {
      const code = String(req.params.code).trim().toUpperCase();
      if (!new RegExp(`^[A-Z]{${CUPS.codeLength}}$`).test(code)) throw new ApiError(404, CUP_TEXT.notFound);
      const token = bearerToken(req);
      const user = token ? await store.users.userForToken(token) : null;
      const card: CupCard | null = await runner().card(code, user ? user._id.toHexString() : null);
      if (!card) throw new ApiError(404, CUP_TEXT.notFound);
      res.json(card);
    }),
  );
  return r;
}
