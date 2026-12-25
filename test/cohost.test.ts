// The co-host: one person the host picks who may choose the game and its rules, and the settings version that keeps two changers apart
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { roomCodec } from '../src/persist/classes.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { prepareRestored } from '../src/persist/resume.js';
import { Room } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { canSetGame, COHOST_LOCKED, COHOST_TEXT, SEAT_SLOW_TEXT, type Announcement, type CupMatchLink, type GameConfig, type RoomView } from '../src/types.js';

const HOST_ONLY = 'Only the host can do that';

/** a lobby of connected people (and any bots); the first is the host */
function room(names: string[], bots = 0) {
  const r = new Room('COHO');
  const ms = names.map((n, i) => {
    const m = r.addMember(n);
    m.socketId = `s${i}`;
    return m;
  });
  for (let i = 0; i < bots; i++) r.addBot(ms[0].id, `Bot${i}`);
  return { r, ms, ids: ms.map((m) => m.id) };
}

describe('co-host: who has the role', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T10:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** past the seat-move limit's window */
  const later = () => vi.advanceTimersByTime(11_000);

  it('the host gives it, moves it and takes it back; there is only ever one', () => {
    const { r, ms, ids } = room(['Host', 'Asha', 'Bina'], 1);
    const [host, asha, bina] = ids;
    const bot = r.members.find((m) => m.bot)!.id;
    for (const id of ids) expect(r.view(id)).toMatchObject({ coHostId: null, configRev: 0 });
    // nobody has it yet: taking it back changes nothing
    expect(r.setCoHost(host, null)).toEqual({ made: null, ended: null });

    expect(r.setCoHost(host, asha)).toEqual({ made: ms[1], ended: null });
    for (const id of ids) expect(r.view(id).coHostId).toBe(asha);
    expect(canSetGame(r.view(asha))).toBe(true);
    expect(canSetGame(r.view(host))).toBe(true);
    expect(canSetGame(r.view(bina))).toBe(false);
    // the same person again: nothing to tell
    expect(r.setCoHost(host, asha)).toEqual({ made: null, ended: null });

    // moved: Bina has it, Asha doesn't
    expect(r.setCoHost(host, bina)).toEqual({ made: ms[2], ended: null });
    expect(r.coHostId).toBe(bina);
    expect(canSetGame(r.view(asha))).toBe(false);

    for (const bad of [host, bot, 'aaaaaaaaaaaa']) expect(() => r.setCoHost(host, bad)).toThrow(COHOST_TEXT.pick);
    expect(r.coHostId).toBe(bina);

    expect(r.setCoHost(host, null)).toEqual({ made: null, ended: ms[2] });
    for (const id of ids) expect(r.view(id).coHostId).toBeNull();
  });

  it('the co-host passes it on or gives it up; nobody else may do anything', () => {
    const { r, ms, ids } = room(['Host', 'Asha', 'Bina', 'Chetan'], 1);
    const [host, asha, bina, chetan] = ids;
    const bot = r.members.find((m) => m.bot)!.id;
    // no co-host yet: only the host
    expect(() => r.setCoHost(asha, asha)).toThrow(COHOST_TEXT.hostOnly);
    expect(() => r.setCoHost(asha, bina)).toThrow(COHOST_TEXT.hostOnly);
    r.setCoHost(host, asha);
    for (const [by, to] of [[bina, bina], [bina, chetan], [bina, null], [chetan, asha]] as const) expect(() => r.setCoHost(by, to)).toThrow(COHOST_TEXT.hostOnly);
    expect(r.coHostId).toBe(asha);

    // never to the host, a bot, themselves or someone who isn't here
    for (const bad of [host, bot, asha, 'aaaaaaaaaaaa']) expect(() => r.setCoHost(asha, bad)).toThrow(COHOST_TEXT.pick);
    expect(r.setCoHost(asha, bina)).toEqual({ made: ms[2], ended: null });
    expect(r.coHostId).toBe(bina);
    // the old co-host is like anyone else now
    expect(() => r.setCoHost(asha, chetan)).toThrow(COHOST_TEXT.hostOnly);
    expect(() => r.setCoHost(asha, null)).toThrow(COHOST_TEXT.hostOnly);

    expect(r.setCoHost(bina, null)).toEqual({ made: null, ended: ms[2] });
    expect(r.coHostId).toBeNull();
    expect(() => r.setCoHost(bina, chetan)).toThrow(COHOST_TEXT.hostOnly);
  });

  it('changes in the lobby and on the result page, never during a game or in a cup match', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina']);
    const [host, asha, bina] = ids;
    r.setCoHost(host, asha);
    r.start(host);
    expect(r.phase).toBe('playing');
    expect(() => r.setCoHost(host, bina)).toThrow('The co-host can only change between games');
    expect(() => r.setCoHost(asha, null)).toThrow('The co-host can only change between games');
    // the role stays through the game
    expect(r.view(bina).coHostId).toBe(asha);
    r.game!.over = true;
    expect(r.phase).toBe('over');
    expect(r.setCoHost(asha, bina).made?.id).toBe(bina);

    const cup = room(['Host', 'Asha']);
    cup.r.cupMatch = { cupId: 'c1', code: 'ABCDE', name: 'Cup', trophy: 'gold', matchId: 'm1', label: 'Final', board: 0, bestOf: 1, score: [], players: [], deadline: null, decided: null, nextGameAt: null } as unknown as CupMatchLink;
    expect(() => cup.r.setCoHost(cup.ids[0], cup.ids[1])).toThrow(COHOST_TEXT.cup);
    expect(() => cup.r.setCoHost(cup.ids[1], null)).toThrow(COHOST_TEXT.cup);
  });

  it('cannot be bounced around to fill the room with notes', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina']);
    const [host, asha, bina] = ids;
    for (const to of [asha, bina, asha, bina]) r.setCoHost(host, to);
    expect(() => r.setCoHost(host, asha)).toThrow(SEAT_SLOW_TEXT);
    expect(r.coHostId).toBe(bina);
    // the count is each person's own
    expect(r.setCoHost(bina, asha).made?.id).toBe(asha);
    later();
    expect(r.setCoHost(host, bina).made?.id).toBe(bina);
  });

  it('ends by itself when that person leaves, is removed, voted out or becomes the host', () => {
    // leaves
    let t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[1]);
    // a short disconnect keeps it, like a seat
    t.ms[1].socketId = null;
    expect(t.r.view(t.ids[2]).coHostId).toBe(t.ids[1]);
    t.r.removeMember(t.ids[1]);
    expect(t.r.coHostId).toBeNull();
    // someone else leaving changes nothing
    t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[1]);
    t.r.removeMember(t.ids[2]);
    expect(t.r.coHostId).toBe(t.ids[1]);

    // the host's Remove
    t.r.hostKick(t.ids[0], t.ids[1]);
    expect(t.r.coHostId).toBeNull();

    // an admin's remove
    t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[1]);
    t.r.adminRemove(t.ids[1]);
    expect(t.r.coHostId).toBeNull();

    // voted out
    t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[1]);
    t.r.voteOut(t.ids[1]);
    expect(t.r.members.map((m) => m.name)).toEqual(['Host', 'Bina']);
    expect(t.r.coHostId).toBeNull();

    // the host leaves and the co-host is next: host now, so no co-host
    t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[1]);
    t.r.removeMember(t.ids[0]);
    expect(t.r.hostId).toBe(t.ids[1]);
    expect(t.r.coHostId).toBeNull();

    // the host leaves and someone else is next: the co-host stays
    t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[2]);
    t.r.removeMember(t.ids[0]);
    expect(t.r.hostId).toBe(t.ids[1]);
    expect(t.r.coHostId).toBe(t.ids[2]);

    // the host hands the host role to the co-host: it doesn't come back when the role returns
    t = room(['Host', 'Asha', 'Bina']);
    t.r.setCoHost(t.ids[0], t.ids[1]);
    t.r.transferHost(t.ids[0], t.ids[1]);
    expect(t.r.coHostId).toBeNull();
    t.r.transferHost(t.ids[1], t.ids[0]);
    expect(t.r.coHostId).toBeNull();
  });
});

