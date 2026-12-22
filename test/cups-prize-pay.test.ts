// Cup prizes paid to accounts (needs MongoDB): a whole cup over sockets, once only, the day's limit, and prizes a restart cut short.
import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import type { createBluffServer } from '../src/server.js';
import { coinLedger } from '../src/services/coinLedger.js';
import type { Store } from '../src/services/store.js';
import { CUP_PRIZE_DAILY, type CupPrizeEvent, type CupView, type MyCupsResponse } from '../src/types.js';
import { cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_prize_${Date.now()}`;

describe.skipIf(!MONGO)('cup prizes', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let mongo: MongoClient;
  const players: Player[] = [];
  let n = 0;
  const join = async (name: string) => {
    const p = await player(url, server.app, `${name.toLowerCase()}${++n}`, name);
    players.push(p);
    return p;
  };
  const users = () => mongo.db(DB).collection('users');
  const coins = async (p: Player) => (await users().findOne({ _id: new ObjectId(p.id) }))!.coins as number;
  /** plays one match; the loser gives up */
  const beat = async (cup: CupView, winner: Player, loser: Player) => {
    const m = matchOf(await fresh(winner, cup.code), winner.id, loser.id);
    for (const p of [winner, loser]) expect((await send(p, 'cup:play', { id: cup.id, match: m.id })).error).toBeUndefined();
    await until(() => winner.state?.phase === 'playing' && loser.state?.phase === 'playing', 3000, 'auto start');
    expect((await send(loser, 'room:lobby')).ok).toBe(true);
    await until(() => winner.cup?.matches.find((x) => x.id === m.id)?.status === 'done', 4000, 'match done');
  };
  /** three players: b beats c in the semi-final, a beats b in the final */
  const play3 = async (a: Player, b: Player, c: Player) => {
    const cup = await lobby(a, [b, c], cupRules({ draw: 'host' }));
    expect((await send(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    await beat(cup, b, c);
    await beat(cup, a, b);
    await until(() => a.cup?.id === cup.id && !!a.cup.prizes?.length && a.cup.prizes.every((p) => p.state !== 'due'), 4000, 'prizes settled');
    return a.cup!;
  };
  const mine = async (p: Player) => (await request(server.app).get('/api/me/cups').set('Authorization', `Bearer ${p.token}`).expect(200)).body as MyCupsResponse;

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

  it('pays the top three of a finished cup, takes nothing to enter, tells their apps, and stops at the daily limit', async () => {
    const [a, b, c] = [await join('Asha'), await join('Bina'), await join('Chetan')];
    const seen: CupPrizeEvent[] = [];
    a.socket.on('cup:prize', (e: CupPrizeEvent) => seen.push(e));
    const before = await Promise.all([a, b, c].map(coins));
    const cup = await play3(a, b, c);
    expect(cup.prizes).toEqual([
      { id: a.id, place: 1, coins: 17_000, state: 'paid' },
      { id: b.id, place: 2, coins: 8_500, state: 'paid' },
      { id: c.id, place: 3, coins: 4_500, state: 'paid' },
    ]);
    expect(cup).not.toHaveProperty('prizeDue');
    expect(await Promise.all([a, b, c].map(coins))).toEqual([before[0] + 17_000, before[1] + 8_500, before[2] + 4_500]);
    expect(seen).toEqual([{ cupId: cup.id, code: cup.code, name: 'Test\'s Cup', place: 1, coins: 17_000, paid: true }]);
    expect(coinLedger.unflushed().get(istDay())?.in.cup_prize).toBe(30_000);
    const list = await mine(a);
    expect(list.prizesToday).toBe(1);
    expect(list.cups[0]).toMatchObject({ won: 17_000, prizeSides: 3 });

    for (let i = 1; i < CUP_PRIZE_DAILY; i++) await play3(a, b, c);
    const full = await coins(a);
    expect(full).toBe(before[0] + CUP_PRIZE_DAILY * 17_000);
    const extra = await play3(a, b, c);
    expect(extra.prizes?.every((p) => p.state === 'limit')).toBe(true);
    expect(await coins(a)).toBe(full);
    expect(seen.at(-1)).toMatchObject({ paid: false });
    expect((await mine(a)).cups[0]).not.toHaveProperty('won');
  }, 60_000);

  it('one cup pays an account once, even with many tries at the same moment; the next day pays again', async () => {
    const p = await join('Dev');
    const before = await coins(p);
    const day = new Date('2026-12-20T10:00:00Z');
    const res = await Promise.all(Array.from({ length: 8 }, () => store.cups.payPrize(p.id, 'cupx', 500, day)));
    expect(res.filter((r) => r === 'paid')).toHaveLength(1);
    expect(await coins(p)).toBe(before + 500);
    // different cups at the same moment still stop at the limit
    const many = await Promise.all(Array.from({ length: 6 }, (_, i) => store.cups.payPrize(p.id, `cup${i}`, 500, day)));
    expect(many.filter((r) => r === 'paid')).toHaveLength(CUP_PRIZE_DAILY - 1);
    expect(await store.cups.payPrize(p.id, 'next', 500, new Date('2026-12-21T10:00:00Z'))).toBe('paid');
    expect(await store.cups.payPrize('000000000000000000000000', 'cupx', 500, day)).toBe('gone');
  });

  it('a cup the host ends pays nobody; prizes a restart cut short are paid at boot, once', async () => {
    const [a, b, c] = [await join('Esha'), await join('Farah'), await join('Gita')];
    const cup = await lobby(a, [b, c], cupRules());
    await send(a, 'cup:start', { id: cup.id });
    await send(a, 'cup:end', { id: cup.id });
    expect((await fresh(a, cup.code)).prizes).toBeUndefined();

    const done = await play3(a, b, c);
    const paid = await coins(a);
    // as if the server stopped before 2nd place was paid
    await users().updateOne({ _id: new ObjectId(b.id) }, { $inc: { coins: -8_500 }, $set: { cupPrizes: [] } });
    const low = await coins(b);
    await mongo.db(DB).collection<{ _id: string }>('cups').updateOne({ _id: done.id }, { $set: { prizeDue: true, 'prizes.$[].state': 'due' } });
    const second = await startServer(DB, undefined, store);
    try {
      for (let i = 0; i < 100 && (await coins(b)) === low; i++) await wait(20);
      expect(await coins(b)).toBe(low + 8_500);
      expect(await coins(a)).toBe(paid);
      for (let i = 0; i < 100 && (await store.cups.load(done.id))?.prizeDue; i++) await wait(20);
      expect((await store.cups.load(done.id))?.prizes?.map((p) => p.state)).toEqual(['paid', 'paid', 'paid']);
    } finally {
      second.server.close();
    }
  }, 60_000);
});
