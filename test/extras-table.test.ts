// What people buy at a table (MongoDB): a sound, a big message, one emoji at everybody and three thrown back. Paid once, sent only when paid, and the coins come back when it's too late
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Room } from '../src/rooms.js';
import { STAKED_GAME_TEXT } from '../src/services/escrow.js';
import { SWITCH_TEXT } from '../src/switches.js';
import {
  BIG_GAP_MS,
  BIG_MAX,
  BLOCKED_MASK,
  COIN_TEXT,
  EXTRA_NOTES,
  SOUND_GAP_MS,
  SOUNDS,
  THROW_BACK_COUNT,
  THROW_BACK_MS,
  THROWS,
  WATCH_TALK_TEXT,
  type RoomMessage,
  type ThrowEvent,
} from '../src/types.js';
import { coinServer, MONGO, send, texts, until, wait, type CoinServer, type Person } from './coins-helpers.js';

/** what an app with the extras says about itself */
const APP = { coins: true, extras: true };
const COINS = 10_000;
const PRICE = { sound: 300, big: 1_500, throwAll: 100, throwBack: 400 };
const SOUND = { index: 0, price: PRICE.sound };
const BIG = { text: 'Well played', price: PRICE.big };
const BACK = { price: PRICE.throwBack };

/** the parts of a room these tests move time with */
interface Clocks {
  soundAt?: number;
  bigAt?: number;
  lastChat: Map<string, number>;
  hits?: Map<string, { at: number }>;
}

