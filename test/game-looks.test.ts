import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Member, MemberAccount } from '../src/models.js';
import { roomCodec } from '../src/persist/classes.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { Room } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { BOT_LOOK_LEVEL, botGameLook, defaultGameLook, GAME_LOOKS, gameLookChoice, PLUGGED_GAMES, type GameKind, type GameLooks, type PublicPlayer, type RoomView } from '../src/types.js';
import { GAME_LOOK_ID_MAX, parseConfig, parseGameLooks } from '../src/validate.js';

const account = (userId: string, level: number): MemberAccount => ({ userId, username: userId, coins: 100, level, stats: null, avatar: null, back: 'classic', table: 'classic', habits: null });

/** a lobby with a level-3 player (host), a level-16 player, a guest and a bot, set to `game` */
function lobby(game: GameKind = 'chess') {
  const r = new Room('LOOK');
  const low = r.addMember('Asha', account('u1', 3));
  const high = r.addMember('Ravi', account('u2', 16));
  const guest = r.addMember('Guest');
  const bot = r.addBot(low.id, 'Bot').bot;
  // every app here knows every game
  for (const m of r.members) m.games = [...PLUGGED_GAMES];
  pick(r, game);
  return { r, low, high, guest, bot };
}

/** the room's game switched (straight on the room, so two-player games keep all four seats for the test) */
function pick(r: Room, game: GameKind) {
  r.config = parseConfig({ decks: 1, bluffRule: 'one', game });
}

const playerIn = (v: RoomView, id: string): PublicPlayer => v.players.find((p) => p.id === id)!;
const lookOf = (r: Room, id: string) => playerIn(r.view(id), id).look;
const level = (kind: GameKind, slot: string, id: string) => GAME_LOOKS[kind]!.find((s) => s.slot === slot)!.looks.find((l) => l.id === id)!.level;

describe('parseGameLooks', () => {
  it('refuses anything but a plain object', () => {
    for (const bad of [null, undefined, 'chess', 7, true, [], [{ chess: { pieces: 'carved' } }]]) expect(() => parseGameLooks(bad), String(bad)).toThrow('Invalid looks');
    expect(parseGameLooks({})).toEqual({});
  });

  it('keeps only games with looks, known slots and short strings; ignores the rest', () => {
    const long = 'x'.repeat(GAME_LOOK_ID_MAX + 1);
    const looks = parseGameLooks({
      chess: { pieces: 'royal', board: 'wood', extra: 1 },
      sprint: { car: 'jeep', decal: long },
      carrom: { striker: 'x'.repeat(GAME_LOOK_ID_MAX) },
      darts: { flights: 7 },
      dots: { boxes: '' },
      bingo: 'ink',
      wordhunt: null,
      kanche: ['glass'],
      // Ludo has its own looks; card games and made-up games have none
      ludo: { board: 'royal' },
      bluff: { back: 'gold' },
      nope: { pieces: 'royal' },
    });
    expect(looks).toEqual({ chess: { pieces: 'royal' }, sprint: { car: 'jeep' }, carrom: { striker: 'x'.repeat(GAME_LOOK_ID_MAX) }, darts: {}, dots: {} });
    // design ids aren't checked here (that's done against the level when shown)
    expect(parseGameLooks({ goti: { pieces: 'made-up' } })).toEqual({ goti: { pieces: 'made-up' } });
  });

  it('reads only the known games and slots, so a huge payload is cheap and stays small', () => {
    const junk: Record<string, unknown> = { chess: { pieces: 'carved' } };
    for (let i = 0; i < 20_000; i++) junk[`k${i}`] = { pieces: 'royal' };
    const t = Date.now();
    expect(parseGameLooks(junk)).toEqual({ chess: { pieces: 'carved' } });
    expect(Date.now() - t).toBeLessThan(200);
    // every game and slot at the longest id: a bounded size
    const full: GameLooks = Object.fromEntries(Object.entries(GAME_LOOKS).map(([k, slots]) => [k, Object.fromEntries(slots!.map((s) => [s.slot, 'y'.repeat(GAME_LOOK_ID_MAX)]))]));
    expect(JSON.stringify(parseGameLooks(full)).length).toBeLessThan(2_000);
  });
});

