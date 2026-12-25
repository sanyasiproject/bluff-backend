// The stake is at most 60% of the poorest person's coins, and accounts under 1,000 coins get rescue coins, 3 times a day.
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import { rescuesLeftOf } from '../src/services/rescue.js';
import { stakeCapFor, type RescuePaid } from '../src/types.js';
import { coinServer, MONGO, playOut, send, texts, until, type CoinServer, type Person } from './coins-helpers.js';

describe('the highest stake for a number of coins', () => {
  it('is the biggest one that fits in 60% of them', () => {
    expect([0, 83, 84, 833, 834, 1_000, 1_666, 1_667, 50_000, 1_666_666, 1_666_667].map(stakeCapFor)).toEqual([0, 0, 50, 250, 500, 500, 500, 1_000, 10_000, 500_000, 1_000_000]);
  });
});

describe('rescues left today', () => {
  it('starts again every day', () => {
    expect(rescuesLeftOf({})).toBe(3);
    expect(rescuesLeftOf({ rescueDay: istDay(), rescues: 2 })).toBe(1);
    expect(rescuesLeftOf({ rescueDay: istDay(), rescues: 3 })).toBe(0);
    expect(rescuesLeftOf({ rescueDay: '2020-01-01', rescues: 3 })).toBe(3);
  });
});

