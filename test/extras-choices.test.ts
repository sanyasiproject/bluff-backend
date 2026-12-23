// Paid choices (Ludo's two dice) stay in online rooms: never in a cup, a saved preset, offline play or an admin's defaults. Extras' prices, their days and the ledger (MongoDB for the last part)
import type { AddressInfo } from 'node:net';
import { ObjectId } from 'mongodb';
import { io as connect } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cupSettingsProblems, defaultCupSettings } from '../src/cups/engine/index.js';
import { matchConfig, typedOpts } from '../src/cups/rooms.js';
import type { CupDoc, PresetDoc } from '../src/db/documents.js';
import { createLocalGame, localConfig } from '../src/local/runner.js';
import { createBluffServer } from '../src/server.js';
import { warningsOf } from '../src/services/economy.js';
import { parseDefaults, parseSettingsPatch, Switches } from '../src/switches.js';
import { COIN_RULES, COIN_RULES_MAX, EXTRA_KINDS, extraOpen, extraPrice, GAME_CATALOG, gameOpt, paidChoices, startPrice, type CoinPrices, type CupMatchView, type CupTable, type GameConfig, type PublicSettings, type RoomView } from '../src/types.js';
import { coinServer, MONGO, until, type CoinServer } from './coins-helpers.js';

/** every paid choice in the catalog */
const PAID = GAME_CATALOG.flatMap((g) => g.options.flatMap((o) => o.choices.filter((c) => c.extra).map((c) => ({ game: g.kind, spec: o, value: c.value }))));

describe('paid choices in the catalog', () => {
  it("Ludo's two dice is one, and no setting starts with a paid choice", () => {
    expect(PAID.map((p) => [p.game, p.spec.id, p.value])).toContainEqual(['ludo', 'twoDice', true]);
    for (const p of PAID) expect(p.spec.default).not.toBe(p.value);
  });
});

describe('cups', () => {
  const problems = (opts: Record<string, string>) => {
    const s = defaultCupSettings('Ravi', 'ludo');
    return cupSettingsProblems({ ...s, games: { mode: 'one', list: [{ game: 'ludo', opts }] } }, null);
  };

  it('a cup with two dice is refused in the words of an unknown choice; one die is fine', () => {
    expect(problems({ twoDice: 'true' })).toEqual(['Pick a dice for Ludo from the list']);
    expect(problems({ twoDice: 'true' })).toEqual(problems({ twoDice: 'three' }));
    expect(problems({ twoDice: 'false', mode: 'quick' })).toEqual([]);
  });

  it('an older cup that has one plays without it, its other settings kept', () => {
    expect(typedOpts({ game: 'ludo', opts: { twoDice: 'true', joda: 'true', mode: 'quick' } })).toEqual({ joda: true, mode: 'quick' });
    expect(typedOpts({ game: 'ludo', opts: { twoDice: 'false' } })).toEqual({ twoDice: false });
    const match = { game: { game: 'ludo', opts: { twoDice: 'true' } } } as unknown as CupMatchView;
    const table = { board: 0, players: ['a', 'b'], room: null, status: 'waiting', places: null } as CupTable;
    const config = matchConfig({ settings: { teams: false } } as unknown as CupDoc, match, table, new Switches());
    expect([config.game, gameOpt(config, 'twoDice'), paidChoices(config)]).toEqual(['ludo', false, []]);
  });
});

describe('offline play', () => {
  it('drops paid choices and keeps the rest', () => {
    const config = localConfig('ludo', { twoDice: true, joda: true });
    expect(config.opts).toEqual({ joda: true });
    expect(paidChoices(config)).toEqual([]);
    const r = createLocalGame('ludo', { twoDice: true }, [{ id: 'a', name: 'Asha' }, { id: 'b', name: 'Bot', bot: 'normal' }], { speed: 0 });
    expect(gameOpt(r.config, 'twoDice')).toBe(false);
  });
});

