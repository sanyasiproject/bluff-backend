// A staked game with bets (MongoDB): what the winner of a bet gets can't be spent by the loser first, on extras, in the shop, in another room or while the game starts
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Room } from '../src/rooms.js';
import { STAKED_GAME_TEXT } from '../src/services/escrow.js';
import { coinServer, MONGO, send, until, wait, type CoinServer, type Person } from './coins-helpers.js';
import './no-rescue.js';

const APP = { coins: true, extras: true };
const SOUND = { index: 0, price: 300 };
const STAKE = 100;

describe.skipIf(!MONGO)('coins lost in bets, and extras', () => {
  let s: CoinServer;
  beforeAll(async () => {
    // games are free here: only stakes, bets and extras move coins
    s = await coinServer('extras_money');
    await s.settings({ coins: { allFree: true } });
  }, 240_000);
  afterAll(() => s?.close(), 60_000);

  const roomOf = (code: string): Room => s.server.rooms.get(code);
  const fan = (name: string, coins = 10_000) => s.person(name, coins, APP);
  const idOf = (p: Person) => p.state!.meId;
  const shown = (code: string, p: Person) => roomOf(code).members.find((m) => m.userId === p.id)!.coins;
  const shop = (p: Person, id: string) => s.api().post('/api/me/shop/buy').set('Authorization', `Bearer ${p.token}`).send({ id });
  /** a Bluff room with a stake and bets, not started yet */
  const table = (people: Person[]) => s.room(people, { stake: STAKE, bets: true }, 'bluff');
  const start = async (host: Person, others: Person[]) => {
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => [host, ...others].every((p) => p.state?.phase === 'playing'), 'the game');
  };
  const lost = (code: string, from: Person, to: Person, amount = STAKE) => roomOf(code).game!.bets.push({ from: idOf(from), to: idOf(to), amount });

  it('coins won back later pay for nothing while an earlier lost bet needs the ones before', async () => {
    // 450 coins: 350 once the stake is out, 250 after the first bet, 350 again after the second
    const [a, b, c] = [await fan('Asha', 450), await fan('Bina'), await fan('Chand')];
    const code = await table([b, a, c]);
    await start(b, [a, c]);
    lost(code, a, b);
    lost(code, c, a);
    expect(await send(a, 'room:sound', SOUND)).toEqual({ ok: false, error: STAKED_GAME_TEXT });
    expect(await s.coinsOf(a)).toBe(350);
    // both leave: Bina gets the pot and her whole bet
    await send(a, 'room:leave');
    await send(c, 'room:leave');
    await until(() => b.state?.coinResults != null, 'the result');
    expect(await s.coinsOf(a)).toBe(350);
    expect(await s.coinsOf(b)).toBeGreaterThanOrEqual(10_000 + 2 * STAKE + STAKE);
  });

  it('a sound still being paid when the game starts is gone from what can be bet', async () => {
    const [a, b] = [await fan('Asha', 1_000), await fan('Bina')];
    const code = await table([b, a]);
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    const pay = s.store.users.payTalk.bind(s.store.users);
    const paying = vi.spyOn(s.store.users, 'payTalk').mockImplementationOnce(async (...args) => {
      await gate;
      return pay(...args);
    });
    // the sound is paid just after the start read the balances, or a moment later when the start waits for it
    const read = s.store.users.getAccounts.bind(s.store.users);
    const reading = vi.spyOn(s.store.users, 'getAccounts').mockImplementationOnce(async (ids) => {
      const accounts = await read(ids);
      go();
      await wait(50);
      return accounts;
    });
    const sound = send(a, 'room:sound', SOUND);
    await until(() => paying.mock.calls.length === 1, 'the payment');
    setTimeout(go, 200);
    await start(b, [a]);
    expect(await sound).toMatchObject({ ok: true });
    paying.mockRestore();
    reading.mockRestore();
    expect(await s.coinsOf(a)).toBe(600);
    expect(shown(code, a)).toBe(600 + STAKE);
  });

  it('someone who lost bets and left keeps what the winner gets until that game is over', async () => {
    // 2,000 coins: 1,900 once the stake is out, 1,500 of them lost to Bina
    const [a, b, c] = [await fan('Asha', 2_000), await fan('Bina'), await fan('Chand')];
    const code = await table([b, a, c]);
    await start(b, [a, c]);
    lost(code, a, b, 1_500);
    await send(a, 'room:leave');
    expect((await send(a, 'room:create', { name: 'Asha', game: 'gomoku' })).ok).toBe(true);
    // the rest is theirs to spend
    expect(await send(a, 'room:sound', SOUND)).toEqual({ ok: true, coins: 1_600 });
    await wait(1_600);
    expect(await send(a, 'room:sound', SOUND)).toEqual({ ok: false, error: STAKED_GAME_TEXT });
    expect((await shop(a, 'shield')).body.error).toBe(STAKED_GAME_TEXT);
    expect(await s.coinsOf(a)).toBe(1_600);
    await send(c, 'room:leave');
    await until(() => b.state?.coinResults != null, 'the result');
    expect(await s.coinsOf(a)).toBe(100);
    expect(await s.coinsOf(b)).toBeGreaterThanOrEqual(10_000 + 2 * STAKE + 1_500);
    // and the shop is open again
    expect((await shop(a, 'shield')).body.error).not.toBe(STAKED_GAME_TEXT);
  });

  it('bought in the shop while the game starts: gone from what can be bet too', async () => {
    const [a, b] = [await fan('Asha', 1_000), await fan('Bina')];
    const code = await table([b, a]);
    const hold = s.store.escrow.hold.bind(s.store.escrow);
    const holding = vi.spyOn(s.store.escrow, 'hold').mockImplementationOnce(async (...args) => {
      expect((await shop(a, 'shield')).status).toBe(200);
      return hold(...args);
    });
    await start(b, [a]);
    holding.mockRestore();
    expect(await s.coinsOf(a)).toBe(600);
    expect(shown(code, a)).toBe(600 + STAKE);
  });

  /** ends the game (the others left) and gives what this player won or lost in bets */
  const betsOf = async (p: Person) => {
    await until(() => p.state?.coinResults != null, 'the result');
    return p.state!.coinResults!.find((r) => r.playerId === idOf(p))!.bets;
  };

  it("coins lost in a game they left don't pay another game's price", async () => {
    const [a, b, c, d] = [await fan('Asha', 600), await fan('Bina'), await fan('Chand'), await fan('Dev')];
    const code = await table([b, a, c]);
    await start(b, [a, c]);
    lost(code, a, b, 500);
    await send(a, 'room:leave');
    await s.settings({ coins: { allFree: false, fixed: { bluff: 0, gomoku: 200 } } });
    await s.room([a, d], {}, 'gomoku');
    expect((await send(a, 'room:start', { fee: 200 })).error).toMatch(/^Not enough coins/);
    await s.settings({ coins: { allFree: true, fixed: { bluff: null, gomoku: null } } });
    // a free game starts as always
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await send(c, 'room:leave');
    expect(await betsOf(b)).toBe(500);
  });

  it('not in the moment the game ends either, before the bets are paid', async () => {
    const [a, b, c] = [await fan('Asha', 700), await fan('Bina'), await fan('Chand')];
    const code = await table([b, a, c]);
    await start(b, [a, c]);
    lost(code, a, b, 600);
    await send(a, 'room:leave');
    await send(a, 'room:create', { name: 'Asha', game: 'gomoku' });
    const [, sound, bought] = await Promise.all([send(c, 'room:leave'), send(a, 'room:sound', SOUND), shop(a, 'shield')]);
    expect(sound).toEqual({ ok: false, error: STAKED_GAME_TEXT });
    expect(bought.body.error).toBe(STAKED_GAME_TEXT);
    expect(await betsOf(b)).toBe(600);
    expect(s.server.rooms.owed(a.id)).toBe(0);
  });

  it("a removed player's bets count for nobody", async () => {
    const [a, b, c, k] = [await fan('Asha', 1_000), await fan('Bina'), await fan('Chand'), await fan('Kiran')];
    const code = await table([b, a, c, k]);
    await start(b, [a, c, k]);
    // Asha: 900 once the stake is out; 700 won from Kiran, all 900 of her own lost to Bina, Chand's 200 lost to Kiran
    lost(code, k, a, 700);
    lost(code, a, b, 900);
    lost(code, c, k, 200);
    expect(await send(c, 'room:voteRemove', { target: idOf(k) })).toEqual({ ok: true });
    expect(await send(a, 'room:vote', { yes: true })).toEqual({ ok: true });
    expect(await send(b, 'room:voteApprove', { yes: true })).toEqual({ ok: true });
    expect(await send(a, 'room:sound', SOUND)).toEqual({ ok: false, error: STAKED_GAME_TEXT });
    await until(() => a.state?.betLimit === 0, 'the bet limit');
    await send(c, 'room:leave');
    expect(s.server.rooms.owed(c.id)).toBe(0);
    await send(a, 'room:leave');
    expect(await betsOf(b)).toBe(900);
  });

  it('a gift during a staked game adds to what can be bet and spent', async () => {
    const [a, b, e] = [await fan('Asha', 170), await fan('Bina'), await fan('Esha')];
    const { username } = (await s.users.findOne({ _id: new ObjectId(a.id) }))!;
    await s.api().post('/api/friends/request').set('Authorization', `Bearer ${e.token}`).send({ username });
    await s.api().post(`/api/friends/${e.id}/accept`).set('Authorization', `Bearer ${a.token}`);
    const code = await table([b, a]);
    await start(b, [a]);
    expect(a.state!.betLimit).toBe(70);
    expect(await send(e, 'friend:gift', { userId: a.id, amount: 100 })).toMatchObject({ ok: true });
    expect(await s.coinsOf(a)).toBe(170);
    expect(shown(code, a)).toBe(170 + STAKE);
    // a bet can't be more than the stake
    await until(() => a.state?.betLimit === STAKE, 'the bet limit');
  });
});