describe('looks in the room view', () => {
  it('a new member has no picks: the free designs; the view resolves picks against the level now', () => {
    const { r, low, high } = lobby('chess');
    expect(low.gameLooks).toEqual({});
    expect(lookOf(r, low.id)).toEqual(defaultGameLook('chess'));
    expect(level('chess', 'pieces', 'carved')).toBe(4);
    expect(level('chess', 'pieces', 'royal')).toBe(16);
    r.setGameLooks(low.id, parseGameLooks({ chess: { pieces: 'royal' } }));
    r.setGameLooks(high.id, parseGameLooks({ chess: { pieces: 'royal' } }));
    // level 3: Shahi is locked, so the free one shows; level 16 has it
    expect(lookOf(r, low.id)).toEqual({ pieces: 'classic' });
    expect(playerIn(r.view(low.id), high.id).look).toEqual({ pieces: 'royal' });
    // a level-up unlocks it in the next view, with nothing sent again
    low.level = 16;
    expect(lookOf(r, low.id)).toEqual({ pieces: 'royal' });
    // everyone sees the same
    expect(playerIn(r.view(high.id), low.id).look).toEqual({ pieces: 'royal' });
    // an unknown design falls back too
    r.setGameLooks(low.id, { chess: { pieces: 'nope' } });
    expect(lookOf(r, low.id)).toEqual({ pieces: 'classic' });
  });

  it("shows only the room's current game; Ludo and the card games have no look", () => {
    const { r, low, high } = lobby('chess');
    r.setGameLooks(high.id, parseGameLooks({ chess: { pieces: 'marble' }, sprint: { car: 'sports', decal: 'flames' }, carrom: { striker: 'steel' } }));
    expect(lookOf(r, high.id)).toEqual({ pieces: 'marble' });
    pick(r, 'sprint');
    expect(lookOf(r, high.id)).toEqual({ car: 'sports', decal: 'flames' });
    pick(r, 'carrom');
    expect(lookOf(r, high.id)).toEqual({ striker: 'steel' });
    // a game with looks they never picked: its free designs
    pick(r, 'bomb');
    expect(lookOf(r, high.id)).toEqual(defaultGameLook('bomb'));
    for (const game of ['bluff', 'crazy7', 'rang', 'ludo', 'snakes'] as GameKind[]) {
      pick(r, game);
      expect(GAME_LOOKS[game]).toBeUndefined();
      expect('look' in playerIn(r.view(high.id), high.id), game).toBe(false);
    }
  });

  it('the game on decides once it starts', () => {
    const { r, low, high, bot } = lobby('sprint');
    r.setGameLooks(high.id, parseGameLooks({ sprint: { car: 'jeep' } }));
    r.start(low.id);
    expect(r.phase).toBe('playing');
    expect(lookOf(r, high.id)).toEqual({ car: 'jeep', decal: 'plain' });
    expect(playerIn(r.view(high.id), bot.id).look).toEqual(botGameLook('sprint', bot.id));
  });

  it('each game sent replaces that game only; true only when the look in the room’s game changes', () => {
    const { r, high } = lobby('chess');
    expect(r.setGameLooks(high.id, { chess: { pieces: 'carved' }, sprint: { car: 'jeep' } })).toBe(true);
    // the same again, or another game only: nothing to show
    expect(r.setGameLooks(high.id, { chess: { pieces: 'carved' } })).toBe(false);
    expect(r.setGameLooks(high.id, { sprint: { car: 'sedan', decal: 'stars' } })).toBe(false);
    expect(high.gameLooks).toEqual({ chess: { pieces: 'carved' }, sprint: { car: 'sedan', decal: 'stars' } });
    // a game sent with nothing valid goes back to the free designs
    expect(r.setGameLooks(high.id, parseGameLooks({ chess: { pieces: 42 } }))).toBe(true);
    expect(lookOf(r, high.id)).toEqual({ pieces: 'classic' });
    // a locked pick that still shows the free design changes nothing visible
    const { r: r2, low } = lobby('chess');
    expect(r2.setGameLooks(low.id, { chess: { pieces: 'royal' } })).toBe(false);
    expect(low.gameLooks.chess).toEqual({ pieces: 'royal' });
    // watchers may send too
    const w = r2.addMember('Watcher', account('u9', 30), true);
    expect(w.watching).toBe(true);
    r2.setGameLooks(w.id, { chess: { pieces: 'royal' } });
    expect(r2.view(w.id).players.some((p) => p.id === w.id)).toBe(false);
  });

  it('guests get the free designs only, whatever they pick', () => {
    const { r, guest } = lobby('sprint');
    expect(guest.level).toBeNull();
    r.setGameLooks(guest.id, parseGameLooks({ sprint: { car: 'sports', decal: 'stars' } }));
    expect(lookOf(r, guest.id)).toEqual(defaultGameLook('sprint'));
  });

  it('bots: a fixed look per bot, the same in every view and room, never above BOT_LOOK_LEVEL', () => {
    const { r, low, bot } = lobby('chess');
    // bots ignore picks
    r.setGameLooks(bot.id, { chess: { pieces: 'royal' } });
    for (const kind of Object.keys(GAME_LOOKS) as GameKind[]) {
      pick(r, kind);
      const look = playerIn(r.view(low.id), bot.id).look!;
      expect(look, kind).toEqual(botGameLook(kind, bot.id));
      expect(playerIn(r.view(bot.id), bot.id).look).toEqual(look);
      for (const [slot, id] of Object.entries(look)) expect(level(kind, slot, id), `${kind} ${slot}`).toBeLessThanOrEqual(BOT_LOOK_LEVEL);
    }
    // many bots: every design up to BOT_LOOK_LEVEL shows up somewhere, none above
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) for (const [slot, id] of Object.entries(botGameLook('sprint', `bot${i}`))) seen.add(`${slot}:${id}`);
    const open = GAME_LOOKS.sprint!.flatMap((s) => s.looks.filter((l) => l.level <= BOT_LOOK_LEVEL).map((l) => `${s.slot}:${l.id}`));
    expect([...seen].sort()).toEqual(open.sort());
  });
});

