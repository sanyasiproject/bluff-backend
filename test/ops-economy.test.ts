import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import type { GameRecord } from '../src/models.js';
import { coinLedger } from '../src/services/coinLedger.js';
import { ECONOMY_LIMITS, warningsOf } from '../src/services/economy.js';
import { createStore, type Store } from '../src/services/store.js';
import { LOGIN_BONUS, MISSIONS, PASS_TIER_XP, PASS_TIERS, SHOP_ITEMS, SPIN_PRIZES, type CoinReason, type EconomyReport } from '../src/types.js';
import { SPIN_WEIGHTS } from '../src/services/spin.js';
import { parseConfig } from '../src/validate.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_economy_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };

/** today's unflushed ledger, in and out by reason */
const today = () => coinLedger.unflushed().get(istDay()) ?? { in: {}, out: {} };
const inOf = (r: CoinReason) => today().in[r] ?? 0;
const outOf = (r: CoinReason) => today().out[r] ?? 0;

describe.skipIf(!MONGO)('coin ledger: every source and sink', () => {
  let store: Store;
  let n = 0;
  const register = async () => {
    const res = await store.users.register(`eco_${++n}_${Date.now() % 100000}`, 'secret-pass-1', `Eco ${n}`);
    return new ObjectId(res.user.id);
  };
  const coinsOf = async (id: ObjectId) => (await store.users['cols'].users.findOne({ _id: id }))!.coins;

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
  });
  afterAll(async () => {
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });
  beforeEach(() => coinLedger.clear());

  it('sign-up: starting coins and the first login reward', async () => {
    await register();
    expect(inOf('start')).toBe(1000);
    expect(inOf('login')).toBe(LOGIN_BONUS);
  });

  it('the daily login reward, once a day', async () => {
    const id = await register();
    coinLedger.clear();
    const cols = store.users['cols'];
    await cols.users.updateOne({ _id: id }, { $set: { lastLoginBonusDay: '2000-01-01' } });
    const user = (await cols.users.findOne({ _id: id }))!;
    const { bonus } = await store.users.claimLoginBonus(user);
    expect(bonus).toBeGreaterThan(0);
    await store.users.claimLoginBonus(user);
    expect(inOf('login')).toBe(bonus);
  });

  it('admin adjustments in and out, gifts both ways', async () => {
    const a = await register();
    const b = await register();
    coinLedger.clear();
    const actor = { userId: null, via: 'api_key' as const };
    await store.users.adjustCoins(a.toHexString(), 500, 'test', actor);
    await store.users.adjustCoins(a.toHexString(), -200, 'test', actor);
    await expect(store.users.adjustCoins(a.toHexString(), -1_000_000, 'too much', actor)).rejects.toThrow();
    expect(inOf('admin')).toBe(500);
    expect(outOf('admin')).toBe(200);
    await store.users.giftCoins(a.toHexString(), b.toHexString(), 50);
    expect(inOf('gift')).toBe(50);
    expect(outOf('gift')).toBe(50);
  });

  it('the daily spin (coins only, not XP)', async () => {
    const coinSlice = SPIN_PRIZES.findIndex((p) => p.kind === 'coins');
    const xpSlice = SPIN_PRIZES.findIndex((p) => p.kind === 'xp');
    const pickFor = (slice: number) => SPIN_WEIGHTS.slice(0, slice).reduce((s, w) => s + w, 0);
    const a = await register();
    const b = await register();
    coinLedger.clear();
    await store.spin.spin(a, pickFor(coinSlice));
    await store.spin.spin(b, pickFor(xpSlice));
    await expect(store.spin.spin(a, 0)).rejects.toThrow();
    expect(inOf('spin')).toBe(SPIN_PRIZES[coinSlice].amount);
  });

  it('shop buys go out', async () => {
    const a = await register();
    coinLedger.clear();
    const item = SHOP_ITEMS.find((i) => i.price <= 1200)!;
    await store.shop.buy(a, item.id);
    expect(outOf('shop')).toBe(item.price);
  });

  it('season pass coin tiers come in', async () => {
    const a = await register();
    coinLedger.clear();
    const season = store.settings.rankedSeason;
    await store.users['cols'].users.updateOne({ _id: a }, { $set: { pass: { season, xp: PASS_TIER_XP * 3, claimed: [] } } });
    await store.pass.claim(a, 1);
    expect(PASS_TIERS[0].kind).toBe('coins');
    expect(inOf('pass')).toBe(PASS_TIERS[0].amount);
  });

  it('a finished staked game: stake out, pot in, bets, the daily ladder and missions; a stopped one moves nothing', async () => {
    const me = await register();
    const you = await register();
    const before = (await coinsOf(me)) + (await coinsOf(you));
    coinLedger.clear();
    const record = (status: GameRecord['status']): GameRecord => ({
      roomCode: 'ECON',
      config: parseConfig({ decks: 1, bluffRule: 'one', stake: 100, peeks: 0, bets: true, teams: false }),
      status,
      startedAt: new Date(Date.now() - 120_000),
      endedAt: new Date(),
      players: [
        { memberId: 'me', userId: me.toHexString(), name: 'Me', place: 1, loser: false, kicked: false, won: true, bot: false, stats: zero, secret: null },
        { memberId: 'you', userId: you.toHexString(), name: 'You', place: null, loser: true, kicked: false, won: false, bot: false, stats: zero, secret: null },
        { memberId: 'b1', userId: null, name: 'Bot', place: null, loser: false, kicked: false, won: false, bot: true, stats: zero, secret: null },
      ],
      awards: [],
      bets: [{ from: 'you', to: 'me', amount: 50 }, { from: 'me', to: 'b1', amount: 50 }],
      catches: [],
    });
    await store.games.save(record('ended_early'));
    expect(today()).toEqual({ in: {}, out: {} });
    await store.games.save(record('finished'));
    // two people pay 100 each; the winner takes 300 (the bot seat's stake is new coins)
    expect(outOf('stake')).toBe(200);
    expect(inOf('win')).toBe(300);
    // a bet between people moves 50; a bet lost to a bot is gone
    expect(inOf('bet')).toBe(50);
    expect(outOf('bet')).toBe(100);
    expect(inOf('daily_games')).toBeGreaterThan(0);
    // the ledger matches the balances exactly
    const after = (await coinsOf(me)) + (await coinsOf(you));
    const t = today();
    const net = Object.values(t.in).reduce((s, v) => s + (v ?? 0), 0) - Object.values(t.out).reduce((s, v) => s + (v ?? 0), 0);
    expect(after - before).toBe(net);
  });

  it('missions paid are counted', async () => {
    const a = await register();
    await store.missions.get(a);
    coinLedger.clear();
    // every counter far past every goal: each non-social mission dealt is done
    const counts = Object.fromEntries(MISSIONS.map((m) => [m.counter, 1000]));
    const done = await store.missions.count(a, counts as never);
    const paid = done.reduce((s, d) => s + d.coins, 0);
    expect(paid).toBeGreaterThan(0);
    expect(inOf('missions')).toBe(paid);
  });

  it('flushes to coin_daily with $inc and the report adds it up', async () => {
    const cols = store.users['cols'];
    await cols.coinDaily.deleteMany({});
    coinLedger.clear();
    coinLedger.add('spin', 100);
    coinLedger.add('shop', -40);
    await coinLedger.flush();
    coinLedger.add('spin', 50);
    await coinLedger.flush();
    expect(coinLedger.unflushed().size).toBe(0);
    expect(await cols.coinDaily.findOne({ _id: istDay() })).toMatchObject({ in: { spin: 150 }, out: { shop: 40 } });
    const yesterday = istDay(new Date(Date.now() - 86_400_000));
    await cols.coinDaily.insertOne({ _id: yesterday, in: { login: 200 }, out: { stake: 100 } });
    const r: EconomyReport = await store.economy.report(7);
    expect(r.daily).toHaveLength(7);
    expect(r.daily.at(-1)).toMatchObject({ day: istDay(), net: 110 });
    expect(r.daily.at(-2)).toMatchObject({ day: yesterday, net: 100 });
    expect(r.daily[0]).toMatchObject({ in: {}, out: {}, net: 0 });
    expect(r.totals).toEqual({ in: { spin: 150, login: 200 }, out: { shop: 40, stake: 100 }, net: 210 });
  });

  it('coins by game: stakes won and lost, bets and rewards per game, accounts only, most coins in first', async () => {
    const cols = store.users['cols'];
    // games that end tomorrow, so other tests' games stay out of this window
    const from = new Date(Date.now() + 86_400_000);
    const at = (h: number) => new Date(from.getTime() + h * 3_600_000);
    const [u1, u2, u3] = [new ObjectId(), new ObjectId(), new ObjectId()];
    const seat = (userId: ObjectId | null, name: string, coinChange: number, bonus = 0, betChange = 0) => ({ userId, name, guest: false, bot: !userId, place: null, won: coinChange > 0, loser: false, kicked: false, coinChange, bonus, betChange, stats: zero });
    const game = (kind: string | null, stake: number, endedAt: Date, players: unknown[], status = 'finished') => ({
      _id: new ObjectId(), roomCode: 'ABCD', config: kind ? { game: kind } : {}, status, startedAt: endedAt, endedAt, durationSec: 60, stake, pot: 0, players, winnerName: null, loserName: null, awards: [],
    });
    await cols.games.insertMany([
      // Hadd against bots: Asha wins 300, Bina pays 100, the bot's loss is nobody's
      game('hadd', 100, at(1), [seat(u1, 'Asha', 300, 50), seat(u2, 'Bina', -100), seat(null, 'Bot', -100)]),
      game('hadd', 0, at(2), [seat(u1, 'Asha', 0, 20)]),
      // an old Bluff game saved without a kind, with call bets
      game(null, 100, at(3), [seat(u2, 'Bina', 100, 0, 40), seat(u1, 'Asha', -100, 0, -40)]),
      game('mela', 50, at(4), [seat(u3, 'Chetan', -50)], 'ended_early'),
      // before the window
      game('mela', 500, new Date(from.getTime() - 3_600_000), [seat(u3, 'Chetan', 900)]),
    ] as never);
    const rows = await store.economy.byGame(from);
    expect(rows.map((r) => r.kind)).toEqual(['hadd', 'bluff', 'mela']);
    expect(rows[0]).toMatchObject({ games: 2, staked: 1, won: 300, lost: 100, bets: 0, rewards: 70, net: 270, top: { userId: String(u1), name: 'Asha', net: 370, games: 2 }, biggest: { userId: String(u1), coins: 300 } });
    expect(rows[1]).toMatchObject({ games: 1, staked: 1, won: 100, lost: 100, bets: 0, rewards: 0, net: 0, top: { name: 'Bina', net: 140 }, biggest: { name: 'Bina', coins: 100 } });
    expect(rows[2]).toMatchObject({ games: 1, staked: 1, won: 0, lost: 50, net: -50, top: null, biggest: null });
    // the report carries it; a window longer than saved games starts at the oldest kept day
    const week = await store.economy.report(7);
    expect(week.byGameFrom).toBe(week.from);
    expect(Array.isArray(week.byGame)).toBe(true);
    const long = await store.economy.report(90);
    expect(long.byGameFrom).toBe(istDay(new Date(Date.now() - 29 * 86_400_000)));
  });

  it('balances held: total, median and the top 1%, cached for 10 minutes', async () => {
    const cols = store.users['cols'];
    const all = await cols.users.find({}, { projection: { coins: 1 } }).toArray();
    const coins = all.map((u) => u.coins).sort((a, b) => a - b);
    const total = coins.reduce((s, c) => s + c, 0);
    const now = new Date(Date.now() + 3_600_000);
    const held = await store.economy.heldNow(now);
    expect(held).toMatchObject({ accounts: coins.length, total, median: coins[Math.floor((coins.length - 1) / 2)], top1Min: coins.at(-1), top1Total: coins.at(-1) });
    expect(held.top1Share).toBeCloseTo(coins.at(-1)! / total, 2);
    await cols.users.updateMany({}, { $inc: { coins: 1 } });
    expect((await store.economy.heldNow(new Date(now.getTime() + 60_000))).total).toBe(total);
    expect((await store.economy.heldNow(new Date(now.getTime() + 11 * 60_000))).total).toBe(total + coins.length);
  });
});

