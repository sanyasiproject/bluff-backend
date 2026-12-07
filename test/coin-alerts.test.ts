import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditDoc, Collections, GameDoc, GamePlayerDoc } from '../src/db/documents.js';
import { createBluffServer } from '../src/server.js';
import { COIN_ALERT_RULES, CoinAlertService } from '../src/services/coinAlerts.js';
import { createStore, type Store } from '../src/services/store.js';
import type { CoinAlert, CoinAlertsReport, GameConfig } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_alerts_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-alerts';
const DAY_MS = 86_400_000;

type Seat = { id: ObjectId | null; d: number; bot?: boolean; guest?: boolean; bet?: number; bonus?: number };

describe.skipIf(!MONGO)('coin farming alerts', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let cols: Collections;
  let adminToken = '';
  let userToken = '';
  const ids = new Map<string, ObjectId>();
  const now = new Date();
  let report: CoinAlertsReport;

  const account = async (name: string) => {
    const _id = new ObjectId();
    await cols.users.insertOne({ _id, username: name.toLowerCase(), displayName: name, passwordHash: 'x', role: 'user', coins: 1000, stats: {} as never, createdAt: new Date(now.getTime() - 60 * DAY_MS), lastLoginAt: null });
    ids.set(name, _id);
    return _id;
  };
  const id = (name: string) => ids.get(name)!;
  /** one saved game; d is each seat's stake change */
  const game = (seats: Seat[], opts: { stake?: number; daysAgo?: number; status?: GameDoc['status'] } = {}): GameDoc => {
    const endedAt = new Date(now.getTime() - (opts.daysAgo ?? 1) * DAY_MS);
    const players = seats.map((s, i): GamePlayerDoc => ({
      userId: s.id, name: `p${i}`, guest: s.guest ?? false, bot: s.bot ?? false, place: i + 1, won: s.d > 0, loser: s.d < 0, kicked: false,
      coinChange: s.d, bonus: s.bonus ?? 0, ...(s.bet ? { betChange: s.bet } : {}), stats: {} as never,
    }));
    return {
      _id: new ObjectId(), roomCode: 'ABCD', config: {} as GameConfig, status: opts.status ?? 'finished', startedAt: new Date(endedAt.getTime() - 600_000), endedAt,
      durationSec: 600, stake: opts.stake ?? 1000, pot: 0, players, winnerName: null, loserName: null, awards: [],
    };
  };
  /** a friend gift as UserService.giftCoins writes it: a line on each side */
  const gift = (from: ObjectId, to: ObjectId, amount: number, daysAgo = 1): AuditDoc[] => {
    const createdAt = new Date(now.getTime() - daysAgo * DAY_MS);
    return [
      { _id: new ObjectId(), action: 'gift', targetUserId: from, byUserId: from, via: 'player', amount: -amount, balanceAfter: 0, createdAt },
      { _id: new ObjectId(), action: 'gift', targetUserId: to, byUserId: from, via: 'player', amount, balanceAfter: 0, createdAt },
    ];
  };
  const named = (kind: CoinAlert['kind'], alerts = report.alerts) => alerts.filter((a) => a.kind === kind);

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    cols = store.users['cols'];
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000, limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    const reg = (username: string) => request(server.app).post('/api/auth/register').send({ username, password: 'secret-pass-1', displayName: username });
    adminToken = (await reg('alert_boss')).body.token;
    userToken = (await reg('alert_player')).body.token;
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'alert_boss' }).expect(200);

    for (const n of ['Feeder', 'Farmer', 'Ravi', 'Asha', 'Slow1', 'Slow2', 'Old1', 'Old2', 'Shark', 'Funnel', 'GiverA', 'GiverB', 'GiverC', 'Swap1', 'Swap2', 'Gifty']) await account(n);
    for (let i = 0; i < 8; i++) await account(`Mark${i}`);
    for (let i = 0; i < 10; i++) await account(`Crowd${i}`);
    const games: GameDoc[] = [];
    // pair farming: Feeder loses 1,000 to Farmer in 10 two-seat games
    for (let i = 0; i < 10; i++) games.push(game([{ id: id('Feeder'), d: -1000 }, { id: id('Farmer'), d: 1000 }]));
    // normal: Ravi and Asha trade wins over 10 games
    for (let i = 0; i < 10; i++) games.push(game([{ id: id('Ravi'), d: i % 2 ? 500 : -500 }, { id: id('Asha'), d: i % 2 ? -500 : 500 }]));
    // one way but too few games
    for (let i = 0; i < 5; i++) games.push(game([{ id: id('Slow1'), d: -1000 }, { id: id('Slow2'), d: 1000 }]));
    // one way and many games, but older than the window, or stopped early
    for (let i = 0; i < 10; i++) games.push(game([{ id: id('Old1'), d: -1000 }, { id: id('Old2'), d: 1000 }], { daysAgo: 9 }));
    for (let i = 0; i < 10; i++) games.push(game([{ id: id('Old1'), d: -1000 }, { id: id('Old2'), d: 1000 }], { status: 'ended_early' }));
    // unusual gains: Shark wins 6,000 from a different person each game, plus bets
    for (let i = 0; i < 4; i++) games.push(game([{ id: id('Shark'), d: 5000, bet: 1000 }, { id: id(`Mark${i}`), d: -5000, bet: -1000 }], { stake: 5000 }));
    // bots and guests never show: a bot and a guest win big at a table with Mark4
    for (let i = 0; i < 10; i++) games.push(game([{ id: null, d: 50_000, bot: true }, { id: null, d: 0, guest: true }, { id: id('Mark4'), d: -1000 }]));
    // the crowd: small even games
    for (let i = 0; i < 10; i += 2) games.push(game([{ id: id(`Crowd${i}`), d: 200 }, { id: id(`Crowd${i + 1}`), d: -200 }], { stake: 250 }));
    // a 3-seat game: the winner's share of each loser
    games.push(game([{ id: id('Mark5'), d: 2000 }, { id: id('Mark6'), d: -1000 }, { id: id('Mark7'), d: -1000 }]));
    await cols.games.insertMany(games);

    // gift funnelling: Funnel gets 400 from each of three friends and gives nothing back
    const audit: AuditDoc[] = [...gift(id('GiverA'), id('Funnel'), 400), ...gift(id('GiverB'), id('Funnel'), 400), ...gift(id('GiverC'), id('Funnel'), 400)];
    // normal: friends swapping gifts both ways, and one small one-way gift
    audit.push(...gift(id('Swap1'), id('Swap2'), 600), ...gift(id('Swap2'), id('Swap1'), 500), ...gift(id('GiverA'), id('Gifty'), 100));
    // old gifts are outside the window
    audit.push(...gift(id('GiverB'), id('Gifty'), 700, 8), ...gift(id('GiverC'), id('Gifty'), 700, 8));
    // an admin's coins are not a friend gift
    audit.push({ _id: new ObjectId(), action: 'coins', targetUserId: id('Gifty'), byUserId: null, via: 'api_key', amount: 50_000, createdAt: now });
    await cols.audit.insertMany(audit);

    report = await new CoinAlertService(cols).report(now);
  });
  afterAll(async () => {
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  it('is for admins only', async () => {
    expect((await request(server.app).get('/api/admin/alerts')).status).toBe(401);
    expect((await request(server.app).get('/api/admin/alerts').set('Authorization', `Bearer ${userToken}`)).status).toBe(403);
    const res = await request(server.app).get('/api/admin/alerts').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect((res.body as CoinAlertsReport).rules).toEqual(COIN_ALERT_RULES);
  });

  it('pair farming: fires on many one-way staked games, not on even pairs, few games, old or stopped games', () => {
    const pairs = named('pair');
    expect(pairs).toEqual([
      { kind: 'pair', from: { id: id('Feeder').toHexString(), name: 'Feeder', username: 'feeder' }, to: { id: id('Farmer').toHexString(), name: 'Farmer', username: 'farmer' }, games: 10, net: 10_000, oneWay: 1 },
    ]);
    // old and stopped games are never read
    expect(report.scanned.games).toBe(10 + 10 + 5 + 4 + 10 + 5 + 1);
  });

  it('gift funnelling: fires on gifts mostly one way to one account, not on swaps, small gifts, old gifts or admin coins', () => {
    const funnels = named('funnel');
    expect(funnels).toHaveLength(1);
    const f = funnels[0] as Extract<CoinAlert, { kind: 'funnel' }>;
    expect(f.to.name).toBe('Funnel');
    expect(f).toMatchObject({ received: 1200, given: 0, givers: 3, oneWay: 1 });
    expect(f.from.map((p) => p.name).sort()).toEqual(['GiverA', 'GiverB', 'GiverC']);
    expect(report.scanned.gifts).toBe(6);
  });

  it('unusual gains: fires on a big net gain over the typical player, never for bots or guests', () => {
    const gains = named('gain') as Extract<CoinAlert, { kind: 'gain' }>[];
    expect(gains.map((g) => g.who.name)).toEqual(['Shark']);
    expect(gains[0]).toMatchObject({ net: 24_000, games: 4 });
    expect(gains[0].typical).toBeLessThan(COIN_ALERT_RULES.gainMin / COIN_ALERT_RULES.gainTimes);
    // Farmer's 10,000 is under the line; nobody but people with accounts is named
    const names = report.alerts.flatMap((a) => (a.kind === 'pair' ? [a.from, a.to] : a.kind === 'funnel' ? [a.to, ...a.from] : [a.who]));
    expect(names.every((p) => ids.has(p.name))).toBe(true);
  });

  it('a gain far above a rich crowd is not unusual: the typical player sets the bar', async () => {
    const rules = { ...COIN_ALERT_RULES, gainMin: 1000, gainTimes: 10 };
    const r = await new CoinAlertService(cols, rules).report(now);
    // the typical swing is 1,000, so with a low floor Farmer (+10,000) is flagged too, and Mark5 (+2,000) is not
    expect((named('gain', r.alerts) as Extract<CoinAlert, { kind: 'gain' }>[]).map((g) => g.who.name)).not.toContain('Mark5');
    expect((named('gain', r.alerts) as Extract<CoinAlert, { kind: 'gain' }>[]).map((g) => g.who.name)).toContain('Farmer');
    const strict = await new CoinAlertService(cols, { ...rules, gainTimes: 1e9 }).report(now);
    expect(named('gain', strict.alerts)).toEqual([]);
  });

  it('is cached for 5 minutes', async () => {
    const svc = new CoinAlertService(cols);
    const first = await svc.report(now);
    await cols.games.insertOne(game([{ id: id('Ravi'), d: -100_000 }, { id: id('Asha'), d: 100_000 }], { stake: 100_000 }));
    expect(await svc.report(new Date(now.getTime() + 60_000))).toBe(first);
    const later = await svc.report(new Date(now.getTime() + 6 * 60_000));
    expect(later).not.toBe(first);
    expect(later.alerts.some((a) => a.kind === 'gain' && a.who.name === 'Asha')).toBe(true);
  });

  it('stake funnelling: many new accounts each losing their stakes to one account', async () => {
    const young = async (name: string, daysOld: number) => {
      const _id = new ObjectId();
      await cols.users.insertOne({ _id, username: name.toLowerCase(), displayName: name, passwordHash: 'x', role: 'user', coins: 0, stats: {} as never, createdAt: new Date(now.getTime() - daysOld * DAY_MS), lastLoginAt: null });
      ids.set(name, _id);
      return _id;
    };
    for (const n of ['Hub', 'Hub2', 'Hub3', 'Spread']) await account(n);
    const games: GameDoc[] = [];
    // Hub: 4 alts a day or two old, one game each, all lost to Hub
    for (let i = 0; i < 4; i++) games.push(game([{ id: await young(`Alt${i}`, 2), d: -1000 }, { id: id('Hub'), d: 1000 }]));
    // Hub2: only 2 young accounts
    for (let i = 0; i < 2; i++) games.push(game([{ id: await young(`Two${i}`, 2), d: -1000 }, { id: id('Hub2'), d: 1000 }]));
    // Hub3: the losers were older than 7 days when they played
    for (let i = 0; i < 4; i++) games.push(game([{ id: await young(`Aged${i}`, 20), d: -1000 }, { id: id('Hub3'), d: 1000 }]));
    // new players who lose to many different people are not a funnel
    for (let i = 0; i < 4; i++) {
      const p = await young(`New${i}`, 3);
      for (let j = 0; j < 4; j++) games.push(game([{ id: p, d: -250 }, { id: id(j % 2 ? 'Spread' : `Crowd${j}`), d: 250 }], { stake: 250 }));
    }
    await cols.games.insertMany(games);
    const r = await new CoinAlertService(cols).report(new Date(now.getTime() + 60_000));
    const stakes = r.alerts.filter((a): a is Extract<CoinAlert, { kind: 'funnel' }> => a.kind === 'funnel' && a.via === 'stakes');
    expect(stakes.map((a) => a.to.name)).toEqual(['Hub']);
    expect(stakes[0]).toMatchObject({ received: 4000, given: 0, givers: 4, oneWay: 1 });
    expect(stakes[0].from.map((p) => p.name).sort()).toEqual(['Alt0', 'Alt1', 'Alt2', 'Alt3']);
    // gift funnels stay as they were
    expect(r.alerts.filter((a) => a.kind === 'funnel' && a.via !== 'stakes').map((a) => (a as Extract<CoinAlert, { kind: 'funnel' }>).to.name)).toEqual(['Funnel']);
  });
});
