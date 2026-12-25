// Games that give coins: the least played ones, never one that costs coins (no DB); paid to everyone who played to the end, every time, and what an admin can set (MongoDB)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Switches } from '../src/switches.js';
import { COIN_RULES, COIN_TEXT, GAME_CATALOG, gameGives, gamePrices, startGive, type CoinRules, type GameKind } from '../src/types.js';
import { coinServer, MONGO, playOut, send, texts, until, type CoinServer, type Person } from './coins-helpers.js';
import './no-rescue.js';

const KINDS = GAME_CATALOG.map((g) => g.kind);
const both = (r: CoinRules, popular: GameKind[]) => ({ costs: gamePrices(r, popular), gives: gameGives(r, popular) });

describe('which games give coins', () => {
  it('the least played ones: 300 for the last, less for each one before it, 50 for the first; the ones between are free', () => {
    const { costs, gives } = both(COIN_RULES, KINDS);
    const n = Math.round(KINDS.length * 0.3);
    expect(Object.keys(gives)).toHaveLength(n);
    const least = [...KINDS].reverse();
    const list = least.slice(0, n).map((k) => gives[k]!);
    expect([list[0], list.at(-1)]).toEqual([300, 50]);
    expect(list.every((c, i) => c % 10 === 0 && (i === 0 || c <= list[i - 1]))).toBe(true);
    const free = KINDS.filter((k) => !costs[k] && !gives[k]);
    expect(free).toHaveLength(KINDS.length - n - Math.round(KINDS.length / 2));
    // they sit between the two
    expect(KINDS.indexOf(free[0])).toBe(Math.round(KINDS.length / 2));
  });

  it('no game ever costs and gives, whatever an admin sets', () => {
    for (const share of [0, 10, 50, 77, 100])
      for (const giveShare of [0, 10, 50, 77, 100])
        for (const played of [0, 1, 3, 20, KINDS.length])
          for (const fixed of [{}, { [KINDS[0]]: -500, [KINDS.at(-1)!]: 400, [KINDS[5]]: 0 }] as CoinRules['fixed'][]) {
            const { costs, gives } = both({ ...COIN_RULES, share, giveShare, fixed }, KINDS.slice(0, played));
            expect(Object.keys(costs).filter((k) => k in gives)).toEqual([]);
            expect(Object.values({ ...costs, ...gives }).every((c) => c! > 0)).toBe(true);
          }
    // the two parts meet: what costs coins keeps its place
    const all = both({ ...COIN_RULES, share: 60, giveShare: 100 }, KINDS);
    expect(Object.keys(all.costs).length + Object.keys(all.gives).length).toBe(KINDS.length);
    expect(Object.keys(all.costs)).toHaveLength(Math.round(KINDS.length * 0.6));
  });

  it('a game nobody played counts as the least played; nothing is given before the plays are counted', () => {
    const played = KINDS.slice(1);
    expect(gameGives(COIN_RULES, played)[KINDS[0]]).toBe(300);
    expect(gameGives(COIN_RULES, [])).toEqual({});
  });

  it('a number of its own: below 0 gives that, above 0 costs, 0 is free; switched off games give nothing', () => {
    const last = KINDS.at(-1)!;
    expect(gameGives({ ...COIN_RULES, fixed: { ludo: -750 } }, KINDS).ludo).toBe(750);
    expect(gamePrices({ ...COIN_RULES, fixed: { ludo: -750 } }, KINDS).ludo).toBeUndefined();
    expect(gameGives({ ...COIN_RULES, fixed: { [last]: 0 } }, KINDS)[last]).toBeUndefined();
    expect(gameGives({ ...COIN_RULES, fixed: { [last]: 90 } }, KINDS)[last]).toBeUndefined();
    expect(gameGives({ ...COIN_RULES, giveTop: 0, fixed: { ludo: -20 } }, KINDS)).toEqual({ ludo: 20 });
    expect(gameGives({ ...COIN_RULES, giveShare: 0 }, KINDS)).toEqual({});
    expect(gameGives(COIN_RULES, KINDS, (k) => k !== last)[last]).toBeUndefined();
    // "all games are free" stops the prices, not what the least played ones give
    expect(gameGives({ ...COIN_RULES, allFree: true }, KINDS)[last]).toBe(300);
  });

  it('apps get them with the settings; a choice that costs coins gives none; older saved rules get the usual numbers', () => {
    const sw = new Switches();
    sw.paid = true;
    sw.set({ coins: { top: 400, fixed: { ludo: -200 } } });
    sw.popular = KINDS;
    expect(sw.coinRules()).toMatchObject({ top: 400, giveTop: 300, giveLow: 50, giveShare: 30 });
    expect(sw.publicView().coins?.gives?.ludo).toBe(200);
    expect(startGive(sw.prices(), { game: 'ludo', opts: {} })).toBe(200);
    expect(startGive(sw.prices(), { game: 'ludo', opts: { twoDice: true } })).toBe(0);
    expect(startGive(sw.prices(), { game: KINDS[0], opts: {} })).toBe(0);
    expect(startGive(undefined, { game: 'ludo', opts: {} })).toBe(0);
  });
});

