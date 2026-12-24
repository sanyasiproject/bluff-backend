import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { moduleOf } from '../src/games/registry.js';
import type { MemberAccount } from '../src/models.js';
import { Room } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, REMOVE_VOTE, VOTE_ERROR_TEXT, type Announcement, type GameKind, type RoomView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const account = (n: string): MemberAccount => ({ userId: `u-${n}`, username: n.toLowerCase(), coins: 1000, level: 1, stats: null, avatar: null, back: DEFAULT_CARD_BACK, table: DEFAULT_TABLE_THEME, habits: null });

/** a lobby of connected people, all guests: nothing here moves rank points (test/ranked.test.ts has the ranked rules) */
function room(names: string[]) {
  const r = new Room('VOTE');
  const ms = names.map((n, i) => {
    const m = r.addMember(n);
    m.socketId = `s${i}`;
    m.games = ['gomoku', 'chess'];
    return m;
  });
  return { r, ms };
}

describe('vote rules (room)', () => {
  it('the host declines, or lets the answer run out: the target stays and waits', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina']);
    const [h, a, b] = ms;
    r.startVote(a.id, b.id, 0);
    expect(r.settleVote(0)).toMatchObject({ outcome: 'approve' });
    expect(r.approveVote(h.id, false, 1)).toMatchObject({ outcome: 'declined', target: b });
    expect(r.members).toContain(b);
    expect(() => r.startVote(a.id, b.id, 2)).toThrow(/just voted on/);
    // the next one runs out with nobody answering
    r.startVote(b.id, a.id, 3);
    expect(r.settleVote(3)).toMatchObject({ outcome: 'approve' });
    expect(r.settleVote(3 + REMOVE_VOTE.approveMs - 1)).toBeNull();
    expect(r.settleVote(3 + REMOVE_VOTE.approveMs)).toMatchObject({ outcome: 'declined', target: a });
    expect(r.vote).toBeNull();
  });

  it('if the host leaves while asked, the new host answers', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan']);
    const [h, a, b, c] = ms;
    r.startVote(a.id, c.id, 0);
    r.castVote(b.id, true);
    expect(r.settleVote(1)).toMatchObject({ outcome: 'approve' });
    r.removeMember(h.id);
    expect(r.hostId).toBe(a.id);
    expect(r.view(b.id).vote).toMatchObject({ awaitingHost: true });
    expect(r.approveVote(a.id, true, 2)).toMatchObject({ outcome: 'passed', target: c });
  });

  it('the host as target: 3+ seated, every other seated person says yes, no approval, the role moves on', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina']);
    const [h, a, b] = ms;
    r.setWatching(h.id, b.id, true);
    // Bina watches: only 2 seated
    expect(() => r.startVote(a.id, h.id, 0)).toThrow(VOTE_ERROR_TEXT.hostTwo);
    r.setWatching(h.id, b.id, false);
    r.startVote(a.id, h.id, 0);
    expect(r.view(b.id).vote).toMatchObject({ hostTarget: true, needed: 2, yes: 1, canVote: true });
    r.castVote(b.id, true);
    expect(r.settleVote(1)).toMatchObject({ outcome: 'passed', target: h });
    const out = r.voteOut(h.id);
    expect(out).toMatchObject({ forfeit: false, newHost: a });
    expect(r.hostId).toBe(a.id);
  });

  it('1v1: the host can never be voted out, and the host never starts a vote', () => {
    const { r, ms } = room(['Host', 'Asha']);
    expect(() => r.startVote(ms[1].id, ms[0].id, 0)).toThrow(VOTE_ERROR_TEXT.hostTwo);
    expect(() => r.startVote(ms[0].id, ms[1].id, 0)).toThrow(VOTE_ERROR_TEXT.hostStarts);
  });

  it('the host target: an offline third person neither counts for 3 nor lets one yes pass it', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina']);
    const [h, a, b] = ms;
    b.socketId = null;
    expect(() => r.startVote(a.id, h.id, 0)).toThrow(VOTE_ERROR_TEXT.hostTwo);
    // Bina drops after the vote started: Asha's yes alone is not enough
    b.socketId = 's2';
    r.startVote(a.id, h.id, 0);
    b.socketId = null;
    expect(r.settleVote(1)).toMatchObject({ outcome: 'failed', target: h });
    expect(r.hostId).toBe(h.id);
  });

  it('watchers never vote and never count, in the lobby or mid-game', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan']);
    const [h, a, b, c] = ms;
    r.start(h.id);
    const w = r.addMember('Watcher');
    w.socketId = 'sw';
    expect(() => r.startVote(w.id, a.id, 0)).toThrow(VOTE_ERROR_TEXT.watcher);
    // a watcher may be the target
    r.startVote(a.id, w.id, 0);
    expect(r.view(w.id).vote).toMatchObject({ canVote: false, needed: 3 });
    r.castVote(b.id, true);
    expect(r.settleVote(1)).toBeNull();
    r.castVote(c.id, true);
    expect(r.settleVote(2)).toMatchObject({ outcome: 'approve' });
    expect(r.approveVote(h.id, true, 3)).toMatchObject({ outcome: 'passed', target: w });
    expect(r.voteOut(w.id)).toMatchObject({ forfeit: false, newHost: null });
    r.startVote(a.id, b.id, 4);
    const w2 = r.addMember('Watcher2');
    w2.socketId = 'sw2';
    expect(() => r.castVote(w2.id, true)).toThrow(VOTE_ERROR_TEXT.watcherVote);
  });

  it('someone going offline stops counting; with no voter left the vote fails', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan']);
    const [, a, b, c] = ms;
    r.startVote(a.id, c.id, 0);
    b.socketId = null;
    expect(r.settleVote(1)).toMatchObject({ outcome: 'approve' });
    const two = room(['Host', 'Asha', 'Bina']);
    two.r.startVote(two.ms[1].id, two.ms[2].id, 0);
    two.ms[1].socketId = null;
    expect(two.r.settleVote(1)).toMatchObject({ outcome: 'failed', target: two.ms[2] });
  });

  it('strict table mid-game: a passed vote is a kick, nothing paid; casual: a forfeit', () => {
    for (const stake of [100, 0]) {
      const { r, ms } = room(['Host', 'Asha', 'Bina']);
      const [h, a, b] = ms;
      r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one', stake }));
      r.start(h.id);
      expect(r.strict).toBe(stake > 0);
      r.startVote(a.id, b.id, 0);
      expect(r.settleVote(0)).toMatchObject({ outcome: 'approve' });
      r.approveVote(h.id, true, 1);
      const out = r.voteOut(b.id);
      const g = r.table!;
      expect(out.forfeit).toBe(stake === 0);
      expect(g.kicked.has(b.id)).toBe(stake > 0);
      expect(g.forfeited.has(b.id)).toBe(stake === 0);
      expect(r.members).not.toContain(b);
      expect(r.phase).toBe('playing');
      const rec = r.snapshot('finished')!.players.find((p) => p.memberId === b.id)!;
      expect(rec.kicked).toBe(stake > 0);
      if (stake > 0) expect(rec.loser).toBe(false);
    }
  });

  it("the host can't kick a player still in a staked game; watchers are fine; casual tables are fine", () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina']);
    const [h, a, b] = ms;
    r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one', stake: 100 }));
    r.start(h.id);
    expect(() => r.hostKick(h.id, a.id)).toThrow(VOTE_ERROR_TEXT.strictKick);
    expect(() => r.hostKick(a.id, b.id)).toThrow('Only the host');
    const w = r.addMember('Watcher');
    expect(r.hostKick(h.id, w.id).kicked).toBe(w);

    const casual = room(['Host', 'Asha']);
    casual.r.start(casual.ms[0].id);
    expect(casual.r.hostKick(casual.ms[0].id, casual.ms[1].id).kicked).toBe(casual.ms[1]);
  });

  /** a staked or casual Bluff game where Asha plays her last card */
  function lastCard(stake: number) {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan']);
    const [h, a, b, c] = ms;
    r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one', stake }));
    r.start(h.id);
    const g = r.game!;
    g.turnId = a.id;
    g.hands.set(a.id, g.hand(a.id).slice(0, 1));
    const last = g.hand(a.id)[0];
    g.play(a.id, [last.id], last.rank);
    expect(g.goingOut()).toBe(a.id);
    return { r, g, h, a, b, c };
  }

  it('removing the player who already finished 1st: they keep the win, by the host or by a vote', () => {
    for (const stake of [100, 0]) {
      const { r, g, h, a, b, c } = lastCard(stake);
      for (const p of [b, c, h]) g.pass(p.id);
      expect(g.places).toEqual([a.id]);
      if (stake > 0) expect(r.voteOut(a.id)).toMatchObject({ forfeit: false });
      else r.hostKick(h.id, a.id);
      expect(r.members).not.toContain(a);
      expect(r.phase).toBe('playing');
      r.removeMember(b.id);
      r.removeMember(c.id);
      expect(r.phase).toBe('over');
      expect(r.snapshot('finished')!.players.find((p) => p.memberId === a.id)).toMatchObject({ won: true, kicked: false, place: 1 });
    }
  });

  it('staked: no vote can take out someone whose last cards can still be called; casual: it is their forfeit', () => {
    const { r, g, h, a, b, c } = lastCard(100);
    expect(() => r.startVote(b.id, a.id, 0)).toThrow(VOTE_ERROR_TEXT.lastCards);
    for (const p of [b, c, h]) g.pass(p.id);
    r.startVote(b.id, a.id, 0);
    expect(r.vote).not.toBeNull();

    // already voting when the last card goes down: no yes counts, a no still does
    const two = lastCard(0);
    two.r.startVote(two.b.id, two.a.id, 0);
    Object.assign(two.r.game!.config, { stake: 100 });
    expect(two.r.strict).toBe(true);
    expect(() => two.r.castVote(two.c.id, true)).toThrow(VOTE_ERROR_TEXT.lastCards);
    two.r.castVote(two.c.id, false);
    expect(two.r.settleVote(1)).toMatchObject({ outcome: 'failed' });

    const casual = lastCard(0);
    expect(casual.r.voteOut(casual.a.id)).toMatchObject({ forfeit: true });
    expect(casual.g.forfeited.has(casual.a.id)).toBe(true);
  });

  it('rated chess counts as locked: no kick of the opponent mid-game', () => {
    for (const time of ['5+0', 'none']) {
      const r = new Room('VOTE');
      const [h, a] = ['Host', 'Asha'].map((n) => {
        const m = r.addMember(n, account(n));
        m.socketId = `s-${n}`;
        m.games = ['chess'];
        return m;
      });
      r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one', game: 'chess', opts: { time } }));
      r.start(h.id);
      // two accounts on a clock are rated; untimed the game still counts for rank points
      expect(r.fairLocked).toBe(time !== 'none');
      expect(() => r.hostKick(h.id, a.id)).toThrow(time !== 'none' ? VOTE_ERROR_TEXT.strictKick : VOTE_ERROR_TEXT.rankedKick);
    }
  });

  it('Play again: each seat gets its place in the last finished game of the same kind', () => {
    const { r, ms } = room(['Host', 'Asha']);
    const [h, a] = ms;
    const kind: GameKind = 'gomoku';
    r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one', game: kind }));
    const mod = moduleOf(kind);
    const was = mod.onStart;
    const seen: { id: string; lastPlace?: number | null }[][] = [];
    mod.onStart = (g, seats) => {
      seen.push(seats);
      was?.(g, seats);
    };
    try {
      r.start(h.id);
      expect(seen[0].every((s) => s.lastPlace === null)).toBe(true);
      // Asha walks out: the host wins
      r.plugged!.leave(a.id);
      expect(r.phase).toBe('over');
      r.rematch(h.id);
      r.start(h.id);
      const places = Object.fromEntries(seen[1].map((s) => [s.id, s.lastPlace]));
      expect(places[h.id]).toBe(1);
      // a walk-out has no place
      expect(places[a.id]).not.toBe(1);
      // a stopped game clears them
      r.backToLobby(h.id);
      r.start(h.id);
      expect(seen[2].every((s) => s.lastPlace === null)).toBe(true);
      // another kind played in between clears them too
      r.plugged!.leave(a.id);
      r.backToLobby(h.id);
      r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one' }));
      r.start(h.id);
      r.backToLobby(h.id);
      r.setConfig(h.id, parseConfig({ decks: 1, bluffRule: 'one', game: kind }));
      r.start(h.id);
      expect(seen[3].every((s) => s.lastPlace === null)).toBe(true);
    } finally {
      mod.onStart = was;
    }
  });
});

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[]; kicked: unknown[] };
type Res = { ok: boolean; error?: string; code?: string };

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

