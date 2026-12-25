// What games cost: the price list (no DB), prices in every view, a price that changed since the host's app showed it, and lobbies hearing about new prices (MongoDB)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import type { GameDailyDoc } from '../src/db/documents.js';
import { Switches } from '../src/switches.js';
import { COIN_RULES, COIN_TEXT, GAME_CATALOG, gameGives, gamePrices, type GameKind } from '../src/types.js';
import { coinServer, MONGO, playOut, send, texts, until, wait, type CoinServer } from './coins-helpers.js';
import './no-rescue.js';

const KINDS = GAME_CATALOG.map((g) => g.kind);
const pricesOf = (list: Partial<Record<GameKind, number>>, kinds: GameKind[]) => kinds.map((k) => list[k] ?? 0);

describe('the price list', () => {
  it('the most played half costs coins: 500 for the first, less for each next one, 50 for the last; the rest are free', () => {
    const list = gamePrices(COIN_RULES, KINDS);
    const paid = Math.round(KINDS.length / 2);
    expect(Object.keys(list)).toHaveLength(paid);
    const prices = pricesOf(list, KINDS.slice(0, paid));
    expect([prices[0], prices.at(-1)]).toEqual([500, 50]);
    expect(prices.every((n, i) => n % 10 === 0 && (i === 0 || n <= prices[i - 1]))).toBe(true);
    // about 200 a game on average
    const average = prices.reduce((a, b) => a + b, 0) / paid;
    expect(average).toBeGreaterThan(150);
    expect(average).toBeLessThan(250);
    expect(pricesOf(list, KINDS.slice(paid)).every((n) => n === 0)).toBe(true);
  });

  it('games nobody played are free, new ones too; fewer played than half: only those cost coins', () => {
    expect(gamePrices(COIN_RULES, ['ludo', 'chess', 'bluff'])).toEqual({ ludo: 500, chess: 160, bluff: 50 });
    expect(gamePrices(COIN_RULES, ['ludo'])).toEqual({ ludo: 500 });
    expect(gamePrices(COIN_RULES, [])).toEqual({});
  });

  it('a switched-off game has no price and its place goes to the next one', () => {
    expect(gamePrices(COIN_RULES, ['ludo', 'chess', 'bluff'], (k) => k !== 'ludo')).toEqual({ chess: 500, bluff: 50 });
    // half of the games that are on: 2 of these 4
    const on = new Set<GameKind>(['ludo', 'chess', 'bluff', 'rang']);
    expect(gamePrices(COIN_RULES, ['rang', 'ludo', 'chess', 'bluff'], (k) => on.has(k))).toEqual({ rang: 500, ludo: 50 });
  });

  it('a price of its own beats the list, 0 is always free, and one switch makes every game free', () => {
    const fixed = { ludo: 0, carrom: 75 };
    expect(gamePrices({ ...COIN_RULES, fixed }, ['ludo', 'chess', 'bluff'])).toEqual({ chess: 160, bluff: 50, carrom: 75 });
    expect(gamePrices({ ...COIN_RULES, fixed, allFree: true }, ['ludo', 'chess', 'bluff'])).toEqual({});
    expect(gamePrices({ ...COIN_RULES, top: 0 }, ['ludo', 'chess'])).toEqual({});
  });

  it('apps get the prices with the settings, new ones as the most played games change; no accounts, no prices', () => {
    const sw = new Switches();
    sw.popular = ['ludo', 'chess'];
    expect([sw.priceOf('ludo'), sw.prices().emoji, sw.publicView().coins]).toEqual([0, 0, undefined]);
    sw.paid = true;
    expect(sw.publicView().coins).toEqual({ gives: gameGives(COIN_RULES, sw.popular), games: { ludo: 500, chess: 50 }, emoji: 10, ready: 20, typed: 50, cupEntryMax: 10_000, guestsFree: false, sound: 300, big: 1_500, throwAll: 100, throwBack: 400, comeback: 1_000, rethrow: 500, radar: 1_000, twoDice: 1_500, hardMission: 10_000 });
    sw.popular = ['chess', 'ludo'];
    expect([sw.priceOf('chess'), sw.priceOf('ludo'), sw.priceOf('carrom')]).toEqual([500, 50, 0]);
  });
});