describe('economy warnings', () => {
  const held = (o: Partial<EconomyReport['held']> = {}): EconomyReport['held'] => ({ accounts: 500, total: 1000, median: 1, top1Min: 1, top1Total: 1, top1Share: 0.1, heldAt: '', ...o });
  const ids = (t: EconomyReport['totals'], h = held()) => warningsOf(t, h).map((w) => w.id);

  it('inflation when far more comes in than goes out; deflation when far less', () => {
    expect(ids({ in: { win: 1000 }, out: { stake: 500 }, net: 500 })).toContain('inflation');
    expect(ids({ in: { win: 1000 }, out: {}, net: 1000 })).toContain('inflation');
    expect(ids({ in: { win: 1000 }, out: { stake: 1000 }, net: 0 })).toEqual([]);
    expect(ids({ in: { win: 100 }, out: { stake: 1000 }, net: -900 })).toContain('deflation');
    expect(ids({ in: {}, out: {}, net: 0 })).toEqual([]);
  });

  it('missions, spin and free-reward shares', () => {
    const w = ids({ in: { missions: 500, spin: 300, win: 200 }, out: { stake: 1000 }, net: 0 });
    expect(w).toEqual(expect.arrayContaining(['missions', 'spin', 'faucet']));
    expect(ids({ in: { missions: 100, win: 900 }, out: { stake: 1000 }, net: 0 })).toEqual([]);
  });

  it('the top 1% share, only with enough accounts', () => {
    const t = { in: { win: 1 }, out: { stake: 1 }, net: 0 };
    expect(ids(t, held({ top1Share: ECONOMY_LIMITS.top1Share + 0.1 }))).toContain('top1');
    expect(ids(t, held({ top1Share: 0.9, accounts: 10 }))).not.toContain('top1');
  });
});
