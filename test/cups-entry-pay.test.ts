// Cup entries on the accounts (needs MongoDB; the runner without rooms or sockets): paid once, back in full, shared by the winners, and right again after failures and restarts.
import { MongoClient, ObjectId } from 'mongodb';
import type { Server } from 'socket.io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoinDailyDoc, CupDoc, UserDoc } from '../src/db/documents.js';
import { addGames, dropGame, liveSides, matchSides, reportGame, tableStarted } from '../src/cups/engine/index.js';
import { entryBack } from '../src/cups/entry.js';
import { newCupDoc, newCupId } from '../src/cups/lobby.js';
import type { CupRoomOps, CupRunnerDeps, CupUser } from '../src/cups/model.js';
import { CupRunner } from '../src/cups/runner.js';
import { ENTRY_ORPHAN_MS } from '../src/cups/store.js';
import { coreOf } from '../src/cups/view.js';
import { istDay } from '../src/days.js';
import { Presence } from '../src/presence.js';
import { RoomManager } from '../src/rooms.js';
import { coinLedger } from '../src/services/coinLedger.js';
import { createStore, type Store } from '../src/services/store.js';
import { Switches } from '../src/switches.js';
import { SERVER_RESTART_TEXT, type CupEntryEvent, type CupInviteEvent, type CupPrizeEvent, type CupSettings, type CupView } from '../src/types.js';
import { seeded } from './cups-helpers.js';
import { cupRules, dropDb, MONGO, STORE_NAMES } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_entry_${Date.now()}`;
/** one minute of these cups in ms, so an open cup's 20 minutes pass in a fifth of a second */
const MINUTE = 10;

describe.skipIf(!MONGO)('cup entries', { timeout: 60_000 }, () => {
  let store: Store;
  let mongo: MongoClient;
  let runners: CupRunner[] = [];
  let presence = new Presence();
  /** what each account's open app heard, and what went to closed ones */
  let heard: { to: string; ev: string; body: object }[] = [];
  let pushed: { to: string; title: string; body: string }[] = [];
  let n = 0;

  const users = () => mongo.db(DB).collection<UserDoc>('users');
  const cups = () => mongo.db(DB).collection<CupDoc>('cups');
  const io = { to: (sid: string) => ({ emit: (ev: string, body: object) => void heard.push({ to: sid, ev, body }) }) } as unknown as Server;
  const noOps: CupRoomOps = { start: async () => {}, publish: () => {}, stop: () => {}, close: () => {}, forfeit: () => {} };

  /** a server's runner on this database */
  const make = (over: Partial<CupRunnerDeps> = {}): CupRunner => {
    const switches = new Switches();
    switches.paid = true;
    const r = new CupRunner({
      io,
      rooms: new RoomManager(),
      presence,
      switches,
      store: store.cups,
      ops: noOps,
      push: async (to, notice) => pushed.push({ to, title: notice.title, body: notice.body }),
      pushOn: () => true,
      areFriends: async () => true,
      friendIdsOf: async () => [],
      freshRoom: async () => {},
      times: { minuteMs: MINUTE, openOverMs: 300 },
      ...over,
    });
    // these tests make many cups in a minute
    r.limit = () => {};
    runners.push(r);
    return r;
  };
  /** an account; its app is open unless closed */
  const person = async (coins = 1_000, open = true): Promise<CupUser> => {
    const _id = new ObjectId();
    const username = `entry${++n}`;
    await users().insertOne({ _id, username, displayName: `P${n}`, role: 'player', coins, stats: {}, createdAt: new Date() } as unknown as UserDoc);
    const id = _id.toHexString();
    if (open) presence.add(id, id);
    return { id, username, displayName: `P${n}`, avatar: null, level: 1 };
  };
  const people = (count: number, coins = 1_000) => Promise.all(Array.from({ length: count }, () => person(coins)));
  const account = async (u: CupUser) => (await users().findOne({ _id: new ObjectId(u.id) }))!;
  const coins = async (...list: CupUser[]) => Promise.all(list.map(async (u) => (await account(u)).coins));
  const held = async (...list: CupUser[]) => (await Promise.all(list.map(async (u) => (await account(u)).cupEntries ?? []))).flat();
  const saved = async (id: string) => (await store.cups.load(id))!;
  /** until the runner has nothing left to save, settle or pay */
  const quiet = async (r: CupRunner) => {
    for (let i = 0; i < 200 && r.pending().length > 0; i++) await Promise.allSettled(r.pending());
  };
  const entryEvents = (u: CupUser) => heard.filter((h) => h.to === u.id && h.ev === 'cup:entry').map((h) => h.body as CupEntryEvent);
  /** notices about coins won */
  const wins = () => pushed.filter((p) => p.title.startsWith('🪙'));
  const prizeEvents = (u: CupUser) => heard.filter((h) => h.to === u.id && h.ev === 'cup:prize').map((h) => h.body as CupPrizeEvent);
  const ledger = () => {
    const t = coinLedger.unflushed().get(istDay());
    return { paid: t?.out.cup_entry ?? 0, back: t?.in.cup_entry ?? 0, pot: t?.in.cup_pot ?? 0, prizes: (t?.in.cup_prize ?? 0) + (t?.in.cup_finish ?? 0) };
  };
  /** a cup with these people in it (the first hosts) */
  const cupOf = async (r: CupRunner, all: CupUser[], over: Partial<CupSettings> = {}): Promise<CupView> => {
    const s = cupRules({ entry: 500, ...over });
    const cup = await r.create(all[0], s);
    for (const u of all.slice(1)) await r.join(u, cup.code, s.entry);
    return cup;
  };
  /** ... and started, everyone placed in this order (3 people: the first waits in the final) */
  const started = async (r: CupRunner, all: CupUser[], over: Partial<CupSettings> = {}): Promise<CupView> => {
    const cup = await cupOf(r, all, { draw: 'host', ...over });
    await r.setSeeds(all[0].id, cup.id, all.map((u) => u.id));
    await r.start(all[0].id, cup.id);
    return cup;
  };
  let played = 0;
  /** one game of a match: these sides, best first */
  const game = (r: CupRunner, id: string, match: string, order: string[]) =>
    r.mutate(id, (d, tx) => r.absorb(d, reportGame(coreOf(d), match, { places: order.map((s) => [s]), at: Date.now(), gameId: `g${++played}` }, r.rand), tx, Date.now()));
  /** plays the rest of the cup: whoever is earlier in this list wins */
  const playOut = async (r: CupRunner, id: string, best: CupUser[]) => {
    const at = (d: CupDoc, side: string) => Math.min(...(d.members[side] ?? [side]).map((x) => best.findIndex((u) => u.id === x)));
    for (let i = 0; i < 100; i++) {
      const d = await saved(id);
      const m = d.matches.find((x) => x.status === 'ready');
      if (d.status !== 'running' || !m) return;
      await game(r, id, m.id, liveSides(coreOf(d), m).sort((a, b) => at(d, a) - at(d, b)));
    }
  };

  beforeAll(async () => {
    store = await createStore(MONGO!, STORE_NAMES(DB), { defaultCoins: 1000, sessionTtlDays: 30 });
    mongo = await new MongoClient(MONGO!).connect();
    // the ledger stays in memory, so a test can read all of it
    coinLedger.attach(mongo.db(DB).collection<CoinDailyDoc>('coin_daily'), 0);
  }, 60_000);

  beforeEach(async () => {
    // a server loads every cup there is, so each test starts with none
    await Promise.all([cups().deleteMany({}), users().deleteMany({})]);
    presence = new Presence();
    heard = [];
    pushed = [];
    coinLedger.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const r of runners) {
      await quiet(r);
      r.close();
    }
    runners = [];
  });

  afterAll(async () => {
    // the store writes the last of the ledger, through the client below
    await store?.close();
    await mongo?.close();
    await dropDb(DB);
  }, 60_000);

  describe('making a cup', () => {
    it('the host pays the entry they ask, once the cup is allowed', async () => {
      const r = make();
      const host = await person();
      const cup = await r.create(host, cupRules({ entry: 500 }));
      expect(cup).toMatchObject({ pot: 500, settings: { entry: 500 }, entrants: [{ id: host.id, paid: true }] });
      expect(await coins(host)).toEqual([500]);
      expect(await held(host)).toEqual([{ id: expect.any(String), cup: cup.id, coins: 500, at: expect.any(Date) }]);
      expect((await saved(cup.id)).paid?.[host.id].id).toBe((await held(host))[0].id);
      expect(ledger()).toEqual({ paid: 500, back: 0, pot: 0, prizes: 0 });
    });

    it('too few coins, more than the admin allows, or a wrong amount: refused, and nothing is taken or made', async () => {
      const r = make();
      const host = await person(120);
      await expect(r.create(host, cupRules({ entry: 500 }))).rejects.toThrow('You need 500 coins to make this cup. You have 120');
      await expect(r.create(host, cupRules({ entry: 5 }))).rejects.toThrow('Make the entry free, or 10 coins or more');
      await expect(r.create(host, cupRules({ entry: 10_001 }))).rejects.toThrow('The entry can be up to 10,000 coins');
      r.deps.switches.set({ coins: { cupEntryMax: 50 } });
      await expect(r.create(host, cupRules({ entry: 51 }))).rejects.toThrow('The entry can be up to 50 coins');
      r.deps.switches.set({ coins: { cupEntryMax: 0 } });
      await expect(r.create(host, cupRules({ entry: 10 }))).rejects.toThrow('Cups are free to join right now');
      // a server without coins
      await expect(make({ switches: new Switches() }).create(host, cupRules({ entry: 10 }))).rejects.toThrow('Cups are free to join right now');
      expect(await coins(host)).toEqual([120]);
      expect(await held(host)).toEqual([]);
      expect(await cups().countDocuments({ hostId: host.id })).toBe(0);
      expect(ledger().paid).toBe(0);
      // the highest the admin allows is fine
      r.deps.switches.set({ coins: { cupEntryMax: 120 } });
      expect((await r.create(host, cupRules({ entry: 120 }))).pot).toBe(120);
    });

    it('a cup that could not be saved gives the entry back; one that was saved although it looked failed keeps it', async () => {
      const r = make();
      const [a, b] = await people(2);
      vi.spyOn(store.cups, 'insert').mockRejectedValueOnce(new Error('database away'));
      await expect(r.create(a, cupRules({ entry: 500 }))).rejects.toThrow('database away');
      expect(await coins(a)).toEqual([1_000]);
      expect(await held(a)).toEqual([]);
      const insert = store.cups.insert.bind(store.cups);
      vi.spyOn(store.cups, 'insert').mockImplementationOnce(async (fn) => {
        await insert(fn);
        throw new Error('answer lost');
      });
      await expect(r.create(b, cupRules({ entry: 500 }))).rejects.toThrow('answer lost');
      expect(await coins(b)).toEqual([500]);
      const doc = await cups().findOne({ hostId: b.id });
      expect(doc?.paid?.[b.id]).toEqual({ id: (await held(b))[0].id, coins: 500 });
    });
  });

  describe('joining', () => {
    it('pays once, however often and from however many places they join', async () => {
      const r = make();
      const [a, b, c, d] = await people(4);
      const cup = await cupOf(r, [a]);
      expect(await r.join(b, cup.code, 500)).toMatchObject({ pot: 1_000 });
      // already in: free, whatever the app shows
      expect(await r.join(b, cup.code, 500)).toMatchObject({ pot: 1_000 });
      expect(await r.join(b, cup.code)).toMatchObject({ pot: 1_000 });
      expect(await coins(b)).toEqual([500]);
      // two taps at the same moment
      const pay = vi.spyOn(store.cups, 'payEntry');
      const both = await Promise.all([r.join(c, cup.code, 500), r.join(c, cup.code, 500), r.join(c, cup.code, 500)]);
      expect(both.every((v) => v.pot === 1_500)).toBe(true);
      expect(pay).toHaveBeenCalledTimes(1);
      expect(await coins(c)).toEqual([500]);
      // two servers at the same moment (a deploy): whichever comes second gives its entry back
      const other = make();
      await Promise.all([r.join(d, cup.code, 500), other.join(d, cup.code, 500)]);
      expect(await coins(d)).toEqual([500]);
      expect(await held(d)).toHaveLength(1);
      const doc = await saved(cup.id);
      expect(doc.entrants.filter((e) => e.id === d.id)).toHaveLength(1);
      expect(doc.paid?.[d.id].id).toBe((await held(d))[0].id);
      expect(Object.keys(doc.paid!)).toHaveLength(4);
      expect(ledger().paid - ledger().back).toBe(2_000);
    });

    it('is refused when the app showed less than it costs, or they have too few coins', async () => {
      const r = make();
      const host = await person();
      const poor = await person(120);
      const cup = await cupOf(r, [host]);
      const reload = 'This cup costs 500 coins to join. Reload the app and join again';
      await expect(r.join(poor, cup.code)).rejects.toThrow(reload);
      await expect(r.join(poor, cup.code, 499)).rejects.toThrow(reload);
      await expect(r.join(poor, cup.code, 500)).rejects.toThrow('You need 500 coins to join. You have 120');
      expect(await coins(poor)).toEqual([120]);
      expect((await saved(cup.id)).entrants).toHaveLength(1);
      // an app that showed more than it costs pays what it costs
      const rich = await person();
      await r.join(rich, cup.code, 900);
      expect(await coins(rich)).toEqual([500]);
      // exactly enough
      const exact = await person(500);
      await r.join(exact, cup.code, 500);
      expect(await coins(exact)).toEqual([0]);
    });

    it('a cup that fills up, starts, ends or closes its door while they pay gives the coins back', async () => {
      const r = make();
      const pay = store.cups.payEntry.bind(store.cups);
      /** something happens to the cup right after this player's coins are taken */
      const meanwhile = (work: () => Promise<unknown>) =>
        vi.spyOn(store.cups, 'payEntry').mockImplementationOnce(async (...args) => {
          const res = await pay(...args);
          expect(res.paid).toBe(true);
          await work();
          return res;
        });
      const [host, b, c, late, last] = await people(5, 5_000);
      const full = await cupOf(r, [host, b], { maxSides: 3 });
      meanwhile(() => r.join(last, full.code, 500));
      await expect(r.join(late, full.code, 500)).rejects.toThrow('This cup is full');
      meanwhile(() => r.end(host.id, full.id));
      await r.leave(last.id, full.id);
      await expect(r.join(late, full.code, 500)).rejects.toThrow('This cup is over');
      const going = await cupOf(r, [host, b, c]);
      meanwhile(() => r.start(host.id, going.id));
      await expect(r.join(late, going.code, 500)).rejects.toThrow('This cup has already started');
      const open = await cupOf(r, [host], { format: 'open', closeAt: Date.now() + 100 * MINUTE });
      meanwhile(() => r.mutate(open.id, (d) => void (d.removed = [late.id])));
      await expect(r.join(late, open.code, 500)).rejects.toThrow('The host took you out of this cup');
      // the server stops right then
      meanwhile(async () => r.freeze());
      await expect(r.join(last, open.code, 500)).rejects.toThrow(SERVER_RESTART_TEXT.en);
      expect(await coins(late, last)).toEqual([5_000, 5_000]);
      expect(await held(late, last)).toEqual([]);
      // a refused join is no entry that came back
      expect(entryEvents(late)).toEqual([]);
    });

    it('a failed save gives the coins back; a save whose answer was lost keeps them in, and joining again is free', async () => {
      const r = make();
      const [host, b, c] = await people(3);
      const cup = await cupOf(r, [host]);
      vi.spyOn(store.cups, 'save').mockRejectedValueOnce(new Error('database away'));
      await expect(r.join(b, cup.code, 500)).rejects.toThrow('database away');
      expect(await coins(b)).toEqual([1_000]);
      expect(await held(b)).toEqual([]);
      const save = store.cups.save.bind(store.cups);
      vi.spyOn(store.cups, 'save').mockImplementationOnce(async (d) => {
        await save(d);
        throw new Error('answer lost');
      });
      await expect(r.join(c, cup.code, 500)).rejects.toThrow('answer lost');
      expect(await coins(c)).toEqual([500]);
      expect(await r.join(c, cup.code, 500)).toMatchObject({ pot: 1_000 });
      expect(await coins(c)).toEqual([500]);
      expect(await held(c)).toHaveLength(1);
      // the charge itself failed without an answer: whatever was taken comes back
      vi.spyOn(store.cups, 'payEntry').mockImplementationOnce(async (...args) => {
        await store.cups.payEntry(...args);
        throw new Error('answer lost');
      });
      await expect(r.join(b, cup.code, 500)).rejects.toThrow('answer lost');
      expect(await coins(b)).toEqual([1_000]);
    });
  });

  describe('leaving and ending', () => {
    it('in the lobby: leaving, being taken out, the host changing and the end all give the entry back', async () => {
      const r = make();
      const [host, b, c, d] = await people(4);
      const cup = await cupOf(r, [host, b, c, d]);
      const event = (why: CupEntryEvent['why']) => ({ cupId: cup.id, code: cup.code, name: cup.settings.name, coins: 500, why });
      await r.leave(b.id, cup.id);
      await r.remove(host.id, cup.id, c.id);
      await quiet(r);
      expect(await coins(host, b, c, d)).toEqual([500, 1_000, 1_000, 500]);
      expect(entryEvents(b)).toEqual([event('left')]);
      expect(entryEvents(c)).toEqual([event('removed')]);
      expect(r.viewOf(await saved(cup.id))).toMatchObject({ pot: 1_000, entrants: [{ id: host.id, paid: true }, { id: d.id, paid: true }] });
      // back in: they pay again
      await r.join(b, cup.code, 500);
      expect(await coins(b)).toEqual([500]);
      // the host leaves: the next one runs the cup, the pot stays right
      await r.leave(host.id, cup.id);
      await quiet(r);
      expect(await saved(cup.id)).toMatchObject({ hostId: d.id, status: 'lobby' });
      expect(r.viewOf(await saved(cup.id)).pot).toBe(1_000);
      await r.end(d.id, cup.id);
      await quiet(r);
      expect(await coins(host, b, c, d)).toEqual([1_000, 1_000, 1_000, 1_000]);
      expect(await held(host, b, c, d)).toEqual([]);
      expect(entryEvents(host)).toEqual([event('left')]);
      expect(entryEvents(d)).toEqual([event('ended')]);
      expect(entryEvents(b).at(-1)).toEqual(event('ended'));
      const doc = await saved(cup.id);
      for (const key of ['paid', 'settle']) expect(doc).not.toHaveProperty(key);
      expect(ledger()).toEqual({ paid: 2_500, back: 2_500, pot: 0, prizes: 0 });
    });

    it('the host alone who leaves, and a lobby nobody started: back too', async () => {
      const r = make({ times: { minuteMs: MINUTE, lobbyMs: 60 } });
      const [a, b, c] = await people(3);
      const one = await cupOf(r, [a]);
      await r.leave(a.id, one.id);
      const two = await cupOf(r, [b, c]);
      await vi.waitFor(async () => expect((await saved(two.id)).status).toBe('ended'), 15_000);
      await quiet(r);
      expect((await saved(one.id)).status).toBe('ended');
      expect(await coins(a, b, c)).toEqual([1_000, 1_000, 1_000]);
      expect(entryEvents(a).map((e) => e.why)).toEqual(['left']);
      expect([...entryEvents(b), ...entryEvents(c)].map((e) => e.why)).toEqual(['ended', 'ended']);
    });

    it('once it has started leaving keeps the entry in the pot; the host ending it, or a quiet cup, gives everyone back, also those who left', async () => {
      const r = make();
      const [host, b, c, d] = await people(4);
      const cup = await cupOf(r, [host, b, c, d]);
      await r.start(host.id, cup.id);
      await r.leave(b.id, cup.id);
      await quiet(r);
      expect(await coins(b)).toEqual([500]);
      expect(r.viewOf(await saved(cup.id)).pot).toBe(2_000);
      await r.end(host.id, cup.id);
      await quiet(r);
      expect(await coins(host, b, c, d)).toEqual([1_000, 1_000, 1_000, 1_000]);
      expect(entryEvents(b).map((e) => e.why)).toEqual(['ended']);
      expect((await saved(cup.id)).prizes).toBeUndefined();

      const idle = make({ times: { minuteMs: MINUTE, idleMs: 60 } });
      const slow = await cupOf(idle, [host, b, c]);
      await idle.start(host.id, slow.id);
      await vi.waitFor(async () => expect((await saved(slow.id)).endedWhy).toBe('idle'), 15_000);
      await quiet(idle);
      expect(await coins(host, b, c)).toEqual([1_000, 1_000, 1_000]);
      expect(ledger().pot).toBe(0);
    });

    it('new rules never change what it costs', async () => {
      const r = make();
      const [host, b] = await people(2);
      const cup = await cupOf(r, [host]);
      await r.setSettings(host.id, cup.id, cupRules({ entry: 10, name: 'Cheaper' }));
      await r.setSettings(host.id, cup.id, cupRules({ entry: 0, name: 'Free now' }));
      expect((await saved(cup.id)).settings).toMatchObject({ name: 'Free now', entry: 500 });
      await expect(r.join(b, cup.code, 10)).rejects.toThrow('This cup costs 500 coins to join');
      const free = await cupOf(r, [b], { entry: 0 });
      await r.setSettings(b.id, free.id, cupRules({ entry: 500 }));
      expect((await saved(free.id)).settings.entry).toBe(0);
      await r.join(host, free.code);
      expect(await coins(host, b)).toEqual([500, 1_000]);
    });
  });

  describe('a champion', () => {
    it('the whole pot goes to the winners on top of the prizes, and their apps hear both', async () => {
      const r = make();
      const [a, b, c] = await people(3);
      const cup = await started(r, [a, b, c]);
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      const doc = await saved(cup.id);
      expect(doc.prizes).toEqual([
        { id: a.id, place: 1, coins: 17_000, state: 'paid', pot: 858 },
        { id: b.id, place: 2, coins: 8_500, state: 'paid', pot: 428 },
        { id: c.id, place: 3, coins: 4_500, state: 'paid', pot: 214 },
      ]);
      expect(await coins(a, b, c)).toEqual([500 + 17_858, 500 + 8_928, 500 + 4_714]);
      expect(await held(a, b, c)).toEqual([]);
      expect(prizeEvents(a)).toEqual([{ cupId: cup.id, code: cup.code, name: cup.settings.name, place: 1, coins: 17_000, paid: true, pot: 858 }]);
      // an entry that went into the pot is no entry that came back
      expect([a, b, c].flatMap(entryEvents)).toEqual([]);
      // the finished page still shows the pot
      expect(r.viewOf(doc)).toMatchObject({ status: 'done', pot: 1_500 });
      expect(doc).not.toHaveProperty('settle');
      expect(ledger()).toEqual({ paid: 1_500, back: 0, pot: 1_500, prizes: 30_000 });
    });

    it('4 and 8 players, teams, and a winner who left: always the whole pot, nothing more', async () => {
      const r = make();
      const check = async (count: number, over: Partial<CupSettings>, before?: (id: string, all: CupUser[]) => Promise<void>) => {
        coinLedger.clear();
        const all = await people(count);
        const cup = await cupOf(r, all, over);
        await r.start(all[0].id, cup.id);
        if (before) await before(cup.id, all);
        await playOut(r, cup.id, all);
        await quiet(r);
        const doc = await saved(cup.id);
        expect(doc.status).toBe('done');
        expect((doc.prizes ?? []).reduce((sum, p) => sum + (p.pot ?? 0), 0)).toBe(count * 500);
        expect(await held(...all)).toEqual([]);
        expect((await coins(...all)).reduce((x, y) => x + y, 0)).toBe(count * 1_000 + ledger().prizes);
        expect(ledger()).toMatchObject({ paid: count * 500, back: 0, pot: count * 500 });
        return { doc, all };
      };
      const four = await check(4, {});
      expect(four.doc.prizes!.map((p) => p.place)).toEqual([1, 2, 3, 3]);
      const eight = await check(8, { thirdPlace: true });
      expect(eight.doc.prizes!.filter((p) => p.pot)).toHaveLength(3);
      const teams = await check(4, { teams: true, maxSides: 4 });
      expect(teams.doc.prizes!.map((p) => p.pot! > 0)).toEqual([true, true, true, true]);
      // a points table: 2nd place left before the last game, so 1st and 3rd share all of it
      const gone = await check(4, { format: 'league', playoff: 'none', leagueSize: 2 }, async (id, all) => {
        for (let i = 0; i < 4; i++) {
          const d = await saved(id);
          const m = d.matches.find((x) => x.status === 'ready' && matchSides(x).includes(all[1].id));
          if (m) await game(r, id, m.id, liveSides(coreOf(d), m).sort((x, y) => all.findIndex((u) => u.id === x) - all.findIndex((u) => u.id === y)));
        }
        await r.leave(all[1].id, id);
      });
      expect(gone.doc.prizes!.some((p) => p.id === gone.all[1].id)).toBe(false);
      expect(await coins(gone.all[1])).toEqual([500]);
    });

    it('only two really played: no platform prize, the whole pot for 1st, with a notice of its own', async () => {
      const r = make();
      const [a, b, c] = [await person(1_000, false), await person(), await person()];
      const cup = await started(r, [a, b, c]);
      // c never plays: b goes through
      const semi = (await saved(cup.id)).matches.find((m) => m.status === 'ready')!;
      await r.host(a.id, cup.id, semi.id, 'walkover', b.id);
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      expect((await saved(cup.id)).prizes).toEqual([{ id: a.id, place: 1, coins: 0, state: 'paid', pot: 1_500 }]);
      expect(await coins(a, b, c)).toEqual([2_000, 500, 500]);
      expect(wins()).toEqual([{ to: a.id, title: '🪙 You won 1,500 coins!', body: `🥇 1st in ${cup.settings.name}` }]);
      expect(ledger()).toEqual({ paid: 1_500, back: 0, pot: 1_500, prizes: 0 });
    });

    it('nobody played a game: no one can take the pot, so everyone gets their entry back', async () => {
      const r = make();
      const [a, b, c] = await people(3);
      const cup = await cupOf(r, [a, b, c]);
      await r.start(a.id, cup.id);
      await r.leave(b.id, cup.id);
      await r.leave(c.id, cup.id);
      await quiet(r);
      const doc = await saved(cup.id);
      expect(doc).toMatchObject({ status: 'done', championId: a.id, prizes: [] });
      expect(doc).not.toHaveProperty('paid');
      expect(await coins(a, b, c)).toEqual([1_000, 1_000, 1_000]);
      expect([a, b, c].map((u) => entryEvents(u).map((e) => e.why))).toEqual([['ended'], ['ended'], ['ended']]);
    });

    it("the day's limit stops the platform's prize, never the pot", async () => {
      const r = make();
      const [a, b, c] = [await person(1_000, false), await person(), await person()];
      const day = istDay();
      const full = ['x', 'y', 'z'].map((cup) => ({ cup, day, coins: 1 }));
      await users().updateMany({ _id: { $in: [a, b].map((u) => new ObjectId(u.id)) } }, { $set: { cupPrizes: full } });
      const cup = await started(r, [a, b, c]);
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      expect((await saved(cup.id)).prizes!.map((p) => [p.state, p.pot])).toEqual([['limit', 858], ['limit', 428], ['paid', 214]]);
      expect(await coins(a, b, c)).toEqual([1_358, 928, 500 + 4_714]);
      expect(prizeEvents(b)).toEqual([expect.objectContaining({ coins: 8_500, paid: false, pot: 428 })]);
      // the notice says what they really got
      expect(wins().map((p) => p.title)).toEqual(['🪙 You won 858 coins!']);
      expect(await store.cups.prizesToday(a.id)).toBe(3);
    });
  });

  describe('open cups', () => {
    const evening = (r: CupRunner, all: CupUser[], over: Partial<CupSettings> = {}) => cupOf(r, all, { format: 'open', maxSides: 16, closeAt: Date.now() + 1_000 * MINUTE, ...over });
    /** a game of the cup between these people is made, and starts when on */
    const table = (r: CupRunner, id: string, all: CupUser[], on = false) =>
      r.mutate(id, (d, tx) => {
        r.absorb(d, addGames(coreOf(d), [{ sides: all.map((u) => u.id), pick: d.settings.games.list[0] }], r.rand), tx, Date.now());
        const m = d.matches[d.matches.length - 1];
        if (on) tableStarted(coreOf(d), m.id, 0, `g${++played}`);
        return m.id;
      });
    /** ... and played to its end, best first */
    const beats = async (r: CupRunner, id: string, ...order: CupUser[]) => game(r, id, await table(r, id, order), order.map((u) => u.id));
    /** closing time is now, and the cup's timer does the rest; until: what the cup looks like then */
    const close = async (r: CupRunner, id: string, until: (d: CupDoc) => boolean = (d) => d.status === 'done') => {
      await r.mutate(id, (d) => void (d.settings.closeAt = Date.now()));
      await vi.waitFor(async () => expect(until(await saved(id))).toBe(true), 15_000);
      await quiet(r);
    };

    it('leaving before a first game gives the entry back; after one it stays in, and coming back is free', async () => {
      const r = make();
      const [host, b, c, d] = await people(4);
      const cup = await evening(r, [host, b, c, d]);
      // a game that was made but never started is no game
      await table(r, cup.id, [b, c]);
      await r.leave(b.id, cup.id);
      await quiet(r);
      expect(await coins(b)).toEqual([1_000]);
      expect(entryEvents(b).map((e) => e.why)).toEqual(['left']);
      await r.join(b, cup.code, 500);
      await beats(r, cup.id, b, c);
      await r.leave(b.id, cup.id);
      await quiet(r);
      expect(await coins(b)).toEqual([500]);
      expect(r.viewOf(await saved(cup.id)).entrants.find((e) => e.id === b.id)).toMatchObject({ left: true, paid: true });
      // free again, even for an app that shows no entry; an invite says so too
      expect(await r.invite(host, cup.id, b.id)).toEqual({});
      expect(heard.find((h) => h.to === b.id && h.ev === 'cup:invited')?.body).not.toHaveProperty('entry');
      // ... and in a notice, which doesn't call the cup free
      presence.remove(b.id, b.id);
      expect(await r.invite(c, cup.id, b.id)).toEqual({ pushed: true });
      expect(pushed.at(-1)?.body).toMatch(/^Test's Cup · Your entry is still in\. Win up to [\d,]+ coins$/);
      presence.add(b.id, b.id);
      const pay = vi.spyOn(store.cups, 'payEntry');
      await r.join(b, cup.code);
      expect(pay).not.toHaveBeenCalled();
      expect(await coins(b)).toEqual([500]);
      // their entry goes back at the very moment they return: nobody comes in without one
      await r.leave(b.id, cup.id);
      const counts = store.cups.counts.bind(store.cups);
      vi.spyOn(store.cups, 'counts').mockImplementationOnce(async (id) => {
        await r.mutate(cup.id, (x) => entryBack(x, b.id, 'ended'));
        return counts(id);
      });
      await expect(r.join(b, cup.code)).rejects.toThrow('The cup is busy, try again');
      await expect(r.join(b, cup.code)).rejects.toThrow('This cup costs 500 coins to join');
      // leaving in the middle of a first game: they had their game
      await table(r, cup.id, [d, host], true);
      await r.leave(d.id, cup.id);
      await quiet(r);
      expect(await coins(d)).toEqual([500]);
      expect(entryEvents(d)).toEqual([]);
    });

    it('at closing time whoever never played gets the entry back; the winners share the rest', async () => {
      const r = make();
      const [a, b, c, sat, gone] = await people(5);
      const cup = await evening(r, [a, b, c, sat, gone]);
      for (const [x, y] of [[a, b], [a, c], [b, c], [a, b]]) await beats(r, cup.id, x, y);
      await beats(r, cup.id, a, gone);
      await r.leave(gone.id, cup.id);
      await close(r, cup.id);
      const doc = await saved(cup.id);
      expect(doc.championId).toBe(a.id);
      expect(entryEvents(sat)).toEqual([{ cupId: cup.id, code: cup.code, name: cup.settings.name, coins: 500, why: 'unplayed' }]);
      expect(await coins(sat, gone)).toEqual([1_000, 500]);
      // two people had enough games, so there is no platform prize and 1st gets the four entries
      expect(doc.prizes).toEqual([{ id: a.id, place: 1, coins: 0, state: 'paid', pot: 2_000 }]);
      expect(await coins(a, b, c)).toEqual([2_500, 500, 500]);
      expect(r.viewOf(doc).pot).toBe(2_000);
      expect(ledger()).toEqual({ paid: 2_500, back: 500, pot: 2_000, prizes: 0 });
    });

    it('closing time waits for people in a game: one that counts keeps their entry in, one that gives nothing brings it back', async () => {
      const r = make({ times: { minuteMs: MINUTE, openOverMs: 60_000 } });
      const [a, b, c, d, e, sat] = await people(6);
      const cup = await evening(r, [a, b, c, d, e, sat]);
      for (let i = 0; i < 3; i++) await beats(r, cup.id, a, b);
      // c and d are in their first game, e's first one is made but nobody sat down yet
      const on = await table(r, cup.id, [c, d], true);
      const made = await table(r, cup.id, [a, e]);
      await close(r, cup.id, (x) => !!x.closing);
      // only the one without a game hears it at once
      expect(await coins(a, b, c, d, e, sat)).toEqual([500, 500, 500, 500, 500, 1_000]);
      expect(entryEvents(sat).map((x) => x.why)).toEqual(['unplayed']);
      await game(r, cup.id, made, [a.id, e.id]);
      await r.mutate(cup.id, (x, tx) => r.absorb(x, dropGame(coreOf(x), on, [], r.rand), tx, Date.now()));
      await quiet(r);
      const doc = await saved(cup.id);
      expect(doc.championId).toBe(a.id);
      expect([c, d, e].map((u) => entryEvents(u).map((x) => x.why))).toEqual([['unplayed'], ['unplayed'], []]);
      expect(doc.prizes).toEqual([{ id: a.id, place: 1, coins: 0, state: 'paid', pot: 1_500 }]);
      expect(await coins(a, b, c, d, e, sat)).toEqual([2_000, 500, 1_000, 1_000, 500, 1_000]);
    });

    it('nobody had enough games when it closed: nobody won, so everyone gets theirs back', async () => {
      const r = make();
      const [a, b, c] = await people(3);
      const cup = await evening(r, [a, b, c]);
      await beats(r, cup.id, a, b);
      await r.leave(b.id, cup.id);
      await close(r, cup.id);
      const doc = await saved(cup.id);
      expect(doc).toMatchObject({ status: 'done', championId: null });
      expect(doc).not.toHaveProperty('paid');
      expect(await coins(a, b, c)).toEqual([1_000, 1_000, 1_000]);
      expect([a, b, c].map((u) => entryEvents(u).map((x) => x.why))).toEqual([['ended'], ['ended'], ['unplayed']]);
    });

    it('someone the host takes out gets it back even after playing, and the cup without a winner gives back those who left too', async () => {
      const r = make();
      const [host, b, c] = await people(3);
      const cup = await evening(r, [host, b, c]);
      await beats(r, cup.id, b, c);
      await r.remove(host.id, cup.id, b.id);
      await quiet(r);
      expect(await coins(b)).toEqual([1_000]);
      expect(entryEvents(b).map((e) => e.why)).toEqual(['removed']);
      await expect(r.join(b, cup.code, 500)).rejects.toThrow('The host took you out of this cup');
      await r.leave(c.id, cup.id);
      await quiet(r);
      expect(await coins(c)).toEqual([500]);
      // the last one leaves: the cup ends, everyone gets theirs back
      await r.leave(host.id, cup.id);
      await quiet(r);
      expect((await saved(cup.id)).status).toBe('ended');
      expect(await coins(host, b, c)).toEqual([1_000, 1_000, 1_000]);
      expect(entryEvents(c).map((e) => e.why)).toEqual(['ended']);
      // the host never played, so theirs came back for leaving
      expect(entryEvents(host).map((e) => e.why)).toEqual(['left']);
    });
  });

  describe('the next cup and invites', () => {
    it('again: the same entry, at most what the admin allows today, and only if the host saw it; two taps make one cup', async () => {
      const r = make();
      const [host, b, c] = await people(3, 5_000);
      const first = await cupOf(r, [host, b, c]);
      await r.end(host.id, first.id);
      await quiet(r);
      await expect(r.again(host, first.id)).rejects.toThrow('This cup costs 500 coins to join. Reload the app and join again');
      expect(await coins(host)).toEqual([5_000]);
      const views = await Promise.all([r.again(host, first.id, 500), r.again(host, first.id, 500)]);
      expect(views[0].id).toBe(views[1].id);
      expect(views[0]).toMatchObject({ pot: 500, settings: { entry: 500 } });
      expect(await coins(host, b)).toEqual([4_500, 5_000]);
      expect(heard.find((h) => h.to === b.id && h.ev === 'cup:invited')?.body).toMatchObject({ code: views[0].code, entry: 500 } satisfies Partial<CupInviteEvent>);
      expect(await cups().countDocuments({ hostId: host.id })).toBe(2);
      // the admin's maximum went down
      await r.end(host.id, views[0].id);
      r.deps.switches.set({ coins: { cupEntryMax: 200 } });
      expect(await r.again(host, views[0].id, 200)).toMatchObject({ pot: 200, settings: { entry: 200 } });
      const third = (await saved(views[0].id)).nextCode!;
      await r.end(host.id, (await store.cups.byCode(third))!._id);
      r.deps.switches.set({ coins: { cupEntryMax: 0 } });
      heard = [];
      const free = await r.again(host, (await store.cups.byCode(third))!._id);
      expect(free.settings.entry).toBe(0);
      expect(free).not.toHaveProperty('pot');
      await quiet(r);
      expect(await coins(host)).toEqual([5_000]);
    });

    it('again with too few coins makes nothing; a new cup that is paid for opens even if the old one could not note it', async () => {
      const r = make();
      const host = await person(500);
      const old = await cupOf(r, [host]);
      await r.end(host.id, old.id);
      await quiet(r);
      await users().updateOne({ _id: new ObjectId(host.id) }, { $set: { coins: 499 } });
      await expect(r.again(host, old.id, 500)).rejects.toThrow('You need 500 coins to make this cup. You have 499');
      expect(await cups().countDocuments({ hostId: host.id })).toBe(1);
      await users().updateOne({ _id: new ObjectId(host.id) }, { $set: { coins: 800 } });
      vi.spyOn(store.cups, 'save').mockRejectedValueOnce(new Error('database away'));
      expect(await r.again(host, old.id, 500)).toMatchObject({ pot: 500 });
      expect(await coins(host)).toEqual([300]);
    });

    it('an invite says what it costs, on the open app and in a notice', async () => {
      const r = make();
      const [host, other, friend] = await people(3);
      const away = await person(1_000, false);
      const cup = await cupOf(r, [host], { maxSides: 8 });
      await r.invite(host, cup.id, friend.id);
      expect(heard.find((h) => h.to === friend.id && h.ev === 'cup:invited')?.body).toEqual({ cupId: cup.id, code: cup.code, name: cup.settings.name, fromId: host.id, fromName: host.displayName, entry: 500 });
      expect(await r.invite(host, cup.id, away.id)).toEqual({ pushed: true });
      // 50,000 for 1st of 8, and 1st's part of 8 entries
      expect(pushed.at(-1)).toMatchObject({ to: away.id, body: `${cup.settings.name} · Entry 500 coins. Win up to 52,287 coins` });
      const free = await cupOf(r, [other], { entry: 0, maxSides: 8 });
      await r.invite(other, free.id, friend.id);
      expect(heard.filter((h) => h.to === friend.id && h.ev === 'cup:invited').at(-1)?.body).not.toHaveProperty('entry');
      await r.invite(other, free.id, away.id);
      expect(pushed.at(-1)?.body).toBe(`${free.settings.name} · free entry, win up to 50,000 coins`);
    });
  });

  describe('failures and restarts', () => {
    const settle = () => store.cups.settleEntry.bind(store.cups);

    it('an entry that could not be settled stays on the list and is tried again on the check, once', async () => {
      const r = make();
      const [host, b, c] = await people(3);
      const cup = await cupOf(r, [host, b, c]);
      const real = settle();
      let down = true;
      vi.spyOn(store.cups, 'settleEntry').mockImplementation(async (...args) => {
        if (down && args[0] === b.id) throw new Error('database away');
        return real(...args);
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await r.end(host.id, cup.id);
      await quiet(r);
      expect(await coins(host, b, c)).toEqual([1_000, 500, 1_000]);
      expect((await saved(cup.id)).settle).toEqual([{ user: b.id, entry: expect.any(String), coins: 500, back: 'ended' }]);
      expect(entryEvents(b)).toEqual([]);
      await r.check();
      await quiet(r);
      expect(await coins(b)).toEqual([500]);
      down = false;
      await r.check();
      await quiet(r);
      await r.check();
      await quiet(r);
      expect(await coins(host, b, c)).toEqual([1_000, 1_000, 1_000]);
      expect(entryEvents(b)).toHaveLength(1);
      expect(await saved(cup.id)).not.toHaveProperty('settle');
    });

    it('a server that stops before, in the middle of, or right after paying the winners: the next one finishes it, nothing twice', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const real = settle();
      // how many entries this server still settles, and whether it can note them down
      for (const [can, notes] of [[0, true], [1, true], [2, false], [3, false]] as const) {
        const r = make();
        const [a, b, c] = await people(3);
        const cup = await started(r, [a, b, c]);
        let left: number = can;
        const spy = vi.spyOn(store.cups, 'settleEntry').mockImplementation(async (...args) => {
          if (left-- <= 0) throw new Error('stopped');
          return real(...args);
        });
        const save = store.cups.save.bind(store.cups);
        const saving = vi.spyOn(store.cups, 'save').mockImplementation(async (d) => {
          if (!notes && d.status === 'done' && (d.settle?.length ?? 0) < 3) throw new Error('stopped');
          return save(d);
        });
        await playOut(r, cup.id, [a, b, c]);
        await quiet(r);
        r.close();
        expect((await saved(cup.id)).settle, `${can} settled`).toHaveLength(notes ? 3 - can : 3);
        // a prize waits for its winner's entry: the first one is here after one was settled and noted down
        expect((await saved(cup.id)).prizeDue).toBe(true);
        expect(prizeEvents(a)).toHaveLength(can === 1 ? 1 : 0);
        spy.mockRestore();
        saving.mockRestore();
        const next = make();
        await next.boot();
        await quiet(next);
        expect(await coins(a, b, c)).toEqual([500 + 17_858, 500 + 8_928, 500 + 4_714]);
        expect((await saved(cup.id)).prizes!.every((p) => p.state === 'paid')).toBe(true);
        expect(await saved(cup.id)).not.toHaveProperty('settle');
        expect(prizeEvents(a)).toEqual([expect.objectContaining({ coins: 17_000, pot: 858, paid: true })]);
        await next.check();
        await quiet(next);
        expect(await coins(a, b, c)).toEqual([500 + 17_858, 500 + 8_928, 500 + 4_714]);
        next.close();
        heard = [];
      }
    });

    it('a cup that ended without a winner just before the server stopped: the next one gives the entries back at boot', async () => {
      const r = make();
      const all = await people(3);
      const cup = await cupOf(r, all);
      const spy = vi.spyOn(store.cups, 'settleEntry').mockRejectedValue(new Error('stopped'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await r.end(all[0].id, cup.id);
      await quiet(r);
      r.close();
      expect((await saved(cup.id)).settle).toHaveLength(3);
      expect(await coins(...all)).toEqual([500, 500, 500]);
      spy.mockRestore();
      const next = make();
      await next.boot();
      await quiet(next);
      expect(await coins(...all)).toEqual([1_000, 1_000, 1_000]);
      expect(all.map((u) => entryEvents(u).map((e) => e.why))).toEqual([['ended'], ['ended'], ['ended']]);
      expect(await saved(cup.id)).not.toHaveProperty('settle');
    });

    /** the next change to a cup is saved, but the answer gets lost */
    const loseAnswer = () => {
      const save = store.cups.save.bind(store.cups);
      vi.spyOn(store.cups, 'save').mockImplementationOnce(async (d) => {
        await save(d);
        throw new Error('answer lost');
      });
    };

    it('a save whose answer got lost: who came in is in, and who left or whose cup ended has the coins back by the next check', async () => {
      const r = make();
      const [host, b] = await people(2);
      const c = await person(700);
      const cup = await cupOf(r, [host, b]);
      loseAnswer();
      await expect(r.join(c, cup.code, 500)).rejects.toThrow('answer lost');
      // 200 coins left, and they need no more: they are in
      expect((await r.open(cup.code)).entrants.find((e) => e.id === c.id)).toMatchObject({ paid: true });
      expect(await r.join(c, cup.code, 500)).toMatchObject({ pot: 1_500 });
      expect(await coins(c)).toEqual([200]);
      loseAnswer();
      await expect(r.leave(c.id, cup.id)).rejects.toThrow('answer lost');
      await r.check();
      await quiet(r);
      expect(await coins(c)).toEqual([700]);
      expect(entryEvents(c).map((e) => e.why)).toEqual(['left']);
      loseAnswer();
      await expect(r.end(host.id, cup.id)).rejects.toThrow('answer lost');
      await r.check();
      await quiet(r);
      expect(await coins(host, b, c)).toEqual([1_000, 1_000, 700]);
      expect((await r.open(cup.code)).status).toBe('ended');
      expect(await held(host, b, c)).toEqual([]);
    });

    it('a join that would be saved only after its coins went back is not saved any more', async () => {
      const r = make();
      const [host, b] = await people(2);
      const cup = await cupOf(r, [host]);
      const save = store.cups.save.bind(store.cups);
      let late = async () => true;
      vi.spyOn(store.cups, 'save').mockImplementationOnce(async (d) => {
        late = () => save(d);
        throw new Error('connection lost');
      });
      await expect(r.join(b, cup.code, 500)).rejects.toThrow('connection lost');
      expect(await coins(b)).toEqual([1_000]);
      expect(await late()).toBe(false);
      expect(r.viewOf(await saved(cup.id))).toMatchObject({ pot: 500, entrants: [{ id: host.id }] });
    });

    it('a deploy: the new server is up while the old one still plays, and does what the old one had no time for', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const old = make();
      const [a, b, c, host, late, other] = await people(6, 700);
      const played = await started(old, [a, b, c]);
      const lobby = await cupOf(old, [host]);
      const next = make();
      await next.boot();
      // at the old server: someone comes in, a cup is made, and it stops with nothing settled of two cups that end
      await old.join(late, lobby.code, 500);
      const made = await cupOf(old, [other]);
      const spy = vi.spyOn(store.cups, 'settleEntry').mockRejectedValue(new Error('stopped'));
      await playOut(old, played.id, [a, b, c]);
      await old.end(other.id, made.id);
      await quiet(old);
      old.close();
      spy.mockRestore();
      // 200 coins left: no second entry is asked for
      expect(await next.join(late, lobby.code, 500)).toMatchObject({ pot: 1_000 });
      expect(await coins(late)).toEqual([200]);
      for (let i = 0; i < 2; i++) {
        await next.check();
        await quiet(next);
      }
      expect(await coins(a, b, c)).toEqual([200 + 17_858, 200 + 8_928, 200 + 4_714]);
      expect((await next.open(played.code)).status).toBe('done');
      // the cup made there was never on this server: the sweep finds it
      await next.check(Date.now() + 15 * 60_000);
      await quiet(next);
      expect(await coins(other)).toEqual([700]);
      expect(entryEvents(other).map((e) => e.why)).toEqual(['ended']);
      await next.end(host.id, lobby.id);
      await quiet(next);
      expect(await coins(host, late)).toEqual([700, 700]);
    });

    it('an account that cannot be written holds up nobody else: the others get their parts, their prizes and lost entries', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = make();
      const [a, b, c] = await people(3);
      const cup = await started(r, [a, b, c]);
      const [real, prize] = [settle(), store.cups.payPrize.bind(store.cups)];
      let down = true;
      const broken = (id: string) => down && id === a.id;
      vi.spyOn(store.cups, 'settleEntry').mockImplementation(async (...args) => {
        if (broken(args[0])) throw new Error('not this account');
        return real(...args);
      });
      vi.spyOn(store.cups, 'payPrize').mockImplementation(async (...args) => {
        if (broken(args[0])) throw new Error('not this account');
        return prize(...args);
      });
      const old = new Date(Date.now() - ENTRY_ORPHAN_MS - 1_000);
      for (const u of [a, b, c]) await store.cups.payEntry(u.id, 'nosuchcup', `lost ${u.id}`, 100, old);
      expect(await store.cups.sweepEntries()).toBe(2);
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      expect(await coins(a, b, c)).toEqual([400, 500 + 8_928, 500 + 4_714]);
      expect([a, b, c].map((u) => prizeEvents(u).length)).toEqual([0, 1, 1]);
      expect(await saved(cup.id)).toMatchObject({ prizeDue: true, settle: [{ user: a.id }] });
      // the last one, once their account is well again; nobody is told twice
      await r.check();
      await quiet(r);
      down = false;
      for (let i = 0; i < 2; i++) {
        await r.check();
        await quiet(r);
      }
      expect(await store.cups.sweepEntries()).toBe(1);
      expect(await coins(a, b, c)).toEqual([500 + 17_858, 500 + 8_928, 500 + 4_714]);
      expect([a, b, c].map((u) => prizeEvents(u).length)).toEqual([1, 1, 1]);
      expect((await saved(cup.id)).prizeDue).toBe(false);
    });

    it('a prize that could not be paid holds up nobody else either', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = make();
      const [a, b, c] = await people(3);
      const cup = await started(r, [a, b, c]);
      vi.spyOn(store.cups, 'payPrize').mockRejectedValueOnce(new Error('database away'));
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      expect(await coins(a, b, c)).toEqual([500 + 858, 500 + 8_928, 500 + 4_714]);
      await r.check();
      await quiet(r);
      expect(await coins(a, b, c)).toEqual([500 + 17_858, 500 + 8_928, 500 + 4_714]);
      expect([a, b, c].map((u) => prizeEvents(u).length)).toEqual([1, 1, 1]);
    });

    it('two servers settling the same cup at the same moment pay it once', async () => {
      const r = make();
      const all = await people(4);
      const cup = await cupOf(r, all);
      const real = settle();
      const spy = vi.spyOn(store.cups, 'settleEntry').mockRejectedValue(new Error('away'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await r.end(all[0].id, cup.id);
      await quiet(r);
      spy.mockImplementation(real);
      const [one, two, three] = [make(), make(), make()];
      await Promise.all([one.boot(), two.boot(), three.boot(), r.check()]);
      for (const x of [one, two, three, r]) await quiet(x);
      expect(await coins(...all)).toEqual([1_000, 1_000, 1_000, 1_000]);
      expect(all.map((u) => entryEvents(u).length)).toEqual([1, 1, 1, 1]);
      expect(await saved(cup.id)).not.toHaveProperty('settle');
    });

    it('entries whose player never got in (the server stopped in between) come back at boot, the others are left alone', async () => {
      const r = make();
      const [host, lost, nowhere, young, running] = await people(5);
      const cup = await cupOf(r, [host]);
      const old = new Date(Date.now() - ENTRY_ORPHAN_MS - 1_000);
      expect(await store.cups.payEntry(lost.id, cup.id, 'e1', 500, old)).toEqual({ paid: true, have: 500 });
      await store.cups.payEntry(nowhere.id, 'nosuchcup', 'e2', 500, old);
      await store.cups.payEntry(young.id, cup.id, 'e3', 500);
      // someone whose first try was lost is joining again right now
      await users().updateOne({ _id: new ObjectId(nowhere.id) }, { $set: { coins: 2_000 } });
      await store.cups.payEntry(nowhere.id, cup.id, 'e6', 500);
      // healthy ones are just as old: in the pot, and on their way out
      await users().updateOne({ _id: new ObjectId(host.id) }, { $set: { 'cupEntries.0.at': old } });
      await store.cups.payEntry(running.id, cup.id, 'e4', 500, old);
      await cups().updateOne({ _id: cup.id }, { $set: { settle: [{ user: running.id, entry: 'e4', coins: 0 }] } });
      expect(await store.cups.sweepEntries()).toBe(2);
      expect(await coins(host, lost, nowhere, young, running)).toEqual([500, 1_000, 2_000, 500, 500]);
      expect((await held(host, nowhere, young, running)).map((e) => e.id).slice(1)).toEqual(['e6', 'e3', 'e4']);
      expect(await store.cups.sweepEntries()).toBe(0);
      // the next server does it at boot, and then every 15 minutes at most
      await store.cups.payEntry(lost.id, cup.id, 'e5', 500, old);
      const sweep = vi.spyOn(store.cups, 'sweepEntries');
      const next = make();
      await next.boot();
      await quiet(next);
      expect(await coins(lost)).toEqual([1_000]);
      expect(sweep).toHaveBeenCalledTimes(1);
      await next.check();
      await next.check(Date.now() + 14 * 60_000);
      expect(sweep).toHaveBeenCalledTimes(1);
      await next.check(Date.now() + 15 * 60_000);
      await next.check(Date.now() + 16 * 60_000);
      await quiet(next);
      expect(sweep).toHaveBeenCalledTimes(2);
      // the young one is old enough by then
      expect(await coins(young)).toEqual([1_000]);
    });

    it('one charge and one settling per entry, however many tries at the same moment', async () => {
      // enough for all of them, so only the id can stop the second one
      const u = await person(5_000);
      const paid = await Promise.all(Array.from({ length: 6 }, () => store.cups.payEntry(u.id, 'cupx', 'same', 500)));
      expect(paid.every((p) => p.paid)).toBe(true);
      expect(await coins(u)).toEqual([4_500]);
      expect(await store.cups.payEntry(u.id, 'cupx', 'more', 4_501)).toEqual({ paid: false, have: 4_500 });
      const out = await Promise.all(Array.from({ length: 6 }, () => store.cups.settleEntry(u.id, 'same', 1_300, 'cup_pot')));
      expect(out.filter(Boolean)).toHaveLength(1);
      expect(await coins(u)).toEqual([5_800]);
      expect(await held(u)).toEqual([]);
      expect(ledger()).toEqual({ paid: 500, back: 0, pot: 1_300, prizes: 0 });
      for (const id of ['000000000000000000000000', 'not an account']) {
        expect(await store.cups.payEntry(id, 'cupx', 'e', 10)).toEqual({ paid: false, have: 0 });
        expect(await store.cups.settleEntry(id, 'e', 10)).toBe(false);
      }
    });

    it('someone who deletes their account leaves their entry in the pot; nothing goes back to it', async () => {
      const r = make();
      const [a, b, c] = await people(3);
      const cup = await started(r, [a, b, c]);
      await store.users.deleteAccount(c.id, c.username, { userId: null, via: 'api_key' });
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      expect(await coins(a, b)).toEqual([500 + 17_858, 500 + 8_928]);
      expect((await saved(cup.id)).prizes!.map((p) => p.state)).toEqual(['paid', 'paid', 'gone']);
      expect(await coins(c)).toEqual([500]);
    });
  });

  describe('free cups and cups from before entries', () => {
    it('a free cup never touches the entries of an account, from the first join to the last prize', async () => {
      const calls = [vi.spyOn(store.cups, 'payEntry'), vi.spyOn(store.cups, 'settleEntry')];
      const r = make();
      const [a, b, c, d] = await people(4, 0);
      const cup = await cupOf(r, [a, b, c, d], { entry: 0 });
      await r.leave(d.id, cup.id);
      await r.remove(a.id, cup.id, c.id);
      await r.join(c, cup.code);
      await r.setSeeds(a.id, cup.id, [a.id, b.id, c.id]).catch(() => {});
      await r.start(a.id, cup.id);
      await playOut(r, cup.id, [a, b, c]);
      await quiet(r);
      const doc = await saved(cup.id);
      expect(doc.prizes!.map((p) => [p.coins, p.state])).toEqual([[17_000, 'paid'], [8_500, 'paid'], [4_500, 'paid']]);
      expect(doc.prizes!.some((p) => 'pot' in p)).toBe(false);
      for (const key of ['paid', 'settle']) expect(doc).not.toHaveProperty(key);
      expect((await coins(a, b, c)).reduce((x, y) => x + y, 0)).toBe(30_000);
      for (const e of [a, b, c].flatMap(prizeEvents)) expect(e).not.toHaveProperty('pot');
      const again = await r.again(a, cup.id);
      await r.end(a.id, again.id);
      await quiet(r);
      expect([a, b, c, d].flatMap(entryEvents)).toEqual([]);
      for (const spy of calls) expect(spy).not.toHaveBeenCalled();
      expect(ledger()).toMatchObject({ paid: 0, back: 0, pot: 0 });
    });

    it('a cup saved by an older server goes on as before: free to join, free again, ends with its prizes', async () => {
      const [a, b, c] = await people(3, 0);
      const s = cupRules();
      delete s.entry;
      const old = await store.cups.insert((code) => newCupDoc(newCupId(), code, a, s, Date.now()));
      expect(old.settings).not.toHaveProperty('entry');
      const r = make();
      await r.boot();
      expect(r.viewOf(old)).not.toHaveProperty('pot');
      await r.join(b, old.code);
      await r.join(c, old.code);
      await r.start(a.id, old._id);
      await playOut(r, old._id, [a, b, c]);
      await quiet(r);
      expect((await saved(old._id)).status).toBe('done');
      expect((await coins(a, b, c)).reduce((x, y) => x + y, 0)).toBe(30_000);
      const next = await r.again(a, old._id);
      expect(next.settings.entry).toBe(0);
      expect(ledger()).toMatchObject({ paid: 0, back: 0, pot: 0 });
    });
  });

  describe('whatever people do', () => {
    /** coins on the accounts and held in entries, without what the platform gave as prizes */
    const wealth = async (all: CupUser[]) => {
      const list = await Promise.all(all.map(account));
      const total = (pick: (u: UserDoc) => number) => list.reduce((sum, u) => sum + pick(u), 0);
      return {
        all: total((u) => u.coins + (u.cupEntries ?? []).reduce((x, e) => x + e.coins, 0) - (u.cupPrizes ?? []).reduce((x, p) => x + p.coins, 0)),
        held: total((u) => (u.cupEntries ?? []).reduce((x, e) => x + e.coins, 0)),
      };
    };

    it.each([1, 2, 3, 4, 5, 6])('no coin is made or lost: joining, leaving, taking out, playing, ending, failing and restarting (seed %i)', async (seed) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const next = seeded(seed * 7_919);
      const chance = (p: number) => next(1_000) < p * 1_000;
      const pick = <T>(list: T[]): T => list[next(list.length)];
      // now and then a write fails, before it was made or after
      let bad = 0.06;
      const flaky = (key: 'payEntry' | 'settleEntry' | 'save') => {
        const real = (store.cups[key] as (...args: unknown[]) => Promise<unknown>).bind(store.cups);
        vi.spyOn(store.cups, key).mockImplementation((async (...args: unknown[]) => {
          if (chance(bad)) throw new Error('database away');
          const res = await real(...args);
          if (chance(bad / 2)) throw new Error('answer lost');
          return res;
        }) as never);
      };
      for (const key of ['payEntry', 'settleEntry', 'save'] as const) flaky(key);
      let r = make();
      const all = await Promise.all(Array.from({ length: 9 }, () => person(300 + next(3_000))));
      const by = (id: string) => all.find((u) => u.id === id)!;
      const start = (await wealth(all)).all;
      /** refusals and failed writes are part of it */
      const quietly = (work: Promise<unknown>) => work.catch(() => undefined);
      const newCup = () => {
        const format = pick(['knockout', 'league', 'open', 'open'] as const);
        const s = cupRules({ entry: pick([0, 10, 137, 500, 999]), format, playoff: 'none', leagueSize: format === 'open' ? 4 : 2, maxSides: format === 'league' ? 5 : 8 });
        return quietly(r.create(pick(all), { ...s, closeAt: format === 'open' ? Date.now() + 1_400 * MINUTE : null }));
      };
      /** the next game of a cup that is on; open cups: between any two who are there */
      const play = async (id: string) => {
        const d = await saved(id);
        if (d.status !== 'running') return;
        if (d.settings.format === 'open' && !d.matches.some((m) => m.status === 'ready')) {
          const here = d.entrants.filter((e) => !e.left && !d.gone.includes(e.id)).map((e) => e.id);
          const two = [pick(here), pick(here)];
          if (two[0] === two[1]) return;
          await quietly(r.mutate(id, (x, tx) => r.absorb(x, addGames(coreOf(x), [{ sides: two, pick: x.settings.games.list[0] }], r.rand), tx, Date.now())));
        }
        const now = await saved(id);
        const m = now.matches.find((x) => x.status === 'ready');
        const sides = m ? liveSides(coreOf(now), m) : [];
        if (sides.length > 1) await quietly(game(r, id, m!.id, chance(0.5) ? sides : [...sides].reverse()));
      };
      for (let i = 0; i < 160; i++) {
        const on = await store.cups.unfinished();
        const d = on.length < 3 || chance(0.02) ? null : pick(on);
        const what = next(100);
        const u = pick(all);
        if (!d) await newCup();
        else if (what < 30) await quietly(Promise.all(Array.from({ length: 1 + next(2) }, () => r.join(u, d.code, chance(0.9) ? 999 : 0))));
        else if (what < 36) await quietly(r.leave(pick(d.entrants).id, d._id));
        else if (what < 39) await quietly(r.remove(d.hostId, d._id, pick(d.entrants).id));
        else if (what < 41) await quietly(r.end(d.hostId, d._id));
        else if (what < 43) await quietly(r.again(by(d.hostId), pick(await cups().find({ hostId: d.hostId }).toArray())._id, 999));
        else if (what < 46) {
          // the server stops with whatever it had in hand; the next one takes over
          if (chance(0.5)) await Promise.allSettled(r.pending());
          r.close();
          r = make();
          await quietly(r.boot());
        } else if (d.status === 'lobby') {
          if (d.entrants.length > 3 || chance(0.2)) await quietly(r.start(d.hostId, d._id));
        } else if (d.settings.format === 'open' && d.matches.length > 11 && chance(0.4)) await quietly(r.mutate(d._id, (x) => void (x.settings.closeAt = Date.now())));
        else for (let k = 0; k < 3; k++) await play(d._id);
        if (i % 40 === 39) for (let k = 0; k < 20 && r.pending().length > 0; k++) await Promise.allSettled(r.pending());
      }
      // the database is well again: everything on its way arrives, and lost entries are found
      bad = 0;
      await Promise.allSettled(r.pending());
      r.close();
      const last = make();
      await last.boot();
      await quiet(last);
      await store.cups.sweepEntries(Date.now() + ENTRY_ORPHAN_MS + 1_000);
      const end = await wealth(all);
      expect(end.all).toBe(start);
      // what is held is what the unfinished cups show in their pots
      const docs = await cups().find({ hostId: { $in: all.map((u) => u.id) } }).toArray();
      expect(docs.some((d) => d.settle?.length)).toBe(false);
      const pots = docs.filter((d) => d.status === 'lobby' || d.status === 'running').flatMap((d) => Object.entries(d.paid ?? {}));
      expect(end.held).toBe(pots.reduce((sum, [, p]) => sum + p.coins, 0));
      expect((await held(...all)).map((e) => e.id).sort()).toEqual(pots.map(([, p]) => p.id).sort());
      const l = ledger();
      expect(l.paid - l.back - l.pot).toBe(end.held);
      // nobody left without an entry while they are in a cup that has one
      for (const d of docs) if (d.status === 'lobby') for (const e of d.entrants) expect(!!d.paid?.[e.id]).toBe((d.settings.entry ?? 0) > 0);
      // finished cups gave their whole pot away
      for (const d of docs) if (d.status === 'done' && d.paid) expect(d.prizes!.reduce((sum, p) => sum + (p.pot ?? 0), 0)).toBe(Object.values(d.paid).reduce((sum, p) => sum + p.coins, 0));
    }, 60_000);
  });
});
