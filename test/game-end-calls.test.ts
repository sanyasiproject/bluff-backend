// How many database calls one ended game makes (the free plan allows 100 a second): every account is read once and written once,
// and that one write still pays nothing twice when the account changed in between
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Collections, UserDoc } from '../src/db/documents.js';
import { istDay, istWeek } from '../src/days.js';
import type { GameRecord, GameRecordPlayer } from '../src/models.js';
import { createStore, type Store } from '../src/services/store.js';
import { DAILY_GAME_REWARDS, PASS_XP, RESCUE, type CoinResult, type GameConfig } from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import { dbCalls, tally } from './db-calls.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_end_calls_${Date.now()}`;

const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
const seat = (memberId: string, userId: string | null, more: Partial<GameRecordPlayer> = {}): GameRecordPlayer => ({
  memberId,
  userId,
  name: memberId,
  place: null,
  loser: false,
  kicked: false,
  won: false,
  bot: false,
  stats: { ...zero },
  secret: null,
  ...more,
});
const GOMOKU: GameConfig = parseConfig({ decks: 1, bluffRule: 'one', game: 'gomoku' });
const BLUFF: GameConfig = parseConfig({ decks: 1, bluffRule: 'all' });
const newId = () => new ObjectId().toHexString();
/** a game that began `sec` seconds ago: 20 counts for everything, 5 for nothing */
const record = (players: GameRecordPlayer[], more: Partial<GameRecord> = {}, sec = 20): GameRecord => ({
  roomCode: 'CALLS',
  config: GOMOKU,
  status: 'finished',
  startedAt: new Date(Date.now() - sec * 1000),
  endedAt: new Date(),
  players,
  awards: [],
  bets: [],
  catches: [],
  gameId: newId(),
  ...more,
});
const won = { won: true, place: 1 };
const lost = { loser: true, place: 2 };
/** a new account's coins, and the first step of the daily ladder */
const START = 5000 + 200;
const FIRST = DAILY_GAME_REWARDS.find((r) => r.games === 1)!.coins;

