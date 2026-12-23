import { MongoClient, ObjectId, type Collection } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDoc } from '../src/db/documents.js';
import type { GameRecord } from '../src/models.js';
import { createBluffServer } from '../src/server.js';
import { coinLedger } from '../src/services/coinLedger.js';
import { STAKED_GAME_TEXT } from '../src/services/escrow.js';
import { HARD_RUNNING_TEXT, hardOffer } from '../src/services/missions.js';
import { createStore, type Store } from '../src/services/store.js';
import { COIN_RULES, COIN_TEXT, HARD_MISSION_DAYS, HARD_MISSIONS, missionOf, PASS_XP, type HardMissionResponse, type MissionCounter, type PublicUser } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_hard_mission_test_${Date.now()}`;

const DAY = 86_400_000;
const PRICE = COIN_RULES.hardMission;
// Thursday 19 Nov 2026, 09:30 IST
const THU = new Date('2026-11-19T04:00:00Z');
const later = (ms: number) => new Date(THU.getTime() + ms);

describe('the hard mission on offer', () => {
  it('is the same all IST week, changes on Monday 00:00 IST and goes round the list', () => {
    const sunday = new Date('2026-11-22T18:29:59Z');
    const monday = new Date('2026-11-22T18:30:00Z');
    expect(hardOffer(new Date('2026-11-15T18:30:00Z'))).toBe(hardOffer(THU));
    expect(hardOffer(sunday)).toBe(hardOffer(THU));
    expect(hardOffer(monday)).not.toBe(hardOffer(THU));
    // one after the other, over a new year too
    const start = HARD_MISSIONS.indexOf(hardOffer(THU));
    for (let w = 0; w < 12; w++) expect(hardOffer(later(w * 7 * DAY))).toBe(HARD_MISSIONS[(start + w) % HARD_MISSIONS.length]);
  });
});

describe.skipIf(!MONGO)('the hard mission (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let raw: MongoClient;
  let users: Collection<UserDoc>;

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
  });

  afterAll(async () => {
    server.close();
    // first the store: its last flush of the coin ledger would bring the database back
    await store.close();
    await raw.db(DB).dropDatabase();
    await raw.close();
  });

  const setPrice = (hardMission: number) => store.settings.saveSwitches({ coins: { hardMission } }, null);
  beforeEach(() => setPrice(PRICE));

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  let made = 0;
  /** a new account with this many coins */
  async function account(coins = 25_000) {
    const username = `hard_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    const user = res.body.user as PublicUser;
    const oid = new ObjectId(user.id);
    await users.updateOne({ _id: oid }, { $set: { coins } });
    return { id: user.id, oid, token: res.body.token as string };
  }
  const doc = async (oid: ObjectId) => (await users.findOne({ _id: oid }))!;
  /** coins the ledger holds as spent on extras, not written yet */
  const spent = () => [...coinLedger.unflushed().values()].reduce((sum, d) => sum + (d.out.extras ?? 0), 0);
  const refused = (message: string) => ({ status: 400, message });

  it('is on offer to everyone at the price now, and writes nothing for it', async () => {
    const [a, b] = [await account(), await account()];
    const offer = { id: hardOffer(THU).id, price: PRICE, endsAt: null, progress: 0, done: false };
    expect((await store.missions.get(a.oid, THU)).hard).toEqual(offer);
    expect((await store.missions.get(b.oid, THU)).hard).toEqual(offer);
    expect((await doc(a.oid)).missions!.hard).toBeUndefined();
    // switched off: no field at all
    await setPrice(0);
    expect(await store.missions.get(a.oid, THU)).not.toHaveProperty('hard');
  });

  it('takes the coins and starts it, for 7 days from that moment', async () => {
    const a = await account();
    const before = spent();
    const res = await store.missions.buyHard(a.oid, PRICE, THU);
    const running = { id: hardOffer(THU).id, price: PRICE, endsAt: later(HARD_MISSION_DAYS * DAY).toISOString(), progress: 0, done: false };
    expect(res.coins).toBe(25_000 - PRICE);
    expect(res.hard).toEqual(running);
    expect(res.daily).toHaveLength(4);
    expect(res.weekly).toHaveLength(4);
    const u = await doc(a.oid);
    expect(u.coins).toBe(25_000 - PRICE);
    expect(u.stats.hardMissions).toBeUndefined();
    expect(spent() - before).toBe(PRICE);
    expect((await store.missions.get(a.oid, THU)).hard).toEqual(running);
  });

  it('says why it is refused and takes nothing', async () => {
    const a = await account(PRICE - 1);
    const before = spent();
    await expect(store.missions.buyHard(a.oid, PRICE, THU)).rejects.toMatchObject(refused(COIN_TEXT.extraShort(PRICE)));
    await users.updateOne({ _id: a.oid }, { $set: { coins: 50_000 } });
    // their app showed less, or nothing sensible
    for (const shown of [PRICE - 1, 0, undefined, null, 'free', String(PRICE), Number.NaN]) {
      await expect(store.missions.buyHard(a.oid, shown, THU)).rejects.toMatchObject(refused(COIN_TEXT.extraUp(PRICE)));
    }
    await setPrice(0);
    await expect(store.missions.buyHard(a.oid, PRICE, THU)).rejects.toMatchObject(refused(COIN_TEXT.extraOff));
    expect((await doc(a.oid)).coins).toBe(50_000);
    expect((await doc(a.oid)).missions?.hard).toBeUndefined();
    expect(spent()).toBe(before);
    // a price that went down since their app showed it: they pay the lower one
    await setPrice(4_000);
    expect((await store.missions.buyHard(a.oid, PRICE, THU)).coins).toBe(46_000);
    await expect(store.missions.buyHard(a.oid, PRICE, later(DAY))).rejects.toMatchObject(refused(HARD_RUNNING_TEXT));
    expect((await doc(a.oid)).coins).toBe(46_000);
    await expect(store.missions.buyHard(new ObjectId(), PRICE, THU)).rejects.toMatchObject({ status: 404 });
  });

  it('is paid and started once when bought many times at the same instant', async () => {
    for (let i = 0; i < 5; i++) {
      const a = await account(100_000);
      // with and without missions saved before
      if (i % 2 === 0) await store.missions.get(a.oid, THU);
      const before = spent();
      const tries = await Promise.allSettled([1, 2, 3].map(() => store.missions.buyHard(a.oid, PRICE, THU)));
      expect(tries.filter((t) => t.status === 'fulfilled')).toHaveLength(1);
      for (const t of tries) if (t.status === 'rejected') expect(t.reason).toMatchObject(refused(HARD_RUNNING_TEXT));
      expect((await doc(a.oid)).coins).toBe(100_000 - PRICE);
      expect(spent() - before).toBe(PRICE);
    }
  });

  it('never goes below zero when the coins are spent elsewhere at the same instant', async () => {
    for (let i = 0; i < 5; i++) {
      const a = await account(PRICE);
      const [hard, talk] = await Promise.allSettled([store.missions.buyHard(a.oid, PRICE, THU), store.users.payTalk(a.id, 50)]);
      const coins = (await doc(a.oid)).coins;
      if (hard.status === 'fulfilled') expect([coins, talk]).toEqual([0, { status: 'fulfilled', value: null }]);
      else {
        expect(hard.reason).toMatchObject(refused(COIN_TEXT.extraShort(PRICE)));
        expect(coins).toBe(PRICE - 50);
      }
    }
  });

  it('waits for a staked game to end, also one that starts at the same instant or that they left: coins lost in its bets stay for the winner', async () => {
    const a = await account(50_000);
    const stake = { room: 'HARD', gameId: 'hard-staked', userIds: [a.id], amount: 1_000 };
    const before = spent();
    expect(await store.escrow.hold(stake)).toEqual([]);
    await expect(store.missions.buyHard(a.oid, PRICE, THU)).rejects.toMatchObject(refused(STAKED_GAME_TEXT));
    expect((await doc(a.oid)).coins).toBe(49_000);
    expect((await doc(a.oid)).missions?.hard).toBeUndefined();
    expect(spent()).toBe(before);
    // the game is over
    await store.escrow.release(stake);
    expect((await store.missions.buyHard(a.oid, PRICE, THU)).coins).toBe(50_000 - PRICE);

    // the stake is held just after the coins were read
    const b = await account(50_000);
    const col = (store.missions as unknown as { cols: { users: Collection<UserDoc> } }).cols.users;
    const read = col.findOne.bind(col) as (...args: unknown[]) => Promise<UserDoc | null>;
    const spy = vi.spyOn(col, 'findOne').mockImplementationOnce((async (...args: unknown[]) => {
      const user = await read(...args);
      await store.escrow.hold({ ...stake, userIds: [b.id] });
      return user;
    }) as never);
    await expect(store.missions.buyHard(b.oid, PRICE, THU)).rejects.toMatchObject(refused(STAKED_GAME_TEXT));
    spy.mockRestore();
    expect((await doc(b.oid)).coins).toBe(49_000);
  });

  it('counts only while it runs, and pays its XP and mark once, with no coins', async () => {
    const a = await account();
    const def = hardOffer(THU);
    const only = (n: number) => ({ [def.counter]: n }) as Partial<Record<MissionCounter, number>>;
    const hardOf = (list: { id: string }[]) => list.filter((d) => d.id === def.id);
    // before it's bought nothing is kept for it
    await store.missions.count(a.oid, only(2), THU);
    await store.missions.buyHard(a.oid, PRICE, THU);
    // the same count moves the others and this one, in one write
    const rev = (await doc(a.oid)).missions!.rev;
    expect(hardOf(await store.missions.count(a.oid, only(1), later(1000)))).toEqual([]);
    expect((await doc(a.oid)).missions).toMatchObject({ rev: rev + 1, hard: { progress: 1, done: false } });
    await store.missions.count(a.oid, { [def.counter === 'games' ? 'wins' : 'games']: 3 }, later(1000));
    expect((await store.missions.get(a.oid, later(1000))).hard!.progress).toBe(1);

    // only the hard one left to pay, then many games ending at once: one of them finishes it
    await users.updateOne({ _id: a.oid }, { $set: { 'missions.daily': [], 'missions.weekly': [], 'missions.hard.progress': def.goal - 2 } });
    const before = await doc(a.oid);
    const raced = await Promise.all([1, 2, 3, 4].map(() => store.missions.count(a.oid, only(1), later(2000))));
    expect(raced.flat()).toEqual([{ id: def.id, coins: 0, xp: def.xp }]);
    // the results screen finds it like any other mission
    expect(missionOf(def.id)).toBe(def);
    const after = await doc(a.oid);
    expect(after.stats.bonusXp - before.stats.bonusXp).toBe(def.xp);
    expect(after.stats.hardMissions).toBe(1);
    expect(after.coins).toBe(before.coins);
    expect(after.pass).toEqual(before.pass);

    // done stays done, and the next one waits for the 7 days
    expect(await store.missions.count(a.oid, only(50), later(3000))).toEqual([]);
    expect((await store.missions.get(a.oid, later(3000))).hard).toMatchObject({ progress: def.goal, done: true, endsAt: later(7 * DAY).toISOString() });
    await expect(store.missions.buyHard(a.oid, PRICE, later(3 * DAY))).rejects.toMatchObject(refused(HARD_RUNNING_TEXT));
    expect((await doc(a.oid)).stats).toMatchObject({ hardMissions: 1, bonusXp: after.stats.bonusXp });

    // a second one finished later: the mark goes up
    await store.missions.buyHard(a.oid, PRICE, later(7 * DAY));
    const next = hardOffer(later(7 * DAY));
    expect(next).not.toBe(def);
    await store.missions.count(a.oid, { [next.counter]: next.goal }, later(8 * DAY));
    expect((await doc(a.oid)).stats.hardMissions).toBe(2);
  });

  it('runs on over the new day, the new week and a swap, and ends after exactly 7 days', async () => {
    const a = await account();
    const def = hardOffer(THU);
    await store.missions.buyHard(a.oid, PRICE, THU);
    await store.missions.count(a.oid, { [def.counter]: 1 }, THU);
    const swapped = await store.missions.swap(a.oid, (await store.missions.get(a.oid, later(DAY))).daily[0].id, later(DAY));
    expect(swapped.hard).toMatchObject({ id: def.id, progress: 1 });
    await expect(store.missions.swap(a.oid, def.id, later(2 * DAY))).rejects.toMatchObject(refused("That isn't one of your missions"));

    // the week after: new weekly missions, another one on offer to others, mine still running
    const tue = later(5 * DAY);
    const nextWeek = await store.missions.get(a.oid, tue);
    expect(nextWeek.weekly.every((m) => m.progress === 0)).toBe(true);
    expect(nextWeek.hard).toMatchObject({ id: def.id, progress: 1, endsAt: later(7 * DAY).toISOString() });
    expect(hardOffer(tue)).not.toBe(def);
    await store.missions.count(a.oid, { [def.counter]: 1 }, later(7 * DAY - 1));
    expect((await store.missions.get(a.oid, later(7 * DAY - 1))).hard).toMatchObject({ id: def.id, progress: 2 });

    // over: it stops counting, and this week's is on offer
    const end = later(7 * DAY);
    const offer = { id: hardOffer(end).id, price: PRICE, endsAt: null, progress: 0, done: false };
    expect((await store.missions.get(a.oid, end)).hard).toEqual(offer);
    await store.missions.count(a.oid, { [def.counter]: 100 }, end);
    expect((await doc(a.oid)).missions!.hard).toMatchObject({ id: def.id, progress: 2, done: false });
    expect((await doc(a.oid)).stats.hardMissions).toBeUndefined();
    // the other missions may have paid coins by now
    const { coins } = await doc(a.oid);
    const again = await store.missions.buyHard(a.oid, PRICE, end);
    expect(again.coins).toBe(coins - PRICE);
    expect(again.hard).toEqual({ ...offer, endsAt: later(14 * DAY).toISOString() });
  });

  it('keeps a running one going when it is switched off, then shows nothing', async () => {
    const a = await account();
    const def = hardOffer(THU);
    await store.missions.buyHard(a.oid, PRICE, THU);
    await setPrice(0);
    await store.missions.count(a.oid, { [def.counter]: def.goal }, later(DAY));
    expect((await store.missions.get(a.oid, later(DAY))).hard).toEqual({ id: def.id, price: 0, endsAt: later(7 * DAY).toISOString(), progress: def.goal, done: true });
    expect((await doc(a.oid)).stats.hardMissions).toBe(1);
    expect(await store.missions.get(a.oid, later(7 * DAY))).not.toHaveProperty('hard');
  });

  it('is bought over HTTP, and a saved game finishes it: in the results and on the profile', async () => {
    const a = await account();
    expect((await api().post('/api/me/missions/hard').send({ price: PRICE })).status).toBe(401);
    const none = await api().post('/api/me/missions/hard').set(bearer(a.token)).send({});
    expect([none.status, none.body.error]).toEqual([400, COIN_TEXT.extraUp(PRICE)]);
    const res = await api().post('/api/me/missions/hard').set(bearer(a.token)).send({ price: PRICE });
    expect(res.status).toBe(200);
    const body = res.body as HardMissionResponse;
    expect(body.coins).toBe(25_000 - PRICE);
    const { coins, ...missions } = body;
    expect((await api().get('/api/me/missions').set(bearer(a.token))).body).toEqual(missions);
    const twice = await api().post('/api/me/missions/hard').set(bearer(a.token)).send({ price: PRICE });
    expect([twice.status, twice.body.error]).toEqual([400, HARD_RUNNING_TEXT]);

    // 'Win 30 games' with one to go, whatever this week offers
    await users.updateOne({ _id: a.oid }, { $set: { 'missions.daily': [], 'missions.weekly': [], 'missions.hard.id': 'h-wins30', 'missions.hard.progress': 29 } });
    const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
    const seat = { userId: null, place: null, loser: false, kicked: false, won: false, bot: false, secret: null, stats: zero };
    const record: GameRecord = {
      roomCode: 'HARD',
      config: parseConfig({
        game: 'bluff', decks: 1, bluffRule: 'one', stake: 0, peeks: 0, bets: false, teams: false,
        handSize: 7, maxPicks: 1, stack7: true, botLevel: 'expert', saza: false, secretLies: false,
      }),
      status: 'finished',
      startedAt: new Date(Date.now() - 90_000),
      endedAt: new Date(),
      players: [
        { ...seat, memberId: 'a', name: 'a', userId: a.id, won: true, place: 1 },
        { ...seat, memberId: 'bot', name: 'bot', bot: true, loser: true },
      ],
      awards: [],
      bets: [],
      catches: [],
    };
    const mine = (await store.games.save(record)).find((r) => r.playerId === 'a')!;
    expect(mine.missionsDone).toEqual([{ id: 'h-wins30', coins: 0, xp: 3_000 }]);
    expect(mine.coins).toBe(coins + mine.bonus);
    // the season pass moves for the game and the win only: coins can't buy its rewards
    expect(mine.passXp).toBe(PASS_XP.game + PASS_XP.win);
    const me = (await api().get('/api/me').set(bearer(a.token))).body.user as PublicUser;
    expect(me.stats).toMatchObject({ hardMissions: 1, bonusXp: 3_000 });
  });
});