describe.skipIf(!MONGO)('with accounts', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('rescue_stake');
    await s.settings({ coins: { allFree: true } });
  });
  afterAll(() => s.close());

  const setCoins = (p: Person, coins: number, more: object = {}) => s.users.updateOne({ _id: new ObjectId(p.id) }, { $set: { coins, ...more } });
  const me = async (p: Person) => (await s.api().get('/api/me').set('Authorization', `Bearer ${p.token}`).expect(200)).body as { user: { coins: number; rescuesLeft: number }; rescue?: RescuePaid };

  describe('the stake', () => {
    it('comes down to what the poorest person allows, and everyone hears why', async () => {
      const [a, b] = [await s.person('Asha', 100_000), await s.person('Ravi', 10_000)];
      await s.room([a, b]);
      expect(await send(a, 'room:config', { ...a.state!.config, stake: 50_000 })).toEqual({ ok: true });
      await until(() => b.state?.config.stake === 5_000, 'the lower stake');
      expect(texts(b)).toContain('Stake lowered to 5,000: at most 60% of what Ravi has');
    });

    it('comes down when someone poorer sits down, and people stay ready; a watcher changes nothing', async () => {
      const [a, b, poor] = [await s.person('Asha', 100_000), await s.person('Ravi', 100_000), await s.person('Meena', 1_000)];
      const code = await s.room([a, b], { stake: 50_000 });
      await send(b, 'room:ready', { ready: true });
      await send(poor, 'room:join', { code, name: 'Meena', watch: true });
      await until(() => a.state?.watchers.length === 1, 'the watcher');
      expect(a.state!.config.stake).toBe(50_000);
      expect(await send(a, 'room:watch', { memberId: poor.state!.meId, watching: false })).toEqual({ ok: true });
      await until(() => a.state?.config.stake === 500, 'the lower stake');
      expect(a.state!.players.find((p) => p.name === 'Ravi')!.ready).toBe(true);
    });

    it('is off when someone has almost nothing', async () => {
      const [a, b] = [await s.person('Asha', 100_000), await s.person('Ravi', 60)];
      await s.room([a, b]);
      await send(a, 'room:config', { ...a.state!.config, stake: 50 });
      await until(() => texts(a).includes('No stake now: Ravi has too few coins'), 'the note');
      expect(a.state!.config.stake).toBe(0);
    });

    it('coins spent elsewhere: Start lowers it first, and the next tap starts', async () => {
      const [a, b] = [await s.person('Asha', 100_000), await s.person('Ravi', 10_000)];
      await s.room([a, b], { stake: 5_000 });
      await send(b, 'room:ready', { ready: true });
      await setCoins(b, 5_000);
      expect(await send(a, 'room:start')).toEqual({ ok: false, error: 'Stake lowered to 1,000: at most 60% of what Ravi has. Tap again to start' });
      expect(await s.coinsOf(a)).toBe(100_000);
      expect(await send(a, 'room:start')).toEqual({ ok: true });
      expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([99_000, 4_000]);
    });

    it('after a game the result keeps its stake, and Play again takes the lower one', async () => {
      const [a, b] = [await s.person('Asha', 10_000), await s.person('Ravi', 10_000)];
      await s.room([a, b], { stake: 5_000 });
      await send(b, 'room:ready', { ready: true });
      await send(a, 'room:start');
      await playOut(a, b);
      await until(() => !!a.state?.coinResults, 'the result');
      expect(a.state!.config.stake).toBe(5_000);
      expect(a.state!.nextStake).toBe(1_000);
      expect(await send(a, 'room:rematch')).toEqual({ ok: true });
      await until(() => a.state?.phase === 'playing', 'the next game');
      expect(a.state!.config.stake).toBe(1_000);
      expect((await s.coinsOf(a)) + (await s.coinsOf(b))).toBe(18_000);
    });
  });

  describe('rescue coins', () => {
    it('come under 1,000 coins, 3 times a day, and again the next day', async () => {
      const p = await s.person('Asha', 1_000);
      expect((await me(p)).rescue).toBeUndefined();
      for (const [had, left] of [[999, 2], [0, 1], [400, 0]]) {
        await setCoins(p, had);
        expect(await me(p)).toMatchObject({ user: { coins: had + 1_000, rescuesLeft: left }, rescue: { coins: 1_000, left } });
      }
      await setCoins(p, 10);
      expect((await me(p)).rescue).toBeUndefined();
      expect(await s.coinsOf(p)).toBe(10);
      await setCoins(p, 10, { rescueDay: '2020-01-01' });
      expect((await me(p)).rescue).toEqual({ coins: 1_000, left: 2 });
    });

    it('asked for many times at once: paid once', async () => {
      const p = await s.person('Asha', 0);
      const all = await Promise.all(Array.from({ length: 8 }, () => me(p)));
      expect(all.filter((r) => r.rescue)).toHaveLength(1);
      expect(await s.coinsOf(p)).toBe(1_000);
    });

    it('a stake still in a game is not lost yet: they come when it is', async () => {
      const [a, b] = [await s.person('Asha', 1_500), await s.person('Ravi', 1_500)];
      const heard: Record<string, RescuePaid[]> = { Asha: [], Ravi: [] };
      for (const p of [a, b]) p.socket.on('coins:rescue', (r: RescuePaid) => heard[p.name].push(r));
      const before = (await s.ledger()).rescue ?? 0;
      await s.room([a, b], { stake: 500 });
      await setCoins(a, 1_000);
      await setCoins(b, 1_000);
      await send(b, 'room:ready', { ready: true });
      expect(await send(a, 'room:start')).toEqual({ ok: true });
      expect((await me(a)).rescue).toBeUndefined();
      const winner = await playOut(a, b);
      const loser = winner === a ? b : a;
      await until(() => heard[loser.name].length === 1, 'the rescue');
      expect(heard[winner.name]).toEqual([]);
      expect(heard[loser.name]).toEqual([{ coins: 1_000, left: 2 }]);
      await until(() => !!a.state?.coinResults, 'the result');
      const mine = a.state!.coinResults!.find((r) => r.playerId === loser.state!.meId)!;
      expect(mine.change).toBe(-500);
      expect(mine.coins).toBe(await s.coinsOf(loser));
      expect(mine.coins).toBeGreaterThanOrEqual(1_500);
      expect(((await s.ledger()).rescue ?? 0) - before).toBe(1_000);
    });

    it('the table they sit at shows the new balance', async () => {
      const [a, b] = [await s.person('Asha', 5_000), await s.person('Ravi', 700)];
      await s.room([a, b]);
      await me(b);
      await until(() => a.state?.players.find((p) => p.name === 'Ravi')?.coins === 1_700, 'the new balance');
    });
  });
});