describe('the admin', () => {
  it('sets each price from 0 to 1,000,000 and nothing else', () => {
    expect(COIN_RULES_MAX.extra).toBe(1_000_000);
    for (const kind of EXTRA_KINDS) {
      for (const n of [0, 1, 1_000_000]) expect(parseSettingsPatch({ coins: { [kind]: n } }).coins).toEqual({ [kind]: n });
      for (const bad of [-1, 1_000_001, 1.5, '300', null, true, NaN]) expect(() => parseSettingsPatch({ coins: { [kind]: bad } }), `${kind}: ${String(bad)}`).toThrow();
    }
    expect(() => parseSettingsPatch({ coins: { fireworks: 10 } })).toThrow();
  });

  it('a new price is one line in the change list and leaves the others alone', () => {
    const { next, changes } = new Switches().preview({ coins: { radar: 0 } });
    expect(changes).toEqual(['coins.radar: 1000 → 0']);
    expect(next.coins).toEqual({ ...COIN_RULES, radar: 0 });
  });

  it("can't make a paid choice what every room starts with", () => {
    for (const p of PAID) expect(() => parseDefaults(p.game, { [p.spec.id]: p.value })).toThrow(/costs coins/);
    expect(() => parseSettingsPatch({ games: { ludo: { defaults: { twoDice: true } } } })).toThrow(/costs coins/);
    expect(parseDefaults('ludo', { twoDice: false, joda: true })).toEqual({ twoDice: false, joda: true });
  });
});

describe('prices', () => {
  it('apps get all nine', () => {
    const sw = new Switches();
    sw.paid = true;
    const prices = sw.prices();
    expect(EXTRA_KINDS).toHaveLength(9);
    for (const kind of EXTRA_KINDS) expect([kind, prices[kind], sw.publicView().coins![kind]]).toEqual([kind, COIN_RULES[kind], COIN_RULES[kind]]);
  });

  it('nothing is on sale without prices: no accounts, an older server, or 0', () => {
    expect(new Switches().publicView().coins).toBeUndefined();
    const older = { games: { ludo: 200 }, emoji: 10, ready: 20, typed: 50, cupEntryMax: 0, guestsFree: false } as CoinPrices;
    for (const kind of EXTRA_KINDS) expect([undefined, null, older, { ...older, [kind]: 0 }].map((p) => extraPrice(p, kind))).toEqual([0, 0, 0, 0]);
  });

  it("a start costs the game's price and its paid choices", () => {
    const p: CoinPrices = { games: { ludo: 200, bluff: 50 }, emoji: 10, ready: 20, typed: 50, cupEntryMax: 0, guestsFree: false, twoDice: 1_500 };
    expect(startPrice(p, { game: 'ludo' })).toBe(200);
    expect(startPrice(p, { game: 'ludo', opts: { twoDice: false } })).toBe(200);
    expect(startPrice(p, { game: 'ludo', opts: { twoDice: true } })).toBe(1_700);
    // a free Ludo still has paid dice; dice switched off cost nothing; another game doesn't have them
    expect(startPrice({ ...p, games: {} }, { game: 'ludo', opts: { twoDice: true } })).toBe(1_500);
    expect(startPrice({ ...p, twoDice: 0 }, { game: 'ludo', opts: { twoDice: true } })).toBe(200);
    expect(startPrice(p, { game: 'dots', opts: { twoDice: true } })).toBe(0);
    expect(startPrice(p, {} as GameConfig)).toBe(50);
    expect(startPrice(undefined, { game: 'ludo', opts: { twoDice: true } })).toBe(0);
  });

  it('a server without accounts sells nothing: no prices for the app, no fee for two dice', async () => {
    const server = createBluffServer();
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const auth = { games: ['ludo'], coins: true, extras: true };
    const socket = connect(`http://localhost:${(server.httpServer.address() as AddressInfo).port}`, { transports: ['websocket'], forceNew: true, auth });
    try {
      let state: RoomView | null = null;
      let settings: PublicSettings | null = null;
      socket.on('state', (v: RoomView) => (state = v));
      socket.on('settings:update', (v: PublicSettings) => (settings = v));
      const send = (event: string, payload: object) => socket.timeout(5000).emitWithAck(event, payload);
      expect(await send('room:create', { name: 'Asha', game: 'ludo' })).toMatchObject({ ok: true });
      await until(() => !!state && !!settings, 'the room and the settings');
      expect(settings!.coins).toBeUndefined();
      await send('room:config', { ...state!.config, opts: { twoDice: true } });
      await send('room:watchTalk', { on: false });
      await until(() => state!.watchTalk === false, 'the next view');
      expect(state!.fee).toBeUndefined();
    } finally {
      socket.disconnect();
      server.close();
    }
  });
});