describe.skipIf(!MONGO)('coins for playing', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('game_gives');
    await s.settings({ coins: { fixed: { gomoku: -300 } } });
  }, 60_000);
  afterAll(() => s?.close(), 60_000);
  const coins = (...people: Person[]) => Promise.all(people.map(s.coinsOf));
  const ready = async (...people: Person[]) => {
    for (const p of people) await send(p, 'room:ready', { ready: true });
  };
  /** the game on began two minutes ago, so it counts */
  const long = (code: string) => (s.server.rooms.get(code).startedAt = new Date(Date.now() - 120_000));
  const saved = (p: Person) => until(() => !!p.state?.coinResults, 'the result');
  const giveOf = (p: Person, of = p) => p.state!.coinResults!.find((r) => r.playerId === of.state!.meId)!.give;

  it('winner and loser both get them, game after game with no limit, on top of the daily games reward', async () => {
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    const code = await s.room([a, b]);
    expect([a.state!.give, a.state!.fee]).toEqual([300, undefined]);
    const before = (await s.ledger()).game_give ?? 0;
    /** the daily games reward and missions, as before */
    let other = 0;
    for (let i = 0; i < 6; i++) {
      await ready(b);
      expect(await send(a, i ? 'room:rematch' : 'room:start', {})).toEqual({ ok: true });
      long(code);
      await playOut(a, b);
      await saved(a);
      expect([giveOf(a), giveOf(a, b)]).toEqual([300, 300]);
      const mine = a.state!.coinResults!.find((r) => r.playerId === a.state!.meId)!;
      other += mine.bonus + mine.missionsDone.reduce((sum, m) => sum + m.coins, 0);
    }
    expect(texts(a)).toContain(COIN_TEXT.gives(300));
    expect((await coins(a))[0]).toBe(1000 + 1800 + other);
    expect((await s.ledger()).game_give - before).toBe(3600);
  }, 30_000);

  it('a very short game, one that is stopped, and whoever leaves get nothing', async () => {
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    const code = await s.room([a, b]);
    await ready(b);
    await send(a, 'room:start', {});
    await playOut(a, b);
    await saved(a);
    expect(giveOf(a)).toBeUndefined();
    await ready(b);
    await send(a, 'room:rematch', {});
    long(code);
    await until(() => b.state?.phase === 'playing', 'the game');
    await send(b, 'room:leave', {});
    await until(async () => (await s.db.collection('games').countDocuments({ roomCode: code, players: { $exists: true } })) === 2, 'the save');
    const saves = await s.db.collection('games').find({ roomCode: code }).sort({ endedAt: 1 }).toArray();
    const got = (i: number, p: Person) => saves[i].players.find((x: { userId: { toHexString(): string } }) => x.userId.toHexString() === p.id).give;
    expect([got(0, a), got(0, b), got(1, b)]).toEqual([undefined, undefined, undefined]);
  }, 30_000);

  it('a guest and a bot get none, the person playing them does; the amount is the one at Start', async () => {
    const a = await s.person('Asha');
    const g = await s.guest('Guest');
    const code = await s.room([a, g]);
    await ready(g);
    expect(await send(a, 'room:start', {})).toEqual({ ok: true });
    long(code);
    await until(() => a.state?.phase === 'playing', 'the game');
    await s.settings({ coins: { fixed: { gomoku: -80 } } });
    await playOut(a, g);
    await saved(a);
    expect([giveOf(a), giveOf(a, g)]).toEqual([300, undefined]);
    await until(() => a.state?.give === 80, 'the new amount for the next game');
    await s.settings({ coins: { fixed: { gomoku: -300 } } });
  }, 30_000);

  it('a lobby hears when its game starts to give, costs, or is free', async () => {
    const a = await s.person('Asha');
    await s.room([a]);
    await s.settings({ coins: { fixed: { gomoku: 120 } } });
    await until(() => a.state?.fee === 120 && a.state.give === undefined, 'the price');
    await s.settings({ coins: { fixed: { gomoku: -450 } } });
    await until(() => a.state?.give === 450 && a.state.fee === undefined, 'the coins');
    await s.settings({ coins: { fixed: { gomoku: 0 } } });
    await until(() => a.state?.give === undefined, 'free');
    const name = GAME_CATALOG.find((g) => g.kind === 'gomoku')!.name;
    expect(texts(a).slice(-3)).toEqual([COIN_TEXT.price(name, 120), COIN_TEXT.price(name, 0, 450), COIN_TEXT.price(name, 0)]);
    await s.settings({ coins: { fixed: { gomoku: -300 } } });
  }, 30_000);

  it('an admin can set the numbers, not nonsense', async () => {
    await s.settings({ coins: { giveTop: 1000, giveLow: 10, giveShare: 40 } });
    expect(s.store.settings).toBeTruthy();
    for (const bad of [{ giveTop: -1 }, { giveShare: 101 }, { giveLow: 0 }, { giveTop: 20, giveLow: 30 }, { fixed: { ludo: -100_001 } }, { giveTop: 1.5 }]) await expect(s.settings({ coins: bad })).rejects.toThrow();
    await s.settings({ coins: { giveTop: 300, giveLow: 50, giveShare: 30 } });
  });
});