describe('co-host: settings and their version', () => {
  it('the co-host changes the game and a rule; a stranger and a former co-host cannot', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina']);
    const [host, asha, bina] = ids;
    // nobody has the role: the old words
    expect(() => r.setConfig(asha, { ...r.config, decks: 2 })).toThrow(HOST_ONLY);
    r.setCoHost(host, asha);

    r.setConfig(asha, { ...r.config, game: 'crazy7' });
    expect(r.view(bina).config.game).toBe('crazy7');
    r.setConfig(asha, { ...r.config, handSize: 5, maxPicks: 3 });
    expect(r.config).toMatchObject({ game: 'crazy7', handSize: 5, maxPicks: 3 });
    r.setConfig(asha, { ...r.config, game: 'bluff', decks: 2, bluffRule: 'all', peeks: 2 });
    expect(r.config).toMatchObject({ game: 'bluff', decks: 2, bluffRule: 'all', peeks: 2 });
    // the host still changes everything
    r.setConfig(host, { ...r.config, decks: 1 });
    expect(r.config.decks).toBe(1);

    // a room with a co-host says who may
    expect(() => r.setConfig(bina, { ...r.config, decks: 2 })).toThrow(COHOST_TEXT.notYours);
    r.setCoHost(host, bina);
    expect(() => r.setConfig(asha, { ...r.config, decks: 2 })).toThrow(COHOST_TEXT.notYours);
    r.setCoHost(host, null);
    expect(() => r.setConfig(bina, { ...r.config, decks: 2 })).toThrow(HOST_ONLY);
    expect(r.config.decks).toBe(1);
  });

  it('the co-host is refused for every locked setting, and only in the phases the host has', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina']);
    const [host, asha] = ids;
    r.setConfig(host, { ...r.config, stake: 100 });
    r.setCoHost(host, asha);
    expect([...COHOST_LOCKED].sort()).toEqual(['bets', 'botLevel', 'stake', 'voice']);
    const changes: Partial<GameConfig>[] = [{ stake: 250 }, { stake: 0 }, { bets: true }, { botLevel: 'hard' }, { voice: false }];
    for (const change of changes) {
      const before = r.config;
      // alone, and hidden in a change the co-host may make
      expect(() => r.setConfig(asha, { ...r.config, ...change })).toThrow(COHOST_TEXT.locked);
      expect(() => r.setConfig(asha, { ...r.config, decks: 2, ...change })).toThrow(COHOST_TEXT.locked);
      expect(r.config).toBe(before);
    }
    expect(r.configRev).toBe(1);
    // the host changes each of them
    r.setConfig(host, { ...r.config, stake: 250, bets: true, botLevel: 'hard', voice: false });
    expect(r.config).toMatchObject({ stake: 250, bets: true, botLevel: 'hard', voice: false });
    // and the co-host's own changes keep them as they are
    r.setConfig(asha, { ...r.config, decks: 2 });
    expect(r.config).toMatchObject({ decks: 2, stake: 250, bets: true, botLevel: 'hard', voice: false });

    r.setConfig(host, { ...r.config, stake: 0, bets: false });
    r.start(host);
    for (const by of [host, asha]) expect(() => r.setConfig(by, { ...r.config, decks: 1 })).toThrow('Settings can only change in the lobby');
  });

  it("the server's own lowering of the stake still happens on a co-host's change", () => {
    const { r, ids } = room(['Host', 'Asha'], 1);
    const [host, asha] = ids;
    // Crazy 7's bots allow 1,000; Bluff's Hard bots only 100
    r.setConfig(host, { ...r.config, game: 'crazy7', botLevel: 'hard', stake: 1000 });
    r.setCoHost(host, asha);
    const rev = r.configRev;
    expect(r.setConfig(asha, { ...r.config, game: 'bluff' }, rev)).toMatchObject({ stakeLowered: true });
    expect(r.config).toMatchObject({ game: 'bluff', stake: 100 });
    // one change, one step
    expect(r.configRev).toBe(rev + 1);
    // their screen a moment behind still shows 1,000: told to look again, not that the stake is the host's
    expect(() => r.setConfig(asha, { ...r.config, stake: 1000, decks: 2 }, rev)).toThrow(COHOST_TEXT.stale);
    expect(() => r.setConfig(asha, { ...r.config, stake: 1000, decks: 2 }, rev + 1)).toThrow(COHOST_TEXT.locked);
    expect(() => r.setConfig(asha, { ...r.config, stake: 1000, decks: 2 })).toThrow(COHOST_TEXT.locked);
  });

  it('a change made on older settings is refused for a second changer, never for the last one', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina']);
    const [host, asha] = ids;
    r.setCoHost(host, asha);
    expect(r.configRev).toBe(0);
    // both look at version 0; the co-host is first
    r.setConfig(asha, { ...r.config, decks: 2 }, 0);
    expect(r.configRev).toBe(1);
    expect(() => r.setConfig(host, { ...r.config, decks: 1, peeks: 3 }, 0)).toThrow(COHOST_TEXT.stale);
    expect(r.config).toMatchObject({ decks: 2, peeks: 0 });
    expect(r.configRev).toBe(1);
    // the co-host's own quick taps go through from a screen that is behind
    r.setConfig(asha, { ...r.config, bluffRule: 'all' }, 0);
    r.setConfig(asha, { ...r.config, peeks: 1 }, 1);
    expect(r.configRev).toBe(3);
    // the host looked again
    r.setConfig(host, { ...r.config, peeks: 3 }, 3);
    expect(r.configRev).toBe(4);
    // now the co-host is the one behind, and the host is not
    expect(() => r.setConfig(asha, { ...r.config, peeks: 2 }, 3)).toThrow(COHOST_TEXT.stale);
    r.setConfig(host, { ...r.config, peeks: 0 }, 3);
    expect(r.configRev).toBe(5);
    expect(r.view(asha).configRev).toBe(5);
    // a refused change moves nothing
    expect(() => r.setConfig(asha, { ...r.config, voice: false }, 5)).toThrow(COHOST_TEXT.locked);
    expect(r.configRev).toBe(5);
  });

  it('older apps send no version and are never refused for it', () => {
    const { r, ids } = room(['Host', 'Asha']);
    const [host, asha] = ids;
    r.setCoHost(host, asha);
    r.setConfig(asha, { ...r.config, decks: 2 }, 0);
    r.setConfig(host, { ...r.config, peeks: 1 });
    r.setConfig(asha, { ...r.config, peeks: 2 });
    r.setConfig(host, { ...r.config, peeks: 3 }, null);
    expect(r.configRev).toBe(4);
    expect(r.staleFor(host, null)).toBe(false);
    expect(r.staleFor(asha, null)).toBe(false);
  });

  it('Start is behind after a change the host has not seen, also one the server made', () => {
    const { r, ids } = room(['Host', 'Asha'], 1);
    const [host, asha] = ids;
    r.setCoHost(host, asha);
    r.setConfig(host, { ...r.config, botLevel: 'expert', stake: 1000 }, 0);
    // the host's own change is one they have seen
    expect(r.staleFor(host, 0)).toBe(false);
    r.setConfig(asha, { ...r.config, decks: 2 }, 1);
    expect(r.staleFor(host, 1)).toBe(true);
    expect(r.staleFor(host, 2)).toBe(false);
    // a bot level that allows less: the stake comes down by itself, and that counts as a change by nobody
    r.setConfig(host, { ...r.config, botLevel: 'hard' }, 2);
    expect(r.config.stake).toBe(100);
    expect(r.configRev).toBe(3);
    expect(r.staleFor(host, 2)).toBe(false);
    // nothing to lower: no step
    expect(r.capStake()).toBe(false);
    expect(r.configRev).toBe(3);
    // as when someone poorer sits down: the lobby's own check lowers it
    r.config = { ...r.config, stake: 1000 };
    expect(r.capStake()).toBe(true);
    expect(r.config.stake).toBe(100);
    expect(r.configRev).toBe(4);
    expect(r.staleFor(host, 3)).toBe(true);
    expect(r.staleFor(asha, 3)).toBe(true);
    expect(r.staleFor(host, 4)).toBe(false);
  });
});