describe.skipIf(!MONGO)('prices in rooms', () => {
  let s: CoinServer;
  const prices = (coins: object) => s.settings({ coins });
  beforeAll(async () => {
    s = await coinServer('coin_prices');
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  it('every view says what the game costs now, and nothing when it is free', async () => {
    await prices({ fixed: { gomoku: 200 } });
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    await s.room([a, b]);
    expect([a.state!.fee, b.state!.fee]).toEqual([200, 200]);
    expect(await send(a, 'room:config', { ...a.state!.config, game: 'bluff' })).toEqual({ ok: true });
    await until(() => b.state!.config.game === 'bluff', 'the new game');
    expect('fee' in a.state! || 'fee' in b.state!).toBe(false);
  });

  it('Start is refused when the game costs more than the host was shown, and the new price goes out; a lower one is just charged', async () => {
    await prices({ fixed: { gomoku: 200 } });
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    const code = await s.room([a, b]);
    a.state = null;
    // nothing shown, or an older price
    for (const payload of [{}, { fee: 150 }, { fee: 'free' }]) expect(await send(a, 'room:start', payload)).toEqual({ ok: false, error: COIN_TEXT.priceUp('Five in a Row', 200) });
    await until(() => a.state?.fee === 200, 'the new price');
    expect(s.server.rooms.get(code).phase).toBe('lobby');
    expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([1000, 1000]);
    // only the host starts, whatever the price
    expect((await send(b, 'room:start', { fee: 200 })).error).toBe('Only the host can do that');
    expect(await send(a, 'room:start', { fee: 500 })).toEqual({ ok: true });
    expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([800, 800]);
  });

  it('Play again with an old price leaves the result page on; with the new one everyone pays again', async () => {
    await prices({ fixed: { gomoku: 100 } });
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    const code = await s.room([a, b]);
    expect(await send(a, 'room:start', { fee: 100 })).toEqual({ ok: true });
    await playOut(a, b);
    await until(() => a.state!.coinResults !== null, 'the result');
    await prices({ fixed: { gomoku: 300 } });
    await until(() => a.state!.fee === 300, 'the new price');
    expect(await send(a, 'room:rematch', { fee: 100 })).toEqual({ ok: false, error: COIN_TEXT.priceUp('Five in a Row', 300) });
    expect(s.server.rooms.get(code).phase).toBe('over');
    expect(b.state!.phase).toBe('over');
    expect(await send(a, 'room:rematch', { fee: 300 })).toEqual({ ok: true });
    expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([600, 600]);
  });

  it('a host on an older app is not asked about the price: the people who see it pay, the host plays free', async () => {
    await prices({ fixed: { gomoku: 200 } });
    const [a, b] = [await s.person('Asha', 1000, {}), await s.person('Ravi')];
    await s.room([a, b]);
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([1000, 800]);
  });

  it('bots that play without a stake never make a game that costs coins "free"', async () => {
    await prices({ fixed: { gomoku: 200 } });
    const a = await s.person('Asha');
    await s.room([a], { stake: 100, botLevel: 'normal' });
    expect(await send(a, 'room:addBot')).toEqual({ ok: true });
    await until(() => a.state!.config.stake === 0 && a.notes.length > 0, 'the stake to come down');
    await until(() => texts(a).at(-1) === 'Normal bots play only without a stake', 'the note');
    expect(a.state!.fee).toBe(200);
    // the same in a free game, in the words it always had
    await prices({ fixed: { gomoku: 0 } });
    const b = await s.person('Ravi');
    await s.room([b], { stake: 100, botLevel: 'normal' });
    expect(await send(b, 'room:addBot')).toEqual({ ok: true });
    await until(() => texts(b).at(-1) === 'Normal bots play only free games, so this game is now free', 'the note');
  });

  describe('a price changed while people sit in the lobby', () => {
    const UP = COIN_TEXT.price('Five in a Row', 300);
    const READY = 'Settings changed: tap Ready again';

    it('up: everyone hears it, sees the new price and taps Ready again; down: they hear it and stay ready', async () => {
      await prices({ fixed: { gomoku: 200 } });
      const [a, b] = [await s.person('Asha', 1000, { coins: true, ready: true }), await s.person('Ravi', 1000, { coins: true, ready: true })];
      await s.room([a, b]);
      expect(await send(b, 'room:ready', { ready: true })).toEqual({ ok: true });
      await until(() => texts(a).includes('Everyone is ready ✅'), 'everyone ready');
      await prices({ fixed: { gomoku: 300 } });
      await until(() => texts(b).includes(READY), 'the notes');
      expect(texts(b).slice(-2)).toEqual([UP, READY]);
      expect(b.notes.at(-2)!.kind).toBe('room');
      expect(b.settings.at(-1)!.coins!.games.gomoku).toBe(300);
      expect(b.state!.fee).toBe(300);
      expect(b.state!.players.find((p) => p.id === b.state!.meId)!.ready).toBe(false);
      expect((await send(a, 'room:start', { fee: 300 })).error).toBe('Waiting for Ravi to be ready');

      expect(await send(b, 'room:ready', { ready: true })).toEqual({ ok: true });
      await prices({ fixed: { gomoku: 100 } });
      await until(() => texts(b).at(-1) === COIN_TEXT.price('Five in a Row', 100), 'the lower price');
      await prices({ fixed: { gomoku: 0 } });
      await until(() => texts(b).at(-1) === COIN_TEXT.price('Five in a Row', 0), 'the free game');
      expect(texts(b).filter((t) => t === READY)).toHaveLength(1);
      expect(b.state!.players.every((p) => p.ready)).toBe(true);
      expect('fee' in b.state!).toBe(false);
      expect(await send(a, 'room:start')).toEqual({ ok: true });
      expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([1000, 1000]);
    });

    it('nobody was ready: only the price is said; a message price alone is not a room note', async () => {
      await prices({ fixed: { gomoku: 200 } });
      const [a, b] = [await s.person('Asha', 1000, { coins: true, ready: true }), await s.person('Ravi', 1000, { coins: true, ready: true })];
      await s.room([a, b]);
      const before = b.notes.length;
      await prices({ emoji: 15 });
      await until(() => b.settings.at(-1)!.coins!.emoji === 15, 'the new emoji price');
      await prices({ emoji: 10, fixed: { gomoku: 300 } });
      await until(() => texts(b).includes(UP), 'the note');
      expect(texts(b).slice(before)).toEqual([UP]);
    });

    it('rooms of other games, rooms on older apps, games being played and switched-off games hear nothing', async () => {
      await prices({ fixed: { gomoku: 200 } });
      const [a, b] = [await s.person('Asha', 1000, {}), await s.guest('Old Ravi', {})];
      await s.room([a, b]);
      const [c, d] = [await s.person('Chitra'), await s.person('Dev')];
      await s.room([c, d], { game: 'bluff' });
      const [e, f] = [await s.person('Esha'), await s.person('Farhan')];
      await s.room([e, f]);
      expect(await send(e, 'room:start', { fee: 200 })).toEqual({ ok: true });
      const [g, h] = [await s.person('Gita'), await s.person('Hari')];
      await s.room([g, h]);
      const mark = [a, c, e].map((p) => p.notes.length);
      await prices({ fixed: { gomoku: 300 } });
      await until(() => texts(g).includes(UP), 'the note in the lobby');
      await wait(100);
      expect([a, c, e].map((p, i) => texts(p).slice(mark[i]))).toEqual([[], [], []]);
      // the players of the game going on paid the old price; the new one is for their next game
      expect([await s.coinsOf(e), await s.coinsOf(f)]).toEqual([800, 800]);

      // switched off: not "free now"
      const seen = g.notes.length;
      await s.settings({ games: { gomoku: { enabled: false } } });
      await until(() => !g.settings.at(-1)!.games.gomoku.enabled, 'the switch');
      await wait(100);
      expect(texts(g).slice(seen).filter((t) => t.startsWith('🪙'))).toEqual([]);
      await s.settings({ games: { gomoku: { enabled: true } } });
    });

    it('on the result page everyone hears it too, and Play again asks for the new price', async () => {
      await prices({ fixed: { gomoku: 200 } });
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      await s.room([a, b]);
      expect(await send(a, 'room:start', { fee: 200 })).toEqual({ ok: true });
      await playOut(a, b);
      await prices({ fixed: { gomoku: 300 } });
      await until(() => texts(b).includes(UP) && b.state!.fee === 300, 'the note');
      expect(b.state!.phase).toBe('over');
      expect(texts(b)).not.toContain(READY);
    });
  });

  it('the most played games are counted again every 15 minutes: apps and rooms hear it only when a price changed', async () => {
    // no price of its own any more
    await prices({ fixed: { gomoku: null } });
    const day = istDay(new Date());
    const daily = s.db.collection<GameDailyDoc>('game_daily');
    await daily.deleteMany({});
    await daily.insertMany([{ _id: `${day}:gomoku`, day, kind: 'gomoku', started: 900 }, { _id: `${day}:ludo`, day, kind: 'ludo', started: 500 }] as GameDailyDoc[]);
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    await s.server.refreshPopular();
    await until(() => a.settings.at(-1)!.coins!.games.gomoku === 500, 'the first prices');
    expect(a.settings.at(-1)!.coins!.games).toEqual({ gomoku: 500, ludo: 50 });
    await s.room([a, b]);
    expect(a.state!.fee).toBe(500);
    const [seen, heard] = [a.settings.length, a.notes.length];

    // counted again with the same order: nobody hears anything
    await s.server.refreshPopular();
    await wait(100);
    expect([a.settings.length, a.notes.length]).toEqual([seen, heard]);

    // Ludo is played more now: this game costs less
    await daily.updateOne({ _id: `${day}:ludo` }, { $set: { started: 5000 } });
    await s.server.refreshPopular();
    await until(() => a.notes.length > heard && a.state!.fee === 50, 'the new price');
    expect(a.settings).toHaveLength(seen + 1);
    expect(texts(a).at(-1)).toBe(COIN_TEXT.price('Five in a Row', 50));
  });
});