async function client(ip: string): Promise<Client> {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, auth: { games: ['ludo', 'chess'] }, extraHeaders: { 'x-forwarded-for': ip } });
  const c: Client = { socket, state: null, notes: [], kicked: [] };
  socket.on('state', (s: RoomView) => (c.state = s));
  socket.on('announce', (n: Announcement) => c.notes.push(n));
  socket.on('room:kicked', (k: unknown) => c.kicked.push(k));
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(2000).emitWithAck(event, payload);

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function lobby(names: string[], ip: string) {
  const people = await Promise.all(names.map(() => client(ip)));
  const created = await send(people[0], 'room:create', { name: names[0] });
  for (const [i, p] of people.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: names[i + 1] })).toMatchObject({ ok: true });
  await until(() => people.every((p) => p.state?.players.length === names.length));
  return { people, code: created.code! };
}

describe('vote rules over sockets', () => {
  it('a no ends it at once; the host declines; the answer runs out', async () => {
    const { people } = await lobby(['Host', 'Asha', 'Bina', 'Chetan'], '10.20.0.1');
    const [host, asha, bina, chetan] = people;
    expect(await send(asha, 'room:voteRemove', { target: chetan.state!.meId })).toEqual({ ok: true });
    expect(await send(bina, 'room:vote', { yes: false })).toEqual({ ok: true });
    await until(() => host.notes.some((n) => n.vote?.outcome === 'failed'));
    expect(host.state!.vote).toBeNull();

    expect(await send(asha, 'room:voteRemove', { target: bina.state!.meId })).toEqual({ ok: true });
    expect(await send(chetan, 'room:vote', { yes: true })).toEqual({ ok: true });
    await until(() => host.state?.vote?.awaitingHost === true);
    expect(await send(host, 'room:voteApprove', { yes: false })).toEqual({ ok: true });
    await until(() => asha.notes.some((n) => n.vote?.outcome === 'declined'));
    expect(asha.notes.find((n) => n.vote?.outcome === 'declined')!.text).toBe('The host kept Bina in the room');
    expect(host.state!.players).toHaveLength(4);

    expect(await send(bina, 'room:voteRemove', { target: asha.state!.meId })).toEqual({ ok: true });
    expect(await send(chetan, 'room:vote', { yes: true })).toEqual({ ok: true });
    await until(() => host.state?.vote?.awaitingHost === true);
    await until(() => host.notes.filter((n) => n.vote?.outcome === 'declined').length === 2, VOTE_MS + 2000);
    expect(host.state!.vote).toBeNull();
    expect(asha.kicked).toHaveLength(0);
  });

  it('watchers can neither start nor vote', async () => {
    const { people, code } = await lobby(['Host', 'Asha', 'Bina'], '10.21.0.1');
    const [host, asha, bina] = people;
    const watcher = await client('10.21.0.2');
    expect(await send(watcher, 'room:join', { code, name: 'Wani', watch: true })).toMatchObject({ ok: true });
    await until(() => host.state?.watchers.length === 1);
    expect(await send(watcher, 'room:voteRemove', { target: bina.state!.meId })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.watcher });
    expect(await send(asha, 'room:voteRemove', { target: host.state!.meId })).toEqual({ ok: true });
    await until(() => watcher.state?.vote != null);
    expect(watcher.state!.vote).toMatchObject({ canVote: false, hostTarget: true, needed: 2 });
    expect(await send(watcher, 'room:vote', { yes: true })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.watcherVote });
  });

  it('the last voter leaving the room settles the vote at once', async () => {
    const { people, code } = await lobby(['Host', 'Asha', 'Bina', 'Chetan'], '10.24.0.1');
    const [, asha, bina, chetan] = people;
    expect(await send(asha, 'room:voteRemove', { target: chetan.state!.meId })).toEqual({ ok: true });
    expect(await send(bina, 'room:leave')).toEqual({ ok: true });
    // settled inside the leave itself, before the vote's own timer
    const room = (server.rooms as unknown as { rooms: Map<string, { vote: { awaitingHost: boolean } | null }> }).rooms.get(code)!;
    expect(room.vote?.awaitingHost).toBe(true);
  });

  it('the host voted out by everyone else: removed at once and the host role moves on', async () => {
    const { people, code } = await lobby(['Host', 'Asha', 'Bina'], '10.22.0.1');
    const [host, asha, bina] = people;
    expect(await send(asha, 'room:voteRemove', { target: host.state!.meId })).toEqual({ ok: true });
    expect(await send(bina, 'room:vote', { yes: true })).toEqual({ ok: true });
    await until(() => host.kicked.length === 1);
    expect(host.kicked[0]).toEqual({ code, vote: true, banMin: 10 });
    await until(() => asha.state?.hostId === asha.state?.meId && asha.notes.some((n) => n.text === '👑 Asha is the host now'));
  });

  it("rated chess: the host's Stop is their own loss, and the opponent can't be kicked", async () => {
    const { people, code } = await lobby(['Host', 'Asha'], '10.23.0.1');
    const [host, asha] = people;
    expect(await send(host, 'room:config', { game: 'chess', decks: 1, bluffRule: 'one', stake: 0, opts: { time: 'none' } })).toEqual({ ok: true });
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'));
    // guests can't play rated; set the flag as two accounts would
    const table = (server.rooms as unknown as { rooms: Map<string, { plugged: { rated: boolean } }> }).rooms.get(code)!;
    table.plugged.rated = true;
    expect(await send(host, 'room:kick', { memberId: asha.state!.meId })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.strictKick });
    expect(await send(host, 'room:lobby')).toEqual({ ok: true });
    // the game ends with the host out, not back in the lobby with nothing moved
    await until(() => asha.state?.phase === 'over');
    expect(asha.kicked).toHaveLength(0);
  });
});