describe('co-host: a restored room', () => {
  it('keeps the co-host, the version and who changed last', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina']);
    const [host, asha] = ids;
    r.setCoHost(host, asha);
    r.setConfig(asha, { ...r.config, game: 'crazy7' }, 0);
    r.setConfig(asha, { ...r.config, handSize: 5 }, 1);
    const back = roomFromDoc(roomDoc(r, Date.now())!);
    expect(back.coHostId).toBe(asha);
    expect(back.configRev).toBe(2);
    expect(back.view(host)).toMatchObject({ coHostId: asha, configRev: 2, config: { game: 'crazy7', handSize: 5 } });
    // the same rules as before the restart
    expect(() => back.setConfig(host, { ...back.config, handSize: 7 }, 1)).toThrow(COHOST_TEXT.stale);
    back.setConfig(asha, { ...back.config, maxPicks: 2 }, 1);
    expect(() => back.setConfig(asha, { ...back.config, voice: false }, 3)).toThrow(COHOST_TEXT.locked);
    expect(back.configRev).toBe(3);
  });

  it('a room saved before the co-host has nobody in the role and starts at version 0', () => {
    const { r, ids } = room(['Host', 'Asha']);
    const enc = roomCodec.encode(r) as { $f: Record<string, unknown> };
    for (const k of ['coHostId', 'configRev', 'configBy']) {
      expect(k in enc.$f).toBe(true);
      delete enc.$f[k];
    }
    const old = roomCodec.decode(JSON.parse(JSON.stringify(enc))) as Room;
    expect(old.configRev).toBeUndefined();
    prepareRestored(old);
    expect(old.view(ids[0])).toMatchObject({ coHostId: null, configRev: 0 });
    old.setCoHost(ids[0], ids[1]);
    old.setConfig(ids[1], { ...old.config, decks: 2 }, 0);
    expect(old.view(ids[0])).toMatchObject({ coHostId: ids[1], configRev: 1 });
  });
});