describe.skipIf(!MONGO)('extras bought at a table', () => {
  let s: CoinServer;
  beforeAll(async () => {
    // games are free here: only the extras move coins
    s = await coinServer('extras_table');
    await s.settings({ coins: { allFree: true } });
  }, 240_000);
  afterAll(() => s?.close(), 60_000);

  const roomOf = (code: string): Room => s.server.rooms.get(code);
  const clocks = (code: string) => roomOf(code) as unknown as Clocks;
  /** the 0.7 s gap between one person's messages is over */
  const rested = (code: string) => clocks(code).lastChat.clear();
  /** also hears the paid sounds and big messages */
  const listen = (p: Person): Person => {
    for (const event of ['sound', 'big']) p.socket.on(event, (data: unknown) => p.heard.push({ event, data }));
    return p;
  };
  const fan = async (name: string, coins = COINS, app: object = APP) => listen(await s.person(name, coins, app));
  const got = <T>(p: Person, event: string) => p.heard.filter((h) => h.event === event).map((h) => h.data as T);
  const me = (p: Person) => p.state!.players.find((x) => x.id === p.state!.meId)!;
  const idOf = (p: Person) => p.state!.meId;
  /** what the ledger and all accounts together hold: an extra takes the same from both */
  const books = async () => ({ ledger: (await s.ledger()).extras ?? 0, all: await s.allCoins() });
  const less = (b: { ledger: number; all: number }, coins: number) => ({ ledger: b.ledger - coins, all: b.all - coins });
  /** nothing was heard by anyone, a moment later */
  const silence = async (...people: Person[]) => {
    await wait(50);
    for (const p of people) expect(p.heard, p.name).toEqual([]);
  };
  /** the next extra's payment waits, already taken, until go() */
  const slowPay = () => {
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    let paid = false;
    const real = s.store.users.payTalk.bind(s.store.users);
    const spy = vi.spyOn(s.store.users, 'payTalk').mockImplementationOnce(async (id, n, why) => {
      const left = await real(id, n, why);
      paid = true;
      await gate;
      return left;
    });
    return { go, paid: () => until(() => paid, 'the payment'), done: () => spy.mockRestore() };
  };
  /** each extra as one tap at a table with `others` people and bots besides the buyer; throwing back needs a hit first */
  const TAPS = [
    { kind: 'sound', event: 'room:sound', payload: () => SOUND, price: () => PRICE.sound },
    { kind: 'big', event: 'room:big', payload: () => BIG, price: () => PRICE.big },
    { kind: 'throwAll', event: 'chat:throwAll', payload: (others: number) => ({ index: 5, price: PRICE.throwAll * others }), price: (others: number) => PRICE.throwAll * others },
    { kind: 'throwBack', event: 'chat:throwBack', payload: () => BACK, price: () => PRICE.throwBack },
  ] as const;
  /** `from` threw at `to` just now, without paying for it */
  const hit = (code: string, from: Person, to: Person, index = 5) => roomOf(code).noteHit({ from: idOf(from), to: idOf(to), index });

  describe('a sound', () => {
    it('costs its price once, everyone in the room hears it, and the ledger says extras', async () => {
      const [a, b, w] = [await fan('Asha'), await fan('Ravi'), await fan('Watcher')];
      await s.room([a, b, w]);
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      const [before, chat] = [await books(), (await s.ledger()).chat ?? 0];
      expect(await send(a, 'room:sound', { index: 2, price: PRICE.sound })).toEqual({ ok: true, coins: COINS - 300 });
      await until(() => [a, b, w].every((p) => p.heard.length === 1), 'the sound');
      for (const p of [a, b, w]) expect(p.heard).toEqual([{ event: 'sound', data: { from: idOf(a), name: 'Asha', index: 2 } }]);
      expect(await s.coinsOf(a)).toBe(COINS - 300);
      expect(await books()).toEqual(less(before, 300));
      expect((await s.ledger()).chat ?? 0).toBe(chat);
    });

    it('the next one waits 3 s, whoever taps it, and a refused one costs nothing', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      expect((await send(a, 'room:sound', SOUND)).ok).toBe(true);
      for (const p of [a, b]) {
        rested(code);
        expect(await send(p, 'room:sound', SOUND)).toEqual({ ok: false, error: COIN_TEXT.soundWait });
      }
      clocks(code).soundAt = Date.now() - SOUND_GAP_MS + 1_000;
      rested(code);
      expect(await send(b, 'room:sound', SOUND)).toEqual({ ok: false, error: COIN_TEXT.soundWait });
      clocks(code).soundAt = Date.now() - SOUND_GAP_MS;
      rested(code);
      expect(await send(b, 'room:sound', { ...SOUND, index: SOUNDS.length - 1 })).toEqual({ ok: true, coins: COINS - 300 });
      await until(() => a.heard.length === 2, 'both sounds');
      expect(await Promise.all([a, b].map(s.coinsOf))).toEqual([COINS - 300, COINS - 300]);
      expect(await books()).toEqual(less(before, 600));
    });

    it('two people at the same instant: one is played, the other gets the coins back', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      const pay = slowPay();
      const late = send(a, 'room:sound', { ...SOUND, index: 1 });
      await pay.paid();
      expect(await s.coinsOf(a)).toBe(COINS - 300);
      expect(await send(b, 'room:sound', { ...SOUND, index: 3 })).toEqual({ ok: true, coins: COINS - 300 });
      pay.go();
      expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      expect(await Promise.all([a, b].map(s.coinsOf))).toEqual([COINS, COINS - 300]);
      expect(await books()).toEqual(less(before, 300));
      expect(got(a, 'sound')).toEqual([{ from: idOf(b), name: 'Ravi', index: 3 }]);

      // the same without a slowed payment
      clocks(code).soundAt = 0;
      rested(code);
      const both = await Promise.all([a, b].map((p) => send(p, 'room:sound', SOUND)));
      expect(both.filter((r) => r.ok)).toHaveLength(1);
      expect([COIN_TEXT.extraLate, COIN_TEXT.soundWait]).toContain(both.find((r) => !r.ok)!.error);
      expect(await books()).toEqual(less(before, 600));
      await until(() => got(b, 'sound').length === 2, 'the second sound');
    });
  });

  describe('a big message', () => {
    it('goes across every screen and into the chat list, marked big', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      expect(await send(a, 'room:big', { ...BIG, text: '  Well \n played  ' })).toEqual({ ok: true, coins: COINS - 1_500 });
      await until(() => a.heard.length === 2 && b.heard.length === 2, 'the message');
      for (const p of [a, b]) {
        expect(got(p, 'big')).toEqual([{ from: idOf(a), name: 'Asha', text: 'Well played' }]);
        expect(got(p, 'room:msg')).toEqual([expect.objectContaining({ from: idOf(a), name: 'Asha', text: 'Well played', quick: false, big: true })]);
      }
      // a typed line stays a small one
      rested(code);
      expect((await send(b, 'room:say', { text: 'thanks' })).ok).toBe(true);
      const { messages } = (await send(b, 'room:messages')) as unknown as { messages: RoomMessage[] };
      expect(messages.map((m) => [m.text, m.big])).toEqual([['Well played', true], ['thanks', undefined]]);
      expect(await s.coinsOf(a)).toBe(COINS - 1_500);
      // the typed line was paid as a chat message
      expect(await books()).toEqual({ ledger: before.ledger - 1_500, all: before.all - 1_550 });
    });

    it('hides blocked words, on the screen and in the list', async () => {
      await s.settings({ blockedWords: ['bad'] });
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      expect((await send(a, 'room:big', { ...BIG, text: 'so b.a.d ok' })).ok).toBe(true);
      await s.settings({ blockedWords: [] });
      await until(() => b.heard.length === 2, 'the message');
      expect(b.heard.map((h) => (h.data as { text: string }).text)).toEqual([`so ${BLOCKED_MASK} ok`, `so ${BLOCKED_MASK} ok`]);
      expect(roomOf(code).messages.map((m) => m.text)).toEqual([`so ${BLOCKED_MASK} ok`]);
    });

    it('at most 40 letters, an emoji counted as one', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      await s.room([a, b]);
      const before = await books();
      expect(await send(a, 'room:big', { ...BIG, text: 'x'.repeat(BIG_MAX + 1) })).toEqual({ ok: false, error: `Big messages can be up to ${BIG_MAX} characters` });
      await silence(a, b);
      expect(await books()).toEqual(before);
      expect((await send(a, 'room:big', { ...BIG, text: '😂'.repeat(BIG_MAX) })).ok).toBe(true);
      expect(await books()).toEqual(less(before, 1_500));
    });

    it('the next one waits 5 s, whoever sends it', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      expect((await send(a, 'room:big', BIG)).ok).toBe(true);
      rested(code);
      expect(await send(b, 'room:big', BIG)).toEqual({ ok: false, error: COIN_TEXT.bigWait });
      clocks(code).bigAt = Date.now() - BIG_GAP_MS + 1_000;
      expect(await send(b, 'room:big', BIG)).toEqual({ ok: false, error: COIN_TEXT.bigWait });
      clocks(code).bigAt = Date.now() - BIG_GAP_MS;
      expect(await send(b, 'room:big', BIG)).toEqual({ ok: true, coins: COINS - 1_500 });
      expect(await books()).toEqual(less(before, 3_000));
    });

    it('two people at the same instant: one is shown, the other gets the coins back', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      const pay = slowPay();
      const late = send(a, 'room:big', BIG);
      await pay.paid();
      expect((await send(b, 'room:big', { ...BIG, text: 'Mine first' })).ok).toBe(true);
      pay.go();
      expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      expect(roomOf(code).messages.map((m) => m.text)).toEqual(['Mine first']);
      expect(await Promise.all([a, b].map(s.coinsOf))).toEqual([COINS, COINS - 1_500]);
      expect(await books()).toEqual(less(before, 1_500));
    });

    it('not at a staked table; a ranked one without a stake is fine', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      await s.room([a, b], { stake: 100 });
      const before = await books();
      expect(await send(a, 'room:big', BIG)).toEqual({ ok: false, error: COIN_TEXT.extraFriendly });
      await silence(a, b);
      expect(await books()).toEqual(before);
      // a sound may still be bought there
      expect((await send(a, 'room:sound', SOUND)).ok).toBe(true);
      const [c, d] = [await fan('Chitra'), await fan('Dev')];
      const ranked = await s.room([c, d], {}, 'bluff');
      expect(roomOf(ranked).ranked).toBe(true);
      expect((await send(c, 'room:big', BIG)).ok).toBe(true);
    });

    it('not while a real-time game is on, also when it starts while the message is paid', async () => {
      const app = { ...APP, games: ['fruit'] };
      const [a, b] = [await fan('Asha', COINS, app), await fan('Ravi', COINS, app)];
      const code = await s.room([a, b], {}, 'fruit');
      const before = await books();
      const pay = slowPay();
      const late = send(b, 'room:big', BIG);
      await pay.paid();
      expect(await send(a, 'room:start')).toEqual({ ok: true });
      await until(() => a.state?.phase === 'playing', 'the game');
      pay.go();
      expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      rested(code);
      expect(await send(a, 'room:big', BIG)).toEqual({ ok: false, error: COIN_TEXT.bigFast });
      await silence(a, b);
      expect(roomOf(code).messages).toEqual([]);
      expect(await Promise.all([a, b].map(s.coinsOf))).toEqual([COINS, COINS]);
      expect(await books()).toEqual(before);
    });

    it('fine in the lobby of a real-time game, and during a slow game', async () => {
      const app = { ...APP, games: ['fruit', 'gomoku'] };
      const [a, b] = [await fan('Asha', COINS, app), await fan('Ravi', COINS, app)];
      await s.room([a, b], {}, 'fruit');
      expect((await send(a, 'room:big', BIG)).ok).toBe(true);
      const [c, d] = [await fan('Chitra'), await fan('Dev')];
      await s.room([c, d]);
      expect(await send(c, 'room:start')).toEqual({ ok: true });
      expect((await send(c, 'room:big', BIG)).ok).toBe(true);
    });
  });

  describe('one emoji at everybody', () => {
    it('hits each person and bot with a seat, one after the other, and costs 100 for each', async () => {
      const [a, b, c, w] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra'), await fan('Watcher')];
      const code = await s.room([a, b, c, w], {}, 'bluff');
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      expect(await send(a, 'room:addBot')).toEqual({ ok: true });
      const bot = roomOf(code).members.find((m) => m.bot)!.id;
      const before = await books();
      expect(await send(a, 'chat:throwAll', { index: 5, price: 300 })).toEqual({ ok: true, coins: COINS - 300 });
      await until(() => [a, b, c, w].every((p) => got(p, 'throw').length === 3), 'three throws');
      const flown = got<ThrowEvent>(w, 'throw');
      expect(flown.map((t) => t.to).sort()).toEqual([idOf(b), idOf(c), bot].sort());
      expect(flown.map((t) => [t.from, t.index, t.pack])).toEqual(Array.from({ length: 3 }, () => [idOf(a), 5, 'all']));
      // the first goes at once, each next one a little later
      expect(flown[0].delay).toBeUndefined();
      expect(flown[1].delay).toBeGreaterThan(0);
      expect(flown[2].delay).toBeGreaterThan(flown[1].delay!);
      for (const p of [a, b, c]) expect(got(p, 'throw')).toEqual(flown);
      // the announcer says it once, and the table shows what they have left
      for (const p of [a, b, c, w]) await until(() => texts(p).includes(EXTRA_NOTES.throwAll('Asha', THROWS[5])), 'the note');
      expect(texts(b).filter((t) => t === EXTRA_NOTES.throwAll('Asha', THROWS[5]))).toHaveLength(1);
      await until(() => me(a).coins === COINS - 300, 'the coins on the table');
      expect(await s.coinsOf(a)).toBe(COINS - 300);
      expect(await books()).toEqual(less(before, 300));

      // a watcher hits everyone who plays
      expect(await send(w, 'chat:throwAll', { index: 0, price: 400 })).toEqual({ ok: true, coins: COINS - 400 });
      expect(await books()).toEqual(less(before, 700));
    });

    it('nobody to throw at: alone, or with only watchers', async () => {
      const [a, w] = [await fan('Asha'), await fan('Watcher')];
      const code = await s.room([a, w]);
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      const before = await books();
      expect(await send(a, 'chat:throwAll', { index: 0, price: 1_000 })).toEqual({ ok: false, error: COIN_TEXT.throwNobody });
      expect(await send(w, 'room:leave')).toEqual({ ok: true });
      rested(code);
      expect(await send(a, 'chat:throwAll', { index: 0, price: 1_000 })).toEqual({ ok: false, error: COIN_TEXT.throwNobody });
      await silence(a, w);
      expect(await books()).toEqual(before);
    });

    it('someone sat down since their app showed the price: asked again. Fewer people: only those are paid for', async () => {
      const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
      const code = await s.room([a, b, c]);
      const before = await books();
      expect(await send(a, 'chat:throwAll', { index: 1, price: 100 })).toEqual({ ok: false, error: COIN_TEXT.extraUp(200) });
      await silence(a, b, c);
      expect(await books()).toEqual(before);
      expect(await send(c, 'room:leave')).toEqual({ ok: true });
      rested(code);
      expect(await send(a, 'chat:throwAll', { index: 1, price: 200 })).toEqual({ ok: true, coins: COINS - 100 });
      expect(await books()).toEqual(less(before, 100));
    });

    it('someone it would hit leaves while it is paid: nothing flies and the coins come back', async () => {
      const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
      await s.room([a, b, c]);
      const before = await books();
      const pay = slowPay();
      const late = send(a, 'chat:throwAll', { index: 1, price: 200 });
      await pay.paid();
      expect(await send(c, 'room:leave')).toEqual({ ok: true });
      pay.go();
      expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      await silence(a, b, c);
      expect(texts(b)).not.toContain(EXTRA_NOTES.throwAll('Asha', THROWS[1]));
      expect(await s.coinsOf(a)).toBe(COINS);
      expect(await books()).toEqual(before);
    });
  });

  describe('throwing back', () => {
    it('three of the same fly back, once for each hit, and the thrower can answer again', async () => {
      const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
      await s.room([a, b, c]);
      expect(await send(b, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
      // a plain emoji thrown at one person
      expect(await send(a, 'chat:throw', { to: idOf(b), index: 7 })).toEqual({ ok: true, coins: COINS - 10 });
      const before = await books();
      expect(await send(c, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
      expect(await send(b, 'chat:throwBack', BACK)).toEqual({ ok: true, coins: COINS - 400 });
      await until(() => [a, b, c].every((p) => got(p, 'throw').length === 1 + THROW_BACK_COUNT), 'three back');
      const back = got<ThrowEvent>(c, 'throw').slice(1);
      expect(back.map((t) => [t.from, t.to, t.index, t.pack])).toEqual(Array.from({ length: THROW_BACK_COUNT }, () => [idOf(b), idOf(a), 7, 'back']));
      expect(back[0].delay).toBeUndefined();
      expect(back[1].delay).toBeGreaterThan(0);
      expect(back[2].delay).toBeGreaterThan(back[1].delay!);
      const note = EXTRA_NOTES.throwBack('Ravi', 'Asha', THROWS[7]);
      await until(() => texts(c).includes(note), 'the note');
      expect(texts(c).filter((t) => t === note)).toHaveLength(1);
      // the same hit again: too late
      expect(await send(b, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
      expect(await books()).toEqual(less(before, 400));
      // now it's Asha's turn to answer, and then Ravi's again
      expect(await send(a, 'chat:throwBack', BACK)).toEqual({ ok: true, coins: COINS - 410 });
      expect(await send(b, 'chat:throwBack', BACK)).toEqual({ ok: true, coins: COINS - 800 });
      expect(await Promise.all([a, b, c].map(s.coinsOf))).toEqual([COINS - 410, COINS - 800, COINS]);
      expect(await books()).toEqual(less(before, 1_200));
    });

    it('an emoji at everybody can be answered too, by a watcher only when one was thrown at them', async () => {
      const [a, b, w] = [await fan('Asha'), await fan('Ravi'), await fan('Watcher')];
      await s.room([a, b, w]);
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      expect((await send(a, 'chat:throwAll', { index: 3, price: 100 })).ok).toBe(true);
      expect(await send(w, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
      expect((await send(b, 'chat:throwBack', BACK)).ok).toBe(true);
      expect((await send(b, 'chat:throw', { to: idOf(w), index: 4 })).ok).toBe(true);
      expect((await send(w, 'chat:throwBack', BACK)).ok).toBe(true);
      await until(() => got(a, 'throw').length === 8, 'every throw');
      expect(got<ThrowEvent>(a, 'throw').slice(-3).map((t) => [t.to, t.index])).toEqual(Array.from({ length: 3 }, () => [idOf(b), 4]));
    });

    it('only for 10 s, with a little grace for a slow phone', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      hit(code, a, b);
      clocks(code).hits!.get(idOf(b))!.at -= THROW_BACK_MS + 3_000;
      expect(await send(b, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
      await silence(a, b);
      expect(await books()).toEqual(before);
      hit(code, a, b);
      clocks(code).hits!.get(idOf(b))!.at -= THROW_BACK_MS;
      expect((await send(b, 'chat:throwBack', BACK)).ok).toBe(true);
      expect(await books()).toEqual(less(before, 400));
    });

    it('not after the thrower left, also when they leave while it is paid', async () => {
      const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
      const code = await s.room([a, b, c]);
      const before = await books();
      hit(code, b, a);
      expect(await send(b, 'room:leave')).toEqual({ ok: true });
      expect(await send(a, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
      hit(code, c, a);
      const pay = slowPay();
      const late = send(a, 'chat:throwBack', BACK);
      await pay.paid();
      expect(await s.coinsOf(a)).toBe(COINS - 400);
      expect(await send(c, 'room:leave')).toEqual({ ok: true });
      pay.go();
      expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      await silence(a, b, c);
      expect(await s.coinsOf(a)).toBe(COINS);
      expect(await books()).toEqual(before);
    });

    it('someone else hits me while mine is paid: that one can still be answered', async () => {
      const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
      const code = await s.room([a, b, c]);
      const before = await books();
      hit(code, a, b, 5);
      const pay = slowPay();
      const first = send(b, 'chat:throwBack', BACK);
      await pay.paid();
      hit(code, c, b, 9);
      pay.go();
      expect(await first).toEqual({ ok: true, coins: COINS - 400 });
      pay.done();
      expect(await send(b, 'chat:throwBack', BACK)).toEqual({ ok: true, coins: COINS - 800 });
      await until(() => got(a, 'throw').length === 6, 'both answers');
      expect(got<ThrowEvent>(a, 'throw').map((t) => [t.to, t.index])).toEqual([...Array.from({ length: 3 }, () => [idOf(a), 5]), ...Array.from({ length: 3 }, () => [idOf(c), 9])]);
      expect(await books()).toEqual(less(before, 800));
    });
  });

  describe('every extra', () => {
    it.each(TAPS)('$kind: a guest is told to log in, also when guests chat for free', async ({ kind, event, payload, price }) => {
      const [a, g] = [await fan('Asha'), listen(await s.guest('Guest', APP))];
      const code = await s.room([a, g]);
      const before = await books();
      for (const guestsFree of [false, true]) {
        await s.settings({ coins: { guestsFree } });
        rested(code);
        if (kind === 'throwBack') hit(code, a, g);
        expect(await send(g, event, payload(1))).toEqual({ ok: false, error: COIN_TEXT.extraGuest(price(1)) });
      }
      await s.settings({ coins: { guestsFree: false } });
      await silence(a, g);
      expect(await books()).toEqual(before);
    });

    it.each(TAPS)('$kind: one coin short sends nothing and takes nothing', async ({ kind, event, payload, price }) => {
      const [a, b] = [await fan('Asha', price(1) - 1), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      if (kind === 'throwBack') hit(code, b, a);
      expect(await send(a, event, payload(1))).toEqual({ ok: false, error: COIN_TEXT.extraShort(price(1)) });
      await silence(a, b);
      expect(await s.coinsOf(a)).toBe(price(1) - 1);
      expect(await books()).toEqual(before);
      expect(me(a).coins).toBe(price(1) - 1);
    });

    it.each(TAPS)('$kind: all their coins, down to 0', async ({ kind, event, payload, price }) => {
      const [a, b] = [await fan('Asha', price(1)), await fan('Ravi')];
      const code = await s.room([a, b]);
      if (kind === 'throwBack') hit(code, b, a);
      expect(await send(a, event, payload(1))).toEqual({ ok: true, coins: 0 });
      expect(await s.coinsOf(a)).toBe(0);
    });

    it.each(TAPS)('$kind: a price that went up, is missing or silly is refused; one that came down is taken as it is now', async ({ kind, event, payload, price }) => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      if (kind === 'throwBack') hit(code, b, a);
      const { price: _, ...rest } = payload(1);
      for (const p of [undefined, null, '', String(price(1)), -price(1), 0, price(1) - 1, true, [price(1)], { n: 1 }]) {
        rested(code);
        expect(await send(a, event, { ...rest, price: p }), String(p)).toEqual({ ok: false, error: COIN_TEXT.extraUp(price(1)) });
      }
      const old = PRICE[kind];
      await s.settings({ coins: { [kind]: old + 50 } });
      rested(code);
      expect(await send(a, event, payload(1))).toEqual({ ok: false, error: COIN_TEXT.extraUp(price(1) + 50) });
      await silence(a, b);
      expect(await books()).toEqual(before);
      await s.settings({ coins: { [kind]: old - 50 } });
      rested(code);
      expect(await send(a, event, payload(1))).toEqual({ ok: true, coins: COINS - price(1) + 50 });
      await s.settings({ coins: { [kind]: old } });
      expect(await books()).toEqual(less(before, price(1) - 50));
    });

    it.each(TAPS)('$kind: a price of 0 switches it off', async ({ kind, event, payload }) => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      if (kind === 'throwBack') hit(code, b, a);
      await s.settings({ coins: { [kind]: 0 } });
      const off = [await send(a, event, payload(1))];
      rested(code);
      off.push(await send(a, event, { ...payload(1), price: 0 }));
      await s.settings({ coins: { [kind]: PRICE[kind] } });
      expect(off).toEqual([{ ok: false, error: COIN_TEXT.extraOff }, { ok: false, error: COIN_TEXT.extraOff }]);
      await silence(a, b);
      expect(await books()).toEqual(before);
    });

    it('a missing or silly index or text is refused before anything is paid', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      const bad = [undefined, null, -1, 1.5, '0', true, 1_000];
      for (const index of [...bad, SOUNDS.length]) {
        rested(code);
        expect(await send(a, 'room:sound', { index, price: PRICE.sound }), String(index)).toEqual({ ok: false, error: 'Invalid sound' });
      }
      for (const index of [...bad, THROWS.length]) {
        rested(code);
        expect(await send(a, 'chat:throwAll', { index, price: 100 }), String(index)).toEqual({ ok: false, error: 'Invalid emoji' });
      }
      for (const text of [undefined, null, '', ' \n ', 5, ['hi']]) {
        rested(code);
        expect(await send(a, 'room:big', { text, price: PRICE.big }), String(text)).toEqual({ ok: false, error: 'Type a message first' });
      }
      await silence(a, b);
      expect(await books()).toEqual(before);
    });

    it('the quick chat and room chat switches turn them off', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      hit(code, b, a);
      await s.settings({ chat: { quick: false } });
      const quick = [];
      for (const { event, payload } of TAPS.filter((t) => t.kind !== 'big')) quick.push((await send(a, event, payload(1))).error);
      await s.settings({ chat: { quick: true, room: false } });
      const typed = await send(a, 'room:big', BIG);
      await s.settings({ chat: { room: true } });
      expect(quick).toEqual(Array.from({ length: 3 }, () => SWITCH_TEXT.quickChat));
      expect(typed).toEqual({ ok: false, error: SWITCH_TEXT.roomChat });
      await silence(a, b);
      expect(await books()).toEqual(before);
    });

    it('a muted watcher can buy nothing; once the host lets them talk they can', async () => {
      const [a, b, w] = [await fan('Asha'), await fan('Ravi'), await fan('Watcher')];
      const code = await s.room([a, b, w]);
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      expect(await send(a, 'room:watchTalk', { on: false })).toEqual({ ok: true });
      const before = await books();
      hit(code, a, w);
      for (const { kind, event, payload } of TAPS) expect(await send(w, event, payload(2)), kind).toEqual({ ok: false, error: WATCH_TALK_TEXT.refused });
      await silence(a, b, w);
      expect(await books()).toEqual(before);
      expect(await send(a, 'room:watchTalk', { on: true })).toEqual({ ok: true });
      expect((await send(w, 'room:sound', SOUND)).ok).toBe(true);
      expect(await books()).toEqual(less(before, 300));
    });

    it.each(TAPS)('$kind: two taps at the same instant pay once', async ({ kind, event, payload, price }) => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      if (kind === 'throwBack') hit(code, b, a);
      const taps = await Promise.all([send(a, event, payload(1)), send(a, event, payload(1))]);
      expect(taps[0]).toEqual({ ok: true, coins: COINS - price(1) });
      expect(taps[1].ok).toBe(false);
      expect(await s.coinsOf(a)).toBe(COINS - price(1));
      expect(await books()).toEqual(less(before, price(1)));
      const sent = kind === 'throwBack' ? THROW_BACK_COUNT : 1;
      await until(() => got(b, kind === 'sound' || kind === 'big' ? kind : 'throw').length >= sent, 'what was bought');
      await wait(50);
      expect(got(b, kind === 'sound' || kind === 'big' ? kind : 'throw')).toHaveLength(sent);
    });

    it('a second extra waits while the first is still being paid', async () => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      hit(code, b, a);
      const pay = slowPay();
      const first = send(a, 'room:sound', SOUND);
      await pay.paid();
      expect(await send(a, 'chat:throwBack', BACK)).toEqual({ ok: false, error: COIN_TEXT.extraBusy });
      pay.go();
      expect((await first).ok).toBe(true);
      pay.done();
      // the hit is still there to answer
      expect((await send(a, 'chat:throwBack', BACK)).ok).toBe(true);
      expect(await books()).toEqual(less(before, 700));
    });

    it.each(TAPS)('$kind: they left, or the room closed, while it was paid: nothing is sent and the coins come back', async ({ kind, event, payload, price }) => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      const room = roomOf(code);
      if (kind === 'throwBack') hit(code, a, b);
      let pay = slowPay();
      let sent = send(b, event, payload(1));
      await pay.paid();
      expect(await s.coinsOf(b)).toBe(COINS - price(1));
      expect(await send(b, 'room:leave')).toEqual({ ok: true });
      pay.go();
      expect(await sent).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      expect(await s.coinsOf(b)).toBe(COINS);
      expect(await books()).toEqual(before);

      const c = await fan('Chitra');
      expect((await send(c, 'room:join', { code, name: 'Chitra' })).ok).toBe(true);
      const again = await books();
      if (kind === 'throwBack') hit(code, c, a);
      pay = slowPay();
      sent = send(a, event, payload(1));
      await pay.paid();
      await s.admin('post', `/rooms/${code}/close`).expect(200);
      pay.go();
      expect(await sent).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      expect(await s.coinsOf(a)).toBe(COINS);
      expect(await books()).toEqual(again);
      await silence(a, b, c);
      expect(room.messages).toEqual([]);
    });

    it.each(TAPS)('$kind: a database error sends nothing and takes nothing, and the next tap works', async ({ kind, event, payload, price }) => {
      const [a, b] = [await fan('Asha'), await fan('Ravi')];
      const code = await s.room([a, b]);
      const before = await books();
      if (kind === 'throwBack') hit(code, b, a);
      const pay = vi.spyOn(s.store.users, 'payTalk').mockRejectedValueOnce(new Error('no connection'));
      expect((await send(a, event, payload(1))).ok).toBe(false);
      pay.mockRestore();
      await silence(a, b);
      expect(await books()).toEqual(before);
      rested(code);
      expect(await send(a, event, payload(1))).toEqual({ ok: true, coins: COINS - price(1) });
      expect(await books()).toEqual(less(before, price(1)));
    });
  });

  it("a held stake or coins lost in bets can't buy extras", async () => {
    const [a, b] = [await fan('Asha', 390), await fan('Ravi')];
    await s.room([a, b], { stake: 100 });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing', 'the game');
    expect(await send(a, 'room:sound', SOUND)).toEqual({ ok: false, error: COIN_TEXT.extraShort(300) });
    expect(await s.coinsOf(a)).toBe(290);

    const [c, d] = [await fan('Chitra', 500), await fan('Dev')];
    const bets = await s.room([c, d], { stake: 100, bets: true }, 'bluff');
    expect(await send(c, 'room:start')).toEqual({ ok: true });
    await until(() => c.state?.phase === 'playing', 'the game');
    const before = await books();
    // 200 of the 400 coins in the account are Dev's once the game is saved
    const lost = { from: idOf(c), to: idOf(d), amount: 100 };
    roomOf(bets).game!.bets.push(lost, { ...lost });
    expect(await send(c, 'room:sound', SOUND)).toEqual({ ok: false, error: STAKED_GAME_TEXT });
    expect(await books()).toEqual(before);
    // the winner may, and the table counts it from what it shows
    expect(await send(d, 'room:sound', SOUND)).toEqual({ ok: true, coins: COINS - 400 });
    expect(roomOf(bets).members.find((m) => m.userId === d.id)!.coins).toBe(COINS - 300);
  });

  it('someone on an older app still plays along: they see everything, are hit, counted and answered, and the game starts', async () => {
    const [a, old] = [await fan('Asha'), await fan('Old', 5, {})];
    const code = await s.room([a, old]);
    const before = await books();
    expect((await send(a, 'room:sound', SOUND)).ok).toBe(true);
    rested(code);
    expect((await send(a, 'room:big', BIG)).ok).toBe(true);
    rested(code);
    expect(await send(a, 'chat:throwAll', { index: 2, price: 100 })).toEqual({ ok: true, coins: COINS - 1_900 });
    // their own emoji is free, and can be thrown back
    expect(await send(old, 'chat:throw', { to: idOf(a), index: 6 })).toEqual({ ok: true });
    expect(await send(a, 'chat:throwBack', BACK)).toEqual({ ok: true, coins: COINS - 2_300 });
    await until(() => got(old, 'throw').length === 2 + THROW_BACK_COUNT, 'every throw');
    expect([got(old, 'sound').length, got(old, 'big').length, got(old, 'room:msg').length]).toEqual([1, 1, 1]);
    expect(await s.coinsOf(old)).toBe(5);
    expect(await books()).toEqual(less(before, 2_300));
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => old.state?.phase === 'playing', 'the game');
    expect(old.state!.extra).toBeUndefined();
  });

  it('many people buying at once pay exactly for what was sent', async () => {
    const people: Person[] = [];
    for (const name of ['Asha', 'Ravi', 'Chitra', 'Dev', 'Esha']) people.push(await fan(name, 1_000));
    const code = await s.room(people);
    const before = await books();
    let paid = 0;
    for (let round = 0; round < 4; round++) {
      rested(code);
      clocks(code).soundAt = 0;
      const acks = await Promise.all(people.map((p, i) => (i % 2 === 0 ? send(p, 'room:sound', SOUND) : send(p, 'chat:throwAll', { index: 0, price: 400 }))));
      acks.forEach((r, i) => (paid += r.ok ? (i % 2 === 0 ? 300 : 400) : 0));
    }
    // two throws each for Ravi and Dev, one sound a round
    expect(paid).toBe(4 * 400 + 4 * 300);
    await until(() => got(people[0], 'throw').length === 16 && got(people[0], 'sound').length === 4, 'everything sent');
    expect(await books()).toEqual(less(before, paid));
    for (const c of await Promise.all(people.map(s.coinsOf))) expect(c).toBeGreaterThanOrEqual(0);
  });
});
