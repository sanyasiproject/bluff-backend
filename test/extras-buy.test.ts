// Paid extras at the table (MongoDB): extra:buy (Sea Battle's radar, Bomb Pass's comeback, Darts' dart again) and Ludo's two dice in the lobby and at the start.
// Every test looks at the coins in the account and in the ledger, not only at the answer
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BombGame } from '../src/games/bomb/game.js';
import type { DartsGame } from '../src/games/darts/game.js';
import type { LudoGame } from '../src/games/ludo/game.js';
import type { SeaGame } from '../src/games/seabattle/game.js';
import type { ServerDeps } from '../src/server.js';
import { COIN_TEXT, EXTRA_NOTES, extraOpen, LUDO_HOME, SEA_SIZE, seaShipCells, type GameExtra, type RoomView } from '../src/types.js';
import { coinServer, MONGO, send, texts, until, wait, type CoinServer, type Person } from './coins-helpers.js';
import { admin, cupRules, dropDb, fresh, lobby, matchOf, player, startServer, send as cupSend, type Player } from './cups-socket-helpers.js';
import './no-rescue.js';

const RADAR = 1_000;
const COMEBACK = 1_000;
const RETHROW = 500;
const NEW_APP = { coins: true, extras: true, ready: false, pairs: true, games: ['seabattle', 'bomb', 'darts', 'ludo', 'gomoku'] };

/** a person who also keeps every view they got */
type Buyer = Person & { views: RoomView[] };

/** a coin server where the games themselves are free, and helpers around it */
async function extrasServer(name: string, deps: Partial<ServerDeps> = {}) {
  const s = await coinServer(name, deps);
  await s.settings({ coins: { fixed: { seabattle: 0, bomb: 0, darts: 0, ludo: 200, gomoku: 0 } } });
  const keep = (p: Person): Buyer => {
    const views: RoomView[] = [];
    p.socket.on('state', (v: RoomView) => views.push(v));
    return Object.assign(p, { views });
  };
  return {
    ...s,
    buyer: async (who: string, coins = 5_000, app: object = NEW_APP) => keep(await s.person(who, coins, app)),
    guestBuyer: async (who: string) => keep(await s.guest(who, NEW_APP)),
    /** coins that went out for extras (below 0) since the last look */
    extrasNet: async () => (await s.ledger()).extras ?? 0,
  };
}
type ExtrasServer = Awaited<ReturnType<typeof extrasServer>>;

const buy = (p: Person, kind: GameExtra, price: unknown) => send(p, 'extra:buy', { kind, price });
/** the coins the table shows for someone */
const shown = (at: Person, p: Person) => at.state!.players.find((x) => x.id === p.state!.meId)!.coins;
const heard = (p: Person, line: string) => texts(p).filter((t) => t === line).length;

/** the next payment is taken, but its answer waits until go() */
function slowPay(s: CoinServer) {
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
  return { go: () => go(), taken: () => until(() => paid, 'the payment'), done: () => spy.mockRestore() };
}

