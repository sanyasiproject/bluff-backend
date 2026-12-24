// Paid extras, the odd moments (MongoDB): settings left from another day, coins on their way out, a refund the database refuses at first, and who sits at the table
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BombGame } from '../src/games/bomb/game.js';
import type { DartsGame } from '../src/games/darts/game.js';
import type { Room } from '../src/rooms.js';
import { COIN_TEXT, EXTRA_NOTES, THROWS, type RoomView } from '../src/types.js';
import { coinServer, MONGO, playOut, send, texts, until, type CoinServer, type Person } from './coins-helpers.js';

const APP = { coins: true, extras: true, ready: false, games: ['gomoku', 'chess', 'ludo', 'bomb', 'darts', 'fruit'] };
const COINS = 10_000;
const SOUND = { index: 0, price: 300 };
const BIG = { text: 'Well played', price: 1_500 };

describe.skipIf(!MONGO)('paid extras, the odd moments', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('extras_edges');
    // games are free here: only the extras move coins
    await s.settings({ coins: { allFree: true } });
  }, 240_000);
  afterAll(() => s?.close(), 60_000);

  const fan = (name: string, coins = COINS, app: object = APP) => s.person(name, coins, app);
  const roomOf = (code: string): Room => s.server.rooms.get(code);
  const idOf = (p: Person) => p.state!.meId;
  const memberOf = (code: string, p: Person) => roomOf(code).members.find((m) => m.userId === p.id)!;
  const heard = (p: Person, event: string) => p.heard.filter((h) => h.event === event).length;
  const extras = async () => (await s.ledger()).extras ?? 0;
  /** the 0.7 s gap between one person's messages is over */
  const rested = (code: string) => (roomOf(code) as unknown as { lastChat: Map<string, number> }).lastChat.clear();
  /** the next extra's payment waits, already taken, until go() */
  const slowPay = () => {
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    let paid = false;
    const real = s.store.users.payTalk.bind(s.store.users);
    const spy = vi.spyOn(s.store.users, 'payTalk').mockImplementationOnce(async (...args) => {
      const left = await real(...args);
      paid = true;
      await gate;
      return left;
    });
    return { go: () => go(), paid: () => until(() => paid, 'the payment'), done: () => spy.mockRestore() };
  };

  it('Ludo left with two dice picked can be picked again once they are off: with one die', async () => {
    const a = await fan('Asha');
    const code = await s.room([a], {}, 'ludo');
    const set = (patch: object) => send(a, 'room:config', { ...a.state!.config, ...patch });
    await s.settings({ coins: { twoDice: 0 } });
    // picked while they were open
    roomOf(code).config = { ...roomOf(code).config, opts: { twoDice: true, mode: 'quick' } };
    expect(await set({ voice: false, opts: { twoDice: true, mode: 'quick' } })).toEqual({ ok: true });
    await until(() => a.state!.config.opts?.twoDice === true, 'two dice in the view');
    expect(await set({ game: 'gomoku' })).toEqual({ ok: true });
    await until(() => a.state!.config.game === 'gomoku', 'the other game');
    expect(await set({ game: 'ludo' })).toEqual({ ok: true });
    await until(() => a.state!.config.game === 'ludo', 'Ludo again');
    expect(a.state!.config.opts).toEqual({ mode: 'quick' });
    // picking them now is still refused
    expect(await set({ opts: { twoDice: true } })).toEqual({ ok: false, error: COIN_TEXT.twoDiceOff });
    await s.settings({ coins: { twoDice: 1_500 } });
  });

  it('someone who comes in on the result page is not at the table: not hit, not counted', async () => {
    const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
    const code = await s.room([a, b], {}, 'gomoku');
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await playOut(a, b);
    // seated for the next game, as in a game with more seats
    expect((await send(c, 'room:join', { code, name: 'Chitra' })).error).toBeUndefined();
    memberOf(code, c).watching = false;
    expect(roomOf(code).tableMates(idOf(a)).map((m) => m.name)).toEqual(['Ravi']);
    rested(code);
    expect(await send(a, 'chat:throwAll', { index: 5, price: 100 })).toEqual({ ok: true, coins: (await s.coinsOf(a)) });
    await until(() => heard(b, 'throw') === 1, 'the throw');
  });

  it('someone who gets up to watch while it is paid is not hit: the coins come back', async () => {
    const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
    await s.room([a, b, c], {}, 'ludo');
    const before = await extras();
    const pay = slowPay();
    const late = send(a, 'chat:throwAll', { index: 1, price: 200 });
    await pay.paid();
    expect(await send(c, 'room:watch', { watching: true })).toEqual({ ok: true });
    pay.go();
    expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
    pay.done();
    expect([await s.coinsOf(a), await extras(), heard(c, 'throw')]).toEqual([COINS, before, 0]);
    expect(texts(b)).not.toContain(EXTRA_NOTES.throwAll('Asha', THROWS[1]));
  });

  it('throwing back goes only to the person on the card: not to someone who threw meanwhile', async () => {
    const [a, b, c] = [await fan('Asha'), await fan('Ravi'), await fan('Chitra')];
    const code = await s.room([a, b, c], {}, 'ludo');
    const hit = (from: Person) => roomOf(code).noteHit({ from: idOf(from), to: idOf(a), index: 2 });
    hit(b);
    hit(c);
    expect(await send(a, 'chat:throwBack', { price: 400, to: idOf(b) })).toEqual({ ok: false, error: COIN_TEXT.throwBackLate });
    expect(await s.coinsOf(a)).toBe(COINS);
    expect(await send(a, 'chat:throwBack', { price: 400, to: idOf(c) })).toEqual({ ok: true, coins: COINS - 400 });
    await until(() => heard(c, 'throw') === 3, 'three throws');
  });

  it('a big message over a chess game: fine while it is only rated, refused with a stake', async () => {
    const [a, b] = [await fan('Asha'), await fan('Ravi')];
    const code = await s.room([a, b], { opts: { time: '3+2' } }, 'chess');
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing', 'the game');
    expect((a.state!.plugged as { chess: { rated: boolean } }).chess.rated).toBe(true);
    expect((await send(b, 'room:big', BIG)).ok).toBe(true);
    expect(roomOf(code).phase).toBe('playing');
    const [c, d] = [await fan('Chitra'), await fan('Dev')];
    await s.room([c, d], { stake: 100, opts: { time: '3+2' } }, 'chess');
    expect(await send(c, 'room:start')).toEqual({ ok: true });
    await until(() => c.state?.phase === 'playing', 'the staked game');
    expect(await send(d, 'room:big', BIG)).toEqual({ ok: false, error: COIN_TEXT.extraFriendly });
    expect(heard(c, 'room:msg')).toBe(0);
  });

  it('coins on their way out are off the table at once, and back when it was too late', async () => {
    const [a, b] = [await fan('Asha', 1_000), await fan('Ravi')];
    const code = await s.room([a, b]);
    const pay = slowPay();
    const late = send(a, 'room:sound', SOUND);
    await pay.paid();
    expect(memberOf(code, a).coins).toBe(700);
    expect((await send(b, 'room:sound', SOUND)).ok).toBe(true);
    pay.go();
    expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
    pay.done();
    expect([memberOf(code, a).coins, await s.coinsOf(a)]).toEqual([1_000, 1_000]);
    // refused by the account: nothing left the table either
    await s.users.updateOne({ username: { $exists: true }, displayName: 'Asha', coins: 1_000 }, { $set: { coins: 50 } });
    rested(code);
    (roomOf(code) as unknown as { soundAt: number }).soundAt = 0;
    expect(await send(a, 'room:sound', SOUND)).toEqual({ ok: false, error: COIN_TEXT.extraShort(300) });
    expect(memberOf(code, a).coins).toBe(1_000);
  });

  it('left and came back while it was paid: the table shows the coins that came back too', async () => {
    const [a, b] = [await fan('Asha'), await fan('Ravi')];
    const code = await s.room([b, a]);
    const pay = slowPay();
    const late = send(a, 'room:sound', SOUND);
    await pay.paid();
    expect(await send(a, 'room:leave')).toEqual({ ok: true });
    expect((await send(a, 'room:join', { code, name: 'Asha' })).error).toBeUndefined();
    await until(() => memberOf(code, a)?.coins === COINS - 300, 'the new seat');
    pay.go();
    expect(await late).toEqual({ ok: false, error: COIN_TEXT.extraLate });
    pay.done();
    expect([memberOf(code, a).coins, await s.coinsOf(a)]).toEqual([COINS, COINS]);
  });

  it('the database refuses the refund at first: it is tried again until the coins are back', async () => {
    const [a, b] = [await fan('Asha'), await fan('Ravi')];
    await s.room([a, b]);
    const before = await extras();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refund = vi.spyOn(s.store.users, 'returnTalk').mockRejectedValueOnce(new Error('no answer'));
    const pay = slowPay();
    const late = send(a, 'room:sound', SOUND);
    await pay.paid();
    expect((await send(b, 'room:sound', SOUND)).ok).toBe(true);
    pay.go();
    expect((await late).ok).toBe(false);
    pay.done();
    expect(await s.coinsOf(a)).toBe(COINS - 300);
    await until(async () => (await s.coinsOf(a)) === COINS, 'the coins back');
    expect(refund).toHaveBeenCalledTimes(2);
    refund.mockRestore();
    quiet.mockRestore();
    // only the sound that was played is spent
    expect((await extras()) - before).toBe(-300);
  });

  it('an app that shows extras but hides the prices counts as one that has to update', async () => {
    const [a, b] = [await fan('Asha'), await fan('Ravi', COINS, { ...APP, coins: undefined })];
    const code = await s.room([a, b], {}, 'ludo');
    expect([memberOf(code, a).hasExtras, memberOf(code, b).hasExtras]).toEqual([true, false]);
  });

  it('Bomb Pass hears at once who can still pay to come back', async () => {
    const a = await fan('Asha', 1_200);
    const code = await s.room([a], { opts: { hearts: 3, speed: 'slow' } }, 'bomb');
    for (let i = 0; i < 2; i++) expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing', 'the game');
    const g = roomOf(code).plugged as unknown as BombGame;
    expect([...g.buyers!]).toEqual([idOf(a)]);
    expect((await send(a, 'room:sound', SOUND)).ok).toBe(true);
    expect([...g.buyers!]).toEqual([]);
  });

  it('Darts: another dart thrown while it was paid stays, and the coins come back', async () => {
    const a = await fan('Asha');
    const code = await s.room([a], { opts: { start: 301, darts: 3 }, botLevel: 'normal' }, 'darts');
    expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    const g = roomOf(code).plugged as unknown as DartsGame;
    const throwAt = (x: number, y: number) => send(a, 'game:move', { kind: 'darts', move: { type: 'throw', x, y } });
    await until(() => a.state?.phase === 'playing' && g.turnId === idOf(a) && !g.turnDone, 'my turn', 20_000);
    expect(await throwAt(2, 2)).toEqual({ ok: true });
    await until(() => (a.state as RoomView & { extra?: { kind: string } }).extra?.kind === 'rethrow', 'the offer');
    const pay = slowPay();
    const bought = send(a, 'extra:buy', { kind: 'rethrow', price: 500 });
    await pay.paid();
    expect(await throwAt(0, 0)).toEqual({ ok: true });
    const left = g.left.get(idOf(a));
    pay.go();
    expect(await bought).toEqual({ ok: false, error: COIN_TEXT.extraLate });
    pay.done();
    expect([g.thrown.length, g.left.get(idOf(a)), await s.coinsOf(a)]).toEqual([2, left, COINS]);
  }, 30_000);
});
