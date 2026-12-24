import { Router } from 'express';
import type { Store } from '../../services/store.js';
import { USAGE_BUILD, USAGE_LIMITS, type UsageApp, type UsageLimits } from '../../types.js';
import { asPayload } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser, rateLimit, requireAdmin } from '../middleware.js';

/** the biggest limit an admin can type */
const LIMIT_MAX = 1_000_000_000;

function parseLimits(body: unknown): Partial<UsageLimits> {
  const out: Partial<UsageLimits> = {};
  for (const [k, v] of Object.entries(asPayload(body))) {
    if (!Object.hasOwn(USAGE_LIMITS, k)) throw new ApiError(400, 'Unknown limit');
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > LIMIT_MAX) throw new ApiError(400, 'A limit must be a number above 0');
    out[k as keyof UsageLimits] = v;
  }
  if (Object.keys(out).length === 0) throw new ApiError(400, 'Nothing to change');
  return out;
}

/** admins: how close hosting is to its limits, and changing those limits */
export function adminUsageRoutes(store: Store): Router {
  const r = Router();
  const admin = requireAdmin(store);
  r.get(
    '/',
    ...admin,
    ah(async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await store.usage.report());
    }),
  );
  r.put(
    '/limits',
    ...admin,
    ah(async (req, res) => {
      const change = parseLimits(req.body);
      await store.usage.setLimits(change);
      await store.users.logSetting({ userId: currentUser(res)._id, via: 'admin' }, `Hosting limits changed: ${Object.entries(change).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      res.json(await store.usage.report());
    }),
  );
  return r;
}

/** a phone says once per version that it downloaded an app; only a count is kept */
export function newBuildRoutes(store: Store): Router {
  const r = Router();
  r.post('/build', rateLimit(20, 15 * 60_000), (req, res) => {
    const app = (req.body as { app?: unknown } | undefined)?.app;
    if (typeof app !== 'string' || !Object.hasOwn(USAGE_BUILD, app)) throw new ApiError(400, 'Unknown app');
    store.usage.meter.build(app as UsageApp);
    res.sendStatus(204);
  });
  return r;
}
