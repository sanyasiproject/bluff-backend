// What a game cost when it ends: spent when it was played, back when it was stopped early, by an error or by an admin. The lines people read say the same (first two parts no DB, the rest MongoDB)
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountInfo, GameRecord, StakeHold } from '../src/models.js';
import { DEFAULT_ROOM_LIMITS, RoomManager } from '../src/rooms.js';
import { safe } from '../src/safe.js';
import { registerHandlers } from '../src/socket.js';
import { Switches } from '../src/switches.js';
import { COIN_TEXT, FEE_BACK_SEC, GAME_CATALOG, GAME_ERROR_TEXT, RANK_KICK_WAIT_MS, type CoinResult, type CoinsBackEvent, type GameKind } from '../src/types.js';
import { coinServer, MONGO, open, playOut, send, texts, until, type CoinServer, type Person } from './coins-helpers.js';
import { playing } from './persist/movers.js';
import './no-rescue.js';

const BACK = COIN_TEXT.back(200);
const ago = (sec: number) => new Date(Date.now() - sec * 1000);

describe('the line when a game stops', () => {
  /** a game of this kind everyone paid 200 for, stopped by removing people one by one; its last line */
  const stopped = (kind: GameKind, sec: number, paid = 200) => {
    const r = playing(kind, Math.max(2, GAME_CATALOG.find((g) => g.kind === kind)!.minPlayers));
    r.startedAt = ago(sec);
    if (paid > 0) r.feePaid = new Map(r.members.map((m) => [m.id, paid]));
    const events = r.members.slice(1).flatMap((m) => (r.table!.over ? [] : r.hostKick(r.hostId, m.id).events));
    return r.table!.aborted ? r.announce(events).at(-1)!.text : null;
  };

  it('is true in every game: free ones move no coins, a price that comes back is told, a spent one is not hidden', () => {
    let seen = 0;
    for (const { kind } of GAME_CATALOG) {
      const free = stopped(kind, 5, 0);
      // a game that still finds a winner is not a stopped one
      if (free === null) continue;
      seen++;
      expect(free, kind).toMatch(/\. (No coins moved|Nothing counts)$/);
      const said = free.replace('. No coins moved', '');
      expect(stopped(kind, 5), kind).toBe(`${said}. ${BACK}`);
      // chess: "Nothing counts" isn't true either once the price stays spent
      expect(stopped(kind, FEE_BACK_SEC + 1), kind).toBe(said.replace('. Nothing counts', ''));
    }
    expect(seen).toBeGreaterThan(GAME_CATALOG.length * 0.8);
  });

  it('what was decided when it stopped stays: the saved game and the line agree', () => {
    const r = playing('gomoku', 2);
    r.feePaid = new Map([['u1', 200], ['u2', 200]]);
    r.startedAt = ago(FEE_BACK_SEC - 1);
    expect(r.stopLine('It stopped. No coins moved')).toBe(`It stopped. ${BACK}`);
    // the minute is over by the time it's saved
    r.startedAt = ago(FEE_BACK_SEC + 30);
    expect(r.snapshot('ended_early')).toMatchObject({ fees: { u1: 200, u2: 200 }, feeBack: true });
    // a game played to the end gives nothing back, however short it was
    const played = playing('gomoku', 2);
    played.feePaid = new Map([['u1', 200]]);
    played.startedAt = ago(5);
    expect(played.snapshot('finished')).not.toHaveProperty('feeBack');
    // an admin or an error stops one that ran long
    const late = playing('gomoku', 2);
    late.feePaid = new Map([['u1', 200]]);
    late.startedAt = ago(900);
    expect(late.snapshot('ended_early')).not.toHaveProperty('feeBack');
    expect(late.stopFees(true)).toBe(true);
    expect(late.snapshot('ended_early')).toMatchObject({ feeBack: true });
    // a free game has nothing to say about prices
    const free = playing('gomoku', 2);
    expect(free.stopFees(true)).toBe(false);
    expect(free.stopLine('It stopped. No coins moved')).toBe('It stopped. No coins moved');
    expect(free.snapshot('ended_early')).not.toHaveProperty('fees');
  });
});

