// Emoji and messages cost coins in a room (MongoDB): paid once from the tap, sent only when paid, and free for older apps
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STAKED_GAME_TEXT } from '../src/services/escrow.js';
import { COIN_TEXT, WATCH_TALK_TEXT } from '../src/types.js';
import { coinServer, MONGO, send, until, wait, type CoinServer, type Person } from './coins-helpers.js';
import './no-rescue.js';

const EMOJI = { kind: 'reaction', index: 0 };
const LINE = { kind: 'message', index: 0 };

describe.skipIf(!MONGO)('messages that cost coins', () => {
  let s: CoinServer;
  beforeAll(async () => {
    // games are free here: only messages move coins
    s = await coinServer('chat_coins');
    await s.settings({ coins: { allFree: true } });
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  /** the 0.7 s gap between one person's messages is over */
  const rested = (code: string) => (s.server.rooms.get(code) as unknown as { lastChat: Map<string, number> }).lastChat.clear();
  const events = (p: Person) => p.heard.map((h) => h.event);
  const me = (p: Person) => p.state!.players.find((x) => x.id === p.state!.meId)!;
  const chatNet = async () => (await s.ledger()).chat ?? 0;

  it('an emoji 10 (thrown and on the pile too), a ready line 20, a typed line 50: each paid once, and the reply says what is left', async () => {
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    const code = await s.room([a, b], {}, 'bluff');
    const before = { chat: await chatNet(), all: await s.allCoins() };
    expect(await send(a, 'chat:send', EMOJI)).toEqual({ ok: true, coins: 990 });
    rested(code);
    expect(await send(a, 'chat:throw', { to: b.state!.meId, index: 0 })).toEqual({ ok: true, coins: 980 });
    rested(code);
    expect(await send(a, 'chat:send', LINE)).toEqual({ ok: true, coins: 960 });
    rested(code);
    expect(await send(a, 'room:say', { text: 'hello all' })).toEqual({ ok: true, coins: 910 });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing', 'the game');
    rested(code);
    expect(await send(b, 'chat:send', { ...EMOJI, on: 'pile' })).toEqual({ ok: true, coins: 990 });
    await until(() => a.heard.length >= 6 && b.heard.length >= 6, 'every message');
    // the ready line comes as a chat bubble and in the room's list
    expect(events(b)).toEqual(['chat', 'throw', 'chat', 'room:msg', 'room:msg', 'chat']);
    expect(events(a)).toEqual(events(b));
    expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([910, 990]);
    // the coins left the accounts and went to nobody
    expect((await chatNet()) - before.chat).toBe(-100);
    expect((await s.allCoins()) - before.all).toBe(-100);
    // the table shows them with the next view
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => b.state!.phase === 'lobby', 'the lobby');
    expect([me(a).coins, me(b).coins]).toEqual([910, 990]);
  });

  it('a double tap pays once: the gap counts from the tap', async () => {
    const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
    await s.room([a, b]);
    const taps = await Promise.all([send(a, 'chat:send', EMOJI), send(a, 'chat:send', EMOJI), send(a, 'room:say', { text: 'hi' }), send(a, 'chat:throw', { to: b.state!.meId, index: 0 })]);
    expect(taps).toEqual([{ ok: true, coins: 990 }, ...Array.from({ length: 3 }, () => ({ ok: false, error: 'Slow down' }))]);
    expect(await s.coinsOf(a)).toBe(990);
    await wait(50);
    expect(events(b)).toEqual(['chat']);
  });

  it('too few coins: nothing is sent and nothing is paid', async () => {
    const [a, b] = [await s.person('Asha', 19), await s.person('Ravi')];
    const code = await s.room([a, b]);
    expect(await send(a, 'room:say', { text: 'hello' })).toEqual({ ok: false, error: COIN_TEXT.talk(50) });
    rested(code);
    expect(await send(a, 'chat:send', LINE)).toEqual({ ok: false, error: COIN_TEXT.talk(20) });
    rested(code);
    expect(await send(a, 'chat:send', EMOJI)).toEqual({ ok: true, coins: 9 });
    rested(code);
    expect(await send(a, 'chat:throw', { to: b.state!.meId, index: 1 })).toEqual({ ok: false, error: COIN_TEXT.talk(10) });
    await wait(50);
    expect(events(b)).toEqual(['chat']);
    expect(s.server.rooms.get(code).messages).toEqual([]);
    expect(await s.coinsOf(a)).toBe(9);
  });

  it('guests log in to send, unless guests are free; people on older apps send as before, and nothing touches their account', async () => {
    const [a, old] = [await s.person('Asha'), await s.person('Old', 5, {})];
    const [g, oldGuest] = [await s.guest('Guest'), await s.guest('Old Guest', {})];
    const code = await s.room([a, old, g, oldGuest]);
    expect(await send(g, 'chat:send', EMOJI)).toEqual({ ok: false, error: COIN_TEXT.talkGuest(10) });
    expect(await send(g, 'chat:send', LINE)).toEqual({ ok: false, error: 'Slow down' });
    rested(code);
    expect(await send(g, 'room:say', { text: 'hello' })).toEqual({ ok: false, error: COIN_TEXT.talkGuest(50) });
    const pay = vi.spyOn(s.store.users, 'payTalk');
    for (const p of [old, oldGuest]) {
      expect(await send(p, 'chat:send', LINE)).toEqual({ ok: true });
      rested(code);
      expect(await send(p, 'room:say', { text: 'hello' })).toEqual({ ok: true });
    }
    await s.settings({ coins: { guestsFree: true } });
    rested(code);
    expect(await send(g, 'room:say', { text: 'free now' })).toEqual({ ok: true });
    await s.settings({ coins: { guestsFree: false } });
    expect(pay).not.toHaveBeenCalled();
    expect(await s.coinsOf(old)).toBe(5);
    expect(s.server.rooms.get(code).messages).toHaveLength(5);
    // a price of 0 is free for everyone, without a look at the account
    await s.settings({ coins: { emoji: 0 } });
    expect(await send(a, 'chat:send', EMOJI)).toEqual({ ok: true });
    await s.settings({ coins: { emoji: 10 } });
    expect(pay).not.toHaveBeenCalled();
    pay.mockRestore();
    expect(await s.coinsOf(a)).toBe(1000);
  });

  it('watchers pay the same; a refused message (muted, switched off, empty) costs nothing', async () => {
    const [a, b, w] = [await s.person('Asha'), await s.person('Ravi'), await s.person('Watcher')];
    const code = await s.room([a, b, w]);
    expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
    expect(await send(w, 'room:say', { text: 'well played' })).toEqual({ ok: true, coins: 950 });
    s.server.rooms.get(code).setWatchTalk(a.state!.meId, false);
    rested(code);
    expect(await send(w, 'chat:send', EMOJI)).toEqual({ ok: false, error: WATCH_TALK_TEXT.refused });
    expect((await send(a, 'room:say', { text: '   ' })).ok).toBe(false);
    expect((await send(a, 'chat:send', { kind: 'message', index: 999 })).ok).toBe(false);
    // nothing to react to in the lobby
    expect((await send(a, 'chat:send', { ...EMOJI, on: 'pile' })).ok).toBe(false);
    await s.settings({ chat: { quick: false, room: false } });
    expect((await send(a, 'chat:send', EMOJI)).ok).toBe(false);
    expect((await send(a, 'room:say', { text: 'hello' })).ok).toBe(false);
    await s.settings({ chat: { quick: true, room: true } });
    expect([await s.coinsOf(a), await s.coinsOf(w)]).toEqual([1000, 950]);
  });

  describe('while the coins are on their way', () => {
    /** the next payment waits until go() */
    const slowPay = () => {
      let go = () => {};
      const gate = new Promise<void>((resolve) => (go = resolve));
      let paid = false;
      const real = s.store.users.payTalk.bind(s.store.users);
      const spy = vi.spyOn(s.store.users, 'payTalk').mockImplementationOnce(async (id, n) => {
        const left = await real(id, n);
        paid = true;
        await gate;
        return left;
      });
      return { go, isPaid: () => paid, done: () => spy.mockRestore() };
    };

    it('a typed line is in the list only once it is paid', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      const code = await s.room([a, b]);
      const pay = slowPay();
      const sent = send(a, 'room:say', { text: 'wait for it' });
      await until(pay.isPaid, 'the payment');
      expect(s.server.rooms.get(code).messages).toEqual([]);
      expect(b.heard).toEqual([]);
      pay.go();
      expect(await sent).toEqual({ ok: true, coins: 950 });
      pay.done();
      expect(s.server.rooms.get(code).messages.map((m) => m.text)).toEqual(['wait for it']);
      await until(() => b.heard.length === 1, 'the line');
    });

    it('they left the room, or it closed: nothing is sent and the coins go back, without an error', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      const code = await s.room([a, b]);
      const before = await chatNet();
      let pay = slowPay();
      let sent = send(b, 'room:say', { text: 'bye' });
      await until(pay.isPaid, 'the payment');
      expect(await s.coinsOf(b)).toBe(950);
      expect(await send(b, 'room:leave')).toEqual({ ok: true });
      pay.go();
      expect(await sent).toEqual({ ok: true });
      pay.done();
      expect(await s.coinsOf(b)).toBe(1000);
      expect([a.heard, s.server.rooms.get(code).messages]).toEqual([[], []]);

      pay = slowPay();
      sent = send(a, 'chat:send', EMOJI);
      await until(pay.isPaid, 'the payment');
      await s.admin('post', `/rooms/${code}/close`).expect(200);
      pay.go();
      expect(await sent).toEqual({ ok: true });
      pay.done();
      expect(await s.coinsOf(a)).toBe(1000);
      expect((await chatNet()) - before).toBe(0);
    });

    it('a database error sends nothing and takes nothing', async () => {
      const [a, b] = [await s.person('Asha'), await s.person('Ravi')];
      await s.room([a, b]);
      const pay = vi.spyOn(s.store.users, 'payTalk').mockRejectedValueOnce(new Error('no connection'));
      expect((await send(a, 'chat:send', EMOJI)).ok).toBe(false);
      pay.mockRestore();
      expect(b.heard).toEqual([]);
      expect(await s.coinsOf(a)).toBe(1000);
    });
  });

  it('in a staked game the table counts it from what it shows, never below 0; the reply says what the account has', async () => {
    const [a, b] = [await s.person('Asha', 170), await s.person('Ravi')];
    const code = await s.room([a, b], { stake: 100 });
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing', 'the game');
    const seat = () => s.server.rooms.get(code).members.find((m) => m.userId === a.id)!;
    // 170 on the table, 70 in the account: the stake is held
    expect([seat().coins, await s.coinsOf(a)]).toEqual([170, 70]);
    expect(await send(a, 'chat:send', LINE)).toEqual({ ok: true, coins: 50 });
    expect(seat().coins).toBe(150);
    await s.users.updateOne({ _id: new ObjectId(a.id) }, { $set: { coins: 10 } });
    rested(code);
    // the held stake can't be spent on messages
    expect(await send(a, 'chat:send', LINE)).toEqual({ ok: false, error: COIN_TEXT.talk(20) });
    seat().coins = 5;
    rested(code);
    expect(await send(a, 'chat:send', EMOJI)).toEqual({ ok: true, coins: 0 });
    expect(seat().coins).toBe(0);
  });

  it("coins already lost in bets can't be spent on messages: whoever won them gets them all", async () => {
    const [a, b] = [await s.person('Asha', 330), await s.person('Ravi')];
    const code = await s.room([a, b], { stake: 100, bets: true }, 'bluff');
    expect(await send(a, 'room:start')).toEqual({ ok: true });
    await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing', 'the game');
    // two bets lost: 200 of the 230 coins in the account are Ravi's once the game is saved
    const lost = { from: a.state!.meId, to: b.state!.meId, amount: 100 };
    s.server.rooms.get(code).game!.bets.push(lost, { ...lost });
    expect(await send(a, 'chat:send', LINE)).toEqual({ ok: true, coins: 210 });
    rested(code);
    expect(await send(a, 'chat:send', LINE)).toEqual({ ok: false, error: STAKED_GAME_TEXT });
    rested(code);
    expect(await send(a, 'chat:send', EMOJI)).toEqual({ ok: true, coins: 200 });
    // the winner talks as before
    expect(await send(b, 'room:say', { text: 'well played' })).toEqual({ ok: true, coins: 850 });
    expect(await send(a, 'room:leave')).toEqual({ ok: true });
    await until(() => !!b.state!.coinResults, 'the result');
    expect(b.state!.coinResults!.map((r) => [r.change, r.bets])).toEqual([[-100, -200], [100, 200]]);
    expect([await s.coinsOf(a), await s.coinsOf(b)]).toEqual([0, 1250]);
    // the game is over and paid: Ravi's coins are free to spend again
    rested(code);
    expect(await send(b, 'chat:send', EMOJI)).toEqual({ ok: true, coins: 1240 });
  });

  it('nudges and private messages stay free; many people talking at once pay exactly their own', async () => {
    const people = [];
    for (const name of ['Asha', 'Ravi', 'Chitra', 'Dev', 'Esha']) people.push(await s.person(name, 60, { coins: true, ready: true }));
    const [a, b] = people;
    const code = await s.room(people);
    const befriend = async () => {
      const name = (await s.users.findOne({ _id: new ObjectId(b.id) }))!.username;
      await s.api().post('/api/friends/request').set('Authorization', `Bearer ${a.token}`).send({ username: name }).expect(200);
      await s.api().post(`/api/friends/${a.id}/accept`).set('Authorization', `Bearer ${b.token}`).expect(204);
    };
    await befriend();
    expect((await s.api().post(`/api/friends/${b.id}/messages`).set('Authorization', `Bearer ${a.token}`).send({ text: 'hi' })).status).toBeLessThan(300);
    expect((await send(a, 'room:nudge')).ok).toBe(true);
    expect(await s.coinsOf(a)).toBe(60);

    const before = { chat: await chatNet(), all: await s.allCoins() };
    let paid = 0;
    for (let round = 0; round < 3; round++) {
      rested(code);
      const acks = await Promise.all(people.map((p, i) => (i % 2 === 0 ? send(p, 'chat:send', LINE) : send(p, 'room:say', { text: `round ${round}` }))));
      acks.forEach((r, i) => (paid += r.ok ? (i % 2 === 0 ? 20 : 50) : 0));
    }
    // 60 coins buy three ready lines, or one typed line
    expect(await Promise.all(people.map(s.coinsOf))).toEqual([0, 10, 0, 10, 0]);
    expect(paid).toBe(280);
    expect((await chatNet()) - before.chat).toBe(-280);
    expect((await s.allCoins()) - before.all).toBe(-280);
  });
});
