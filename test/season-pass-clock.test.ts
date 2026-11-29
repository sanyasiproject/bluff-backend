import { MongoClient, ObjectId, type Collection } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SettingsDoc, UserDoc } from '../src/db/documents.js';
import { createBluffServer } from '../src/server.js';
import { passCycleOf } from '../src/services/seasonPass.js';
import { createStore, type Store } from '../src/services/store.js';
import { PASS_CYCLE_DAYS, PASS_TIERS, SEASON_REMIND_DAY, SEASON_START_DELAY_DAYS, type PassResponse, type PublicUser } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_pass_clock_test_${Date.now()}`;
const DAY = 86_400_000;
const LEN = PASS_CYCLE_DAYS * DAY;

describe('season pass clock', () => {
  const start = new Date('2026-01-01T00:00:00Z');
  const at = (days: number) => new Date(start.getTime() + days * DAY);
  const none = { startedAt: start, nextAt: null, bookedAt: null };

  it('runs cycles as long as a usual season', () => {
    expect(PASS_CYCLE_DAYS).toBe(SEASON_REMIND_DAY + SEASON_START_DELAY_DAYS);
  });

  it('with no season booked: back-to-back cycles from the season start, each with an end', () => {
    expect(passCycleOf(4, none, at(0))).toEqual({ season: 4, cycle: 0, startedAt: start, endsAt: at(PASS_CYCLE_DAYS) });
    expect(passCycleOf(4, none, new Date(at(PASS_CYCLE_DAYS).getTime() - 1)).cycle).toBe(0);
    expect(passCycleOf(4, none, at(PASS_CYCLE_DAYS))).toEqual({ season: 4, cycle: 1, startedAt: at(PASS_CYCLE_DAYS), endsAt: at(2 * PASS_CYCLE_DAYS) });
    // a quiet spell skips the cycles nobody needed
    expect(passCycleOf(4, none, at(5 * PASS_CYCLE_DAYS + 3)).cycle).toBe(5);
  });

  it('a booked season ends the cycle it was booked in on its own start, with no reset at the cycle end', () => {
    // booked late in cycle 1: cycle 1 runs on until the new season
    const late = { startedAt: start, nextAt: at(2 * PASS_CYCLE_DAYS + 5), bookedAt: at(2 * PASS_CYCLE_DAYS - 2) };
    expect(passCycleOf(4, late, at(2 * PASS_CYCLE_DAYS + 1))).toEqual({ season: 4, cycle: 1, startedAt: at(PASS_CYCLE_DAYS), endsAt: late.nextAt });
    // booked early: the cycle ends sooner, on the season's start
    expect(passCycleOf(4, { startedAt: start, nextAt: at(10), bookedAt: at(3) }, at(4))).toMatchObject({ cycle: 0, endsAt: at(10) });
    // a booking saved before the pass had its own clock keeps the season's first cycle, as before
    expect(passCycleOf(4, { ...late, bookedAt: null }, at(2 * PASS_CYCLE_DAYS + 1))).toMatchObject({ cycle: 0, startedAt: start, endsAt: late.nextAt });
    // called off: back on the pass's own clock
    expect(passCycleOf(4, none, at(2 * PASS_CYCLE_DAYS + 1)).cycle).toBe(2);
  });
});

describe.skipIf(!MONGO)('season pass clock (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let raw: MongoClient;
  let users: Collection<UserDoc>;
  let settings: Collection<SettingsDoc>;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, authAttempts: 1000 });
    raw = new MongoClient(MONGO!);
    await raw.connect();
    users = raw.db(DB).collection<UserDoc>('users');
    settings = raw.db(DB).collection<SettingsDoc>('settings');
  });

  afterAll(async () => {
    server.close();
    // close first: the coin ledger's last write would make the dropped database again
    await store.close();
    await raw.db(DB).dropDatabase();
    await raw.close();
  });

  const api = () => request(server.app);
  let made = 0;
  async function account() {
    const res = await api().post('/api/auth/register').send({ username: `clock_${++made}`, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    const user = res.body.user as PublicUser;
    return { oid: new ObjectId(user.id), token: res.body.token as string };
  }
  const doc = async (oid: ObjectId) => (await users.findOne({ _id: oid }))!;
  const booking = async () => (await settings.findOne({ _id: 'app' }))!.nextSeasonBookedAt;
  const admin = { userId: null, via: 'api_key' } as const;

  it('has an end date with no season booked, over the API too', async () => {
    const a = await account();
    expect(store.settings.nextSeasonAt).toBe(null);
    const res = await api().get('/api/me/pass').set({ Authorization: `Bearer ${a.token}` });
    expect(res.status).toBe(200);
    const body = res.body as PassResponse;
    expect(body.cycle).toBe(0);
    expect(Date.parse(body.endsAt!) - Date.parse(body.startedAt!)).toBe(LEN);
    expect(Date.parse(body.endsAt!)).toBeGreaterThan(Date.now());
  });

  it('rolls over after its end like a season does, and claims work in the new cycle', async () => {
    const a = await account();
    const season = store.settings.rankedSeason;
    await users.updateOne({ _id: a.oid }, { $set: { pass: { season, xp: 640, claimed: [1, 2] } } });
    const first = await store.pass.get(a.oid);
    expect(first).toMatchObject({ cycle: 0, tier: 6, claimable: 4 });
    const later = new Date(Date.parse(first.endsAt!) + 1000);

    // after the end: a fresh pass with the next end; the old unclaimed tiers are gone
    const next = await store.pass.get(a.oid, later);
    expect(next).toMatchObject({ season, cycle: 1, xp: 0, tier: 0, claimable: 0, startedAt: first.endsAt });
    expect(Date.parse(next.endsAt!)).toBe(Date.parse(first.endsAt!) + LEN);
    await expect(store.pass.claim(a.oid, 3, later)).rejects.toMatchObject({ status: 400, message: 'Reach tier 3 first' });

    // the new cycle counts from its own XP and pays tier 1 again, once
    await store.pass.addXp(a.oid, 150, later);
    expect((await doc(a.oid)).pass).toEqual({ season, cycle: 1, xp: 150, claimed: [] });
    const before = await doc(a.oid);
    const taps = await Promise.allSettled([1, 2, 3].map(() => store.pass.claim(a.oid, 1, later)));
    expect(taps.filter((t) => t.status === 'fulfilled')).toHaveLength(1);
    const after = await doc(a.oid);
    expect(after.coins - before.coins).toBe(PASS_TIERS[0].amount);
    expect(after.pass!.claimed).toEqual([1]);
    await expect(store.pass.claim(a.oid, 1, later)).rejects.toMatchObject({ status: 409 });
  });

  it('a booking called off puts the pass back on its own clock', async () => {
    const a = await account();
    const season = store.settings.rankedSeason;
    const start = Date.parse((await store.pass.get(a.oid)).startedAt!);
    // booked a day before cycle 0 ends: past that end it is still cycle 0, ending on the booked start
    const booked = await store.ranked.newSeason(admin, season, new Date(start + LEN - DAY));
    const past = new Date(start + LEN + DAY);
    expect(await store.pass.get(a.oid, past)).toMatchObject({ season, cycle: 0, endsAt: booked.nextSeasonAt });

    await store.ranked.cancelNewSeason(admin);
    expect(await booking()).toBe(null);
    expect(await store.pass.get(a.oid, past)).toMatchObject({
      season,
      cycle: 1,
      startedAt: new Date(start + LEN).toISOString(),
      endsAt: new Date(start + 2 * LEN).toISOString(),
    });
  });

  // last: it starts a season that begins in the future
  it('a booked season takes over the cycle it was booked in: no reset at the cycle end, one at the season start', async () => {
    const a = await account();
    const season = store.settings.rankedSeason;
    const start = Date.parse((await store.pass.get(a.oid)).startedAt!);
    // booked the admin way two days before cycle 1 ends; the season starts 5 days after that end
    const bookedAt = new Date(start + 2 * LEN - 2 * DAY);
    const booked = await store.ranked.newSeason(admin, season, bookedAt);
    const startsAt = new Date(booked.nextSeasonAt);
    expect(startsAt.getTime()).toBe(start + 2 * LEN + 5 * DAY);
    expect(await booking()).toEqual(bookedAt);
    await store.pass.addXp(a.oid, 250, bookedAt);

    // past cycle 1's own end: still cycle 1, ending when the season starts, and it still pays
    const past = new Date(start + 2 * LEN + DAY);
    expect(await store.pass.get(a.oid, past)).toMatchObject({ season, cycle: 1, xp: 250, tier: 2, claimable: 2, endsAt: startsAt.toISOString() });
    expect((await store.pass.claim(a.oid, 1, past)).pass).toMatchObject({ cycle: 1, claimable: 1 });
    // a restart keeps the booking's cycle
    await store.settings.load();
    expect(await store.pass.get(a.oid, past)).toMatchObject({ cycle: 1, xp: 250 });

    // the season starts: one fresh pass on the new season's own clock; the old unclaimed tier is gone
    expect(await store.ranked.startDueSeason(startsAt)).toBe(season + 1);
    expect(await booking()).toBe(null);
    const soon = new Date(startsAt.getTime() + 1000);
    const fresh = await store.pass.get(a.oid, soon);
    expect(fresh).toMatchObject({ season: season + 1, cycle: 0, xp: 0, claimable: 0, startedAt: startsAt.toISOString() });
    expect(Date.parse(fresh.endsAt!)).toBe(startsAt.getTime() + LEN);
    await expect(store.pass.claim(a.oid, 2, soon)).rejects.toMatchObject({ status: 400, message: 'Reach tier 2 first' });
    await store.pass.addXp(a.oid, 100, soon);
    expect((await doc(a.oid)).pass).toEqual({ season: season + 1, xp: 100, claimed: [] });
    expect((await store.pass.claim(a.oid, 1, soon)).got).toEqual(PASS_TIERS[0]);
  });
});