describe.skipIf(!MONGO)("extra:buy, with Sea Battle's radar", () => {
  let s: ExtrasServer;
  beforeAll(async () => {
    // people's pace: nobody's turn runs out in a test
    s = await extrasServer('extras_buy_sea', { botSpeed: 1 });
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  const gameOf = (code: string) => s.server.rooms.get(code).plugged as unknown as SeaGame;

  /** these people in a Sea Battle with every fleet placed */
  async function battle(people: Buyer[], config: object = {}, seats = people) {
    const code = await s.room(people, config, 'seabattle');
    for (const p of people) if (!seats.includes(p)) expect(await send(p, 'room:watch', { watching: true })).toEqual({ ok: true });
    expect(await send(people[0], 'room:start', { fee: 0 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'), 'the game');
    return { code, g: gameOf(code), open: () => openFire(code, seats) };
  }
  async function openFire(code: string, seats: Buyer[]) {
    const g = gameOf(code);
    for (const p of seats) if (g.phase === 'place' && g.order.includes(p.state!.meId)) expect(await send(p, 'game:move', { kind: 'seabattle', move: { type: 'ready' } })).toEqual({ ok: true });
    await until(() => g.phase === 'battle' && seats.every((p) => seaOf(p).phase === 'battle'), 'the battle');
  }
  const seaOf = (p: Person) => (p.state!.plugged as { seabattle: { phase: string; turnId: string | null; held: Record<string, string[]>; radars: unknown[] } }).seabattle;
  const turnOf = (g: SeaGame, people: Buyer[]) => people.find((p) => p.state!.meId === g.turnId)!;
  /** everyone has the view of this turn */
  const seen = (g: SeaGame, people: Buyer[]) => until(() => people.every((p) => seaOf(p).turnId === g.turnId), 'the turn in every view');

  /** the person on turn fires into empty water, so the turn passes on */
  async function miss(g: SeaGame, people: Buyer[]) {
    const p = turnOf(g, people);
    const at = g.order.indexOf(g.turnId!);
    const target = [...g.order.slice(at + 1), ...g.order.slice(0, at)].find((id) => g.alive(id))!;
    const ships = new Set(g.fleets.get(target)!.flatMap((ship) => seaShipCells(ship).map(([x, y]) => y * SEA_SIZE + x)));
    const cell = g.shots.get(target)!.findIndex((v, i) => v === 0 && !ships.has(i));
    expect(await send(p, 'game:move', { kind: 'seabattle', move: { type: 'fire', target, x: cell % SEA_SIZE, y: Math.floor(cell / SEA_SIZE) } })).toEqual({ ok: true });
    await seen(g, people);
    return p;
  }

  it('is offered on their own turn only to someone who can pay: not to others, a watcher, a guest, someone short, or an older app', async () => {
    const [a, b, w] = [await s.buyer('Asha'), await s.buyer('Ravi', RADAR), await s.buyer('Watcher')];
    const [poor, old, g1] = [await s.buyer('Poor', RADAR - 1), await s.buyer('Old', 5_000, { ...NEW_APP, extras: false }), await s.guestBuyer('Guest')];
    const people = [a, b, w, poor, old, g1];
    const seats = [a, b, poor, old, g1];
    const { g, open } = await battle(people, {}, seats);
    expect(people.map((p) => p.state!.extra)).toEqual(people.map(() => undefined));
    await open();
    await seen(g, people);
    const had = new Set<string>();
    for (let i = 0; i < seats.length; i++) {
      for (const p of people) {
        const mine = p.state!.meId === g.turnId && [a, b].includes(p);
        expect(p.state!.extra, `${p.name} on ${turnOf(g, people).name}'s turn`).toEqual(mine ? { kind: 'radar', ms: null } : undefined);
        if (mine) had.add(p.name);
      }
      await miss(g, people);
    }
    expect([...had].sort()).toEqual(['Asha', 'Ravi']);
    // in every view there was, not only the last of each turn
    for (const p of people) for (const v of p.views) if (v.extra) expect([a, b].includes(p) && (v.plugged as { seabattle: { turnId: string } }).seabattle.turnId === v.meId).toBe(true);
  });

  it('takes the price once, gives the radar, tells the table, and the offer is gone from the next view', async () => {
    const [a, b, w] = [await s.buyer('Asha'), await s.buyer('Ravi'), await s.buyer('Watcher')];
    const people = [a, b, w];
    const { g, open } = await battle(people, {}, [a, b]);
    await open();
    await seen(g, people);
    const p = turnOf(g, people);
    const other = p === a ? b : a;
    const before = { net: await s.extrasNet(), all: await s.allCoins(), views: p.views.length };
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: true, coins: 5_000 - RADAR });
    await until(() => people.every((x) => seaOf(x).held[p.state!.meId].length === 1), 'the radar');
    // everything p got after paying is without the offer
    expect(p.views.slice(before.views).length).toBeGreaterThan(0);
    expect(p.views.slice(before.views).every((v) => v.extra === undefined)).toBe(true);
    expect(people.map((x) => heard(x, EXTRA_NOTES.radar(p.name)))).toEqual([1, 1, 1]);
    expect(people.map((x) => shown(x, p))).toEqual([4_000, 4_000, 4_000]);
    expect([await s.coinsOf(p), await s.coinsOf(other), await s.coinsOf(w)]).toEqual([4_000, 5_000, 5_000]);
    // the coins went to nobody
    expect([(await s.extrasNet()) - before.net, (await s.allCoins()) - before.all]).toEqual([-RADAR, -RADAR]);

    // once a game: now, after it's used, and on the next turn
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
    expect(await send(p, 'game:move', { kind: 'seabattle', move: { type: 'radar', target: other.state!.meId, x: 4, y: 4 } })).toEqual({ ok: true });
    await until(() => seaOf(p).radars.length === 1, 'the scan');
    expect(seaOf(other).radars).toEqual([]);
    await miss(g, people);
    await miss(g, people);
    expect(g.turnId).toBe(p.state!.meId);
    expect(p.state!.extra).toBeUndefined();
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
    expect([await s.coinsOf(p), (await s.extrasNet()) - before.net]).toEqual([4_000, -RADAR]);
  });

  it('is refused with nothing taken: not my turn, not yet, a watcher, a guest, short of coins, a dearer price, something else, no game', async () => {
    const [a, b, w] = [await s.buyer('Asha'), await s.buyer('Ravi'), await s.buyer('Watcher')];
    const [poor, g1] = [await s.buyer('Poor', RADAR - 1), await s.guestBuyer('Guest')];
    const people = [a, b, w, poor, g1];
    const seats = [a, b, poor, g1];
    const net = await s.extrasNet();
    const { g, open } = await battle(people, {}, seats);
    // still placing ships
    expect(await buy(a, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
    await open();
    await seen(g, people);
    expect(await buy(w, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
    for (let i = 0; i < seats.length; i++) {
      const p = turnOf(g, people);
      for (const x of [a, b]) if (x !== p) expect(await buy(x, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
      if (p === poor) expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraShort(RADAR) });
      else if (p === g1) expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraGuest(RADAR) });
      else {
        for (const price of [RADAR - 1, undefined, '1000', null]) expect(await buy(p, 'radar', price)).toEqual({ ok: false, error: COIN_TEXT.extraUp(RADAR) });
        expect(await buy(p, 'comeback', COMEBACK)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
        expect((await send(p, 'extra:buy', { kind: 'sound', price: 1_000 })).ok).toBe(false);
        expect((await send(p, 'extra:buy', { price: 1_000 })).ok).toBe(false);
      }
      await miss(g, people);
    }
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    expect((await buy(a, 'radar', RADAR)).ok).toBe(false);
    expect(await Promise.all([a, b, w, poor].map(s.coinsOf))).toEqual([5_000, 5_000, 5_000, RADAR - 1]);
    expect((await s.extrasNet()) - net).toBe(0);
    expect(a.notes.some((n) => n.text.includes('radar'))).toBe(false);
  });

  it('a price of 0 is off: no offer, and buying is refused; back on, the next view has it again at the new price', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const { g, open } = await battle([a, b]);
    const net = await s.extrasNet();
    await s.settings({ coins: { radar: 0 } });
    await open();
    await seen(g, [a, b]);
    let p = turnOf(g, [a, b]);
    expect([a.state!.extra, b.state!.extra]).toEqual([undefined, undefined]);
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraOff });
    await s.settings({ coins: { radar: 1_200 } });
    await miss(g, [a, b]);
    p = turnOf(g, [a, b]);
    expect(p.state!.extra).toEqual({ kind: 'radar', ms: null });
    // their app still shows the old price
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraUp(1_200) });
    expect((await s.extrasNet()) - net).toBe(0);
    expect(await buy(p, 'radar', 1_200)).toEqual({ ok: true, coins: 3_800 });
    // cheaper than their app showed: they pay the price now
    await s.settings({ coins: { radar: 900 } });
    await miss(g, [a, b]);
    p = turnOf(g, [a, b]);
    expect(await buy(p, 'radar', 1_200)).toEqual({ ok: true, coins: 4_100 });
    await s.settings({ coins: { radar: RADAR } });
    expect((await s.extrasNet()) - net).toBe(-2_100);
    expect((await Promise.all([a, b].map(s.coinsOf))).sort()).toEqual([3_800, 4_100]);
  });

  it('never at a table with a stake', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const net = await s.extrasNet();
    const { g, open } = await battle([a, b], { stake: 100 });
    await open();
    await seen(g, [a, b]);
    const p = turnOf(g, [a, b]);
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraFriendly });
    await miss(g, [a, b]);
    expect([...a.views, ...b.views].some((v) => v.extra)).toBe(false);
    expect([await s.coinsOf(a), await s.coinsOf(b), (await s.extrasNet()) - net]).toEqual([4_900, 4_900, 0]);
  });

  it('a shared seat: both partners see the offer, and one radar is sold for the seat', async () => {
    const people = [await s.buyer('Asha'), await s.buyer('Ravi'), await s.buyer('Meena'), await s.buyer('Kabir')];
    const net = await s.extrasNet();
    const { g, open } = await battle(people, { pairs: true });
    await open();
    await until(() => people.every((p) => seaOf(p).turnId === g.turnId), 'the turn');
    const room = s.server.rooms.get(people[0].state!.code);
    const mates = people.filter((p) => room.seatOf(p.state!.meId) === g.turnId);
    expect(mates).toHaveLength(2);
    for (const p of people) expect(p.state!.extra, p.name).toEqual(mates.includes(p) ? { kind: 'radar', ms: null } : undefined);
    // both tap at the same moment
    const acks = await Promise.all(mates.map((p) => buy(p, 'radar', RADAR)));
    expect(acks.filter((r) => r.ok)).toHaveLength(1);
    expect([COIN_TEXT.extraLate, COIN_TEXT.extraNotNow]).toContain(acks.find((r) => !r.ok)!.error);
    expect(g.held.get(g.turnId!)).toEqual(['radar']);
    expect((await Promise.all(people.map(s.coinsOf))).sort()).toEqual([4_000, 5_000, 5_000, 5_000]);
    expect((await s.extrasNet()) - net).toBe(-RADAR);
    await until(() => people.every((p) => !p.state!.extra), 'the offer to go');
  });

  it('coming back after a lost connection: the first view has the offer again', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const { code, g, open } = await battle([a, b]);
    await open();
    await seen(g, [a, b]);
    const p = turnOf(g, [a, b]);
    const { token } = s.server.rooms.get(code).members.find((m) => m.id === p.state!.meId)!;
    p.socket.disconnect();
    await until(() => s.server.rooms.get(code).members.some((m) => m.socketId === null), 'the seat to go offline');
    p.views.length = 0;
    p.socket.connect();
    await until(() => p.socket.connected, 'the connection');
    expect(await send(p, 'room:rejoin', { code, token })).toMatchObject({ ok: true });
    await until(() => p.views.length > 0, 'a view');
    expect(p.views[0].extra).toEqual({ kind: 'radar', ms: null });
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: true, coins: 4_000 });
  });

  describe('while the coins are on their way', () => {
    /** a battle with the person on turn buying, their payment taken but not answered yet */
    async function paying(names = ['Asha', 'Ravi']) {
      const people: Buyer[] = [];
      for (const n of names) people.push(await s.buyer(n));
      const { code, g, open } = await battle(people);
      await open();
      await seen(g, people);
      const p = turnOf(g, people);
      const net = await s.extrasNet();
      const pay = slowPay(s);
      const bought = buy(p, 'radar', RADAR);
      await pay.taken();
      expect([await s.coinsOf(p), (await s.extrasNet()) - net]).toEqual([4_000, -RADAR]);
      /** the answer, once the payment is through */
      const answer = async () => {
        pay.go();
        const r = await bought;
        pay.done();
        return r;
      };
      /** all of it came back and nobody heard a thing */
      const untouched = async () => {
        expect([await s.coinsOf(p), (await s.extrasNet()) - net]).toEqual([5_000, 0]);
        expect(people.flatMap(texts).some((t) => t.includes('radar'))).toBe(false);
        expect(g.held.get(p.state!.meId) ?? []).toEqual([]);
      };
      return { people, code, g, p, answer, untouched };
    }

    it('nothing happens before it is paid', async () => {
      const { people, g, p, answer } = await paying();
      await wait(30);
      expect(g.held.get(p.state!.meId)).toEqual([]);
      expect(people.flatMap(texts).some((t) => t.includes('radar'))).toBe(false);
      expect(await answer()).toEqual({ ok: true, coins: 4_000 });
      expect(g.held.get(p.state!.meId)).toEqual(['radar']);
    });

    it('their turn is over by then: the coins come back, with the line that says so', async () => {
      const { people, g, p, answer, untouched } = await paying();
      await miss(g, people);
      expect(await answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      await untouched();
      // the next turn sells it again
      await miss(g, people);
      expect(shown(p, p)).toBe(5_000);
      expect(p.state!.extra).toEqual({ kind: 'radar', ms: null });
      expect(await buy(p, 'radar', RADAR)).toEqual({ ok: true, coins: 4_000 });
      expect(await s.coinsOf(p)).toBe(4_000);
    });

    it('too late: the table shows the coins that came back right away, not only after the next move', async () => {
      const { people, g, p, answer } = await paying();
      await miss(g, people);
      expect(await answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      expect(await s.coinsOf(p)).toBe(5_000);
      await until(() => people.every((x) => shown(x, p) === 5_000), 'the coins in every view', 1_500);
    });

    it('they left, the game was stopped, another one started, the room was closed, or it was switched off: the coins come back', async () => {
      const left = await paying(['Asha', 'Ravi', 'Chitra']);
      expect(await send(left.p, 'room:leave')).toEqual({ ok: true });
      expect(await left.answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      await left.untouched();

      const stopped = await paying();
      expect(await send(stopped.people[0], 'room:lobby')).toEqual({ ok: true });
      expect(await stopped.answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      await stopped.untouched();

      const again = await paying();
      expect(await send(again.people[0], 'room:lobby')).toEqual({ ok: true });
      expect(await send(again.people[0], 'room:start', { fee: 0 })).toEqual({ ok: true });
      await openFire(again.code, again.people);
      expect(await again.answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      await again.untouched();
      expect([...gameOf(again.code).held.values()].flat()).toEqual([]);

      const closed = await paying();
      await s.admin('post', `/rooms/${closed.code}/close`).expect(200);
      expect(await closed.answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      await closed.untouched();

      const off = await paying();
      await s.settings({ coins: { radar: 0 } });
      expect(await off.answer()).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      await s.settings({ coins: { radar: RADAR } });
      await off.untouched();
    });

    it('a second tap is told to wait and pays nothing', async () => {
      const { g, p, answer } = await paying();
      expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraBusy });
      expect(await s.coinsOf(p)).toBe(4_000);
      expect(await answer()).toEqual({ ok: true, coins: 4_000 });
      expect([await s.coinsOf(p), g.held.get(p.state!.meId)]).toEqual([4_000, ['radar']]);
    });
  });

  it('many taps at once pay once', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const { g, open } = await battle([a, b]);
    await open();
    await seen(g, [a, b]);
    const p = turnOf(g, [a, b]);
    const net = await s.extrasNet();
    const taps = await Promise.all(Array.from({ length: 5 }, () => buy(p, 'radar', RADAR)));
    expect(taps.filter((r) => r.ok)).toEqual([{ ok: true, coins: 4_000 }]);
    expect(taps.filter((r) => !r.ok).every((r) => [COIN_TEXT.extraBusy, COIN_TEXT.extraNotNow].includes(r.error as never))).toBe(true);
    expect([await s.coinsOf(p), (await s.extrasNet()) - net, g.held.get(p.state!.meId)]).toEqual([4_000, -RADAR, ['radar']]);
    expect(heard(p, EXTRA_NOTES.radar(p.name))).toBe(1);
  });

  it('coins spent elsewhere since the last view, or a database error: refused, nothing taken, and it can be tried again', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const { g, open } = await battle([a, b]);
    await open();
    await seen(g, [a, b]);
    const p = turnOf(g, [a, b]);
    const net = await s.extrasNet();
    await s.users.updateOne({ _id: new ObjectId(p.id) }, { $set: { coins: 999 } });
    expect(await s.coinsOf(p)).toBe(999);
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: false, error: COIN_TEXT.extraShort(RADAR) });
    expect(await s.coinsOf(p)).toBe(999);
    await s.users.updateOne({ _id: new ObjectId(p.id) }, { $set: { coins: 5_000 } });
    const pay = vi.spyOn(s.store.users, 'payTalk').mockRejectedValueOnce(new Error('no connection'));
    expect((await buy(p, 'radar', RADAR)).ok).toBe(false);
    pay.mockRestore();
    expect([await s.coinsOf(p), (await s.extrasNet()) - net, g.held.get(p.state!.meId)]).toEqual([5_000, 0, []]);
    expect(await buy(p, 'radar', RADAR)).toEqual({ ok: true, coins: 4_000 });
    expect((await s.extrasNet()) - net).toBe(-RADAR);
  });
});