describe('co-host: nothing else of the host opens up', () => {
  it('Start, bots, the PIN, removing, moving people, the vote and stopping a game stay with the host', () => {
    const { r, ids } = room(['Host', 'Asha', 'Bina', 'Chetan']);
    const [host, asha, bina] = ids;
    r.setCoHost(host, asha);
    const refused: (() => unknown)[] = [
      () => r.assertCanStart(asha),
      () => r.addBot(asha, 'Botu'),
      () => r.setPin(asha, '1234'),
      () => r.kick(asha, bina),
      () => r.hostKick(asha, bina),
      () => r.transferHost(asha, bina),
      () => r.setWatching(asha, bina, true),
      () => r.nudge(asha),
      () => r.shuffleTeams(asha),
      () => r.shufflePairs(asha),
      () => r.setWatchTalk(asha, false),
      () => r.approveVote(asha, true),
      () => r.rematch(asha),
      () => r.endGame(asha),
    ];
    for (const go of refused) expect(go).toThrow(HOST_ONLY);
    // the PIN is still only on the host's screen
    r.setPin(host, '4321');
    expect(r.view(asha).pin).toBeNull();
    expect(JSON.stringify(r.view(asha))).not.toContain('4321');
    // a co-host says Ready like everyone else, and can be voted on
    expect(r.setReady(asha, true).ready).toBe(true);
    expect(r.startVote(bina, asha).id).toBe(asha);
    r.vote = null;
    r.start(host);
    expect(() => r.assertCanStop(asha)).toThrow('Only the host can end the game');
    expect(() => r.endGame(asha)).toThrow(HOST_ONLY);
    expect(r.members).toHaveLength(4);
    expect(r.hostId).toBe(host);
  });
});

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[]; kicked: unknown[] };
type Res = { ok: boolean; error?: string; code?: string };