describe.skipIf(!MONGO)('database calls when a game ends', () => {
  let store: Store;
  let raw: MongoClient;
  let users: Collection<UserDoc>;
  let n = 0;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 5000, sessionTtlDays: 30 },
    );
    raw = new MongoClient(MONGO!);
    await raw.connect();
    users = raw.db(DB).collection<UserDoc>('users');
  }, 60_000);

  afterAll(async () => {
    await raw.db(DB).dropDatabase();
    await raw.close();
    await store.close();
  }, 60_000);

  type Account = { id: string; oid: ObjectId };
  /** a new account with the same two missions every time (a dealt set differs by account): one a game moves, and one about friends unless friends is false */
  async function account(friends = true): Promise<Account> {
    const { user } = await store.users.register(`calls_${++n}`, 'secret-pass-1', `Calls ${n}`);
    const oid = new ObjectId(user.id);
    const mission = (id: string) => ({ id, progress: 0, done: false });
    await users.updateOne({ _id: oid }, { $set: { missions: { rev: 1, day: istDay(), week: istWeek(), daily: [mission(friends ? 'd-friend2' : 'd-games5')], weekly: [mission('w-games15')] } } });
    return { id: user.id, oid };
  }
  const doc = async (a: Account) => (await users.findOne({ _id: a.oid }))!;
  const coins = (...list: Account[]) => Promise.all(list.map(async (a) => (await doc(a)).coins));
  /** saves the game and returns its results with every database call it made */
  async function saved(r: GameRecord): Promise<{ results: CoinResult[]; calls: string[]; counts: Record<string, number> }> {
    let results: CoinResult[] = [];
    const calls = await dbCalls(MONGO!, DB, async () => {
      results = await store.games.save(r);
    });
    // the profiler names an update by its first field, q
    const named = calls.map((c) => c.replace(/ q$/, ' update'));
    return { results, calls: named, counts: tally(named) };
  }
  /** calls on the accounts: reads, and writes of any kind */
  const onUsers = (calls: string[]) => ({
    reads: calls.filter((c) => c === 'users find').length,
    writes: calls.filter((c) => c.startsWith('users ') && c !== 'users find').length,
  });
  const of = (results: CoinResult[], memberId: string) => results.find((r) => r.playerId === memberId)!;
  /** runs fn just before the recorder's nth write of an account (1 is the first), as another request landing between its read and that write */
  async function beforeWrite<T>(nth: number, fn: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
    const col = (store.games as unknown as { cols: Collections }).cols.users as unknown as { findOneAndUpdate: (...args: unknown[]) => Promise<unknown> };
    const original = col.findOneAndUpdate;
    let seen = 0;
    col.findOneAndUpdate = async (...args: unknown[]) => {
      if (++seen === nth) await fn();
      return original.apply(col, args);
    };
    try {
      return await run();
    } finally {
      col.findOneAndUpdate = original;
    }
  }
  it('two accounts, a real win: both accounts in one read, one write each, 7 calls in all (26 before)', async () => {
    const [a, b] = [await account(), await account()];
    const { results, calls, counts } = await saved(record([seat('a', a.id, won), seat('b', b.id, lost)]));
    // the claim and the record; the accounts; who is friends (a mission asks); one write an account; the head-to-head total
    expect(counts).toEqual({ 'games update': 2, 'users find': 1, 'friends find': 1, 'users findAndModify': 2, 'rival_tallies update': 1 });
    expect(calls.length).toBeLessThanOrEqual(12);
    expect(onUsers(calls)).toEqual({ reads: 1, writes: 2 });

    // that one write did all of it
    const [da, db] = [await doc(a), await doc(b)];
    expect([da.coins, db.coins]).toEqual([START + FIRST, START + FIRST]);
    expect([da.gamesToday, da.gamesTodayDay, db.gamesToday]).toEqual([1, istDay(), 1]);
    expect([da.winStreak, db.winStreak]).toEqual([1, 0]);
    expect(da.stats).toMatchObject({ gamesPlayed: 1, wins: 1, losses: 0, perGame: { gomoku: { played: 1, wins: 1 } } });
    expect(db.stats).toMatchObject({ gamesPlayed: 1, wins: 0, losses: 1, perGame: { gomoku: { played: 1, wins: 0 } } });
    expect(da.missions).toMatchObject({ rev: 2, daily: [{ id: 'd-friend2', progress: 0 }], weekly: [{ id: 'w-games15', progress: 1 }] });
    expect(da.league).toMatchObject({ week: istWeek(), games: 1, wins: 1 });
    expect(db.league).toMatchObject({ week: istWeek(), games: 1, wins: 0 });
    expect([da.ranked?.games, da.ranked?.wins, db.ranked?.games, db.ranked?.wins]).toEqual([1, 1, 1, 0]);
    expect(da.ranked!.points).toBeGreaterThan(0);
    expect([da.pass?.xp, db.pass?.xp]).toEqual([PASS_XP.game + PASS_XP.win, PASS_XP.game]);
    // and the result page says what the accounts hold
    expect(of(results, 'a')).toMatchObject({ coins: da.coins, bonus: FIRST, gamesToday: 1, counted: true, winStreak: 1, passXp: PASS_XP.game + PASS_XP.win });
    expect(of(results, 'a').rank).toMatchObject({ before: 0, after: da.ranked!.points });
    expect(of(results, 'b')).toMatchObject({ coins: db.coins, bonus: FIRST, gamesToday: 1, winStreak: 0, passXp: PASS_XP.game });
  });

  it('nothing is asked that the accounts already answer: no friendships when no mission wants them, no invite check, no rescue check', async () => {
    const [a, b] = [await account(false), await account(false)];
    const { calls, counts } = await saved(record([seat('a', a.id, won), seat('b', b.id, lost)]));
    expect(counts).toEqual({ 'games update': 2, 'users find': 1, 'users findAndModify': 2, 'rival_tallies update': 1 });
    expect(onUsers(calls)).toEqual({ reads: 1, writes: 2 });
    expect((await doc(a)).missions).toMatchObject({ rev: 2, daily: [{ id: 'd-games5', progress: 1 }], weekly: [{ id: 'w-games15', progress: 1 }] });
  });

  it('one account and a bot: 4 calls (11 before); guests and bots only: 2', async () => {
    const a = await account();
    const one = await saved(record([seat('a', a.id, won), seat('bot', null, { ...lost, bot: true })]));
    expect(one.counts).toEqual({ 'games update': 2, 'users find': 1, 'users findAndModify': 1 });
    expect(await doc(a)).toMatchObject({ coins: START + FIRST, gamesToday: 1, winStreak: 1, stats: { gamesPlayed: 1, wins: 1 }, pass: { xp: PASS_XP.game + PASS_XP.win } });
    // nobody to rate against, and no league with one person
    expect((await doc(a)).ranked).toBeUndefined();
    expect((await doc(a)).league).toBeUndefined();
    const none = await saved(record([seat('g', null, won), seat('bot', null, { ...lost, bot: true })]));
    expect(none.counts).toEqual({ 'games update': 2 });
  });

  it('a stopped game: the accounts are read for the result and nothing is written; stopped by a player, rank moves in one write each', async () => {
    const [a, b] = [await account(), await account()];
    const quiet = await saved(record([seat('a', a.id), seat('b', b.id)], { status: 'ended_early' }));
    expect(quiet.counts).toEqual({ 'games update': 2, 'users find': 1 });
    expect(quiet.results.map((r) => [r.coins, r.counted, r.gamesToday, r.rank])).toEqual([[START, false, 0, null], [START, false, 0, null]]);
    const blamed = await saved(record([seat('a', a.id), seat('b', b.id)], { status: 'ended_early', stoppedBy: 'a' }));
    expect(blamed.counts).toEqual({ 'games update': 2, 'users find': 1, 'users findAndModify': 2 });
    expect([(await doc(a)).ranked?.games, (await doc(b)).ranked?.games]).toEqual([1, 1]);
    // no coins, stats or ladder for a stopped game
    expect(await doc(a)).toMatchObject({ coins: START, stats: { gamesPlayed: 0 } });
    expect((await doc(a)).gamesToday).toBeUndefined();
  });

  it('a staked game that cost coins: the stake, the pot and the price ride in the same one write each (32 calls before)', async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    const g = newId();
    const hold = { room: 'CALLS', gameId: g, userIds: [a.id, b.id, c.id] };
    expect(await store.escrow.hold({ ...hold, amount: 100 })).toEqual([]);
    expect(await store.gameFees.take({ ...hold, amount: 200 })).toEqual([]);
    const held = { [a.id]: 100, [b.id]: 100, [c.id]: 100 };
    const fees = { [a.id]: 200, [b.id]: 200, [c.id]: 200 };
    // c was removed on the way: stake and price back, nothing else
    const players = [seat('a', a.id, won), seat('b', b.id, lost), seat('c', c.id, { kicked: true })];
    const { results, calls, counts } = await saved(record(players, { gameId: g, config: { ...GOMOKU, stake: 100 }, held, fees, give: 300 }));
    expect(counts).toEqual({ 'games update': 2, 'users find': 1, 'friends find': 1, 'users findAndModify': 3, 'rival_tallies update': 1 });
    expect(onUsers(calls)).toEqual({ reads: 1, writes: 3 });
    expect(await coins(a, b, c)).toEqual([START - 200 + 100 + FIRST + 300, START - 200 - 100 + FIRST + 300, START]);
    for (const x of [a, b, c]) expect(await doc(x)).toMatchObject({ gameFees: [] });
    for (const x of [a, b, c]) expect((await doc(x)).held).toBeUndefined();
    expect(results.map((r) => [r.change, r.fee, r.feeBack, r.give, r.counted])).toEqual([[100, 200, undefined, 300, true], [-100, 200, undefined, 300, true], [0, undefined, 200, undefined, false]]);
    expect(await raw.db(DB).collection('games').findOne({ _id: new ObjectId(g) })).toMatchObject({ pot: 200, players: [{ coinChange: 100, bonus: FIRST, give: 300 }, { coinChange: -100 }, { coinChange: 0 }] });
    expect((await doc(c)).stats.gamesPlayed).toBe(0);

    // stopped in its first seconds: every stake and price back, one write each
    const g2 = newId();
    await store.escrow.hold({ ...hold, gameId: g2, userIds: [a.id, b.id], amount: 100 });
    await store.gameFees.take({ ...hold, gameId: g2, userIds: [a.id, b.id], amount: 200 });
    const before = await coins(a, b);
    const stopped = await saved(record(players.slice(0, 2), { gameId: g2, status: 'ended_early', config: { ...GOMOKU, stake: 100 }, held, fees, feeBack: true }, 5));
    expect(stopped.counts).toEqual({ 'games update': 2, 'users find': 1, 'users findAndModify': 2 });
    expect(await coins(a, b)).toEqual(before.map((x) => x + 300));
    expect(stopped.results.map((r) => [r.change, r.feeBack])).toEqual([[0, 200], [0, 200]]);
  });

  it('a mission swap or another game landing between the read and the write: the account is read and worked out again, and nothing is paid twice', async () => {
    const [a, b] = [await account(), await account()];
    // both accounts' missions change under the first write, as another game counting 3 for them would
    const first = await beforeWrite(
      1,
      () => users.updateMany({ _id: { $in: [a.oid, b.oid] } }, { $set: { 'missions.rev': 5, 'missions.weekly.0.progress': 3 } }),
      () => store.games.save(record([seat('a', a.id, won), seat('b', b.id, lost)])),
    );
    for (const [x, wins] of [[a, 1], [b, 0]] as const) {
      const d = await doc(x);
      expect(d).toMatchObject({ coins: START + FIRST, gamesToday: 1, winStreak: wins, stats: { gamesPlayed: 1, wins }, league: { games: 1 }, ranked: { games: 1 }, pass: { xp: PASS_XP.game + wins * PASS_XP.win } });
      // this game's count is added to what the other write left
      expect(d.missions).toMatchObject({ rev: 6, weekly: [{ id: 'w-games15', progress: 4 }] });
    }
    expect(first.map((r) => [r.coins, r.bonus, r.gamesToday])).toEqual([[START + FIRST, FIRST, 1], [START + FIRST, FIRST, 1]]);

    // another rated game lands in between: this one builds on that standing, and still counts once
    const second = await beforeWrite(
      1,
      () => users.updateMany({ _id: { $in: [a.oid, b.oid] } }, { $set: { 'ranked.games': 7, 'ranked.points': 500, 'ranked.floor': 300, 'ranked.today': 0 } }),
      () => store.games.save(record([seat('a', a.id, won), seat('b', b.id, lost)])),
    );
    expect(of(second, 'a').rank).toMatchObject({ before: 500, held: null });
    expect(of(second, 'a').rank!.after).toBeGreaterThan(500);
    for (const x of [a, b]) expect(await doc(x)).toMatchObject({ coins: START + FIRST, gamesToday: 2, stats: { gamesPlayed: 2 }, league: { games: 2 }, ranked: { games: 8 } });
  });

  it('a held stake that went back between the read and the write is never paid out as well: no coin is made or lost', async () => {
    // the winner's own hold went back (b, who lost, is written first)
    const [a, b] = [await account(), await account()];
    const g = newId();
    await store.escrow.hold({ room: 'CALLS', gameId: g, userIds: [a.id, b.id], amount: 100 });
    const staked = (gameId: string, x: Account, y: Account) => record([seat('a', x.id, won), seat('b', y.id, lost)], { gameId, config: { ...GOMOKU, stake: 100 }, held: { [x.id]: 100, [y.id]: 100 } });
    const res = await beforeWrite(2, () => store.escrow.refund(a.oid, g), () => store.games.save(staked(g, a, b)));
    expect(await coins(a, b)).toEqual([START + 100 + FIRST, START - 100 + FIRST]);
    expect(res.map((r) => r.change)).toEqual([100, -100]);
    // the loser's hold went back: the winner only gets their own stake again
    const [c, d] = [await account(), await account()];
    const g2 = newId();
    await store.escrow.hold({ room: 'CALLS', gameId: g2, userIds: [c.id, d.id], amount: 100 });
    const res2 = await beforeWrite(1, () => store.escrow.refund(d.oid, g2), () => store.games.save(staked(g2, c, d)));
    expect(await coins(c, d)).toEqual([START + FIRST, START + FIRST]);
    expect(res2.map((r) => r.change)).toEqual([0, 0]);
    for (const x of [a, b, c, d]) expect((await doc(x)).held).toBeUndefined();
  });

  it('a bet is paid from what its loser holds once the pot has moved, never from the coins the game gives after; an account left low is rescued', async () => {
    // a staked the last 100 coins, wins the pot (200) and owes b 150
    const [a, b] = [await account(), await account()];
    await users.updateOne({ _id: a.oid }, { $set: { coins: 100 } });
    const g = newId();
    await store.escrow.hold({ room: 'CALLS', gameId: g, userIds: [a.id, b.id], amount: 100 });
    const bets = [{ from: 'a', to: 'b', amount: 150 }];
    const one = await saved(record([seat('a', a.id, won), seat('b', b.id, lost)], { gameId: g, config: { ...BLUFF, stake: 100 }, held: { [a.id]: 100, [b.id]: 100 }, bets }));
    expect(one.results.map((r) => [r.change, r.bets])).toEqual([[100, -150], [-100, 150]]);
    expect(of(one.results, 'a').rescue).toMatchObject({ coins: RESCUE.coins });
    expect(await coins(a, b)).toEqual([200 - 150 + FIRST + RESCUE.coins, START - 100 + 150 + FIRST]);
    expect(of(one.results, 'a').coins).toBe(50 + FIRST + RESCUE.coins);
    // the accounts are still read once; the bet's two sides are their own writes, between the two halves of each account's write
    expect(onUsers(one.calls).reads).toBe(1);
    // c has nothing: the bet takes nothing, though the game then gives c the ladder's coins
    const [c, d] = [await account(), await account()];
    await users.updateOne({ _id: c.oid }, { $set: { coins: 0 } });
    const two = await saved(record([seat('c', c.id, lost), seat('d', d.id, won)], { config: BLUFF, bets: [{ from: 'c', to: 'd', amount: 150 }] }));
    expect(two.results.map((r) => r.bets)).toEqual([0, 0]);
    expect(await coins(c, d)).toEqual([FIRST + RESCUE.coins, START + FIRST]);
  });
});
