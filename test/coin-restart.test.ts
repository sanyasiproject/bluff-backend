// Coins across a server restart (MongoDB): what a running game cost stays with its room, and prices known again after a restart are nobody's change
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { istDay } from '../src/days.js';
import type { GameDailyDoc } from '../src/db/documents.js';
import type { LiveRoomDoc } from '../src/persist/types.js';
import { COIN_TEXT, FEE_BACK_SEC } from '../src/types.js';
import { coinServer, MONGO, open, playOut, send, texts, until, wait, type CoinServer, type Person } from './coins-helpers.js';
import './no-rescue.js';

describe.skipIf(!MONGO)('a restart in the middle', () => {
  let s: CoinServer;
  const back: Person[] = [];
  beforeAll(async () => {
    s = await coinServer('coin_restart', { persistRooms: { debounceMs: 20, playMs: 20 } });
    await s.settings({ coins: { fixed: { gomoku: 200 } } });
  }, 60_000);
  afterAll(async () => {
    back.forEach((p) => p.socket.disconnect());
    await s?.close();
  }, 60_000);

  const coins = (...people: Person[]) => Promise.all(people.map(s.coinsOf));
  const waiting = async (...people: Person[]) => (await Promise.all(people.map(s.feesOf))).flat().length;

  /** two people in a room on that server, with their seat tokens */
  async function room(url: string, ready = false) {
    const app = { coins: true, ...(ready && { ready: true }) };
    const accounts = [await s.person('Asha'), await s.person('Ravi')];
    const people = await Promise.all(accounts.map((p) => open(url, p.name, p, app)));
    back.push(...people);
    const made = await send(people[0], 'room:create', { game: 'gomoku' });
    const joined = await send(people[1], 'room:join', { code: made.code });
    await until(() => people[0].state?.players.length === 2, 'both in');
    return { people, code: made.code!, seats: [made.token!, joined.token!], app };
  }

  /** the old server saves and goes away; the people come back to a new one */
  async function restart(old: Awaited<ReturnType<CoinServer['boot']>>, from: Awaited<ReturnType<typeof room>>, rejoin = true) {
    await old.server.persist!.snapshotAll();
    from.people.forEach((p) => p.socket.disconnect());
    old.server.close();
    // a new process hasn't counted the plays yet
    s.store.settings.switches.popular = [];
    const next = await s.boot();
    const people = await Promise.all(from.people.map((p) => open(next.url, p.name, p, from.app)));
    back.push(...people);
    if (rejoin) await come(people, from);
    return { next, people };
  }
  async function come(people: Person[], from: Awaited<ReturnType<typeof room>>) {
    for (const [i, p] of people.entries()) expect(await send(p, 'room:rejoin', { code: from.code, token: from.seats[i] })).toEqual({ ok: true, code: from.code });
    await until(() => people.every((p) => !!p.state?.players.every((x) => x.connected)), 'both back');
  }

  it('a game that was paid for finishes on the new server: spent once; stopped in its first minute: back once; later: spent', async () => {
    for (const end of ['finish', 'stop', 'late stop'] as const) {
      const old = await s.boot();
      const from = await room(old.url);
      expect(await send(from.people[0], 'room:start', { fee: 200 })).toEqual({ ok: true });
      const playing = old.server.rooms.get(from.code);
      const { gameId } = playing;
      if (end === 'late stop') playing.startedAt = new Date(Date.now() - (FEE_BACK_SEC + 1) * 1000);
      const { next, people } = await restart(old, from);
      const [a, b] = people;
      const live = next.server.rooms.get(from.code);
      expect([live.gameId, Object.fromEntries(live.feePaid), live.feeBack]).toEqual([gameId, { [a.id]: 200, [b.id]: 200 }, null]);
      expect(await coins(a, b)).toEqual([800, 800]);
      if (end === 'finish') await playOut(a, b);
      else expect(await send(a, 'room:lobby')).toEqual({ ok: true });
      await until(async () => (await waiting(a, b)) === 0, 'the prices to settle');
      expect(await coins(a, b), end).toEqual(end === 'stop' ? [1000, 1000] : [800, 800]);
      if (end === 'stop') expect(texts(b)).toContain("Asha stopped the game. Everyone's 200 coins for the game came back");
      if (end === 'late stop') expect(texts(b)).toContain('Asha stopped the game');
    }
  });

  it('coins promised for playing at Start are paid after the restart, also when an admin changed them since', async () => {
    await s.settings({ coins: { fixed: { gomoku: -300 } } });
    const old = await s.boot();
    const from = await room(old.url);
    expect(await send(from.people[0], 'room:start', {})).toEqual({ ok: true });
    old.server.rooms.get(from.code).startedAt = new Date(Date.now() - 120_000);
    const { people } = await restart(old, from);
    await s.settings({ coins: { fixed: { gomoku: 200 } } });
    expect(people[0].state!.give).toBe(300);
    await playOut(people[0], people[1]);
    await until(() => !!people[0].state?.coinResults, 'the result');
    expect(people[0].state!.coinResults!.map((r) => [r.give, r.fee])).toEqual([[300, undefined], [300, undefined]]);
  }, 60_000);

  it('a room saved before games cost coins opens as one nobody paid for', async () => {
    const old = await s.boot();
    const from = await room(old.url);
    await s.settings({ coins: { fixed: { gomoku: 0 } } });
    expect(await send(from.people[0], 'room:start')).toEqual({ ok: true });
    const { next, people } = await restart(old, from, false);
    const rooms = s.db.collection<LiveRoomDoc>('live_rooms');
    const doc = (await rooms.findOne({ _id: from.code }))!;
    const state = JSON.parse(doc.state) as { $f: Record<string, unknown> };
    delete state.$f.feePaid;
    delete state.$f.feeBack;
    await rooms.updateOne({ _id: from.code }, { $set: { state: JSON.stringify(state) } });
    await come(people, from);
    const live = next.server.rooms.get(from.code);
    expect([live.feePaid, live.feeBack]).toEqual([new Map(), null]);
    expect(await send(people[0], 'room:lobby')).toEqual({ ok: true });
    await until(() => texts(people[1]).includes('Asha stopped the game. No coins moved'), 'the line');
    await s.settings({ coins: { fixed: { gomoku: 200 } } });
  });

  it('a room that comes back before the plays are counted shows the price then: no note, and everyone stays ready', async () => {
    await s.settings({ coins: { fixed: { gomoku: null } } });
    const day = istDay(new Date());
    await s.db.collection<GameDailyDoc>('game_daily').insertOne({ _id: `${day}:gomoku`, day, kind: 'gomoku', started: 90_000 } as GameDailyDoc);
    const old = await s.boot();
    await old.server.refreshPopular();
    const from = await room(old.url, true);
    expect(from.people[0].state!.fee).toBe(500);
    expect(await send(from.people[1], 'room:ready', { ready: true })).toEqual({ ok: true });

    // the new server's first count is slow
    let count = () => {};
    const slow = new Promise<void>((resolve) => (count = resolve));
    const real = s.store.gameStats.popular.bind(s.store.gameStats);
    const popular = vi.spyOn(s.store.gameStats, 'popular').mockImplementationOnce(async (...x) => {
      await slow;
      return real(...x);
    });
    const { people } = await restart(old, from);
    popular.mockRestore();
    const [a, b] = people;
    expect('fee' in a.state!).toBe(false);
    count();
    await until(() => a.state!.fee === 500 && b.state!.fee === 500, 'the price');
    await wait(50);
    expect([...texts(a), ...texts(b)].filter((t) => t.startsWith('🪙') || t.startsWith('Settings changed'))).toEqual([]);
    expect(b.state!.players.every((p) => p.ready)).toBe(true);
    // from now on a new price is a change like any other
    await s.db.collection<GameDailyDoc>('game_daily').insertOne({ _id: `${day}:ludo`, day, kind: 'ludo', started: 900_000 } as GameDailyDoc);
    const now = s.booted.at(-1)!;
    await now.refreshPopular();
    await until(() => texts(b).includes(COIN_TEXT.price('Five in a Row', 50)), 'the note');
  });

  it('prices of games that never got saved come back at the next start', async () => {
    const a = await s.person('Asha');
    await s.store.gameFees.take({ room: 'GONE', gameId: new ObjectId().toHexString(), userIds: [a.id], amount: 200 });
    await s.users.updateOne({ _id: new ObjectId(a.id) }, { $set: { 'gameFees.0.at': new Date(Date.now() - 7 * 60 * 60_000) } });
    expect(await coins(a)).toEqual([800]);
    await s.boot();
    await until(async () => (await coins(a))[0] === 1000, 'the price to come back');
    expect(await waiting(a)).toBe(0);
  });
});