describe('looks after a save', () => {
  // views carry the time: hold the clock so the two sides compare
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-13T10:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('survive a save and restore, and still resolve against the level', () => {
    const { r, low, high } = lobby('sprint');
    r.setGameLooks(high.id, { sprint: { car: 'sports', decal: 'flames' }, chess: { pieces: 'royal' } });
    r.setGameLooks(low.id, { sprint: { car: 'sedan' } });
    const back = roomCodec.decode(JSON.parse(JSON.stringify(roomCodec.encode(r)))) as Room;
    for (const m of r.members) expect(back.view(m.id)).toEqual(r.view(m.id));
    expect(back.member(high.id).gameLooks).toEqual(high.gameLooks);
    // level 3 doesn't have the Sedan (level 4) yet; it shows after a level-up
    expect(lookOf(back, low.id)).toEqual(defaultGameLook('sprint'));
    back.member(low.id).level = 4;
    expect(lookOf(back, low.id)).toEqual({ car: 'sedan', decal: 'plain' });
  });

  it('a room saved before game looks loads and shows the free designs (bots their own)', () => {
    const { r, high, bot } = lobby('chess');
    for (const m of r.members) delete (m as Partial<Member>).gameLooks;
    const back = roomFromDoc(roomDoc(r, Date.now())!);
    for (const m of back.members) expect(m.gameLooks).toEqual({});
    expect(lookOf(back, high.id)).toEqual(defaultGameLook('chess'));
    expect(playerIn(back.view(high.id), bot.id).look).toEqual(botGameLook('chess', bot.id));
    // and takes picks again
    back.setGameLooks(high.id, { chess: { pieces: 'royal' } });
    expect(lookOf(back, high.id)).toEqual({ pieces: 'royal' });
  });
});