describe("two dice's days, by the clock in India", () => {
  /** midnight in India at the start of this day of December 2026 (the 24th is a Thursday) */
  const midnight = (day: number) => Date.parse(`2026-12-${day}T00:00:00+05:30`);

  it('opens as Friday starts and closes as Monday starts', () => {
    const around = [24, 25, 26, 27, 28].map((d) => [extraOpen('twoDice', midnight(d) - 1), extraOpen('twoDice', midnight(d))]);
    expect(around).toEqual([[false, false], [false, true], [true, true], [true, true], [true, false]]);
  });

  it('every other extra is open every day', () => {
    for (const kind of EXTRA_KINDS.filter((k) => k !== 'twoDice')) for (let d = 21; d <= 27; d++) expect(extraOpen(kind, midnight(d))).toBe(true);
  });
});

describe('the economy warnings', () => {
  const held = { accounts: 500, total: 1000, median: 1, top1Min: 1, top1Total: 1, top1Share: 0.1, heldAt: '' };
  const ids = (inn: object, out: object) => warningsOf({ in: inn, out, net: 0 }, held).map((w) => w.id);

  it('extras count as coins out, and coins that came back are never a free reward', () => {
    expect(ids({ win: 1000 }, { extras: 1000 })).toEqual([]);
    expect(ids({ extras: 1000 }, { extras: 1000 })).toEqual([]);
    expect(ids({ login: 1000 }, { extras: 1000 })).toEqual(['faucet']);
  });
});

describe.skipIf(!MONGO)('with accounts', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('extras_choices');
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  const LUDO = { game: 'ludo', decks: 1, bluffRule: 'one', stake: 0 };

  it('a saved preset goes back to one die, and an older one with two dice loads without them', async () => {
    const me = await s.person('Asha');
    const auth = { Authorization: `Bearer ${me.token}` };
    const saved = await s.api().post('/api/me/presets').set(auth).send({ name: 'Two', config: { ...LUDO, opts: { twoDice: true, joda: true } } });
    expect(saved.status).toBe(200);
    expect(saved.body.preset.config.opts).toEqual({ joda: true });
    const presets = s.db.collection<PresetDoc>('room_presets');
    const kept = (await presets.findOne({ userId: new ObjectId(me.id), key: 'two' }))!;
    expect(kept.config.opts).toEqual({ joda: true });

    await presets.insertOne({ ...kept, _id: new ObjectId(), key: 'old', name: 'Old', config: { ...kept.config, opts: { twoDice: true, mode: 'quick' } } });
    const list = await s.api().get('/api/me/presets?game=ludo').set(auth);
    const loaded = (list.body.presets as { name: string; config: GameConfig }[]).find((p) => p.name === 'Old')!;
    expect(loaded.config.opts).toEqual({ mode: 'quick' });
    expect(paidChoices(loaded.config)).toEqual([]);
  });

  it('the ledger and the admin report keep extras apart from messages, coins given back too', async () => {
    const me = await s.person('Bina', 1000);
    expect(await s.store.users.payTalk(me.id, 300, 'extras')).toBe(700);
    expect(await s.store.users.payTalk(me.id, 5_000, 'extras')).toBeNull();
    await s.store.users.returnTalk(me.id, 100, 'extras');
    expect(await s.coinsOf(me)).toBe(800);
    const { totals } = await s.store.economy.report(1);
    expect([totals.out.extras, totals.in.extras, totals.out.chat]).toEqual([300, 100, undefined]);
    expect((await s.ledger()).extras).toBe(-200);
  });
});