describe('games that vanish or break without a database', () => {
  let io: Server;
  let rooms: RoomManager;
  let handlers: ReturnType<typeof registerHandlers>;
  let url = '';
  const saved: GameRecord[] = [];
  const returned: StakeHold[] = [];
  const people: Person[] = [];

  beforeAll(async () => {
    const http = createServer();
    io = new Server(http);
    rooms = new RoomManager({ ...DEFAULT_ROOM_LIMITS, createsPerIp: 10_000, liveRoomsPerIp: 10_000 });
    const switches = new Switches();
    switches.paid = true;
    switches.set({ games: {}, coins: { fixed: { gomoku: 200 } } });
    handlers = registerHandlers(io, rooms, {
      resolveUser: async (t) => ({ id: t.repeat(24).slice(0, 24), username: `user_${t}`, displayName: `User ${t}` }),
      getAccounts: async (ids) => new Map(ids.map((id) => [id, { coins: 1000, level: 1, avatar: null, habits: null } as unknown as AccountInfo])),
      switches,
      takeFees: async () => [],
      returnFees: async (h) => void returned.push(h),
      onGameEnd: async (r) => {
        saved.push(r);
        return [] as CoinResult[];
      },
    });
    await new Promise<void>((resolve) => http.listen(0, resolve));
    url = `http://localhost:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    people.forEach((p) => p.socket.disconnect());
    handlers.stop();
    void io.close();
  });

  /** a running game two people paid for 15 minutes ago */
  async function game(x: string, y: string) {
    const [a, b] = [await open(url, x, { id: x, token: x }, { coins: true }), await open(url, y, { id: y, token: y }, { coins: true })];
    people.push(a, b);
    const { code } = await send(a, 'room:create', { name: x, game: 'gomoku' });
    await send(b, 'room:join', { code, name: y });
    await until(() => a.state?.players.length === 2, 'both in');
    expect(await send(a, 'room:start', { fee: 200 })).toEqual({ ok: true });
    const room = rooms.get(code!);
    room.startedAt = ago(900);
    return { a, b, room };
  }

  it('everyone closed their app and never came back: the idle sweep saves the game and its price is spent, like for anyone who walks out', async () => {
    const { a, b, room } = await game('a', 'b');
    a.socket.disconnect();
    b.socket.disconnect();
    await until(() => room.members.every((m) => m.socketId === null), 'both gone');
    handlers.sweep(Date.now() + 3 * 60 * 60_000);
    await until(() => saved.some((r) => r.roomCode === room.code), 'the save');
    const record = saved.find((r) => r.roomCode === room.code)!;
    expect(record).toMatchObject({ status: 'ended_early', fees: { ['a'.repeat(24)]: 200, ['b'.repeat(24)]: 200 } });
    expect(record.feeBack).toBeUndefined();
  });

  it("a broken game that can't even be saved gives the price straight back", async () => {
    const { a, b, room } = await game('c', 'd');
    const { gameId } = room;
    vi.spyOn(room, 'snapshot').mockImplementation(() => {
      throw new Error('broken');
    });
    safe(room, 'test', () => {
      throw new Error('boom');
    });
    await until(() => returned.length > 0 && b.state?.phase === 'lobby' && a.notes.at(-1)?.error === true, 'the lobby and its note');
    expect(returned).toEqual([{ room: room.code, gameId, userIds: ['c'.repeat(24), 'd'.repeat(24)], amount: 200 }]);
    expect(a.notes.at(-1)).toMatchObject({ text: GAME_ERROR_TEXT.en.replace('No coins moved', BACK), error: true });
  });
});

describe.skipIf(!MONGO)('how a game ends decides what happens to its price', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('game_fees_ends');
    await s.settings({ coins: { fixed: { gomoku: 200 } } });
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  const coins = (...people: Person[]) => Promise.all(people.map(s.coinsOf));
  const waiting = async (...people: Person[]) => (await Promise.all(people.map(s.feesOf))).flat().length;
  const settled = (...people: Person[]) => until(async () => (await waiting(...people)) === 0, 'the prices to settle');
  const said = (p: Person, text: string) => until(() => texts(p).includes(text), `"${text}"`);
  /** the coins:back events their app gets from now on */
  const hears = (p: Person) => {
    const got: CoinsBackEvent[] = [];
    p.socket.on('coins:back', (e: CoinsBackEvent) => got.push(e));
    return got;
  };

  /** it is this person's turn and nobody has moved for 2 minutes, so the host may remove them from a ranked game */
  const stalledBy = (code: string, p: Person) => {
    const room = s.server.rooms.get(code);
    (room.plugged as unknown as { turnId: string }).turnId = p.state!.meId;
    room.movedAt = new Date(Date.now() - RANK_KICK_WAIT_MS);
  };

  /** these people in a game they paid 200 each for, started `sec` seconds ago (short ones pay no daily reward, so only the price moves coins) */
  async function game(names: string[], sec: number, config: object = {}) {
    const people: Person[] = [];
    for (const name of names) people.push(await s.person(name));
    const code = await s.room(people, config);
    expect(await send(people[0], 'room:start', { fee: 200 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'), 'the game');
    const room = s.server.rooms.get(code);
    room.startedAt = ago(sec);
    return { people, room, code };
  }

  it('played to the end: spent, the result says what it cost, and a second save of the same game moves nothing', async () => {
    const save = vi.spyOn(s.store.games, 'save');
    const { people } = await game(['Asha', 'Ravi', 'Chitra'], 5);
    const [a, b, c] = people;
    const before = (await s.ledger()).game_fee;
    // walking out of a game that goes on is not a stop, even in the first minute
    await send(c, 'room:leave');
    await playOut(a, b);
    await until(() => !!a.state!.coinResults, 'the result');
    expect(a.state!.coinResults!.map((r) => [r.fee, r.feeBack, r.coins])).toEqual([[200, undefined, 800], [200, undefined, 800], [200, undefined, 800]]);
    expect(a.state!.players.map((p) => p.coins)).toEqual([800, 800]);
    expect(await coins(a, b, c)).toEqual([800, 800, 800]);
    expect(await waiting(a, b, c)).toBe(0);
    const record = save.mock.calls.at(-1)![0];
    save.mockRestore();
    expect(record.fees).toEqual({ [a.id]: 200, [b.id]: 200, [c.id]: 200 });
    expect(record).not.toHaveProperty('feeBack');
    expect(await s.store.games.save({ ...record, feeBack: true })).toEqual([]);
    expect(await coins(a, b, c)).toEqual([800, 800, 800]);
    // spent coins went to nobody: they left at the start and nothing came in
    expect((await s.ledger()).game_fee).toBe(before);
  });

  it('stopped in the first minute: everyone gets it back, once, and hears it', async () => {
    const { people, code } = await game(['Asha', 'Ravi'], 10);
    const [a, b] = people;
    const before = (await s.ledger()).game_fee;
    expect(await coins(a, b)).toEqual([800, 800]);
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await said(b, "Asha stopped the game. Everyone's 200 coins for the game came back");
    await settled(a, b);
    expect(await coins(a, b)).toEqual([1000, 1000]);
    expect((await s.ledger()).game_fee - before).toBe(400);
    // the lobby shows the coins again
    await until(() => b.state!.players.every((p) => p.coins === 1000), 'the coins');
    expect(b.state!.phase).toBe('lobby');
    // the next game of the same room costs it again
    expect(await send(a, 'room:start', { fee: 200 })).toEqual({ ok: true });
    expect(await coins(a, b)).toEqual([800, 800]);
    expect(s.server.rooms.get(code).feeBack).toBeNull();
  });

  it('over because someone walked out: in the first minute everyone gets it back and hears it once, later it is spent', async () => {
    const early = await game(['Asha', 'Ravi'], 10);
    const [a, b] = early.people;
    const [stayed, left] = [hears(a), hears(b)];
    expect(await send(b, 'room:leave')).toEqual({ ok: true });
    await until(() => !!a.state!.coinResults, 'the result');
    expect(a.state!.coinResults!.map((r) => [r.fee, r.feeBack, r.coins])).toEqual([[undefined, 200, 1000], [undefined, 200, 1000]]);
    expect(await coins(a, b)).toEqual([1000, 1000]);
    expect(texts(a).filter((t) => t === BACK)).toHaveLength(1);
    // the one who left isn't at the table to read it: their own app says it
    await until(() => left.length > 0, 'their own line');
    expect([stayed, left]).toEqual([[], [{ game: 'gomoku', coins: 200 }]]);

    // the ledger tells here: a longer game also pays its daily reward
    const late = await game(['Chitra', 'Dev'], FEE_BACK_SEC + 1);
    const before = (await s.ledger()).game_fee;
    const spent = hears(late.people[1]);
    expect(await send(late.people[1], 'room:leave')).toEqual({ ok: true });
    await until(() => !!late.people[0].state!.coinResults, 'the result');
    expect(late.people[0].state!.coinResults!.map((r) => [r.fee, r.feeBack])).toEqual([[200, undefined], [200, undefined]]);
    expect((await s.ledger()).game_fee).toBe(before);
    expect(texts(late.people[0]).some((t) => t.includes('came back'))).toBe(false);
    expect(spent).toEqual([]);
  });

  it('alone with a bot and gone again in the first minute: it comes back too', async () => {
    for (const [sec, back] of [[5, 200], [FEE_BACK_SEC + 1, 0]] as const) {
      const a = await s.person('Asha');
      const code = await s.room([a]);
      expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
      expect(await send(a, 'room:start', { fee: 200 })).toEqual({ ok: true });
      s.server.rooms.get(code).startedAt = ago(sec);
      const before = (await s.ledger()).game_fee;
      expect(await send(a, 'room:leave')).toEqual({ ok: true });
      await settled(a);
      expect((await s.ledger()).game_fee - before, `${sec} s`).toBe(back);
    }
  });

  it('stopped after a minute: spent, and nobody reads that no coins moved', async () => {
    const { people } = await game(['Asha', 'Ravi'], FEE_BACK_SEC + 1);
    const [a, b] = people;
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await said(b, 'Asha stopped the game');
    await settled(a, b);
    expect(await coins(a, b)).toEqual([800, 800]);
    expect(texts(b).some((t) => t.includes('No coins moved') || t.includes('came back'))).toBe(false);
  });

  it("a Stop only the host may give saves and settles nothing when someone else tries it", async () => {
    const save = vi.spyOn(s.store.games, 'save');
    const { people, room } = await game(['Asha', 'Ravi'], 10);
    const [a, b] = people;
    expect(await send(b, 'room:lobby')).toEqual({ ok: false, error: 'Only the host can end the game' });
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
    expect([room.phase, room.feeBack]).toEqual(['playing', null]);
    expect(await waiting(a, b)).toBe(2);
    await playOut(a, b);
    await settled(a, b);
    expect(await coins(a, b)).toEqual([800, 800]);
  });

  it('a server error or an admin gives it back at any time', async () => {
    const one = await game(['Asha', 'Ravi'], 900);
    safe(one.room, 'test', () => {
      throw new Error('boom');
    });
    await said(one.people[1], GAME_ERROR_TEXT.en.replace('No coins moved', BACK));
    await settled(...one.people);
    expect(await coins(...one.people)).toEqual([1000, 1000]);

    const two = await game(['Chitra', 'Dev'], 900);
    const closed = two.people.map(hears);
    await s.admin('post', `/rooms/${two.code}/close`).expect(200);
    await settled(...two.people);
    expect(await coins(...two.people)).toEqual([1000, 1000]);
    // the room is gone: each app hears it
    await until(() => closed.every((c) => c.length > 0), 'their own lines');
    expect(closed).toEqual([[{ game: 'gomoku', coins: 200 }], [{ game: 'gomoku', coins: 200 }]]);

    // an admin's removal that leaves one person ends the game too
    const three = await game(['Esha', 'Farhan'], 900);
    await s.admin('post', `/rooms/${three.code}/remove`).send({ playerId: three.people[1].state!.meId }).expect(200);
    await said(three.people[0], `Game stopped, not enough players left. ${BACK}`);
    await settled(...three.people);
    expect(await coins(...three.people)).toEqual([1000, 1000]);
  });

  it('someone the host removed gets theirs back at once, however long it ran; the others paid for the game that went on', async () => {
    const { people, code } = await game(['Asha', 'Ravi', 'Chitra'], 900);
    const [a, b, c] = people;
    const heard = people.map(hears);
    const before = (await s.ledger()).game_fee;
    stalledBy(code, c);
    expect(await send(a, 'room:kick', { memberId: c.state!.meId })).toEqual({ ok: true });
    await until(() => heard[2].length > 0, 'their own line');
    expect(a.state!.phase).toBe('playing');
    expect([await coins(a, b, c), await waiting(a, b), await waiting(c)]).toEqual([[800, 800, 1000], 2, 0]);
    await playOut(a, b);
    await until(() => !!a.state!.coinResults, 'the result');
    const line = (p: Person) => a.state!.coinResults!.find((r) => r.playerId === p.state!.meId)!;
    expect(people.map((p) => [line(p).fee, line(p).feeBack])).toEqual([[200, undefined], [200, undefined], [undefined, undefined]]);
    // once: the save found nothing left to give back
    expect([await waiting(...people), (await s.ledger()).game_fee - before, await s.coinsOf(c)]).toEqual([0, 200, 1000]);
    expect(heard).toEqual([[], [], [{ game: 'gomoku', coins: 200 }]]);
  });

  it('voted out of a staked game: the price comes back at once too', async () => {
    const { people } = await game(['Asha', 'Ravi', 'Chitra'], 900, { stake: 100 });
    const [a, b, c] = people;
    const heard = hears(c);
    expect(await send(b, 'room:voteRemove', { target: c.state!.meId })).toEqual({ ok: true });
    await send(a, 'room:vote', { yes: true });
    await send(a, 'room:voteApprove', { yes: true });
    await until(() => heard.length > 0, 'their own line');
    expect(heard).toEqual([{ game: 'gomoku', coins: 200 }]);
    expect(a.state!.phase).toBe('playing');
    expect(await waiting(c)).toBe(0);
  });

  it('a removal that ends the game: late, only the removed person gets it back; early, everyone', async () => {
    const late = await game(['Asha', 'Ravi'], FEE_BACK_SEC + 1);
    stalledBy(late.code, late.people[1]);
    expect(await send(late.people[0], 'room:kick', { memberId: late.people[1].state!.meId })).toEqual({ ok: true });
    await said(late.people[0], 'Game stopped, not enough players left');
    await settled(...late.people);
    expect(await coins(...late.people)).toEqual([800, 1000]);

    const early = await game(['Chitra', 'Dev'], 20);
    stalledBy(early.code, early.people[1]);
    expect(await send(early.people[0], 'room:kick', { memberId: early.people[1].state!.meId })).toEqual({ ok: true });
    await said(early.people[0], `Game stopped, not enough players left. ${BACK}`);
    await settled(...early.people);
    expect(await coins(...early.people)).toEqual([1000, 1000]);
  });

  it('a staked game stopped before anyone won: the stakes are lost as before, the price comes back in the first minute', async () => {
    const lost = 'Asha ended the game before anyone won. Everyone lost their 100 coin stake';
    const early = await game(['Asha', 'Ravi'], 10, { stake: 100 });
    expect(await coins(...early.people)).toEqual([700, 700]);
    expect(await send(early.people[0], 'room:lobby')).toEqual({ ok: true });
    await said(early.people[1], `${lost}. ${BACK}`);
    await settled(...early.people);
    await until(async () => (await coins(...early.people)).join() === '900,900', 'the coins');

    const late = await game(['Asha', 'Ravi'], FEE_BACK_SEC + 1, { stake: 100 });
    expect(await send(late.people[0], 'room:lobby')).toEqual({ ok: true });
    await said(late.people[1], lost);
    await settled(...late.people);
    expect(await coins(...late.people)).toEqual([700, 700]);
  });

  it('a staked game played to the end: the winner takes the pot, and both paid for the game', async () => {
    const { people } = await game(['Asha', 'Ravi'], 5, { stake: 100 });
    const [a, b] = people;
    const winner = await playOut(a, b);
    await until(() => !!a.state!.coinResults, 'the result');
    expect(a.state!.coinResults!.map((r) => [r.fee, r.change]).sort()).toEqual([[200, -100], [200, 100]]);
    expect(await coins(winner, winner === a ? b : a)).toEqual([900, 700]);
  });

  it("a price that can't be settled never stops the save: it goes back by itself later", async () => {
    const { people, room } = await game(['Asha', 'Ravi'], 5);
    const [a, b] = people;
    const { gameId } = room;
    const fees = (s.store.games as unknown as { fees: { settle: (...x: unknown[]) => Promise<number> } }).fees;
    const settle = vi.spyOn(fees, 'settle').mockRejectedValue(new Error('no connection'));
    await playOut(a, b);
    await until(() => !!a.state!.coinResults, 'the result');
    settle.mockRestore();
    expect(a.state!.coinResults!.some((r) => 'fee' in r || 'feeBack' in r)).toBe(false);
    expect((await s.feesOf(a)).map((f) => f.game)).toEqual([gameId]);
    expect(await s.store.gameFees.refundOrphans((code) => s.server.rooms.liveGameOf(code), Date.now() + 7 * 60 * 60_000)).toBe(2);
    expect(await coins(a, b)).toEqual([1000, 1000]);
  });

  it('over a whole evening the accounts and the coin ledger agree to the last coin', async () => {
    const sum = (net: Record<string, number>) => Object.values(net).reduce((n, x) => n + x, 0);
    const [a, b, poor] = [await s.person('Asha', 5000), await s.person('Ravi', 5000), await s.person('Poor', 10)];
    const room = s.server.rooms.get(await s.room([a, b, poor]));
    const before = { all: await s.allCoins(), net: await s.ledger() };
    // refused, then without them: stopped at once, stopped late, played long enough for the daily reward, and the same with a stake
    expect((await send(a, 'room:start', { fee: 200 })).ok).toBe(false);
    await send(poor, 'room:leave');
    const evening = [{ sec: 5, stop: true }, { sec: FEE_BACK_SEC + 5, stop: true }, { sec: 40 }, { sec: 40, stake: 100 }];
    for (const { sec, stop, stake = 0 } of evening) {
      expect(await send(a, 'room:config', { ...a.state!.config, stake })).toEqual({ ok: true });
      expect(await send(a, 'room:start', { fee: 200 })).toEqual({ ok: true });
      await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing', 'the game');
      room.startedAt = ago(sec);
      (room as unknown as { lastChat: Map<string, number> }).lastChat.clear();
      expect((await send(a, 'room:say', { text: 'good luck' })).ok).toBe(true);
      if (!stop) await playOut(a, b);
      await room.saving;
      expect(await send(a, 'room:lobby')).toEqual({ ok: true });
      await room.saving;
      await until(() => a.state!.phase === 'lobby', 'the lobby');
    }
    const net = await s.ledger();
    expect(await waiting(a, b, poor)).toBe(0);
    // three of the four games were spent, by two people; four typed lines
    expect(net.game_fee - (before.net.game_fee ?? 0)).toBe(-1200);
    expect(net.chat - (before.net.chat ?? 0)).toBe(-200);
    expect((await s.allCoins()) - before.all).toBe(sum(net) - sum(before.net));
  });
});