describe('co-host over sockets', () => {
  const VOTE_MS = 400;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const opened: Client[] = [];

  beforeAll(async () => {
    server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 }, botSpeed: 0.01, voteMs: VOTE_MS });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    opened.forEach((c) => c.socket.disconnect());
    server.close();
  });

  async function client(): Promise<Client> {
    const socket = connect(url, { transports: ['websocket'], forceNew: true });
    const c: Client = { socket, state: null, notes: [], kicked: [] };
    socket.on('state', (s: RoomView) => (c.state = s));
    socket.on('announce', (n: Announcement) => c.notes.push(n));
    socket.on('room:kicked', (k: unknown) => c.kicked.push(k));
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    opened.push(c);
    return c;
  }
  const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(4000).emitWithAck(event, payload);
  async function until(check: () => boolean, ms = 4000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  /** a host and others in one room, everyone seated */
  async function lobby(names: string[]) {
    const people = await Promise.all(names.map(() => client()));
    const created = await send(people[0], 'room:create', { name: names[0] });
    for (const [i, p] of people.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: names[i + 1] })).toMatchObject({ ok: true });
    await until(() => people.every((p) => p.state?.players.length === names.length));
    return { people, code: created.code!, ids: people.map((p) => p.state!.meId) };
  }
  /** the settings on this person's screen with one change, sent with the version they saw */
  const change = (c: Client, patch: Partial<GameConfig>) => send(c, 'room:config', { ...c.state!.config, ...patch, rev: c.state!.configRev });
  const said = (c: Client, text: string) => c.notes.filter((n) => n.text === text).length;
  const fail = (error: string) => ({ ok: false, error });

  it('the host picks a co-host, who changes the game and its rules and nothing else', async () => {
    const { people, ids } = await lobby(['Host', 'Asha', 'Bina']);
    const [host, asha, bina] = people;
    const [hostId, ashaId, binaId] = ids;
    expect(host.state).toMatchObject({ coHostId: null, configRev: 0 });
    expect(await send(asha, 'room:cohost', { memberId: binaId })).toEqual(fail(COHOST_TEXT.hostOnly));
    expect(await send(asha, 'room:config', { ...asha.state!.config, decks: 2 })).toEqual(fail(HOST_ONLY));
    for (const bad of [{}, { memberId: 'asha' }, { memberId: 7 }]) expect(await send(host, 'room:cohost', bad)).toEqual(fail('Invalid player'));
    expect(await send(host, 'room:cohost', { memberId: hostId })).toEqual(fail(COHOST_TEXT.pick));

    expect(await send(host, 'room:cohost', { memberId: ashaId })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === ashaId && said(p, COHOST_TEXT.made('Asha')) === 1));

    expect(await change(asha, { game: 'crazy7' })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.config.game === 'crazy7' && p.state.configRev === 1));
    expect(await change(asha, { handSize: 5 })).toEqual({ ok: true });
    // the host taps on the screen from before the co-host's last change
    expect(await send(host, 'room:config', { ...host.state!.config, handSize: 7, stake: 100, rev: 1 })).toEqual(fail(COHOST_TEXT.stale));
    await until(() => people.every((p) => p.state?.config.handSize === 5 && p.state.configRev === 2));
    expect(await change(host, { stake: 100 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.config.stake === 100 && p.state.configRev === 3));

    const locked: Partial<GameConfig>[] = [{ stake: 0 }, { stake: 250 }, { bets: true }, { botLevel: 'hard' }, { voice: false }];
    for (const patch of locked) expect(await change(asha, patch)).toEqual(fail(COHOST_TEXT.locked));
    expect(await change(bina, { handSize: 7 })).toEqual(fail(COHOST_TEXT.notYours));
    expect(server.rooms.get(host.state!.code)).toMatchObject({ configRev: 3, coHostId: ashaId });
    expect(server.rooms.get(host.state!.code).config).toMatchObject({ game: 'crazy7', handSize: 5, stake: 100, bets: false, botLevel: 'expert', voice: true });

    // everything else is still the host's
    const hostOnly: [string, object][] = [
      ['room:start', { rev: 3 }],
      ['room:addBot', {}],
      ['room:pin', { pin: '1234' }],
      ['room:kick', { memberId: binaId }],
      ['room:host', { memberId: binaId }],
      ['room:watch', { watching: true, memberId: binaId }],
      ['room:watchTalk', { on: false }],
      ['room:nudge', {}],
      ['room:teams', {}],
      ['room:pairs', {}],
      ['room:voteApprove', { yes: true }],
      ['room:rematch', { rev: 3 }],
    ];
    for (const [event, payload] of hostOnly) expect(await send(asha, event, payload), event).toEqual(fail(HOST_ONLY));
    expect(asha.state!.pin).toBeNull();

    // a game on: no settings and no change of co-host until it is over
    expect(await change(host, { stake: 0 })).toEqual({ ok: true });
    await until(() => host.state?.configRev === 4);
    expect(await send(host, 'room:start', { rev: 4 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing' && p.state.coHostId === ashaId));
    expect(await send(host, 'room:cohost', { memberId: binaId })).toEqual(fail('The co-host can only change between games'));
    expect(await send(asha, 'room:cohost', { memberId: null })).toEqual(fail('The co-host can only change between games'));
    expect(await change(asha, { handSize: 7 })).toEqual(fail('Settings can only change in the lobby'));
    expect(await send(asha, 'room:lobby')).toEqual(fail('Only the host can end the game'));
    expect(await send(asha, 'room:end')).toEqual(fail(HOST_ONLY));
  });

  it('the co-host passes the role on or gives it up, the host takes it back, and the room is told', async () => {
    const { people, ids } = await lobby(['Host', 'Asha', 'Bina']);
    const [host, asha, bina] = people;
    const [, ashaId, binaId] = ids;
    expect(await send(host, 'room:cohost', { memberId: ashaId })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === ashaId));
    expect(await send(bina, 'room:cohost', { memberId: null })).toEqual(fail(COHOST_TEXT.hostOnly));
    expect(await send(asha, 'room:cohost', { memberId: ids[0] })).toEqual(fail(COHOST_TEXT.pick));

    // passed on: one note, for the new co-host
    expect(await send(asha, 'room:cohost', { memberId: binaId })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === binaId && said(p, COHOST_TEXT.made('Bina')) === 1));
    expect(await change(asha, { decks: 2 })).toEqual(fail(COHOST_TEXT.notYours));
    expect(await change(bina, { decks: 2 })).toEqual({ ok: true });

    // given up
    expect(await send(bina, 'room:cohost', { memberId: null })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === null && said(p, COHOST_TEXT.ended('Bina')) === 1));
    expect(await change(bina, { decks: 1 })).toEqual(fail(HOST_ONLY));

    // given again and taken back by the host
    expect(await send(host, 'room:cohost', { memberId: ashaId })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === ashaId));
    expect(await send(host, 'room:cohost', { memberId: null })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === null && said(p, COHOST_TEXT.ended('Asha')) === 1));
    // nobody has it: taking it back again says nothing
    expect(await send(host, 'room:cohost', { memberId: null })).toEqual({ ok: true });
    for (const p of people) {
      expect(said(p, COHOST_TEXT.made('Asha'))).toBe(2);
      expect(said(p, COHOST_TEXT.ended('Asha'))).toBe(1);
      expect(said(p, COHOST_TEXT.ended('Bina'))).toBe(1);
    }
    // a fifth change in a few seconds is refused
    expect(await send(host, 'room:cohost', { memberId: binaId })).toEqual({ ok: true });
    expect(await send(host, 'room:cohost', { memberId: ashaId })).toEqual(fail(SEAT_SLOW_TEXT));
    expect(server.rooms.get(host.state!.code).coHostId).toBe(binaId);
  });

  it('two people changing at once: the second looks again; Start and Play again wait for the host to see the change', async () => {
    const { people, ids, code } = await lobby(['Host', 'Asha']);
    const [host, asha] = people;
    expect(await send(host, 'room:cohost', { memberId: ids[1] })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.coHostId === ids[1]));
    const base = host.state!.config;
    const room = server.rooms.get(code);

    // both screens show version 0; the co-host's tap lands first
    expect(await send(asha, 'room:config', { ...base, decks: 2, rev: 0 })).toEqual({ ok: true });
    expect(await send(host, 'room:config', { ...base, peeks: 2, rev: 0 })).toEqual(fail(COHOST_TEXT.stale));
    expect(room.config).toMatchObject({ decks: 2, peeks: 0 });
    // the co-host taps again before their screen caught up
    expect(await send(asha, 'room:config', { ...base, decks: 2, bluffRule: 'all', rev: 0 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.configRev === 2));
    expect(await send(host, 'room:config', { ...host.state!.config, peeks: 2, rev: 2 })).toEqual({ ok: true });
    expect(await send(asha, 'room:config', { ...base, decks: 2, bluffRule: 'all', peeks: 1, rev: 2 })).toEqual(fail(COHOST_TEXT.stale));
    // an older app sends no version: never refused for it
    expect(await send(asha, 'room:config', { ...room.config, peeks: 1 })).toEqual({ ok: true });
    expect(await send(host, 'room:config', { ...room.config, peeks: 3 })).toEqual({ ok: true });
    expect(await send(asha, 'room:config', { ...room.config, peeks: 0, rev: 5 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.configRev === 6));
    for (const bad of [-1, 1.5, '6']) expect(await send(host, 'room:config', { ...room.config, rev: bad })).toEqual(fail('Invalid settings'));

    // Start on the settings from before the co-host's change
    expect(await send(host, 'room:start', { rev: 5 })).toEqual(fail(COHOST_TEXT.staleStart));
    expect(room.phase).toBe('lobby');
    expect(await send(host, 'room:start', { rev: host.state!.configRev })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'));

    // finish fast: the mover is down to one card, plays it, and the other player passes
    const game = room.game!;
    const [mover, other] = game.turnId === ids[0] ? [host, asha] : [asha, host];
    const last = game.hand(mover.state!.meId).slice(0, 1);
    game.hands.set(mover.state!.meId, last);
    expect(await send(mover, 'game:play', { cardIds: [last[0].id], rank: 'A' })).toEqual({ ok: true });
    expect(await send(other, 'game:pass')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'over' && p.state.configRev === 6));

    // Play again: refused before the table is cleared, so the result page stays
    expect(await send(asha, 'room:rematch', { rev: 5 })).toEqual(fail(HOST_ONLY));
    expect(await send(host, 'room:rematch', { rev: 5 })).toEqual(fail(COHOST_TEXT.staleStart));
    expect(room.phase).toBe('over');
    expect(await send(host, 'room:rematch', { rev: 6 })).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing' && p.state.hand.length > 1));
  });

  it('an older app starts and deals again without a version, whatever changed', async () => {
    const { people, ids, code } = await lobby(['Host', 'Asha']);
    const [host, asha] = people;
    expect(await send(host, 'room:cohost', { memberId: ids[1] })).toEqual({ ok: true });
    await until(() => asha.state?.coHostId === ids[1]);
    expect(await change(asha, { decks: 2 })).toEqual({ ok: true });
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'));
    const game = server.rooms.get(code).game!;
    const [mover, other] = game.turnId === ids[0] ? [host, asha] : [asha, host];
    const last = game.hand(mover.state!.meId).slice(0, 1);
    game.hands.set(mover.state!.meId, last);
    await send(mover, 'game:play', { cardIds: [last[0].id], rank: 'A' });
    await send(other, 'game:pass');
    await until(() => people.every((p) => p.state?.phase === 'over'));
    expect(await send(host, 'room:rematch')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing' && p.state.coHostId === ids[1]));
  });

  it('the role ends when the co-host leaves, is removed or voted out, or becomes the host; a short disconnect keeps it', async () => {
    const { people, ids } = await lobby(['Host', 'Asha', 'Bina', 'Chetan']);
    const [host, asha, bina, chetan] = people;
    const [, ashaId, binaId, chetanId] = ids;
    const give = async (to: string) => {
      expect(await send(host, 'room:cohost', { memberId: to })).toEqual({ ok: true });
      await until(() => host.state?.coHostId === to);
    };
    // leaves
    await give(ashaId);
    expect(await send(asha, 'room:leave')).toEqual({ ok: true });
    await until(() => host.state?.players.length === 3 && host.state.coHostId === null);
    expect(said(host, COHOST_TEXT.ended('Asha'))).toBe(0);

    // drops off for a moment: still the co-host; then the host removes them
    await give(binaId);
    bina.socket.disconnect();
    await until(() => host.state?.players.find((p) => p.id === binaId)?.connected === false);
    expect(host.state!.coHostId).toBe(binaId);
    expect(await send(host, 'room:kick', { memberId: binaId })).toEqual({ ok: true });
    await until(() => host.state?.players.length === 2 && host.state.coHostId === null);

    // the host leaves and the co-host is next: the host has no co-host
    await give(chetanId);
    expect(await send(host, 'room:leave')).toEqual({ ok: true });
    await until(() => chetan.state?.hostId === chetanId && chetan.state.players.length === 1);
    expect(chetan.state!.coHostId).toBeNull();
  });

  it('a co-host who is voted out loses the role with the seat', async () => {
    const { people, ids } = await lobby(['Host', 'Asha', 'Bina', 'Chetan']);
    const [host, asha, bina, chetan] = people;
    expect(await send(host, 'room:cohost', { memberId: ids[3] })).toEqual({ ok: true });
    await until(() => host.state?.coHostId === ids[3]);
    expect(await send(asha, 'room:voteRemove', { target: ids[3] })).toEqual({ ok: true });
    expect(await send(bina, 'room:vote', { yes: true })).toEqual({ ok: true });
    await until(() => host.state?.vote?.awaitingHost === true);
    // the co-host cannot answer for the host
    expect(await send(chetan, 'room:voteApprove', { yes: false })).toEqual(fail(HOST_ONLY));
    expect(await send(host, 'room:voteApprove', { yes: true })).toEqual({ ok: true });
    await until(() => chetan.kicked.length === 1 && [host, asha, bina].every((p) => p.state?.players.length === 3));
    for (const p of [host, asha, bina]) expect(p.state!.coHostId).toBeNull();
  });
});