describe.skipIf(!MONGO)('extra:buy in fast games with bots: the clocks go on', () => {
  let s: ExtrasServer;
  beforeAll(async () => {
    // the time to decide is a fifth of the real one: short, but long enough to pay in on a busy computer
    s = await extrasServer('extras_buy_bots', { botSpeed: 0.2 });
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  /** people and bots at a table with the game on */
  async function table(game: string, people: Buyer[], bots: number, opts: object) {
    const code = await s.room(people, { opts, botLevel: 'expert' }, game);
    for (let i = 0; i < bots; i++) expect(await send(people[0], 'room:addBot')).toMatchObject({ ok: true });
    expect(await send(people[0], 'room:start', { fee: 0 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'), 'the game');
    return code;
  }
  /** coins that came in for anything but extras: a longer or a won game may pay a reward */
  const rewards = async () => Object.entries(await s.ledger()).reduce((sum, [why, n]) => (why === 'extras' ? sum : sum + n), 0);
  const isOver = (p: Buyer) => until(() => p.state!.phase === 'over', 'the end of the game', 60_000);

  describe('Bomb Pass: back with one heart', () => {
    const gameOf = (code: string) => s.server.rooms.get(code).plugged as unknown as BombGame;
    const bombOf = (v: RoomView) => (v.plugged as { bomb: { hearts: Record<string, number>; comeback?: { playerId: string } } }).bomb;
    const FAST = { hearts: 2, speed: 'fast' };
    /** plays on with fuses of a second at most until then: every pass plans the BOOM again, so bot speed alone doesn't shorten a round */
    const playUntil = (g: BombGame, check: () => boolean, what: string) =>
      until(() => {
        g.fuseMs = Math.min(g.fuseMs, 1_000);
        return check();
      }, what, 60_000);
    const toTheEnd = (g: BombGame, ...people: Buyer[]) => playUntil(g, () => people.every((p) => p.state!.phase === 'over'), 'the end of the game');

    it('a whole game: they go out, pay once, are back, and it plays to its end by itself', async () => {
      const [a, w] = [await s.buyer('Asha'), await s.buyer('Watcher')];
      const code = await s.room([a, w], { opts: FAST, botLevel: 'expert' }, 'bomb');
      expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
      for (let i = 0; i < 3; i++) expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
      expect(await send(a, 'room:start', { fee: 0 })).toEqual({ ok: true });
      await until(() => a.state?.phase === 'playing', 'the game');
      const me = a.state!.meId;
      const net = await s.extrasNet();
      const paidBefore = await rewards();
      // they never answer, so the bomb goes off in their hands again and again
      await playUntil(gameOf(code), () => !!a.state!.extra, 'the offer');
      expect(a.state!.extra!.kind).toBe('comeback');
      expect(a.state!.extra!.ms).toBeGreaterThan(0);
      expect(bombOf(a.state!)).toMatchObject({ hearts: { [me]: 0 }, comeback: { playerId: me } });
      const from = a.views.length;
      expect(await buy(a, 'comeback', COMEBACK)).toEqual({ ok: true, coins: 4_000 });
      await until(() => a.views.length > from, 'the next view');
      expect(bombOf(a.views[from]).hearts[me]).toBe(1);
      expect(bombOf(a.views[from]).comeback).toBeUndefined();
      await toTheEnd(gameOf(code), a, w);
      // once a game: out for good the second time, with no offer
      expect(a.views.slice(from).some((v) => v.extra)).toBe(false);
      expect(w.views.some((v) => v.extra)).toBe(false);
      expect(gameOf(code).over).toBe(true);
      expect([a, w].map((p) => heard(p, EXTRA_NOTES.comeback('Asha')))).toEqual([1, 1]);
      expect(texts(a).filter((t) => t.startsWith('BOOM! Asha is out'))).toHaveLength(2);
      await s.server.rooms.get(code).saving;
      expect([(await s.coinsOf(a)) - ((await rewards()) - paidBefore), await s.coinsOf(w), (await s.extrasNet()) - net]).toEqual([4_000, 5_000, -COMEBACK]);
    }, 150_000);

    /** a game where the next BOOM in this person's hands takes their last heart */
    async function lastHeart(p: Buyer, code: string) {
      const g = gameOf(code);
      await until(() => g.phase === 'play', 'the first round');
      g.hearts.set(p.state!.meId, 1);
      return g;
    }

    it('too late: the next round began while it was paid, so the coins come back', async () => {
      const a = await s.buyer('Asha');
      const code = await table('bomb', [a], 3, FAST);
      const g = await lastHeart(a, code);
      const net = await s.extrasNet();
      await playUntil(g, () => !!a.state!.extra, 'the offer');
      const pay = slowPay(s);
      const bought = buy(a, 'comeback', COMEBACK);
      await pay.taken();
      await until(() => g.phase === 'play' || g.over, 'the next round', 10_000);
      pay.go();
      expect(await bought).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      expect([g.hearts.get(a.state!.meId), await s.coinsOf(a), (await s.extrasNet()) - net]).toEqual([0, 5_000, 0]);
      expect(await buy(a, 'comeback', COMEBACK)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
      expect([heard(a, EXTRA_NOTES.comeback('Asha')), await s.coinsOf(a)]).toEqual([0, 5_000]);
      await toTheEnd(g, a);
    }, 150_000);

    it('nobody else can buy it, and someone short of coins, a guest or an older app never holds up the others', async () => {
      for (const [who, make] of [
        ['Poor', () => s.buyer('Poor', COMEBACK - 1)],
        ['Guest', () => s.guestBuyer('Guest')],
        ['Old', () => s.buyer('Old', 5_000, { ...NEW_APP, extras: false })],
      ] as const) {
        const p = await make();
        const code = await table('bomb', [p], 3, FAST);
        const g = await lastHeart(p, code);
        await playUntil(g, () => g.hearts.get(p.state!.meId) === 0, `${who} to go out`);
        expect(g.backFor ?? null, who).toBeNull();
        await toTheEnd(g, p);
        expect(p.views.some((v) => v.extra || (v.plugged && bombOf(v).comeback)), who).toBe(false);
        if (p.id) expect(await s.coinsOf(p)).toBe(who === 'Poor' ? COMEBACK - 1 : 5_000);
      }
      const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
      const code = await table('bomb', [a, b], 2, FAST);
      const g = await lastHeart(a, code);
      g.hearts.set(b.state!.meId, 9);
      await playUntil(g, () => !!a.state!.extra, 'the offer');
      expect(await buy(b, 'comeback', COMEBACK)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
      expect([await s.coinsOf(b), b.views.some((v) => v.extra)]).toEqual([5_000, false]);
    }, 150_000);
  });

  describe('Darts: that dart again', () => {
    const gameOf = (code: string) => s.server.rooms.get(code).plugged as unknown as DartsGame;
    const throwAt = (p: Person, x: number, y: number) => send(p, 'game:move', { kind: 'darts', move: { type: 'throw', x, y } });
    const mine = (g: DartsGame, p: Person) => until(() => g.over || (g.turnId === p.state!.meId && !g.turnDone), 'my turn', 20_000);
    /** the thrower is close to zero, where a poor dart is on offer */
    const closeIn = (g: DartsGame) => {
      g.left.set(g.turnId!, 60);
      g.turnStart = 60;
    };

    it('a whole game: a poor dart is thrown again once, and it plays to its end by itself', async () => {
      const a = await s.buyer('Asha');
      const code = await table('darts', [a], 2, { start: 301, darts: 1 });
      const g = gameOf(code);
      const me = a.state!.meId;
      const net = await s.extrasNet();
      const paidBefore = await rewards();
      await mine(g, a);
      expect(a.state!.extra).toBeUndefined();
      closeIn(g);
      // far off the board
      const [left, round] = [g.left.get(me), g.round];
      expect(await throwAt(a, 2, 2)).toEqual({ ok: true });
      await until(() => !!a.state!.extra, 'the offer');
      expect(a.state!.extra!.kind).toBe('rethrow');
      expect(a.state!.extra!.ms).toBeGreaterThan(0);
      expect(g.turnDone).toBe(true);
      const from = a.views.length;
      expect(await buy(a, 'rethrow', RETHROW)).toEqual({ ok: true, coins: 4_500 });
      expect([g.turnId, g.turnDone, g.thrown.length, g.left.get(me), g.round]).toEqual([me, false, 0, left, round]);
      await until(() => a.views.length > from, 'the next view');
      expect(heard(a, EXTRA_NOTES.rethrow('Asha'))).toBe(1);
      // the bull this time
      expect(await throwAt(a, 0, 0)).toEqual({ ok: true });
      while (!g.over) {
        await mine(g, a);
        if (!g.over) await throwAt(a, 0, 0.6);
      }
      await isOver(a);
      expect(a.views.slice(from).some((v) => v.extra)).toBe(false);
      await s.server.rooms.get(code).saving;
      expect([(await s.coinsOf(a)) - ((await rewards()) - paidBefore), (await s.extrasNet()) - net]).toEqual([4_500, -RETHROW]);
    }, 150_000);

    it('too late: the next player stepped up while it was paid, so the coins come back and the dart stays', async () => {
      const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
      const code = await table('darts', [a, b], 0, { start: 301, darts: 1 });
      const g = gameOf(code);
      const net = await s.extrasNet();
      const p = g.turnId === a.state!.meId ? a : b;
      const other = p === a ? b : a;
      closeIn(g);
      expect(await throwAt(p, 2, 2)).toEqual({ ok: true });
      await until(() => !!p.state!.extra, 'the offer');
      expect(await buy(other, 'rethrow', RETHROW)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
      const pay = slowPay(s);
      const bought = buy(p, 'rethrow', RETHROW);
      await pay.taken();
      await until(() => g.turnId === other.state!.meId, 'the next player');
      pay.go();
      expect(await bought).toEqual({ ok: false, error: COIN_TEXT.extraLate });
      pay.done();
      expect(await buy(p, 'rethrow', RETHROW)).toEqual({ ok: false, error: COIN_TEXT.extraNotNow });
      expect([await s.coinsOf(p), await s.coinsOf(other), (await s.extrasNet()) - net]).toEqual([5_000, 5_000, 0]);
      expect(other.views.some((v) => v.extra)).toBe(false);
      expect(heard(p, EXTRA_NOTES.rethrow(p.name))).toBe(0);
      // the game goes on
      expect(await throwAt(other, 0, 0)).toEqual({ ok: true });
    }, 30_000);

    it("a dart the turn timer threw can't be bought back", async () => {
      const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
      const code = await table('darts', [a, b], 0, { start: 301, darts: 1 });
      const room = s.server.rooms.get(code);
      room.config = { ...room.config, turnTimer: true, turnSec: 15 };
      const g = gameOf(code);
      const p = g.turnId === a.state!.meId ? a : b;
      const other = p === a ? b : a;
      // the clock is set with the next view, so one real dart first
      expect(await throwAt(p, 0, 0)).toEqual({ ok: true });
      await until(() => g.turnId === other.state!.meId, 'the next player');
      await until(() => g.last?.playerId === other.state!.meId, "the timer's dart", 10_000);
      await until(() => g.turnId === p.state!.meId, 'the turn to pass', 10_000);
      expect(other.views.some((v) => v.extra)).toBe(false);
      expect(await s.coinsOf(other)).toBe(5_000);
    }, 30_000);
  });
});

const LUDO = 200;
const TWO_DICE = 1_500;
const BOTH = LUDO + TWO_DICE;
const DAY = 24 * 60 * 60_000;
/** noon in India on the next Saturday, and other moments of that weekend */
const SATURDAY = (() => {
  let t = Math.floor((Date.now() + 5.5 * 60 * 60_000) / DAY) * DAY + 6.5 * 60 * 60_000;
  while (new Date(t).getUTCDay() !== 6) t += DAY;
  return t;
})();
const FRIDAY_START = SATURDAY - 1.5 * DAY;
const MONDAY_START = SATURDAY + 1.5 * DAY;
/** everyone connected in the tests that move the date */
const connected: { socket: Person['socket'] }[] = [];
/** only the date moves: every timer runs as always, and no app takes the jump for a lost connection */
const setDate = (now: number) => {
  for (const p of connected) Object.assign(p.socket.io.engine ?? {}, { _pingTimeoutTime: Infinity });
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date'], now, shouldAdvanceTime: true });
};

describe.skipIf(!MONGO)('Ludo with two dice, in the lobby and at the start', () => {
  let s: ExtrasServer;
  beforeAll(async () => {
    const made = await extrasServer('extras_buy_dice', { botSpeed: 1 });
    const buyer: ExtrasServer['buyer'] = async (...args) => {
      const p = await made.buyer(...args);
      connected.push(p);
      return p;
    };
    s = { ...made, buyer };
  }, 60_000);
  afterEach(() => void vi.useRealTimers());
  afterAll(() => s?.close(), 60_000);

  const pick = (host: Person, twoDice = true) => send(host, 'room:config', { ...host.state!.config, opts: { twoDice } });
  const start = (host: Person, fee = BOTH) => send(host, 'room:start', { fee });
  const coins = (...people: Person[]) => Promise.all(people.map(s.coinsOf));
  const feeNet = async () => (await s.ledger()).game_fee ?? 0;
  const settled = (...people: Person[]) => until(async () => (await Promise.all(people.map(s.feesOf))).flat().length === 0, 'the prices to settle');
  const allSee = (people: Person[], fee: number) => until(() => people.every((p) => p.state!.fee === fee), `${fee} coins in every view`);
  /** a lobby with two dice picked on a Saturday */
  async function table(people: Buyer[]) {
    setDate(SATURDAY);
    const code = await s.room(people, {}, 'ludo');
    expect(await pick(people[0])).toEqual({ ok: true });
    await allSee(people, BOTH);
    return code;
  }

  it('the days in India: Friday 0:00 to Sunday 23:59', () => {
    expect([FRIDAY_START - 1, FRIDAY_START, SATURDAY, MONDAY_START - 1, MONDAY_START].map((t) => extraOpen('twoDice', t))).toEqual([false, true, true, true, false]);
  });

  it("costs Ludo's price plus its own: everyone pays it once at the start, and it's two dice they play with", async () => {
    const [a, b, w] = [await s.buyer('Asha'), await s.buyer('Ravi'), await s.buyer('Watcher')];
    setDate(SATURDAY);
    const code = await s.room([a, b, w], {}, 'ludo');
    expect(await send(w, 'room:watch', { watching: true })).toEqual({ ok: true });
    await allSee([a, b, w], LUDO);
    expect(await pick(a)).toEqual({ ok: true });
    await allSee([a, b, w], BOTH);
    // and back to one die
    expect(await pick(a, false)).toEqual({ ok: true });
    await allSee([a, b, w], LUDO);
    expect(await pick(a)).toEqual({ ok: true });
    await allSee([a, b, w], BOTH);
    const before = { fee: await feeNet(), extras: await s.extrasNet() };
    // the host's app must have shown the whole price
    expect(await start(a, LUDO)).toEqual({ ok: false, error: COIN_TEXT.priceUp('Ludo', BOTH) });
    expect(await coins(a, b, w)).toEqual([5_000, 5_000, 5_000]);
    const taps = await Promise.all([start(a), start(a)]);
    expect(taps.filter((r) => r.ok)).toHaveLength(1);
    await until(() => heard(b, COIN_TEXT.paid(BOTH)) === 1, 'the note');
    expect(await coins(a, b, w)).toEqual([5_000 - BOTH, 5_000 - BOTH, 5_000]);
    expect([(await feeNet()) - before.fee, (await s.extrasNet()) - before.extras]).toEqual([-2 * BOTH, 0]);
    expect((await s.feesOf(a)).map((f) => f.amount)).toEqual([BOTH]);
    const g = s.server.rooms.get(code).plugged as unknown as LudoGame;
    expect(g.twoDice).toBe(true);
    const p = g.turnId === a.state!.meId ? a : b;
    expect(await send(p, 'game:move', { kind: 'ludo', move: { type: 'roll' } })).toEqual({ ok: true });
    expect(g.pair).toHaveLength(2);
  });

  it('stopped in its first minute: all of it comes back once, even past midnight on Sunday; after a minute it is spent', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const code = await table([a, b]);
    setDate(MONDAY_START - 10_000);
    const net = await feeNet();
    expect(await start(a)).toEqual({ ok: true });
    expect(await coins(a, b)).toEqual([5_000 - BOTH, 5_000 - BOTH]);
    setDate(MONDAY_START + 10_000);
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await until(() => texts(b).includes(`Asha stopped the game. ${COIN_TEXT.back(BOTH)}`), 'the line');
    await settled(a, b);
    expect([await coins(a, b), (await feeNet()) - net]).toEqual([[5_000, 5_000], 0]);

    setDate(SATURDAY);
    expect(await start(a)).toEqual({ ok: true });
    s.server.rooms.get(code).startedAt = new Date(Date.now() - 61_000);
    expect(await send(a, 'room:lobby')).toEqual({ ok: true });
    await settled(a, b);
    expect((await feeNet()) - net).toBe(-2 * BOTH);
    expect(await coins(a, b)).toEqual([5_000 - BOTH, 5_000 - BOTH]);
  });

  it('guests must log in for two dice, also while an admin lets them play free', async () => {
    const [a, g] = [await s.buyer('Asha'), await s.guestBuyer('Guest')];
    connected.push(g);
    await table([a, g]);
    await s.settings({ coins: { guestsFree: true } });
    try {
      expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.guests('Guest', 'Ludo') });
      expect(await coins(a)).toEqual([5_000]);
      // with one die the guest plays free as before
      expect(await pick(a, false)).toEqual({ ok: true });
      await allSee([a, g], LUDO);
      expect(await start(a, LUDO)).toEqual({ ok: true });
      expect(await coins(a)).toEqual([5_000 - LUDO]);
    } finally {
      await s.settings({ coins: { guestsFree: false } });
    }
  });

  it('picked on a closed day, or while it is switched off: refused with its line, and the table keeps one die', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    setDate(FRIDAY_START - 60_000);
    const code = await s.room([a, b], {}, 'ludo');
    const config = () => s.server.rooms.get(code).config.opts?.twoDice ?? false;
    expect(await pick(a)).toEqual({ ok: false, error: COIN_TEXT.twoDiceDays });
    setDate(MONDAY_START);
    expect(await pick(a)).toEqual({ ok: false, error: COIN_TEXT.twoDiceDays });
    expect(await pick(a, false)).toEqual({ ok: true });
    setDate(SATURDAY);
    await s.settings({ coins: { twoDice: 0 } });
    expect(await pick(a)).toEqual({ ok: false, error: COIN_TEXT.twoDiceOff });
    await s.settings({ coins: { twoDice: TWO_DICE } });
    expect(config()).toBe(false);
    // only the host picks
    expect((await pick(b)).ok).toBe(false);
    expect(config()).toBe(false);
    setDate(FRIDAY_START);
    expect(await pick(a)).toEqual({ ok: true });
    expect(config()).toBe(true);
    expect(await coins(a, b)).toEqual([5_000, 5_000]);
  });

  it('picked on Sunday, started on Monday or once it is off: refused and nothing is taken; one die starts at its own price', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const code = await table([a, b]);
    const net = await feeNet();
    const take = vi.spyOn(s.store.gameFees, 'take');
    setDate(MONDAY_START);
    expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.twoDiceDays });
    // other settings still change with two dice picked
    expect(await send(a, 'room:config', { ...a.state!.config, opts: { twoDice: true, joda: true } })).toEqual({ ok: true });
    setDate(SATURDAY);
    await s.settings({ coins: { twoDice: 0 } });
    expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.twoDiceOff });
    await s.settings({ coins: { twoDice: TWO_DICE } });
    expect(take).not.toHaveBeenCalled();
    take.mockRestore();
    expect(s.server.rooms.get(code).phase).toBe('lobby');
    expect([await coins(a, b), (await feeNet()) - net]).toEqual([[5_000, 5_000], 0]);
    setDate(MONDAY_START);
    expect(await pick(a, false)).toEqual({ ok: true });
    expect(await start(a, LUDO)).toEqual({ ok: true });
    expect([await coins(a, b), (await feeNet()) - net]).toEqual([[4_800, 4_800], -2 * LUDO]);
  });

  it('Play again: on an open day everyone pays again; on a closed day it is refused, nothing is taken and all are in the lobby', async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi')];
    const code = await table([a, b]);
    const net = await feeNet();
    /** the person on turn has one step left, by a die that shows 1 */
    const finish = async () => {
      const g = s.server.rooms.get(code).plugged as unknown as LudoGame;
      const p = g.turnId === a.state!.meId ? a : b;
      Object.assign(g.seatOf(g.turnId!), { tokens: [LUDO_HOME - 1, LUDO_HOME, LUDO_HOME, LUDO_HOME], home: 3 });
      Object.assign(g, { rolled: true, dice: 1, pair: [1, 3], used: [false, false] });
      expect(await send(p, 'game:move', { kind: 'ludo', move: { type: 'move', token: 0, die: 0 } })).toEqual({ ok: true });
      await until(() => a.state!.phase === 'over' && b.state!.phase === 'over', 'the end of the game');
      await s.server.rooms.get(code).saving;
    };
    expect(await start(a)).toEqual({ ok: true });
    await finish();
    expect((await feeNet()) - net).toBe(-2 * BOTH);
    expect(await send(a, 'room:rematch', { fee: BOTH })).toEqual({ ok: true });
    expect((await feeNet()) - net).toBe(-4 * BOTH);
    await until(() => a.state!.phase === 'playing', 'the second game');
    await finish();
    const had = await coins(a, b);
    setDate(MONDAY_START);
    expect(await send(a, 'room:rematch', { fee: BOTH })).toEqual({ ok: false, error: COIN_TEXT.twoDiceDays });
    await until(() => a.state!.phase === 'lobby' && b.state!.phase === 'lobby', 'the lobby');
    expect([await coins(a, b), (await feeNet()) - net]).toEqual([had, -4 * BOTH]);
  });

  it('an older app at the table is named and nobody pays; a bot is fine, and so is that person watching', async () => {
    const [a, b, old] = [await s.buyer('Asha'), await s.buyer('Ravi'), await s.buyer('Chitra', 5_000, { ...NEW_APP, extras: undefined })];
    const code = await table([a, b, old]);
    expect(await send(a, 'room:addBot')).toMatchObject({ ok: true });
    const net = await feeNet();
    expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.twoDiceUpdate('Chitra') });
    expect([await coins(a, b, old), (await feeNet()) - net]).toEqual([[5_000, 5_000, 5_000], 0]);
    expect(await send(a, 'room:watch', { watching: true, memberId: old.state!.meId })).toEqual({ ok: true });
    expect(await start(a)).toEqual({ ok: true });
    expect(s.server.rooms.get(code).phase).toBe('playing');
    expect([await coins(a, b, old), (await feeNet()) - net]).toEqual([[5_000 - BOTH, 5_000 - BOTH, 5_000], -2 * BOTH]);
  });

  it("someone who has Ludo's price but not the dice's: nobody pays", async () => {
    const [a, b] = [await s.buyer('Asha'), await s.buyer('Ravi', BOTH - 1)];
    await table([a, b]);
    const net = await feeNet();
    expect(await start(a)).toEqual({ ok: false, error: COIN_TEXT.short('Ravi', 'Ludo', BOTH, 0) });
    expect([await coins(a, b), (await feeNet()) - net]).toEqual([[5_000, BOTH - 1], 0]);
  });

  it('picking it, or going back, makes people tap Ready again; another setting does not', async () => {
    const app = { ...NEW_APP, ready: true };
    const [a, b] = [await s.buyer('Asha', 5_000, app), await s.buyer('Ravi', 5_000, app)];
    setDate(SATURDAY);
    const code = await s.room([a, b], {}, 'ludo');
    const again = 'Settings changed: tap Ready again';
    const isReady = () => s.server.rooms.get(code).members.find((m) => m.id === b.state!.meId)!.ready;
    let n = 0;
    for (const twoDice of [true, false]) {
      expect(await send(b, 'room:ready', { ready: true })).toEqual({ ok: true });
      expect(await send(a, 'room:config', { ...a.state!.config, opts: { twoDice: !twoDice, joda: twoDice } })).toEqual({ ok: true });
      expect(isReady()).toBe(true);
      expect(await pick(a, twoDice)).toEqual({ ok: true });
      expect(isReady()).toBe(false);
      await until(() => heard(b, again) === n + 1, 'the note');
      n++;
      expect(await start(a, BOTH)).toEqual({ ok: false, error: 'Waiting for Ravi to be ready' });
    }
    expect(await coins(a, b)).toEqual([5_000, 5_000]);
  });

  it('an admin changes the price while it is picked: the room hears it, a dearer one asks for Ready again, and the new price is what they pay', async () => {
    const app = { ...NEW_APP, ready: true };
    const [a, b] = [await s.buyer('Asha', 5_000, app), await s.buyer('Ravi', 5_000, app)];
    const [c, d] = [await s.buyer('Chitra'), await s.buyer('Dev')];
    const code = await table([a, b]);
    // a table with one die has nothing to hear
    await s.room([c, d], {}, 'ludo');
    const isReady = () => s.server.rooms.get(code).members.find((m) => m.id === b.state!.meId)!.ready;
    expect(await send(b, 'room:ready', { ready: true })).toEqual({ ok: true });
    await s.settings({ coins: { twoDice: 1_000 } });
    await allSee([a, b], 1_200);
    expect([heard(b, COIN_TEXT.price('Ludo', 1_200)), isReady()]).toEqual([1, true]);
    await s.settings({ coins: { twoDice: 2_000 } });
    await allSee([a, b], 2_200);
    expect([heard(b, COIN_TEXT.price('Ludo', 2_200)), isReady()]).toEqual([1, false]);
    expect(await send(b, 'room:ready', { ready: true })).toEqual({ ok: true });
    const net = await feeNet();
    expect(await start(a, 1_200)).toEqual({ ok: false, error: COIN_TEXT.priceUp('Ludo', 2_200) });
    expect((await feeNet()) - net).toBe(0);
    expect(await start(a, 2_200)).toEqual({ ok: true });
    await s.settings({ coins: { twoDice: TWO_DICE } });
    expect([await coins(a, b), (await feeNet()) - net]).toEqual([[2_800, 2_800], -4_400]);
    expect([c, d].flatMap(texts).some((t) => t.includes('🪙'))).toBe(false);
    expect(c.state!.fee).toBe(LUDO);
  });
});

