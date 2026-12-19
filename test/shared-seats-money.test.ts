import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chessFinishOf, chessOf } from '../src/games/chess/settle.js';
import { moduleOf } from '../src/games/registry.js';
import type { GameRecord, MemberAccount } from '../src/models.js';
import { Room } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import { DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, type GameKind } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_pairs_money_${Date.now()}`;

describe.skipIf(!MONGO)('shared seats: stakes, records and stats', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let mongo: MongoClient;
  let n = 0;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    mongo = new MongoClient(MONGO!);
    await mongo.connect();
  });

  afterAll(async () => {
    server.close();
    await mongo.close();
    await store.close();
    const client = new MongoClient(MONGO!);
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.close();
  });

  const users = () => mongo.db(DB).collection('users');
  /** a new account with exactly 1,000 coins */
  async function account(name: string): Promise<MemberAccount> {
    n++;
    const res = await request(server.app).post('/api/auth/register').send({ username: `pairs_${n}`, password: 'secret-pass-1', displayName: name }).expect(201);
    await users().updateOne({ _id: new ObjectId(res.body.user.id as string) }, { $set: { coins: 1000 } });
    return { userId: res.body.user.id, username: `pairs_${n}`, coins: 1000, level: 1, stats: null, avatar: null, back: DEFAULT_CARD_BACK, table: DEFAULT_TABLE_THEME, habits: null };
  }
  const coinsOf = async (id: string) => ((await users().findOne({ _id: new ObjectId(id) })) as unknown as { coins: number }).coins;
  const statsOf = async (id: string) => ((await users().findOne({ _id: new ObjectId(id) })) as unknown as { stats: { gamesPlayed: number; wins: number; losses: number } }).stats;

  /** a staked lobby of logged-in people with shared seats on, their stakes held at the start */
  async function staked(names: string[], game: GameKind = 'nim', more: object = {}) {
    const r = new Room(`PM${n}`);
    const accounts = await Promise.all(names.map((x) => account(x)));
    const people = accounts.map((a, i) => {
      const m = r.addMember(names[i], a);
      m.games = [game];
      m.hasPairs = true;
      if (i === 0) r.setConfig(m.id, parseConfig({ decks: 1, bluffRule: 'one', game, pairs: true, stake: 100, ...more }));
      return m;
    });
    const gameId = new ObjectId().toHexString();
    const ids = accounts.map((a) => a.userId);
    expect(await store.escrow.hold({ room: r.code, gameId, userIds: ids, amount: 100 })).toEqual([]);
    r.start(people[0].id, gameId, new Map(ids.map((id) => [id, 100])));
    return { r, people, ids };
  }
  /** long enough to count for stats, missions and rivals */
  const counted = (rec: GameRecord): GameRecord => ({ ...rec, startedAt: new Date(Date.now() - 5 * 60_000) });

  it('everyone pays in; both partners of the winning seat split the pot and get the win', async () => {
    const { r, people, ids } = await staked(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, b, c, d] = people.map((m) => m.id);
    expect(r.view(a).sides).toEqual([[a, c], [b, d]]);
    // Ravi's seat walks out, Kabir last: Asha & Meena win
    r.removeMember(b);
    r.removeMember(d);
    expect(r.plugged!.over).toBe(true);
    const results = await store.games.save(counted(r.snapshot('finished')!));
    const change = (id: string) => results.find((x) => x.playerId === id)!.change;
    expect([change(a), change(c), change(b), change(d)]).toEqual([100, 100, -100, -100]);
    // a game that counts also pays each person's daily games reward and any mission it finished
    const bonus = (id: string) => {
      const x = results.find((y) => y.playerId === id)!;
      return x.bonus + x.missionsDone.reduce((sum, d) => sum + d.coins, 0);
    };
    expect(await Promise.all(ids.map(coinsOf))).toEqual([1100 + bonus(a), 900 + bonus(b), 1100 + bonus(c), 900 + bonus(d)]);
    const [sa, sb, sc] = await Promise.all([statsOf(ids[0]), statsOf(ids[1]), statsOf(ids[2])]);
    expect([sa.wins, sc.wins, sb.wins]).toEqual([1, 1, 0]);
    expect([sa.gamesPlayed, sc.gamesPlayed, sb.losses]).toEqual([1, 1, 1]);
    // partners are never each other's rivals; the two seats are
    const tallies = await mongo.db(DB).collection('rival_tallies').find({}).toArray();
    const pairOf = (x: string, y: string) => tallies.some((t) => [String(t.a), String(t.b)].sort().join() === [x, y].sort().join());
    expect(pairOf(ids[0], ids[2])).toBe(false);
    expect(pairOf(ids[1], ids[3])).toBe(false);
    expect(pairOf(ids[0], ids[1])).toBe(true);
    // the saved game keeps each person, with their seat's side
    const doc = await mongo.db(DB).collection('games').findOne({ _id: new ObjectId(r.gameId) });
    expect((doc!.players as { name: string; side?: number; won: boolean }[]).map((p) => [p.name, p.side, p.won])).toEqual([
      ['Asha', 0, true],
      ['Meena', 0, true],
      ['Ravi', 1, false],
      ['Kabir', 1, false],
    ]);
  });

  it('a partner who walked out pays and never wins; the partner who stayed takes the pot', async () => {
    const { r, people, ids } = await staked(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, b, c, d] = people.map((m) => m.id);
    r.removeMember(c);
    r.removeMember(b);
    r.removeMember(d);
    const results = await store.games.save(r.snapshot('finished')!);
    const change = (id: string) => results.find((x) => x.playerId === id)!.change;
    expect([change(a), change(c), change(b), change(d)]).toEqual([300, -100, -100, -100]);
    expect(await Promise.all(ids.map(coinsOf))).toEqual([1300, 900, 900, 900]);
  });

  it('a removed partner gets their stake back; a bot partner adds nothing to the pot', async () => {
    const { r, people, ids } = await staked(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, b, c, d] = people.map((m) => m.id);
    // a staked table refuses the host's kick mid-game; an admin's remove is the same kick
    expect(() => r.hostKick(a, c)).toThrow("On staked and ranked tables the host can't remove a player mid-game");
    r.adminRemove(c);
    r.removeMember(b);
    r.removeMember(d);
    const results = await store.games.save(r.snapshot('finished')!);
    const change = (id: string) => results.find((x) => x.playerId === id)!.change;
    // Meena removed: her stake goes back, the pot is the other three
    expect([change(a), change(c), change(b), change(d)]).toEqual([200, 0, -100, -100]);
    expect(await Promise.all(ids.map(coinsOf))).toEqual([1200, 900, 1000, 900]);
    // a bot partner: three stakes in the pot, split by the winning pair
    const withBot = new Room('PMBOT');
    const accs = await Promise.all(['Esha', 'Dev', 'Tara'].map((x) => account(x)));
    const [e, f, t] = accs.map((acc, i) => {
      const m = withBot.addMember(['Esha', 'Dev', 'Tara'][i], acc);
      m.games = ['nim'];
      m.hasPairs = true;
      if (i === 0) withBot.setConfig(m.id, parseConfig({ decks: 1, bluffRule: 'one', game: 'nim', pairs: true, stake: 100, botLevel: 'normal' }));
      return m;
    });
    const bot = withBot.addBot(e.id, 'Raju').bot;
    expect(withBot.view(e.id).sides).toEqual([[e.id, t.id], [f.id, bot.id]]);
    withBot.start(e.id, new ObjectId().toHexString());
    expect(withBot.potSeats()).toBe(3);
    withBot.removeMember(f.id);
    expect(withBot.plugged!.over).toBe(true);
    const rec = withBot.snapshot('finished')!;
    expect(rec.players.map((p) => p.memberId)).toEqual([e.id, t.id, f.id]);
    const res = await store.games.save(rec);
    expect(res.map((x) => x.change)).toEqual([50, 50, -100]);
    expect(await Promise.all(accs.map((x) => coinsOf(x.userId)))).toEqual([1050, 900, 1050]);
  });

  it('chess with a shared seat moves no ratings', async () => {
    const play = async (names: string[]) => {
      const r = new Room(`PC${names.length}`);
      const accs = await Promise.all(names.map((x) => account(x)));
      const people = accs.map((acc, i) => {
        const m = r.addMember(names[i], acc);
        m.games = ['chess'];
        m.hasPairs = true;
        if (i === 0) r.setConfig(m.id, parseConfig({ decks: 1, bluffRule: 'one', game: 'chess', pairs: true, opts: { rated: 'yes', time: '5+0' } }));
        return m;
      });
      r.start(people[0].id);
      const g = chessOf(r)!;
      const mod = moduleOf('chess');
      mod.move(g, g.colors.w, { type: 'move', uci: 'e2e4', ply: 0 });
      mod.move(g, g.colors.b, { type: 'move', uci: 'e7e5', ply: 1 });
      // either partner gives up for the seat
      mod.move(g, r.seatOf(people.at(-1)!.id), { type: 'resign' });
      return { finish: chessFinishOf(r, g), r };
    };
    const solo = await play(['Asha', 'Ravi']);
    expect(solo.finish.rated).toBe(true);
    expect((await store.chess.settle(solo.finish)).diff).not.toBeNull();
    const shared = await play(['Asha', 'Ravi', 'Meena']);
    expect(shared.finish.rated).toBe(false);
    expect([shared.finish.players.w.name, shared.finish.players.b.name].sort()).toEqual(['Asha & Meena', 'Ravi']);
    expect((await store.chess.settle(shared.finish)).diff).toBeNull();
  });
});
