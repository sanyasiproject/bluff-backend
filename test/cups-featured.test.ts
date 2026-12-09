// Trophies pinned to the profile: best-tier resolution, stale keys dropping out, and POST /api/me/featured-cups (needs MongoDB for the route).
import type { AddressInfo } from 'node:net';
import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bestTiers, featuredCupsOf, parseFeaturedKeys } from '../src/cups/featured.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { CupKind, CupTier, CupTrophy, PublicProfile, PublicUser } from '../src/types.js';

const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_featured_${Date.now()}`;

const won = (kind: CupKind | undefined, tier: CupTier | undefined, teams = false, at = 1): CupTrophy => ({
  cupId: `c${at}`,
  name: 'Diwali Cup',
  trophy: 'gold',
  format: kind === 'league' ? 'league' : kind === 'groups' ? 'groups' : 'knockout',
  sides: 4,
  teams,
  partner: teams ? 'Asha' : null,
  at,
  ...(kind ? { kind } : {}),
  ...(tier ? { tier } : {}),
});

describe('featured cups (pure)', () => {
  const shelf = [won('knockout', 'silver', false, 1), won('knockout', 'legend', false, 2), won('league', 'bronze', true, 3), won(undefined, undefined, false, 4)];

  it('each named cup at its best tier; older trophies by their format', () => {
    const best = bestTiers(shelf);
    expect(best.get('knockout:solo')).toEqual({ kind: 'knockout', teams: false, tier: 'legend' });
    expect(best.get('league:team')).toEqual({ kind: 'league', teams: true, tier: 'bronze' });
    expect(best.has('knockout:team')).toBe(false);
  });

  it('keeps the picked order and drops keys no longer won', () => {
    expect(featuredCupsOf(['league:team', 'groups:solo', 'knockout:solo'], shelf)).toEqual([
      { kind: 'league', teams: true, tier: 'bronze' },
      { kind: 'knockout', teams: false, tier: 'legend' },
    ]);
    expect(featuredCupsOf(undefined, shelf)).toEqual([]);
    expect(featuredCupsOf(['knockout:solo'], [])).toEqual([]);
  });

  it('a pick: at most 3, each a cup won, repeats kept once', () => {
    expect(parseFeaturedKeys(['knockout:solo', 'knockout:solo'], shelf)).toEqual(['knockout:solo']);
    expect(parseFeaturedKeys([], shelf)).toEqual([]);
    expect(() => parseFeaturedKeys('knockout:solo', shelf)).toThrow('Pick cups from your shelf');
    expect(() => parseFeaturedKeys([7], shelf)).toThrow('Pick cups from your shelf');
    expect(() => parseFeaturedKeys(['groups:solo'], shelf)).toThrow('Pin a cup you have won');
    const four = [won('knockout', 'gold'), won('tables', 'gold'), won('league', 'gold'), won('groups', 'gold')];
    expect(() => parseFeaturedKeys(['knockout:solo', 'tables:solo', 'league:solo', 'groups:solo'], four)).toThrow('Up to 3: unpin one first');
  });
});

describe.skipIf(!MONGO)('POST /api/me/featured-cups (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let mongo: MongoClient;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: 'test-admin-key-featured', authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    expect((server.httpServer.address() as AddressInfo).port).toBeGreaterThan(0);
    mongo = new MongoClient(MONGO!);
    await mongo.connect();
  }, 60_000);

  afterAll(async () => {
    server.close();
    await mongo.db(DB).dropDatabase();
    await mongo.close();
    await store.close();
  }, 60_000);

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const register = async (username: string) => (await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' })).body as { token: string; user: PublicUser };
  const setTrophies = (id: string, trophies: CupTrophy[]) => mongo.db(DB).collection('users').updateOne({ _id: new ObjectId(id) }, { $set: { trophies } });
  const pin = (token: string, keys: unknown) => api().post('/api/me/featured-cups').set(bearer(token)).send({ keys });

  it('saves the pick in order at each best tier; others see it on the profile', async () => {
    const a = await register('pinner');
    const b = await register('viewer');
    expect(a.user.featuredCups).toEqual([]);
    await setTrophies(a.user.id, [won('knockout', 'silver', false, 1), won('knockout', 'legend', false, 2), won('league', 'gold', true, 3)]);
    const res = await pin(a.token, ['league:team', 'knockout:solo']);
    expect(res.status).toBe(200);
    expect((res.body.user as PublicUser).featuredCups).toEqual([
      { kind: 'league', teams: true, tier: 'gold' },
      { kind: 'knockout', teams: false, tier: 'legend' },
    ]);
    const seen = (await api().get('/api/players/pinner').set(bearer(b.token))).body.profile as PublicProfile;
    expect(seen.featuredCups?.map((c) => c.kind)).toEqual(['league', 'knockout']);
    // an empty pick clears it
    expect((await pin(a.token, [])).body.user.featuredCups).toEqual([]);
  }, 30_000);

  it('refuses more than 3, cups not won and bad input', async () => {
    const a = await register('picky');
    await setTrophies(a.user.id, [won('knockout', 'gold'), won('tables', 'gold'), won('league', 'gold'), won('groups', 'gold')]);
    expect((await pin(a.token, ['knockout:solo', 'tables:solo', 'league:solo', 'groups:solo'])).body.error).toBe('Up to 3: unpin one first');
    expect((await pin(a.token, ['knockout:team'])).body.error).toBe('Pin a cup you have won');
    expect((await pin(a.token, 'knockout:solo')).status).toBe(400);
    expect((await api().post('/api/me/featured-cups').send({ keys: [] })).status).toBe(401);
  }, 30_000);

  it('a pinned cup no longer on the account drops out of what is shown', async () => {
    const a = await register('fading');
    await setTrophies(a.user.id, [won('knockout', 'gold'), won('groups', 'bronze')]);
    await pin(a.token, ['groups:solo', 'knockout:solo']);
    await setTrophies(a.user.id, [won('knockout', 'gold')]);
    const me = (await api().get('/api/me').set(bearer(a.token))).body.user as PublicUser;
    expect(me.featuredCups).toEqual([{ kind: 'knockout', teams: false, tier: 'gold' }]);
  }, 30_000);

  it('limits pin changes to 20 a minute per user', async () => {
    const a = await register('spammy');
    for (let i = 0; i < 20; i++) expect((await pin(a.token, [])).status).toBe(200);
    expect((await pin(a.token, [])).status).toBe(429);
  }, 30_000);
});
