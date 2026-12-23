// The reward for bringing a friend (needs MongoDB): sure coins for the new player, a friend spin for who brought them, never twice.
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { UserDoc } from '../src/db/documents.js';
import type { GameRecord, GameRecordPlayer } from '../src/models.js';
import { createBluffServer } from '../src/server.js';
import { friendSpinNotice } from '../src/services/invites.js';
import { createStore, type Store } from '../src/services/store.js';
import { FRIEND_REWARD, FRIEND_SPIN_PRIZES, LOGIN_BONUS, type AuthResponse, type FriendSpinEvent, type GameConfig, type MyInvitesResponse } from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import { STORE_NAMES } from './cups-socket-helpers.js';

const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_invites_test_${Date.now()}`;
const PASSWORD = 'secret-pass-1';
const MON = new Date('2026-12-21T06:00:00Z');
const TUE = new Date('2026-12-22T06:00:00Z');
const JAN = new Date('2027-01-05T06:00:00Z');

describe('the friend spin', () => {
  it('has no small prize, and every slice is as likely as it looks', () => {
    expect(FRIEND_SPIN_PRIZES).toHaveLength(8);
    expect(Math.min(...FRIEND_SPIN_PRIZES)).toBe(500);
    expect(FRIEND_SPIN_PRIZES.reduce((a, b) => a + b, 0) / FRIEND_SPIN_PRIZES.length).toBe(1_437.5);
    expect(friendSpinNotice({ name: 'Ravi', spins: 1 })).toMatchObject({ title: '🎁 Your friend spin is ready', body: 'Ravi has played 5 games. Spin for 500 to 5,000 coins' });
  });
});

describe.skipIf(!MONGO)('bringing a friend', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let mongo: MongoClient;
  let users: Collection<UserDoc>;
  let n = 0;
  const heard: { to: string; event: FriendSpinEvent }[] = [];

  const signUp = async (name: string, invitedBy?: unknown): Promise<AuthResponse> =>
    (await request(server.app).post('/api/auth/register').send({ username: `${name}_${++n}`, password: PASSWORD, displayName: name, ...(invitedBy !== undefined && { invitedBy }) }).expect(201)).body as AuthResponse;
  const as = (a: AuthResponse) => ({ Authorization: `Bearer ${a.token}` });
  const mine = async (a: AuthResponse) => (await request(server.app).get('/api/me/invites').set(as(a)).expect(200)).body as MyInvitesResponse;
  const id = (a: AuthResponse) => new ObjectId(a.user.id);
  const coins = async (a: AuthResponse) => (await users.findOne({ _id: id(a) }))!.coins;
  /** real games of these people on that day */
  const play = async (who: AuthResponse[], times = 1, at = MON) => {
    for (let i = 0; i < times; i++) await store.invites.count(who.map(id), at);
  };
  const CONFIG: GameConfig = parseConfig({
    game: 'bluff', decks: 1, bluffRule: 'one', stake: 0, peeks: 0, bets: false, teams: false,
    handSize: 7, maxPicks: 1, stack7: true, botLevel: 'expert', saza: false, secretLies: false,
  });
  const seat = (a: AuthResponse | null, i: number): GameRecordPlayer => ({
    memberId: `m${i}`, userId: a?.user.id ?? null, name: a?.user.displayName ?? `Bot ${i}`, bot: !a, kicked: false, place: i + 1, won: i === 0, loser: i === 1, stats: { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 }, secret: null,
  });
  const record = (who: (AuthResponse | null)[], sec: number, over: Partial<GameRecord> = {}): GameRecord => ({
    roomCode: 'ABCD', config: { ...CONFIG, game: 'uttt' }, status: 'finished', startedAt: new Date(Date.now() - sec * 1000), endedAt: new Date(),
    players: who.map(seat), bets: [], catches: [], awards: [], ...over,
  });

  beforeAll(async () => {
    store = await createStore(MONGO!, STORE_NAMES(DB), { sessionTtlDays: 30, defaultCoins: 1_000 });
    server = createBluffServer({ store, authAttempts: 1_000 });
    mongo = await new MongoClient(MONGO!).connect();
    users = mongo.db(DB).collection<UserDoc>('users');
    store.invites.onSpin = (to, event) => heard.push({ to, event });
  }, 60_000);

  beforeEach(() => void (heard.length = 0));

  afterAll(async () => {
    server?.close();
    await store?.close();
    await mongo?.db(DB).dropDatabase();
    await mongo?.close();
  }, 60_000);

  it('a sign-up through a link: the inviter gets a friend request, the new player sees the gift waiting; no coins yet for anyone', async () => {
    const ravi = await signUp('ravi');
    const asha = await signUp('asha', ` ${ravi.user.username.toUpperCase()} `);
    expect(asha.invitedBy).toBe('ravi');
    expect(asha.user).toMatchObject({ coins: 1_000 + LOGIN_BONUS, welcomeGift: { coins: FRIEND_REWARD.welcome, from: 'ravi' }, friendSpins: 0 });
    const lists = (await request(server.app).get('/api/friends').set(as(ravi)).expect(200)).body as { friends: unknown[]; incoming: { displayName: string }[] };
    expect(lists.friends).toEqual([]);
    expect(lists.incoming.map((f) => f.displayName)).toEqual(['asha']);
    expect(await mine(ravi)).toEqual({ friends: [{ id: asha.user.id, name: 'asha', avatar: null, games: 0, days: 0, done: false }], spins: 0, monthLeft: 10 });
  });

  it('an unknown, blocked or odd name never stops a sign-up, and gives nobody anything', async () => {
    const blocked = await signUp('blocked');
    await users.updateOne({ _id: id(blocked) }, { $set: { blocked: true } });
    for (const by of ['nobody_here', blocked.user.username, '', 7, null, { $ne: 1 }, 'x'.repeat(200)]) {
      const p = await signUp('plain', by);
      expect(p).not.toHaveProperty('invitedBy');
      expect(p.user.welcomeGift).toBeNull();
    }
    expect((await signUp('older')).user.welcomeGift).toBeNull();
  });

  it('pays the friend after one real game and the inviter after five on two days, once each', async () => {
    const [ravi, other] = [await signUp('ravi'), await signUp('other')];
    const asha = await signUp('asha', ravi.user.username);
    const before = await coins(asha);
    await play([asha, other]);
    expect(await coins(asha)).toBe(before + FRIEND_REWARD.welcome);
    // four more on the same day: enough games, but one day only
    await play([asha, other], 4);
    expect(await coins(asha)).toBe(before + FRIEND_REWARD.welcome);
    expect(await mine(ravi)).toMatchObject({ friends: [{ games: 5, days: 1, done: false }], spins: 0 });
    expect(heard).toEqual([]);
    await play([asha, other], 1, TUE);
    expect(heard).toEqual([{ to: ravi.user.id, event: { name: 'asha', spins: 1 } }]);
    await play([asha, other], 3, TUE);
    expect(heard).toHaveLength(1);
    expect((await users.findOne({ _id: id(ravi) }))!.friendSpin).toMatchObject({ waiting: 1, got: 1, month: '2026-12' });
    expect(await coins(other)).toBe(1_000 + LOGIN_BONUS);
  });

  it('two quick taps use one spin; without one it is refused', async () => {
    const [ravi, other] = [await signUp('ravi'), await signUp('other')];
    const asha = await signUp('asha', ravi.user.username);
    await play([asha, other], 5);
    await play([asha, other], 1, TUE);
    const before = await coins(ravi);
    const tap = () => request(server.app).post('/api/me/friend-spin').set(as(ravi));
    const res = await Promise.all([tap(), tap(), tap()]);
    const won = res.filter((r) => r.status === 200);
    expect(won).toHaveLength(1);
    expect(res.filter((r) => r.status === 409)).toHaveLength(2);
    expect(won[0].body.coins).toBe(FRIEND_SPIN_PRIZES[won[0].body.index]);
    expect(won[0].body.user).toMatchObject({ coins: before + won[0].body.coins, friendSpins: 0 });
    expect(await coins(ravi)).toBe(before + won[0].body.coins);
  });

  it('games saved at the same moment never pay twice, and two friends finishing together both count', async () => {
    const [ravi, other] = [await signUp('ravi'), await signUp('other')];
    const [a, b] = [await signUp('aman', ravi.user.username), await signUp('bela', ravi.user.username)];
    const before = await coins(a);
    await Promise.all(Array.from({ length: 6 }, () => store.invites.count([id(a), id(other)], MON)));
    expect(await coins(a)).toBe(before + FRIEND_REWARD.welcome);
    await play([b, other], 5);
    await Promise.all([a, b, a, b, a, b].map((p) => store.invites.count([id(p), id(other)], TUE)));
    expect((await users.findOne({ _id: id(ravi) }))!.friendSpin).toMatchObject({ waiting: 2, got: 2 });
    expect(heard.map((h) => h.event.name).sort()).toEqual(['aman', 'bela']);
  });

  it('a full month waits: the next real game in a new month gives the spin', async () => {
    const [ravi, other] = [await signUp('ravi'), await signUp('other')];
    const asha = await signUp('asha', ravi.user.username);
    await users.updateOne({ _id: id(ravi) }, { $set: { friendSpin: { waiting: 0, for: [], month: '2026-12', got: FRIEND_REWARD.monthMax } } });
    await play([asha, other], 5);
    await play([asha, other], 2, TUE);
    expect((await users.findOne({ _id: id(ravi) }))!.friendSpin).toMatchObject({ waiting: 0, got: 10 });
    expect((await store.invites.mine(id(ravi), TUE)).monthLeft).toBe(0);
    expect((await store.invites.mine(id(ravi), JAN)).monthLeft).toBe(10);
    await play([asha, other], 1, JAN);
    expect((await users.findOne({ _id: id(ravi) }))!.friendSpin).toMatchObject({ waiting: 1, got: 1, month: '2027-01' });
  });

  it('only real games count: long enough, finished, with another logged-in person; the result tells the new player', async () => {
    const ravi = await signUp('ravi');
    const asha = await signUp('asha', ravi.user.username);
    const before = await coins(asha);
    expect((await store.games.save(record([asha, ravi], 5))).every((r) => !r.welcome)).toBe(true);
    expect((await store.games.save(record([asha, null], 60))).every((r) => !r.welcome)).toBe(true);
    expect((await store.games.save(record([asha, ravi], 60, { status: 'ended_early' }))).every((r) => !r.welcome)).toBe(true);
    expect((await users.findOne({ _id: id(asha) }))!.invite).toMatchObject({ games: 0 });
    const [first, second] = await store.games.save(record([asha, ravi], 60));
    expect(first.welcome).toEqual({ coins: FRIEND_REWARD.welcome, from: 'ravi' });
    expect(second.welcome).toBeUndefined();
    expect(first.coins).toBe(await coins(asha));
    expect(await coins(asha)).toBeGreaterThanOrEqual(before + FRIEND_REWARD.welcome);
    const me = (await request(server.app).get('/api/me').set(as(asha)).expect(200)).body as { user: AuthResponse['user'] };
    expect(me.user.welcomeGift).toBeNull();
  });

  it('a deleted friend leaves the list and a deleted inviter gets nothing', async () => {
    const [ravi, other] = [await signUp('ravi'), await signUp('other')];
    const asha = await signUp('asha', ravi.user.username);
    await users.updateOne({ _id: id(ravi) }, { $set: { deletedAt: new Date() } });
    await play([asha, other], 5);
    await play([asha, other], 1, TUE);
    const doc = (await users.findOne({ _id: id(asha) }))!;
    expect(doc.invite!.done).toBeInstanceOf(Date);
    expect(heard).toEqual([]);
    await store.users.deleteAccount(asha.user.id, asha.user.username, { userId: null, via: 'api_key' });
    expect((await store.invites.mine(id(ravi))).friends).toEqual([]);
    expect(await users.findOne({ _id: id(asha) })).not.toHaveProperty('invite');
  });
});
