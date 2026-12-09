// Named cups a player pins to their profile: shelf keys kept on the account, each shown at its best tier won.
import { ApiError } from '../http/errors.js';
import { CUP_TIERS, CUPS, cupShelfKey, type CupTrophy, type FeaturedCup } from '../types.js';
import { trophyKind, trophyTier } from './engine/trophy.js';

/** every named cup won, by shelf key, at its best tier */
export function bestTiers(trophies: CupTrophy[] | undefined): Map<string, FeaturedCup> {
  const best = new Map<string, FeaturedCup>();
  for (const t of trophies ?? []) {
    const kind = trophyKind(t);
    const tier = trophyTier(t);
    const key = cupShelfKey(kind, t.teams);
    const got = best.get(key);
    if (!got || CUP_TIERS.indexOf(tier) > CUP_TIERS.indexOf(got.tier)) best.set(key, { kind, teams: t.teams, tier });
  }
  return best;
}

/** the pinned cups still won, in the order picked, at their best tier; keys no longer won drop out */
export function featuredCupsOf(keys: string[] | undefined, trophies: CupTrophy[] | undefined): FeaturedCup[] {
  if (!keys?.length) return [];
  const best = bestTiers(trophies);
  return keys.flatMap((k) => best.get(k) ?? []).slice(0, CUPS.featuredMax);
}

/** a new pick from the app: at most CUPS.featuredMax keys, each a named cup this player won (repeats kept once) */
export function parseFeaturedKeys(raw: unknown, trophies: CupTrophy[] | undefined): string[] {
  if (!Array.isArray(raw) || raw.some((k) => typeof k !== 'string' || k.length > 20)) throw new ApiError(400, 'Pick cups from your shelf');
  const keys = [...new Set(raw as string[])];
  if (keys.length > CUPS.featuredMax) throw new ApiError(400, `Up to ${CUPS.featuredMax}: unpin one first`);
  const best = bestTiers(trophies);
  if (keys.some((k) => !best.has(k))) throw new ApiError(400, 'Pin a cup you have won');
  return keys;
}