describe('game:looks over sockets', () => {
  type Client = { socket: Socket; state: RoomView | null; states: number };
  type Res = { ok: boolean; error?: string; code?: string };
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const opened: Client[] = [];

  beforeAll(async () => {
    server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    opened.forEach((c) => c.socket.disconnect());
    server.close();
  });

  async function client(): Promise<Client> {
    const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: Object.keys(GAME_LOOKS) } }), state: null, states: 0 };
    c.socket.on('state', (s: RoomView) => {
      c.state = s;
      c.states++;
    });
    await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
    opened.push(c);
    return c;
  }
  const send = (c: Client, event: string, payload: unknown = {}): Promise<Res> => c.socket.timeout(2000).emitWithAck(event, payload);
  async function until(check: () => boolean, ms = 5000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((res) => setTimeout(res, 5));
    }
  }
  const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));

  it("each player's looks in the room's game reach everyone; junk is ignored; only a visible change is sent", async () => {
    const [a, b] = [await client(), await client()];
    const made = await send(a, 'room:create', { name: 'Asha' });
    expect(await send(b, 'room:join', { code: made.code, name: 'Bina' })).toMatchObject({ ok: true });
    expect(await send(a, 'room:config', { game: 'carrom', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
    await until(() => b.state?.config.game === 'carrom');
    const asha = () => playerIn(b.state!, a.state!.meId);
    expect(asha().look).toEqual(defaultGameLook('carrom'));
    // guests are level 1: a locked pick shows the free design, so nobody is told
    let before = b.states;
    expect(await send(a, 'game:looks', { carrom: { striker: 'galaxy' } })).toEqual({ ok: true });
    await wait(150);
    expect(b.states).toBe(before);
    // the room switches game: the picks for it show
    expect(await send(a, 'game:looks', { sprint: { car: 'sports' }, chess: { pieces: 'royal' } })).toEqual({ ok: true });
    expect(await send(a, 'room:config', { game: 'sprint', decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
    await until(() => b.state?.config.game === 'sprint');
    expect(asha().look).toEqual(gameLookChoice('sprint', { car: 'sports' }, 1));
    // junk is ignored, a non-object is nothing at all
    before = b.states;
    for (const junk of ['carved', 7, null, [1, 2], { zzz: { car: 'x' } }, { sprint: 'jeep' }]) expect(await send(a, 'game:looks', junk), JSON.stringify(junk)).toEqual({ ok: true });
    await wait(150);
    expect(b.states).toBe(before);
    expect(asha().look).toEqual(defaultGameLook('sprint'));
    // watchers may send too
    const w = await client();
    expect(await send(w, 'room:join', { code: made.code, name: 'Wira', watch: true })).toMatchObject({ ok: true });
    expect(await send(w, 'game:looks', { sprint: { car: 'jeep' } })).toEqual({ ok: true });
  });

  it('is rate limited like other small events', async () => {
    const a = await client();
    await send(a, 'room:create', { name: 'Kiran' });
    const res = await Promise.all(Array.from({ length: 45 }, (_, i) => send(a, 'game:looks', { chess: { pieces: i % 2 ? 'classic' : 'carved' } })));
    expect(res.some((x) => x.error === 'Too fast, slow down')).toBe(true);
  });

  it('needs a room first', async () => {
    const a = await client();
    expect(await send(a, 'game:looks', { chess: { pieces: 'classic' } })).toEqual({ ok: false, error: 'Join a room first' });
  });
});
