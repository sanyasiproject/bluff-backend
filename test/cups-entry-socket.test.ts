// Cup entries over real sockets (needs MongoDB): what apps send and hear, refusals in words, a whole paid cup, and nothing private in anything the server sends.
import { MongoClient, ObjectId } from 'mongodb';
import { io as connect } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UserDoc } from '../src/db/documents.js';
import type { createBluffServer } from '../src/server.js';
import { STAKED_GAME_TEXT } from '../src/services/escrow.js';
import type { Store } from '../src/services/store.js';
import type { AdminCupsResponse, CupCard, CupEntryEvent, CupPrizeEvent, CupSettings, CupView, MyCupsResponse, PublicSettings } from '../src/types.js';
import { admin, ADMIN_KEY, befriend, cupRules, dropDb, FAST, fresh, matchOf, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';
import './no-rescue.js';

const DB = `bluff_test_cups_entry_socket_${Date.now()}`;

describe.skipIf(!MONGO)('cup entries over sockets', { timeout: 60_000 }, () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let mongo: MongoClient;
  const players: Player[] = [];
  /** everything the server sent: events, acks and pages */
  const sent: string[] = [];
  let n = 0;

  const users = () => mongo.db(DB).collection<UserDoc>('users');
  /** a player with exactly these coins */
  const join = async (name: string, coins = 1_000) => {
    const p = await player(url, server.app, `${name.toLowerCase()}${++n}`, name, ['uttt', 'nava', 'ludo', 'chess']);
    p.socket.onAny((ev: string, body: unknown) => sent.push(`${ev} ${JSON.stringify(body)}`));
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { coins } });
    players.push(p);
    return p;
  };
  const coins = async (...list: Player[]) => Promise.all(list.map(async (p) => (await users().findOne({ _id: new ObjectId(p.id) }))!.coins));
  /** an event and its answer */
  const ask = async (p: Player, event: string, payload: object = {}) => {
    const res = await send(p, event, payload);
    sent.push(`${event} ${JSON.stringify(res)}`);
    return res;
  };
  const page = async <T>(path: string, token?: string): Promise<T> => {
    const res = await (token ? request(server.app).get(path).set('Authorization', `Bearer ${token}`) : request(server.app).get(path)).expect(200);
    sent.push(`${path} ${res.text}`);
    return res.body as T;
  };
  const events = <T>(p: Player, name: string): T[] => {
    const list: T[] = [];
    p.socket.on(name, (e: T) => list.push(e));
    return list;
  };
  const make = async (host: Player, over: Partial<CupSettings> = {}): Promise<CupView> => {
    const res = await ask(host, 'cup:create', { settings: cupRules({ entry: 500, ...over }) });
    expect(res.error).toBeUndefined();
    return res.cup!;
  };
  /** one match; the loser gives up */
  const beat = async (cup: CupView, winner: Player, loser: Player) => {
    const m = matchOf(await fresh(winner, cup.code), winner.id, loser.id);
    for (const p of [winner, loser]) expect((await send(p, 'cup:play', { id: cup.id, match: m.id })).error).toBeUndefined();
    await until(() => winner.state?.phase === 'playing' && loser.state?.phase === 'playing', 10_000, 'auto start');
    expect((await send(loser, 'room:lobby')).ok).toBe(true);
    await until(() => winner.cup?.matches.find((x) => x.id === m.id)?.status === 'done', 10_000, 'match done');
  };

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
    mongo = await new MongoClient(MONGO!).connect();
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
    await mongo?.close();
  }, 60_000);

  it('a whole cup: everyone pays 500 once, the top three share all of it, and every page shows the pot', async () => {
    const [a, b, c] = [await join('Asha'), await join('Bina'), await join('Chetan')];
    const prizes = [a, b, c].map((p) => events<CupPrizeEvent>(p, 'cup:prize'));
    const back = [a, b, c].map((p) => events<CupEntryEvent>(p, 'cup:entry'));
    const cup = await make(a, { draw: 'host' });
    expect(cup).toMatchObject({ pot: 500, settings: { entry: 500 }, entrants: [{ id: a.id, paid: true }] });
    // an app from before entries sends no amount
    expect(await ask(b, 'cup:join', { code: cup.code })).toEqual({ ok: false, error: 'This cup costs 500 coins to join. Reload the app and join again' });
    for (const p of [b, c]) expect((await ask(p, 'cup:join', { code: cup.code, entry: 500 })).cup?.entrants.find((e) => e.id === p.id)?.paid).toBe(true);
    expect((await ask(b, 'cup:join', { code: cup.code, entry: 500 })).cup?.pot).toBe(1_500);
    await until(() => a.cup?.pot === 1_500, 10_000, 'the pot on the host\'s page');
    expect(await coins(a, b, c)).toEqual([500, 500, 500]);
    expect((await page<CupCard>(`/api/cups/${cup.code}`))).toMatchObject({ entry: 500, pot: 1_500, mine: null });
    expect((await page<MyCupsResponse>('/api/me/cups', b.token)).cups[0]).toMatchObject({ code: cup.code, entry: 500, pot: 1_500, mine: 'lobby' });

    expect((await ask(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).ok).toBe(true);
    expect((await ask(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    await beat(cup, b, c);
    await beat(cup, a, b);
    await until(() => !!a.cup?.prizes?.length && a.cup.prizes.every((p) => p.state === 'paid'), 10_000, 'prizes settled');
    expect(a.cup).toMatchObject({
      status: 'done',
      pot: 1_500,
      prizes: [
        { id: a.id, place: 1, coins: 17_000, state: 'paid', pot: 858 },
        { id: b.id, place: 2, coins: 8_500, state: 'paid', pot: 428 },
        { id: c.id, place: 3, coins: 4_500, state: 'paid', pot: 214 },
      ],
    });
    await until(() => prizes.every((p) => p.length === 1), 10_000, 'cup:prize');
    expect(prizes[0]).toEqual([{ cupId: cup.id, code: cup.code, name: "Test's Cup", place: 1, coins: 17_000, paid: true, pot: 858 }]);
    expect(back.flat()).toEqual([]);
    expect(await coins(a, b, c)).toEqual([500 + 17_858, 500 + 8_928, 500 + 4_714]);
    expect((await page<MyCupsResponse>('/api/me/cups', a.token)).cups[0]).toMatchObject({ won: 17_858, entry: 500, pot: 1_500 });
  }, 60_000);

  it('too few coins, host and player, in words with what they have', async () => {
    const [host, poor] = [await join('Dev'), await join('Esha', 1_120)];
    expect(await ask(poor, 'cup:create', { settings: cupRules({ entry: 2_000 }) })).toEqual({ ok: false, error: 'You need 2,000 coins to make this cup. You have 1,120' });
    await users().updateOne({ _id: new ObjectId(poor.id) }, { $set: { coins: 120 } });
    const cup = await make(host);
    expect(await ask(poor, 'cup:join', { code: cup.code, entry: 500 })).toEqual({ ok: false, error: 'You need 500 coins to join. You have 120' });
    expect(await ask(poor, 'cup:join', { code: cup.code, entry: 100 })).toEqual({ ok: false, error: 'This cup costs 500 coins to join. Reload the app and join again' });
    for (const entry of ['500', 9.5, -500, null, NaN]) expect((await ask(poor, 'cup:join', { code: cup.code, entry })).error).toContain('This cup costs 500 coins');
    for (const entry of [5, -10, 10.5, '500', true, {}]) expect((await ask(host, 'cup:create', { settings: { ...cupRules(), entry } })).error).toBe('Make the entry free, or 10 coins or more');
    expect(await coins(host, poor)).toEqual([500, 120]);
    expect((await fresh(host, cup.code)).entrants).toHaveLength(1);
    await ask(host, 'cup:end', { id: cup.id });
  });

  it('leaving, being taken out and the end give the entry back, and every open app of the account hears it once the coins are there', async () => {
    const [host, b, c, d] = [await join('Farah'), await join('Gita'), await join('Hari'), await join('Isha')];
    const heard = [host, b, c, d].map((p) => events<CupEntryEvent>(p, 'cup:entry'));
    // a second open app of the same account
    const phone = connect(url, { transports: ['websocket'], forceNew: true, auth: { token: b.token, ready: true, games: ['uttt'] } });
    const onPhone: { e: CupEntryEvent; coins: number }[] = [];
    phone.on('cup:entry', async (e: CupEntryEvent) => onPhone.push({ e, coins: (await coins(b))[0] }));
    await new Promise<void>((r) => phone.once('connect', () => r()));
    const cup = await make(host);
    for (const p of [b, c, d]) expect((await ask(p, 'cup:join', { code: cup.code, entry: 500 })).error).toBeUndefined();
    expect((await ask(b, 'cup:leave', { id: cup.id })).ok).toBe(true);
    expect((await ask(host, 'cup:remove', { id: cup.id, entrant: c.id })).ok).toBe(true);
    const event = (why: CupEntryEvent['why']) => ({ cupId: cup.id, code: cup.code, name: "Test's Cup", coins: 500, why });
    await until(() => onPhone.length === 1 && heard[1].length === 1 && heard[2].length === 1, 10_000, 'the entries back');
    expect(heard[1]).toEqual([event('left')]);
    expect(onPhone).toEqual([{ e: event('left'), coins: 1_000 }]);
    expect(heard[2]).toEqual([event('removed')]);
    await until(() => host.cup?.pot === 1_000, 10_000, 'a smaller pot');
    // started, one leaves: that entry stays in; then the host ends it
    for (const p of [b, c]) await ask(p, 'cup:join', { code: cup.code, entry: 500 });
    expect((await ask(host, 'cup:start', { id: cup.id })).error).toBeUndefined();
    await ask(d, 'cup:leave', { id: cup.id });
    await wait(100);
    expect(heard[3]).toEqual([]);
    expect(await coins(host, b, c, d)).toEqual([500, 500, 500, 500]);
    expect((await ask(host, 'cup:end', { id: cup.id })).ok).toBe(true);
    await until(() => heard.every((l) => l.at(-1)?.why === 'ended'), 10_000, 'everyone back');
    expect(await coins(host, b, c, d)).toEqual([1_000, 1_000, 1_000, 1_000]);
    expect(await fresh(host, cup.code)).not.toHaveProperty('pot');
    expect(heard.map((l) => l.length)).toEqual([1, 2, 2, 1]);
    phone.disconnect();
  }, 30_000);

  it("the admin's maximum: in the settings apps get, and kept when a cup is made; new rules can't change the entry", async () => {
    const put = await admin(server.app, `boss${++n}`);
    const host = await join('Jaya');
    const max = async () => (await page<PublicSettings>('/api/settings')).coins?.cupEntryMax;
    expect(await max()).toBe(10_000);
    expect((await ask(host, 'cup:create', { settings: cupRules({ entry: 10_001 }) })).error).toBe('The entry can be up to 10,000 coins');
    await put({ coins: { cupEntryMax: 200 } }).expect(200);
    try {
      expect(await max()).toBe(200);
      expect((await ask(host, 'cup:create', { settings: cupRules({ entry: 201 }) })).error).toBe('The entry can be up to 200 coins');
      const cup = await make(host, { entry: 200 });
      // the entry stays, even when an app sends something broken with the new rules
      for (const entry of [0, 10, 5_000, 'x', undefined]) expect(await ask(host, 'cup:settings', { id: cup.id, settings: { ...cupRules({ name: `Cup ${String(entry)}` }), entry } })).toEqual({ ok: true });
      expect((await fresh(host, cup.code)).settings).toMatchObject({ name: 'Cup undefined', entry: 200 });
      await put({ coins: { cupEntryMax: 0 } }).expect(200);
      expect((await ask(host, 'cup:create', { settings: cupRules({ entry: 10 }) })).error).toBe('Cups are free to join right now. Make the entry free');
      // a cup made before keeps its entry
      const late = await join('Kiran');
      expect((await ask(late, 'cup:join', { code: cup.code, entry: 200 })).cup?.pot).toBe(400);
      await ask(host, 'cup:end', { id: cup.id });
      // the next one is free then
      const next = await ask(host, 'cup:again', { id: cup.id });
      expect(next.cup?.settings.entry).toBe(0);
      expect(next.cup).not.toHaveProperty('pot');
      expect(await coins(host)).toEqual([1_000]);
    } finally {
      await put({ coins: { cupEntryMax: 10_000 } }).expect(200);
    }
  });

  it('an invite and Play again say what it costs; again is refused until the host saw it', async () => {
    const [host, friend, other] = [await join('Lata'), await join('Mohan'), await join('Nina')];
    await befriend(server.app, host, friend);
    const cup = await make(host);
    expect(await ask(host, 'cup:invite', { id: cup.id, userId: friend.id })).toEqual({ ok: true });
    await until(() => friend.invites.length === 1, 10_000, 'the invite');
    expect(friend.invites[0]).toEqual({ cupId: cup.id, code: cup.code, name: "Test's Cup", fromId: host.id, fromName: 'Lata', entry: 500 });
    expect((await page<MyCupsResponse>('/api/me/cups', friend.token)).friends?.[0]).toMatchObject({ code: cup.code, entry: 500, pot: 500 });
    for (const p of [friend, other]) await ask(p, 'cup:join', { code: cup.code, entry: friend.invites[0].entry });
    await ask(host, 'cup:end', { id: cup.id });
    for (let i = 0; i < 100 && (await coins(host))[0] !== 1_000; i++) await wait(20);
    expect(await ask(host, 'cup:again', { id: cup.id })).toEqual({ ok: false, error: 'This cup costs 500 coins to join. Reload the app and join again' });
    const again = await ask(host, 'cup:again', { id: cup.id, entry: 500 });
    expect(again.cup).toMatchObject({ pot: 500, settings: { entry: 500 } });
    await until(() => other.invites.length === 1 && friend.invites.length === 2, 10_000, 'the invites to the next cup');
    for (const e of [other.invites[0], friend.invites[1]]) expect(e).toMatchObject({ code: again.cup!.code, entry: 500 });
    // the same button again opens that cup and costs nothing more
    expect((await ask(host, 'cup:again', { id: cup.id, entry: 500 })).cup?.id).toBe(again.cup!.id);
    expect(await coins(host, friend, other)).toEqual([500, 1_000, 1_000]);
    await ask(host, 'cup:end', { id: again.cup!.id });
  });

  it('an open cup: coming back is free while the entry is in; the page and cards tell', async () => {
    const [host, b, c] = [await join('Om'), await join('Priya'), await join('Ravi')];
    const heard = events<CupEntryEvent>(c, 'cup:entry');
    const minute = FAST.minuteMs!;
    const cup = await make(host, { format: 'open', maxSides: 16, leagueSize: 4, turnUpMin: 3, games: { mode: 'one', list: [{ game: 'nava' }] }, closeAt: Date.now() + 400 * minute });
    for (const p of [b, c]) expect((await ask(p, 'cup:join', { code: cup.code, entry: 500 })).cup).toMatchObject({ status: 'running' });
    // c leaves before any game
    await ask(c, 'cup:leave', { id: cup.id });
    await until(() => heard.length === 1, 10_000, 'the entry back');
    expect(heard[0]).toMatchObject({ coins: 500, why: 'left' });
    // host and b play one, then b leaves and comes back
    // the answer is the cup, with them in line; asked twice it is the same
    expect((await ask(host, 'cup:queue', { id: cup.id, on: true })).cup).toMatchObject({ id: cup.id, waiting: [{ id: host.id }] });
    expect((await ask(host, 'cup:queue', { id: cup.id, on: true })).cup).toMatchObject({ id: cup.id, waiting: [{ id: host.id }] });
    expect((await ask(b, 'cup:queue', { id: cup.id, on: true })).cup?.code).toBe(cup.code);
    const mine = () => host.cup?.matches.find((m) => m.status !== 'done' && m.slots.some((s) => s.side === b.id));
    await until(() => !!mine(), 10_000, 'a game made');
    const match = mine()!.id;
    for (const p of [host, b]) expect((await ask(p, 'cup:play', { id: cup.id, match })).error).toBeUndefined();
    await until(() => host.state?.phase === 'playing' && b.state?.phase === 'playing', 10_000, 'the game starts');
    await wait(Math.ceil((minute / 60) * 20));
    expect((await send(b, 'game:move', { kind: 'nava', move: { type: 'resign' } })).ok).toBe(true);
    await until(() => host.cup?.matches.find((m) => m.id === match)?.status === 'done', 10_000, 'the game counts');
    await ask(b, 'cup:leave', { id: cup.id });
    await until(() => !!host.cup?.entrants.find((e) => e.id === b.id)?.left, 10_000, 'b has left');
    expect(host.cup).toMatchObject({ pot: 1_000 });
    expect(host.cup!.entrants.find((e) => e.id === b.id)).toMatchObject({ left: true, paid: true });
    expect((await ask(b, 'cup:join', { code: cup.code })).cup?.entrants.find((e) => e.id === b.id)).toMatchObject({ left: false, paid: true });
    expect(await coins(host, b, c)).toEqual([500, 500, 1_000]);
    await ask(host, 'cup:end', { id: cup.id });
  }, 30_000);

  it('a free cup says nothing new to apps', async () => {
    const [host, b] = [await join('Sana', 0), await join('Tara', 0)];
    const from = sent.length;
    const cup = await make(host, { entry: 0 });
    expect((await ask(b, 'cup:join', { code: cup.code })).error).toBeUndefined();
    await page<CupCard>(`/api/cups/${cup.code}`);
    await page<MyCupsResponse>('/api/me/cups', b.token);
    await ask(b, 'cup:leave', { id: cup.id });
    await ask(host, 'cup:end', { id: cup.id });
    await wait(150);
    const mine = sent.slice(from).filter((line) => line.includes(cup.code));
    expect(mine.length).toBeGreaterThan(5);
    for (const line of mine) expect(line).not.toMatch(/"pot"|"paid"|cup:entry/);
    expect(await coins(host, b)).toEqual([0, 0]);
  });

  it('the host ends the cup while a game is on: entries come back, and no match looks live or ready any more', async () => {
    for (const over of [{}, { format: 'open', maxSides: 16, leagueSize: 4, turnUpMin: 3, closeAt: Date.now() + 400 * FAST.minuteMs! }] satisfies Partial<CupSettings>[]) {
      const [host, a, b] = [await join('Lata'), await join('Mohan'), await join('Nita')];
      const cup = await make(host, { ...over, games: { mode: 'one', list: [{ game: 'nava' }] } });
      for (const p of [a, b]) expect((await ask(p, 'cup:join', { code: cup.code, entry: 500 })).error).toBeUndefined();
      const people = 'format' in over ? [a, b] : [host, a, b];
      if ('format' in over) for (const p of people) await ask(p, 'cup:queue', { id: cup.id, on: true });
      else expect((await ask(host, 'cup:start', { id: cup.id })).error).toBeUndefined();
      const ready = () => host.cup?.matches.find((m) => m.status !== 'done' && m.slots.length > 1 && m.slots.every((s) => s.side));
      await until(() => !!ready(), 10_000, 'a match');
      const pair = people.filter((p) => ready()!.slots.some((s) => s.side === p.id));
      for (const p of pair) expect((await ask(p, 'cup:play', { id: cup.id, match: ready()!.id })).error).toBeUndefined();
      await until(() => pair.every((p) => p.state?.phase === 'playing'), 10_000, 'the game starts');
      expect((await ask(host, 'cup:end', { id: cup.id })).error).toBeUndefined();
      const page = await fresh(host, cup.code);
      expect(page.status).toBe('ended');
      expect(page.matches.flatMap((m) => [m.status, ...m.tables.map((t) => t.status)]).filter((s) => s === 'live' || s === 'ready')).toEqual([]);
      // the open cup's unfinished game goes; the knockout keeps its bye, semi-final and final
      expect(page.matches.length).toBe('format' in over ? 0 : 3);
      for (let i = 0; i < 100 && (await coins(host, a, b)).some((c) => c !== 1_000); i++) await wait(50);
      expect(await coins(host, a, b)).toEqual([1_000, 1_000, 1_000]);
    }
  });

  it('in a staked game: no entry can be paid, a free cup is fine, and after the game the entry works', async () => {
    const [host, a, b] = [await join('Isha'), await join('Jeet'), await join('Kavya')];
    const paid = await make(host);
    const free = await make(host, { entry: 0 });
    const { code } = await ask(a, 'room:create', { name: a.name, game: 'nava' });
    expect((await ask(b, 'room:join', { code, name: b.name })).error).toBeUndefined();
    await until(() => a.state?.players.length === 2, 10_000, 'both at the table');
    expect((await ask(a, 'room:config', { ...a.state!.config, stake: 100 })).error).toBeUndefined();
    for (const p of [a, b]) await ask(p, 'room:ready', { ready: true });
    expect((await ask(a, 'room:start')).error).toBeUndefined();
    await until(() => a.state?.phase === 'playing', 10_000, 'the staked game');
    expect(await coins(a, b)).toEqual([900, 900]);
    expect((await ask(b, 'cup:join', { code: paid.code, entry: 500 })).error).toBe(STAKED_GAME_TEXT);
    expect((await ask(a, 'cup:create', { settings: cupRules({ entry: 500 }) })).error).toBe(STAKED_GAME_TEXT);
    expect(await coins(a, b)).toEqual([900, 900]);
    expect((await ask(b, 'cup:join', { code: free.code })).cup?.entrants.some((e) => e.id === b.id)).toBe(true);
    expect((await ask(b, 'game:move', { kind: 'nava', move: { type: 'resign' } })).ok).toBe(true);
    await until(() => a.state?.phase === 'over' && !!b.state?.coinResults, 10_000, 'the end of the game');
    expect((await ask(b, 'cup:join', { code: paid.code, entry: 500 })).cup).toMatchObject({ pot: 1_000 });
    expect(await coins(b)).toEqual([400]);
    for (const c of [paid, free]) await ask(host, 'cup:end', { id: c.id });
  });

  it('nothing the server sent has the entries themselves, for any of these cups', async () => {
    const boss = await join('Uma');
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    const [host, b] = [await join('Vani'), await join('Waqar')];
    const cup = await make(host);
    await ask(b, 'cup:join', { code: cup.code, entry: 500 });
    // held right now on the accounts, and known to the cup
    const held = (await users().find({ 'cupEntries.0': { $exists: true } }).toArray()).flatMap((u) => u.cupEntries ?? []);
    expect(held).toHaveLength(2);
    const rows = (await page<AdminCupsResponse>('/api/admin/cups', boss.token)).cups;
    expect(rows.find((r) => r.id === cup.id)).toMatchObject({ entry: 500, pot: 1_000, sides: 2 });
    await page<CupCard>(`/api/cups/${cup.code}`);
    await page<CupCard>(`/api/cups/${cup.code}`, b.token);
    await page<MyCupsResponse>('/api/me/cups', host.token);
    await page('/api/me', host.token);
    await ask(host, 'cup:open', { code: cup.code });
    await ask(host, 'cup:end', { id: cup.id });
    await wait(150);
    // every entry any of these cups ever had
    const docs = await mongo.db(DB).collection('cups').find().toArray();
    const ids = [...held.map((e) => e.id), ...docs.flatMap((d) => Object.values((d.paid ?? {}) as Record<string, { id: string }>).map((p) => p.id))];
    expect(ids.length).toBeGreaterThan(4);
    const all = sent.join('\n');
    expect(all).not.toMatch(/"settle"|"cupEntries"|"paid":\{/);
    for (const id of ids) expect(all).not.toContain(id);
    // and nothing is left on its way
    expect(docs.some((d) => (d.settle ?? []).length > 0)).toBe(false);
  });
});