describe.skipIf(!MONGO)('cup tables sell nothing', () => {
  const DB = `bluff_test_extras_buy_cup_${Date.now()}`;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let put: Awaited<ReturnType<typeof admin>>;
  const players: Player[] = [];
  beforeAll(async () => {
    srv = await startServer(DB);
    put = await admin(srv.server.app, 'extras_cup_boss');
    await put({ coins: { fixed: { ludo: LUDO, seabattle: 0 } } }).expect(200);
  }, 60_000);
  afterEach(() => void vi.useRealTimers());
  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    srv?.server.close();
    await srv?.store.close();
    await dropDb(DB);
  }, 60_000);

  /** a cup match of this game, both players at the table; what each view offered */
  async function match(game: 'ludo' | 'seabattle', tag: string) {
    const three: Player[] = [];
    for (const n of ['h', 'a', 'b']) three.push(await player(srv.url, srv.server.app, `extras_cup_${tag}_${n}`, n.toUpperCase(), ['ludo', 'seabattle'], { coins: true, extras: true }));
    players.push(...three);
    const [host, a, b] = three;
    await srv.store.users['cols'].users.updateMany({}, { $set: { coins: 5_000 } });
    const views: RoomView[] = [];
    for (const p of [a, b]) p.socket.on('state', (v: RoomView) => views.push(v));
    const cup = await lobby(host, [a, b], cupRules({ games: { mode: 'one', list: [{ game }] }, draw: 'host' }));
    expect((await cupSend(host, 'cup:seeds', { id: cup.id, order: [host.id, a.id, b.id] })).error).toBeUndefined();
    expect((await cupSend(host, 'cup:start', { id: cup.id })).error).toBeUndefined();
    const m = matchOf(await fresh(a, cup.code), a.id, b.id);
    for (const p of [a, b]) expect((await cupSend(p, 'cup:play', { id: cup.id, match: m.id })).error).toBeUndefined();
    await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing', 'the match', 10_000);
    return { a, b, views, room: srv.server.rooms.get(a.state!.code) };
  }
  const coinsOf = async (p: Player) => (await srv.store.users.getAccounts([p.id])).get(p.id)!.coins;

  it("Ludo's two dice: not in a cup's settings, not in its room, and no price there", async () => {
    setDate(SATURDAY);
    const host = await player(srv.url, srv.server.app, 'extras_cup_two', 'Two', ['ludo'], { coins: true, extras: true });
    players.push(host);
    const res = await cupSend(host, 'cup:create', { settings: cupRules({ games: { mode: 'one', list: [{ game: 'ludo', opts: { twoDice: 'true' } }] } }) });
    expect(res).toMatchObject({ ok: false, error: 'Pick a dice for Ludo from the list' });
    const { a, b, views, room } = await match('ludo', 'dice');
    for (const p of [a, b]) expect((await cupSend(p, 'room:config', { ...p.state!.config, opts: { twoDice: true } })).ok).toBe(false);
    expect((room.plugged as unknown as LudoGame).twoDice).toBe(false);
    await put({ coins: { twoDice: 2_000 } }).expect(200);
    await wait(50);
    expect(views.some((v) => v.fee !== undefined || v.extra !== undefined || v.config.opts?.twoDice === true)).toBe(false);
    expect([await coinsOf(a), await coinsOf(b)]).toEqual([5_000, 5_000]);
  }, 40_000);

  it("Sea Battle's radar: never offered, and buying is refused with nothing taken", async () => {
    const { a, b, views, room } = await match('seabattle', 'sea');
    const g = room.plugged as unknown as SeaGame;
    for (const p of [a, b]) expect((await cupSend(p, 'game:move', { kind: 'seabattle', move: { type: 'ready' } })).ok).toBe(true);
    await until(() => g.phase === 'battle', 'the battle');
    for (const p of [a, b]) expect(await cupSend(p, 'extra:buy', { kind: 'radar', price: RADAR })).toEqual({ ok: false, error: COIN_TEXT.extraFriendly });
    await wait(50);
    expect(views.length).toBeGreaterThan(0);
    expect(views.some((v) => v.extra)).toBe(false);
    expect([...g.held.values()].flat()).toEqual([]);
    expect([await coinsOf(a), await coinsOf(b)]).toEqual([5_000, 5_000]);
  }, 40_000);
});
