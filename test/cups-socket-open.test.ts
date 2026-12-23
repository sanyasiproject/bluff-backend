// Open cups, start times, the finish prize and friends' cups on a real server (needs MongoDB), on the tests' fast clock: one minute is FAST.minuteMs.
import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import { CUP_FINISH_DAILY, CUP_FINISH_PRIZE, CUP_PRIZE_DAILY, type CupCallEvent, type CupMatchView, type CupSettings, type CupSoonEvent, type CupView, type MyCupsResponse } from '../src/types.js';
import { befriend, cupRules, dropDb, FAST, fresh, lobby, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_open_${Date.now()}`;
const MINUTE = FAST.minuteMs!;
/** long enough for a game to count (15 of the cup's seconds) */
const REAL_MS = Math.ceil((MINUTE / 60) * 20);

describe.skipIf(!MONGO)('open cups and start times', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let mongo: MongoClient;
  const players: Player[] = [];
  let n = 0;
  const join = async (name: string) => {
    const p = await player(url, server.app, `${name.toLowerCase()}${++n}`, name, ['uttt', 'nava', 'ludo', 'chess']);
    players.push(p);
    return p;
  };
  const coins = async (p: Player) => (await mongo.db(DB).collection('users').findOne({ _id: new ObjectId(p.id) }))!.coins as number;
  const mine = async (p: Player) => (await request(server.app).get('/api/me/cups').set('Authorization', `Bearer ${p.token}`).expect(200)).body as MyCupsResponse;
  /** an open cup's rules: Navakankari for 2, open for this many of the tests' minutes */
  const evening = (minutes = 200, over: Partial<CupSettings> = {}): CupSettings =>
    cupRules({ format: 'open', maxSides: 16, leagueSize: 4, turnUpMin: 3, games: { mode: 'one', list: [{ game: 'nava' }] }, closeAt: Date.now() + minutes * MINUTE, ...over });
  const make = async (host: Player, settings: CupSettings, others: Player[] = []) => {
    const res = await send(host, 'cup:create', { settings });
    expect(res.error).toBeUndefined();
    for (const p of others) expect((await send(p, 'cup:join', { code: res.cup!.code })).error).toBeUndefined();
    return (await fresh(host, res.cup!.code))!;
  };
  const want = (p: Player, cup: CupView, on = true) => send(p, 'cup:queue', { id: cup.id, on });
  /** the game these two have now */
  const gameOf = async (p: Player, q: Player, cup: CupView): Promise<CupMatchView> => {
    const has = (c: CupView | null) => c?.matches.find((m) => m.status !== 'done' && [p, q].every((x) => m.slots.some((s) => s.side === x.id)));
    await until(() => !!has(p.cup), 3000, 'a game made');
    return has(p.cup)!;
  };
  /** both take their seats and the game starts */
  const sit = async (p: Player, q: Player, cup: CupView) => {
    const m = await gameOf(p, q, cup);
    for (const x of [p, q]) expect((await send(x, 'cup:play', { id: cup.id, match: m.id })).error).toBeUndefined();
    await until(() => [p, q].every((x) => x.state?.phase === 'playing' && x.state.cupMatch?.matchId === m.id), 3000, 'the game starts');
    return m;
  };
  /** one whole game: both ask for it, the loser resigns after a real while */
  const beat = async (winner: Player, loser: Player, cup: CupView, ms = REAL_MS) => {
    for (const p of [winner, loser]) expect((await want(p, cup)).error).toBeUndefined();
    const m = await sit(winner, loser, cup);
    await wait(ms);
    expect((await send(loser, 'game:move', { kind: 'nava', move: { type: 'resign' } })).ok).toBe(true);
    await until(() => winner.cup?.matches.find((x) => x.id === m.id)?.status === 'done', 3000, 'the game counts');
    return m.id;
  };
  const row = (cup: CupView | null, p: Player) => cup!.tables.league.find((r) => r.side === p.id)!;

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
    mongo = await new MongoClient(MONGO!).connect();
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
    await mongo?.close();
  }, 60_000);

  it('is on at once, takes people any time, seats whoever is free, and pays the top three and everyone who finished when it closes', async () => {
    const [a, b, c, d] = [await join('Asha'), await join('Bina'), await join('Chetan'), await join('Dev')];
    const before = await Promise.all([a, b, c, d].map(coins));
    const calls: CupCallEvent[] = [];
    b.socket.on('cup:call', (e: CupCallEvent) => calls.push(e));
    const cup = await make(a, evening(60), [b]);
    expect(cup).toMatchObject({ status: 'running', waiting: [], closed: false });
    expect(cup).not.toHaveProperty('closing');
    // nobody is free: the others hear that someone wants a game
    await want(a, cup);
    expect((await fresh(a, cup.code)).waiting).toEqual([{ id: a.id, at: expect.any(Number) }]);
    await until(() => calls.length === 1, 1000, 'the call');
    expect(calls[0]).toMatchObject({ code: cup.code, fromName: 'Asha' });
    await want(a, cup, false);
    expect((await fresh(a, cup.code)).waiting).toEqual([]);

    await beat(a, b, cup);
    // two more join while it is on
    for (const p of [c, d]) expect((await send(p, 'cup:join', { code: cup.code })).cup?.status).toBe('running');
    await beat(a, c, cup);
    await beat(a, d, cup);
    await beat(b, c, cup);
    await beat(b, d, cup);
    await beat(c, d, cup);
    expect(row(a.cup, a)).toMatchObject({ played: 3, won: 3, points: 9, real: 3, rank: 1 });
    expect(row(a.cup, d)).toMatchObject({ played: 3, points: 0, real: 3 });
    expect((await mine(a)).cups[0]).toMatchObject({ format: 'open', kind: 'open', sides: 4, prizeSides: 4, waiting: 0, closeAt: cup.settings.closeAt });

    await until(() => a.cup?.status === 'done' && !!a.cup.prizes?.every((p) => p.state !== 'due'), 8000, 'closing and prizes');
    expect(a.cup!.championId).toBe(a.id);
    expect(a.cup!.prizes).toEqual([
      { id: a.id, place: 1, coins: 20_000, state: 'paid' },
      { id: b.id, place: 2, coins: 10_000, state: 'paid' },
      { id: c.id, place: 3, coins: 5_000, state: 'paid' },
      { id: d.id, place: 0, coins: CUP_FINISH_PRIZE, state: 'paid' },
    ]);
    expect(await Promise.all([a, b, c, d].map(coins))).toEqual([before[0] + 20_000, before[1] + 10_000, before[2] + 5_000, before[3] + CUP_FINISH_PRIZE]);
    expect((await send(d, 'cup:queue', { id: cup.id, on: true })).error).toBe('This cup is over');
    expect((await mine(a)).trophies[0]).toMatchObject({ kind: 'open', players: 4, wins: 3 });
  }, 30_000);

  it('drops a game someone does not come to: no points for anyone, and who came is first in line again', async () => {
    const [a, b, c] = [await join('Esha'), await join('Farah'), await join('Gita')];
    const cup = await make(a, evening(), [b, c]);
    await want(a, cup);
    await want(b, cup);
    const m = await gameOf(a, b, cup);
    expect((await want(a, cup)).error).toBe('You already have a game in this cup');
    expect((await send(a, 'cup:play', { id: cup.id, match: m.id })).error).toBeUndefined();
    await until(() => a.cup?.matches.find((x) => x.id === m.id)?.status === 'done', 3000, 'the game is dropped');
    const now = await fresh(a, cup.code);
    expect(now.matches.find((x) => x.id === m.id)).toMatchObject({ absent: [b.id], result: { how: 'void' } });
    expect(now.waiting?.map((w) => w.id)).toEqual([a.id]);
    expect(now.tables.league.every((r) => r.points === 0 && r.played === 0)).toBe(true);
    // the next person free gets the one who waited
    await want(c, cup);
    expect((await gameOf(c, a, cup)).id).not.toBe(m.id);
  }, 20_000);

  it('a game over at once gives nothing; a walk-out after a real while gives the win, but is no real game for who left', async () => {
    const [a, b] = [await join('Hari'), await join('Indu')];
    const cup = await make(a, evening(), [b]);
    await beat(a, b, cup, 0);
    expect(row(a.cup, a)).toMatchObject({ played: 0, points: 0 });
    for (const p of [a, b]) await want(p, cup);
    const m = await sit(a, b, cup);
    await wait(REAL_MS);
    expect((await send(b, 'room:lobby')).ok).toBe(true);
    await until(() => a.cup?.matches.find((x) => x.id === m.id)?.status === 'done', 3000, 'the walk-out counts');
    expect(row(a.cup, a)).toMatchObject({ played: 1, won: 1, points: 3, real: 1 });
    expect(row(a.cup, b)).toMatchObject({ played: 1, points: 0, real: 0 });
  }, 20_000);

  it('people leave and come back with their points; someone the host takes out stays out; nobody can give points away', async () => {
    const [a, b, c] = [await join('Jaya'), await join('Kabir'), await join('Leela')];
    const cup = await make(a, evening(), [b, c]);
    await beat(b, c, cup);
    expect((await send(b, 'cup:leave', { id: cup.id })).ok).toBe(true);
    expect((await send(b, 'cup:join', { code: cup.code })).error).toBeUndefined();
    let now = await fresh(b, cup.code);
    expect(now.entrants.filter((e) => e.id === b.id)).toEqual([expect.objectContaining({ left: false })]);
    expect(row(now, b)).toMatchObject({ points: 3, rank: 1 });
    // a game made but not started is dropped when one of them leaves
    await want(b, cup);
    await want(c, cup);
    const m = await gameOf(b, c, cup);
    expect((await send(a, 'cup:host', { id: cup.id, match: m.id, action: 'walkover', side: b.id })).error).toBe('An open cup makes its own games');
    expect((await send(b, 'cup:remove', { id: cup.id, entrant: c.id })).error).toBe('Only the host can do that');
    expect((await send(a, 'cup:remove', { id: cup.id, entrant: c.id })).ok).toBe(true);
    now = await fresh(b, cup.code);
    expect(now.matches.find((x) => x.id === m.id)?.result?.how).toBe('void');
    expect(now.waiting?.map((w) => w.id)).toEqual([b.id]);
    expect((await send(c, 'cup:join', { code: cup.code })).error).toBe('The host took you out of this cup');
    expect((await send(c, 'cup:queue', { id: cup.id, on: true })).error).toBe("You're not in this cup");
    // the last one out ends it
    await send(a, 'cup:leave', { id: cup.id });
    expect((await fresh(b, cup.code)).hostId).toBe(b.id);
    await send(b, 'cup:leave', { id: cup.id });
    expect((await fresh(a, cup.code)).status).toBe('ended');
  }, 20_000);

  it('closing time: games on still count, new ones are refused, and one that goes on far too long does not count', async () => {
    const [a, b] = [await join('Mohan'), await join('Nila')];
    const cup = await make(a, evening(20), [b]);
    for (const p of [a, b]) await want(p, cup);
    const m = await sit(a, b, cup);
    await until(() => !!a.cup?.feed.some((f) => /Time is up/.test(f.text)), 5000, 'closing time');
    expect(a.cup!.status).toBe('running');
    const late = await join('Omar');
    expect((await send(late, 'cup:join', { code: cup.code })).error).toBe('This cup has closed');
    await until(() => a.cup?.status === 'done', 4000, 'the long game is dropped');
    expect(a.cup!.matches.find((x) => x.id === m.id)?.result?.how).toBe('void');
    expect(a.cup).toMatchObject({ championId: null });
    expect(a.cup!.feed[0].text).toMatch(/Nobody won/);
    await until(() => a.state?.phase === 'lobby' || a.state === null || a.kicked.length > 0, 3000, 'the room stops');
    // the same rules again: open as long as this one was
    const next = await send(a, 'cup:again', { id: cup.id });
    expect(next.cup).toMatchObject({ status: 'running', settings: { format: 'open', startAt: null } });
    expect(next.cup!.settings.closeAt! - next.cup!.createdAt).toBeGreaterThanOrEqual(20 * MINUTE - 100);
  }, 20_000);

  it('the meeting time: everyone in the cup hears about it before and when it comes', async () => {
    const [a, b] = [await join('Pooja'), await join('Qasim')];
    const soon: CupSoonEvent[] = [];
    b.socket.on('cup:soon', (e: CupSoonEvent) => soon.push(e));
    const at = Date.now() + 18 * MINUTE;
    const cup = await make(a, evening(60, { startAt: at }), [b]);
    await until(() => soon.length === 1, 2000, 'the reminder');
    expect(Date.now()).toBeLessThan(at);
    expect(soon[0]).toEqual({ cupId: cup.id, code: cup.code, name: cup.settings.name, at, open: true });
    await until(() => soon.length === 2, 5000, 'the meeting');
    expect(Date.now()).toBeGreaterThanOrEqual(at);
  }, 20_000);

  it('a cup with a start time starts by itself; short of players it waits, and goes soon after enough have joined', async () => {
    const [a, b, c, d] = [await join('Ravi'), await join('Sita'), await join('Tara'), await join('Uma')];
    const at = Date.now() + 16 * MINUTE;
    const cup = await make(a, cupRules({ startAt: at }), [b, c]);
    expect(cup).toMatchObject({ status: 'lobby', goAt: at });
    await until(() => a.cup?.status === 'running', 5000, 'the start');
    expect(Date.now()).toBeGreaterThanOrEqual(at);

    // a points table with a final needs three: only two are here when the time comes
    const at2 = Date.now() + 2 * MINUTE;
    const two = await make(d, cupRules({ format: 'league', playoff: 'final', rounds: 1, startAt: at2 }), [b]);
    await until(() => !!d.cup?.feed.some((f) => /1 more player and it starts/.test(f.text)), 3000, 'the wait');
    expect(d.cup).toMatchObject({ status: 'lobby', goAt: null });
    await send(c, 'cup:join', { code: two.code });
    const now = await fresh(d, two.code);
    expect(now.goAt).toBeGreaterThan(Date.now() - 50);
    await until(() => d.cup?.status === 'running', 3000, 'the late start');
  }, 20_000);

  it('refuses times that make no sense, and an older app that sends none makes the cup it always did', async () => {
    const a = await join('Veer');
    const bad = async (s: CupSettings) => (await send(a, 'cup:create', { settings: s })).error;
    expect(await bad(evening(5))).toMatch(/20 minutes or more/);
    expect(await bad({ ...evening(), closeAt: undefined })).toBe('Pick when the cup closes');
    expect(await bad(cupRules({ startAt: Date.now() - 10 * MINUTE }))).toMatch(/still to come/);
    expect(await bad(cupRules({ startAt: 'soon' as unknown as number }))).toMatch(/still to come/);
    const old = await make(a, cupRules());
    expect(old).toMatchObject({ status: 'lobby', settings: { startAt: null, closeAt: null, findable: true } });
    expect((await send(a, 'cup:settings', { id: old.id, settings: evening() })).error).toBe('An open cup is made new. Create one instead');
    expect((await send(a, 'cup:queue', { id: old.id, on: true })).error).toBe('Play now is for open cups');
  }, 20_000);

  it("friends' cups show on my Home until I join, they fill up or the host hides them; strangers' cups never do", async () => {
    const [host, friend, stranger] = [await join('Wasim'), await join('Xena'), await join('Yash')];
    await befriend(server.app, host, friend);
    let told = 0;
    friend.socket.on('cup:friends', () => told++);
    const cup = await make(host, cupRules({ startAt: Date.now() + 100 * MINUTE }));
    await until(() => told === 1, 1000, 'the news');
    const hidden = await make(host, cupRules({ findable: false }));
    const list = (await mine(friend)).friends!;
    expect(list.map((c) => c.code)).toEqual([cup.code]);
    expect(list[0]).toMatchObject({ mine: null, startAt: cup.settings.startAt, friend: { name: 'Wasim' } });
    expect((await mine(stranger)).friends).toEqual([]);
    expect((await mine(host)).friends).toEqual([]);
    await send(friend, 'cup:join', { code: cup.code });
    const after = await mine(friend);
    expect(after.friends).toEqual([]);
    expect(after.cups.map((c) => c.code)).toEqual([cup.code]);
    expect(hidden.settings.findable).toBe(false);
    expect(told).toBe(1);
  }, 20_000);

  it('the finish prize has its own daily limit and never uses up a top prize', async () => {
    const p = await join('Zoya');
    const before = await coins(p);
    const day = new Date('2026-12-20T10:00:00Z');
    const paid = await Promise.all(Array.from({ length: 6 }, (_, i) => store.cups.payPrize(p.id, `f${i}`, CUP_FINISH_PRIZE, day, true)));
    expect(paid.filter((r) => r === 'paid')).toHaveLength(CUP_FINISH_DAILY);
    const top = await Promise.all(Array.from({ length: 6 }, (_, i) => store.cups.payPrize(p.id, `t${i}`, 500, day)));
    expect(top.filter((r) => r === 'paid')).toHaveLength(CUP_PRIZE_DAILY);
    expect(await coins(p)).toBe(before + CUP_FINISH_DAILY * CUP_FINISH_PRIZE + CUP_PRIZE_DAILY * 500);
    expect(await store.cups.prizesToday(p.id, day)).toBe(CUP_PRIZE_DAILY);
  });
});
