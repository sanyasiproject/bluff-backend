// Games that cost coins (MongoDB): the price is taken once at Start and Play again, only from people whose app shows prices, and is spent or comes back exactly once
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELD_ORPHAN_MS } from '../src/services/escrow.js';
import { COIN_TEXT } from '../src/types.js';
import { coinServer, MONGO, playOut, send, texts, until, type CoinServer, type Person } from './coins-helpers.js';
import './no-rescue.js';

const newId = () => new ObjectId().toHexString();

describe.skipIf(!MONGO)('games that cost coins', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('game_fees');
    await s.settings({ coins: { fixed: { gomoku: 200, bluff: 200 } } });
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  const coins = (...people: Person[]) => Promise.all(people.map(s.coinsOf));
  /** the prices people paid that aren't settled yet */
  const waiting = async (...people: Person[]) => (await Promise.all(people.map(s.feesOf))).flat().length;
  const settled = (...people: Person[]) => until(async () => (await waiting(...people)) === 0, 'the prices to settle');

  describe('the price on the account', () => {
    const fee = (gameId: string, people: Person[], amount = 200, room = 'FEE1') => ({ room, gameId, userIds: people.map((p) => p.id), amount });

    it('is taken from everyone at once and noted by game; when one person is short, nobody pays', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      const game = newId();
      expect(await s.store.gameFees.take(fee(game, [a, b]))).toEqual([]);
      expect(await coins(a, b)).toEqual([800, 800]);
      expect((await s.feesOf(a)).map(({ room, game: g, amount }) => ({ room, g, amount }))).toEqual([{ room: 'FEE1', g: game, amount: 200 }]);
      const poor = await s.person('Poor', 199);
      expect(await s.store.gameFees.take(fee(newId(), [a, poor, b]))).toEqual([poor.id]);
      expect(await coins(a, poor, b)).toEqual([800, 199, 800]);
      expect(await waiting(poor)).toBe(0);
      // exactly enough is enough
      const last = await s.person('Last', 200);
      expect(await s.store.gameFees.take(fee(newId(), [last]))).toEqual([]);
      expect(await coins(last)).toEqual([0]);
    });

    it('is spent or given back once, whoever asks and however often; two games at once stay apart', async () => {
      const a = await s.person('Asha');
      const id = new ObjectId(a.id);
      const [one, two] = [newId(), newId()];
      await s.store.gameFees.take(fee(one, [a]));
      await s.store.gameFees.take(fee(two, [a], 50, 'FEE2'));
      expect([(await coins(a))[0], await waiting(a)]).toEqual([750, 2]);
      const before = (await s.ledger()).game_fee;
      // many at the same moment: one gives it back
      const tries = await Promise.all(Array.from({ length: 8 }, () => s.store.gameFees.settle(id, one, 200, true)));
      expect(tries.filter((n) => n > 0)).toEqual([200]);
      expect(await coins(a)).toEqual([950]);
      expect((await s.ledger()).game_fee - before).toBe(200);
      // spent: the coins stay gone, and nothing gives them back after
      expect(await s.store.gameFees.settle(id, two, 50, false)).toBe(50);
      expect(await s.store.gameFees.settle(id, two, 50, true)).toBe(0);
      await s.store.gameFees.giveBack(fee(two, [a], 50));
      await s.store.gameFees.giveBack(fee(newId(), [a], 50));
      expect([(await coins(a))[0], await waiting(a)]).toEqual([950, 0]);
    });

    it('a database error while it is taken gives everyone theirs back', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      const real = s.store.gameFees['take1'].bind(s.store.gameFees);
      const take1 = vi.spyOn(s.store.gameFees as unknown as { take1: typeof real }, 'take1').mockImplementation(async (id, h) => {
        if (id === b.id) throw new Error('no connection');
        return real(id, h);
      });
      await expect(s.store.gameFees.take(fee(newId(), [a, b]))).rejects.toThrow('no connection');
      take1.mockRestore();
      expect(await coins(a, b)).toEqual([1000, 1000]);
      expect(await waiting(a, b)).toBe(0);
    });

    it('of a game that never got saved comes back after 6 hours, not while that game is still on', async () => {
      const [a, b, c] = [await s.person('Asha'), await s.person('Ravi'), await s.person('Chitra')];
      const [lost, on, fresh] = [newId(), newId(), newId()];
      await s.store.gameFees.take(fee(lost, [a, b, c], 200, 'LOST'));
      await s.store.gameFees.take(fee(on, [b], 100, 'ONN1'));
      const old = new Date(Date.now() - HELD_ORPHAN_MS - 60_000);
      await s.users.updateMany({ _id: { $in: [a, b, c].map((p) => new ObjectId(p.id)) } }, { $set: { 'gameFees.$[].at': old } });
      await s.store.gameFees.take(fee(fresh, [a], 10, 'NEW1'));
      const live = (room: string) => (room === 'ONN1' ? on : null);
      // c opens the app first
      expect(await s.store.gameFees.refundOrphanOf(new ObjectId(c.id), live)).toBe(200);
      expect(await s.store.gameFees.refundOrphanOf(new ObjectId(c.id), live)).toBe(0);
      expect(await s.store.gameFees.refundOrphans(live)).toBe(2);
      expect(await coins(a, b, c)).toEqual([990, 900, 1000]);
      expect((await s.feesOf(b)).map((f) => f.game)).toEqual([on]);
      // GET /api/me: that room isn't on this server
      const me = await s.api().get('/api/me').set('Authorization', `Bearer ${b.token}`).expect(200);
      expect(await coins(b)).toEqual([me.body.user.coins]);
      expect(me.body.user.coins).toBeGreaterThanOrEqual(1000);
      expect(await waiting(b)).toBe(0);
    });
  });

  describe('Start', () => {
    const start = (host: Person, fee = 200) => send(host, 'room:start', { fee });
    /** what the table shows as someone's coins */
    const shown = (p: Person, name: string) => p.state!.players.find((x) => x.name === name)?.coins;

    it('takes it once from everyone seated who sees prices; bots, watchers and people on older apps play free', async () => {
      const [a, b, w] = [await s.person('Asha'), await s.person('Ravi'), await s.person('Watcher')];
      const [old, oldGuest] = [await s.person('Old', 1000, {}), await s.guest('Old Guest', {})];
      const code = await s.room([a, b, w, old, oldGuest]);
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      expect((await send(a, 'room:addBot')).ok).toBe(true);
      const before = (await s.ledger()).game_fee;
      expect(await start(a)).toEqual({ ok: true });
      await until(() => texts(oldGuest).includes(COIN_TEXT.paid(200)), 'the note');
      expect(await coins(a, b, w, old)).toEqual([800, 800, 1000, 1000]);
      expect((await s.ledger()).game_fee - before).toBe(-400);
      expect([shown(a, 'Asha'), shown(a, 'Ravi'), shown(a, 'Old')]).toEqual([800, 800, 1000]);
      const room = s.server.rooms.get(code);
      expect(Object.fromEntries(room.feePaid)).toEqual({ [a.id]: 200, [b.id]: 200 });
      expect((await s.feesOf(a)).map((f) => [f.room, f.game, f.amount])).toEqual([[code, room.gameId, 200]]);
      // the start line first, then the price as a small note
      expect(a.notes.slice(-2).map((n) => n.kind)).toEqual(['round', 'room']);
      expect(a.notes.at(-1)!.text).toBe('🪙 200 coins each for this game');
    });

    it('the price is not in the replay, and a table of older apps only hears and pays nothing', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      const code = await s.room([a, b], {}, 'bluff');
      expect(await start(a)).toEqual({ ok: true });
      await until(() => texts(b).includes(COIN_TEXT.paid(200)), 'the note');
      expect(JSON.stringify(s.server.rooms.get(code).replay!.toReplay())).not.toContain('coins');

      const take = vi.spyOn(s.store.gameFees, 'take');
      const [c, d] = [await s.person('Chitra', 1000, {}), await s.guest('Dev', {})];
      await s.room([c, d]);
      expect(await send(c, 'room:start')).toEqual({ ok: true });
      await until(() => d.state?.phase === 'playing', 'the game');
      expect(take).not.toHaveBeenCalled();
      take.mockRestore();
      expect(texts(d).some((t) => t.includes('🪙'))).toBe(false);
      expect(await coins(c)).toEqual([1000]);
    });

    it('guests need a login for a game that costs coins, unless an admin lets them play free', async () => {
      const [a, g, h] = [await s.person('Asha'), await s.guest('Guest One'), await s.guest('Guest Two')];
      const code = await s.room([a, g, h]);
      expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.guests('Guest One, Guest Two', 'Five in a Row') });
      expect(await coins(a)).toEqual([1000]);
      expect(s.server.rooms.get(code).phase).toBe('lobby');
      await s.settings({ coins: { guestsFree: true } });
      expect(await start(a)).toEqual({ ok: true });
      await s.settings({ coins: { guestsFree: false } });
      expect(await coins(a)).toEqual([800]);
      expect([...s.server.rooms.get(code).feePaid.keys()]).toEqual([a.id]);
    });

    it("someone short: nobody pays, and everyone sees who has how much; with a stake it is both together", async () => {
      const [a, b, c] = [await s.person('Asha'), await s.person('Ravi', 170), await s.person('Chitra', 299)];
      const code = await s.room([a, b, c]);
      expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.short('Ravi', 'Five in a Row', 200, 0) });
      expect(await coins(a, b, c)).toEqual([1000, 170, 299]);
      await until(() => shown(c, 'Ravi') === 170, 'the coins');
      expect(await send(a, 'room:config', { ...a.state!.config, stake: 100 })).toEqual({ ok: true });
      expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.short('Ravi, Chitra', 'Five in a Row', 200, 100) });
      expect(await coins(a, b, c)).toEqual([1000, 170, 299]);
      expect(await waiting(a, b, c)).toBe(0);
      expect(s.server.rooms.get(code).phase).toBe('lobby');
    });

    it('the price and the stake leave together, and bets work from what is left', async () => {
      const [a, b] = [await s.person('Asha', 350), await s.person('Ravi', 1000)];
      const code = await s.room([a, b], { stake: 100, bets: true }, 'bluff');
      expect(await start(a)).toEqual({ ok: true });
      expect(await coins(a, b)).toEqual([50, 700]);
      await until(() => a.state!.phase === 'playing', 'the game');
      // the table shows the balance before the stake, minus the price
      expect([shown(a, 'Asha'), shown(a, 'Ravi')]).toEqual([150, 800]);
      expect([a.state!.betLimit, b.state!.betLimit]).toEqual([50, 100]);
      const room = s.server.rooms.get(code);
      expect([Object.values(Object.fromEntries(room.held)), Object.values(Object.fromEntries(room.feePaid))]).toEqual([[100, 100], [200, 200]]);
    });

    it('a double tap on Start pays once', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      await s.room([a, b]);
      const both = await Promise.all([start(a), start(a), start(a)]);
      expect(both.filter((r) => r.ok)).toHaveLength(1);
      expect(both.filter((r) => !r.ok).every((r) => ['Already starting', 'Game already started'].includes(r.error!))).toBe(true);
      expect(await coins(a, b)).toEqual([800, 800]);
      expect(await waiting(a, b)).toBe(2);
    });
  });

  describe('a Start that does not go through gives everything back', () => {
    const start = (host: Person) => send(host, 'room:start', { fee: 200 });
    /** runs this right after the prices are taken, while the start still waits */
    const whileTaking = (then: () => Promise<unknown>) => {
      const real = s.store.gameFees.take.bind(s.store.gameFees);
      return vi.spyOn(s.store.gameFees, 'take').mockImplementationOnce(async (h) => {
        const short = await real(h);
        expect(short).toEqual([]);
        await then();
        return short;
      });
    };
    const untouched = async (...people: Person[]) => {
      expect(await coins(...people)).toEqual(people.map(() => 1000));
      expect(await waiting(...people)).toBe(0);
    };

    it('someone left meanwhile', async () => {
      const [a, b, c] = [await s.person('Asha'), await s.person('Ravi'), await s.person('Chitra')];
      const code = await s.room([a, b, c]);
      const spy = whileTaking(() => send(c, 'room:leave'));
      expect(await start(a)).toEqual({ ok: false, error: 'Players changed, tap Start again' });
      spy.mockRestore();
      await untouched(a, b, c);
      expect(s.server.rooms.get(code).phase).toBe('lobby');
      // and the next Start is a fresh one
      expect(await start(a)).toEqual({ ok: true });
      expect(await coins(a, b, c)).toEqual([800, 800, 1000]);
    });

    it('the room was closed, or its settings changed', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      let code = await s.room([a, b]);
      let spy = whileTaking(async () => void (await s.admin('post', `/rooms/${code}/close`).expect(200)));
      expect((await start(a)).ok).toBe(false);
      spy.mockRestore();
      await untouched(a, b);

      code = await s.room([a, b]);
      const room = s.server.rooms.get(code);
      spy = whileTaking(async () => void (room.config = { ...room.config, turnTimer: !room.config.turnTimer }));
      expect(await start(a)).toEqual({ ok: false, error: 'Settings changed, tap Start again' });
      spy.mockRestore();
      await untouched(a, b);
    });

    it("the stake couldn't be taken after the price, or the game can't be dealt", async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      const code = await s.room([a, b], { stake: 100 });
      const hold = vi.spyOn(s.store.escrow, 'hold').mockResolvedValueOnce([b.id]);
      expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.short('Ravi', 'Five in a Row', 200, 100) });
      hold.mockRejectedValueOnce(new Error('no connection'));
      expect((await start(a)).ok).toBe(false);
      hold.mockRestore();
      await untouched(a, b);

      const room = s.server.rooms.get(code);
      const deal = vi.spyOn(room, 'start').mockImplementationOnce(() => {
        throw new Error('boom');
      });
      expect((await start(a)).ok).toBe(false);
      deal.mockRestore();
      await untouched(a, b);
      expect((await s.users.findOne({ _id: new ObjectId(a.id) }))!.held).toBeUndefined();
      expect(await start(a)).toEqual({ ok: true });
      expect(await coins(a, b)).toEqual([700, 700]);
    });

    it('someone spent their coins in between: the ones already taken go back', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      await s.room([a, b]);
      const real = s.store.gameFees.take.bind(s.store.gameFees);
      const spy = vi.spyOn(s.store.gameFees, 'take').mockImplementationOnce(async (h) => {
        await s.users.updateOne({ _id: new ObjectId(b.id) }, { $set: { coins: 120 } });
        return real(h);
      });
      expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.short('Ravi', 'Five in a Row', 200, 0) });
      spy.mockRestore();
      expect(await coins(a, b)).toEqual([1000, 120]);
      expect(await waiting(a, b)).toBe(0);
    });
  });

  it('everyone at a shared seat pays their own', async () => {
    await s.settings({ coins: { fixed: { nim: 100 } } });
    const app = { coins: true, pairs: true, games: ['nim'] };
    const people = [await s.person('Asha', 1000, app), await s.person('Ravi', 1000, app), await s.person('Meena', 1000, app), await s.person('Kabir', 1000, app)];
    const [a, b, , d] = people;
    const code = await s.room(people, { pairs: true }, 'nim');
    expect(await send(a, 'room:start', { fee: 100 })).toEqual({ ok: true });
    expect(await coins(...people)).toEqual([900, 900, 900, 900]);
    expect(s.server.rooms.get(code).table!.order).toHaveLength(2);
    // both of one side walk out, as if the first minute were over (a longer game would also pay daily rewards): the others win, and all four prices are spent
    s.server.rooms.get(code).feeBack = false;
    await send(b, 'room:leave');
    await send(d, 'room:leave');
    await until(() => a.state!.coinResults !== null && a.state!.coinResults !== undefined, 'the result');
    expect(a.state!.coinResults!.map((r) => r.fee)).toEqual([100, 100, 100, 100]);
    expect(await coins(...people)).toEqual([900, 900, 900, 900]);
    expect(await waiting(...people)).toBe(0);
  });

  it('Bluff, 2v2 with a stake, and chess: everyone seated pays the price once, and the result says where it went', async () => {
    await s.settings({ coins: { fixed: { chess: 200 } } });
    const tables = [
      { game: 'bluff', config: {}, n: 2, stake: 0 },
      { game: 'bluff', config: { teams: true, stake: 100 }, n: 4, stake: 100 },
      { game: 'chess', config: {}, n: 2, stake: 0 },
    ];
    for (const { game, config, n, stake } of tables) {
      const people: Person[] = [];
      for (let i = 0; i < n; i++) people.push(await s.person(`P${i}`, 1000, { coins: true, games: ['chess'] }));
      const code = await s.room(people, config, game);
      expect(await send(people[0], 'room:start', { fee: 200 })).toEqual({ ok: true });
      expect(await coins(...people)).toEqual(people.map(() => 800 - stake));
      expect(s.server.rooms.get(code).members.map((m) => m.coins)).toEqual(people.map(() => 800));
      // walking out ends all three, as if the first minute were over; in chess nobody has moved, so that game never began and its price goes back
      const room = s.server.rooms.get(code);
      if (game === 'chess') room.startedAt = new Date(Date.now() - 600_000);
      else room.feeBack = false;
      const [last] = people.slice(-1);
      expect(await send(last, 'room:leave')).toEqual({ ok: true });
      await until(() => !!people[0].state?.coinResults, 'the result');
      const line = game === 'chess' ? { feeBack: 200 } : { fee: 200 };
      expect(people[0].state!.coinResults!.map(({ fee, feeBack }) => ({ ...(fee && { fee }), ...(feeBack && { feeBack }) }))).toEqual(people.map(() => line));
      const won = [stake, -stake, stake, -stake];
      expect(await coins(...people)).toEqual(people.map((_, i) => (game === 'chess' ? 1000 : 800 + won[i])));
      expect(await waiting(...people)).toBe(0);
    }
  });

  it('the same person can leave a game that goes on and start another: both prices settle on their own', async () => {
    const [a, b, c, d] = [await s.person('Asha'), await s.person('Ravi'), await s.person('Chitra'), await s.person('Dev')];
    await s.room([a, b, c]);
    expect(await send(a, 'room:start', { fee: 200 })).toEqual({ ok: true });
    await send(c, 'room:leave');
    const second = await s.room([c, d]);
    expect(await send(c, 'room:start', { fee: 200 })).toEqual({ ok: true });
    expect(await coins(c)).toEqual([600]);
    expect((await s.feesOf(c)).map((f) => f.amount)).toEqual([200, 200]);
    // the second one is stopped at once: only its price comes back
    expect(await send(c, 'room:lobby')).toEqual({ ok: true });
    await until(async () => (await coins(c))[0] === 800, 'the second price');
    expect(s.server.rooms.get(second).phase).toBe('lobby');
    expect(await waiting(c)).toBe(1);
    await playOut(a, b);
    await settled(a, b, c);
    expect(await coins(a, b, c, d)).toEqual([800, 800, 800, 1000]);
  });
});
