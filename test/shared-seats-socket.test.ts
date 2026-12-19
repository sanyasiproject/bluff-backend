import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { canStartRemoveVote, type Announcement, type NimView, type RoomView, type SeaView, type SeatPeekEvent } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[]; peeks: SeatPeekEvent[] };
type Res = { ok: boolean; error?: string; code?: string; card?: unknown };

const GAMES = ['nim', 'seabattle', 'uttt'];
let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  // bots, pauses and the turn clock at 1/20 of human pace; offline seats held 1.5 s
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.05, seatGrace: { ms: 1500, strictMs: 1500 } });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(pairs = true): Promise<Client> {
  const auth = { rang: true, games: GAMES, ...(pairs && { pairs: true }) };
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth }), state: null, notes: [], peeks: [] };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  c.socket.on('announce', (n: Announcement) => c.notes.push(n));
  c.socket.on('game:peeked', (p: SeatPeekEvent) => c.peeks.push(p));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

/** the per-player rate limit can refuse a machine-fast move: wait and send again */
async function send(c: Client, event: string, payload: object = {}): Promise<Res> {
  for (let i = 0; ; i++) {
    const res: Res = await c.socket.timeout(3000).emitWithAck(event, payload);
    if (res.error !== 'Too fast, slow down' || i >= 15) return res;
    await new Promise((r) => setTimeout(r, 300 + 100 * i));
  }
}

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** people P0.. in a lobby with shared seats on (P0 hosts); bots added after; not started */
async function lobby(people: number, game: string, more: object = {}, bots = 0, old: number[] = []) {
  const all = await Promise.all(Array.from({ length: people }, (_, i) => client(!old.includes(i))));
  const created = await send(all[0], 'room:create', { name: 'P0' });
  expect(await send(all[0], 'room:config', { game, decks: 1, bluffRule: 'one', stake: 0, pairs: true, ...more })).toEqual({ ok: true });
  for (const [i, p] of all.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: `P${i + 1}` })).toMatchObject({ ok: true });
  for (let i = 0; i < bots; i++) expect(await send(all[0], 'room:addBot')).toMatchObject({ ok: true });
  await until(() => all.every((p) => p.state?.config.game === game && p.state.players.length === people + bots));
  return all;
}

async function started(people: number, game: string, more: object = {}, bots = 0) {
  const all = await lobby(people, game, more, bots);
  expect(await send(all[0], 'room:start')).toEqual({ ok: true });
  await until(() => all.every((p) => p.state?.phase === 'playing'));
  return all;
}

const nimOf = (c: Client) => (c.state!.plugged as { kind: 'nim'; nim: NimView }).nim;
const take = (c: Client) => send(c, 'game:move', { kind: 'nim', move: { type: 'take', pile: nimOf(c).piles.findIndex((n) => n > 0), count: 1 } });
const NIM = { opts: { take: 3 } };

describe('shared seats over sockets: the lobby', () => {
  it('sides in every view, room:side and room:pairs, and an app too old holds the start', async () => {
    const all = await lobby(3, 'uttt', {}, 0, [2]);
    const ids = all.map((c) => c.state!.meId);
    await until(() => JSON.stringify(all[1].state!.sides) === JSON.stringify([[ids[0], ids[2]], [ids[1]]]));
    expect(await send(all[1], 'room:side', { side: 0 })).toEqual({ ok: false, error: 'That side is full' });
    expect(await send(all[2], 'room:side', { side: 'x' })).toEqual({ ok: false, error: 'Invalid side' });
    expect(await send(all[2], 'room:side', { side: 1 })).toEqual({ ok: true });
    await until(() => JSON.stringify(all[0].state!.sides) === JSON.stringify([[ids[0]], [ids[1], ids[2]]]));
    expect(await send(all[1], 'room:pairs')).toEqual({ ok: false, error: 'Only the host can do that' });
    expect(await send(all[0], 'room:pairs')).toEqual({ ok: true });
    await until(() => all[2].notes.some((n) => n.text === 'P0 shuffled the pairs'));
    expect(await send(all[0], 'room:start')).toEqual({ ok: false, error: 'P2 must update the app (reload it) to play shared seats' });
  }, 30_000);
});

describe('shared seats over sockets: the game', () => {
  it('4 people in a 2-seat game: either partner moves for the seat, the other side waits', async () => {
    const all = await started(4, 'nim', NIM);
    const [p0, p1, p2, p3] = all;
    const ids = all.map((c) => c.state!.meId);
    expect([p0, p1, p2, p3].map((c) => c.state!.seatId)).toEqual([ids[0], ids[1], ids[0], ids[1]]);
    expect(p0.state!.players.map((p) => [p.name, p.partners])).toEqual([['P0 & P2', [ids[2]]], ['P1 & P3', [ids[3]]]]);
    const first = nimOf(p0).turnId!;
    const [onTurn, partnerOn, offTurn, partnerOff] = first === ids[0] ? [p0, p2, p1, p3] : [p1, p3, p0, p2];
    expect(await take(partnerOff)).toEqual({ ok: false, error: 'Not your turn' });
    expect(await take(offTurn)).toEqual({ ok: false, error: 'Not your turn' });
    // the partner moves for the seat
    expect(await take(partnerOn)).toEqual({ ok: true });
    await until(() => nimOf(p0).moves === 1 && nimOf(onTurn).turnId !== first);
    expect(await take(onTurn)).toEqual({ ok: false, error: 'Not your turn' });
    expect(await take(partnerOff)).toEqual({ ok: true });
    await until(() => nimOf(p0).moves === 2);
    const side = first === ids[0] ? 'P0 & P2' : 'P1 & P3';
    await until(() => p1.notes.some((n) => n.text.startsWith(`${side} took 1`)));
  }, 60_000);

  it('Sea Battle: a partner readies the seat and sees its fleet; the other side never does', async () => {
    const all = await started(4, 'seabattle');
    const [p0, p1, p2, p3] = all;
    const seat = p0.state!.meId;
    const sea = (c: Client) => (c.state!.plugged as { kind: 'seabattle'; seabattle: SeaView }).seabattle;
    expect(await send(p2, 'game:move', { kind: 'seabattle', move: { type: 'ready' } })).toEqual({ ok: true });
    await until(() => sea(p0).ready[seat] === true && sea(p2).seas[seat].ships.length > 0 && sea(p0).seas[seat].ships.length > 0);
    expect(sea(p2).seas[seat].ships).toEqual(sea(p0).seas[seat].ships);
    expect(sea(p1).seas[seat].ships).toEqual([]);
    expect(sea(p3).seas[seat].ships).toEqual([]);
  }, 60_000);

  it('Bluff: a peek shows the card to the seat’s partner too, and to nobody else', async () => {
    const all = await started(4, 'bluff', { peeks: 1 });
    const seats = all[0].state!.players.map((p) => p.id);
    const bySeat = (seat: string) => all.filter((c) => c.state!.seatId === seat);
    const turn = all[0].state!.turnId!;
    const [mover] = bySeat(turn);
    const card = mover.state!.hand[0];
    expect(await send(mover, 'game:play', { cardIds: [card.id], rank: card.rank })).toEqual({ ok: true });
    await until(() => all.every((c) => c.state!.lastPlay !== null));
    const [a, b] = bySeat(seats.find((s) => s !== turn)!);
    const playId = a.state!.lastPlay!.id;
    expect(await send(b, 'game:peek', { playId, cardIndex: 0 })).toEqual({ ok: true, card });
    await until(() => a.peeks.length === 1);
    expect(a.peeks[0]).toEqual({ by: b.state!.meId, playId, cardIndex: 0, card });
    expect(b.peeks).toEqual([]);
    for (const c of bySeat(turn)) expect(c.peeks).toEqual([]);
    await until(() => a.state!.peeksLeft === 0 && b.state!.peeksLeft === 0);
  }, 60_000);
});

describe('shared seats over sockets: bots, leaving, offline', () => {
  it('a bot partner waits for its person and plays the seat’s turn only when the clock runs out', async () => {
    // 3 people and a bot in a 2-seat game: P0 & P2 against P1 & the bot (timer off)
    const all = await started(3, 'nim', NIM, 1);
    const [p0, p1] = all;
    const ids = all.map((c) => c.state!.meId);
    const sides = p0.state!.sides!;
    expect(sides.map((s) => s[0])).toEqual([ids[0], ids[1]]);
    const botId = sides[1][1];
    expect(p1.state!.mates!.map((m) => m.id).sort()).toEqual([ids[2], botId].sort());
    expect(p0.state!.players[1].bot).toBe(false);
    if (nimOf(p0).turnId === ids[0]) {
      expect(await take(p0)).toEqual({ ok: true });
      await until(() => nimOf(p1).turnId === ids[1]);
    }
    const moves = nimOf(p0).moves;
    // the clock runs for the bot partner although the room's timer is off: 30 s at 1/20 is 1.5 s (+ the grace)
    await until(() => (p1.state!.turnMsLeft ?? 0) > 0);
    await wait(900);
    expect(nimOf(p0).moves).toBe(moves);
    await until(() => nimOf(p0).moves === moves + 1, 8000);
    await until(() => p0.notes.some((n) => /^⏰ .+ played for P1$/.test(n.text)));
    // the bot's move: the person isn't away
    expect(p0.notes.some((n) => n.text.includes('ran out of time'))).toBe(false);
    expect(p0.state!.players[1].away).toBe(false);
  }, 60_000);

  it('the owner leaves and the partner plays the seat on to the end', async () => {
    const all = await started(4, 'nim', NIM);
    const [p0, p1, p2, p3] = all;
    const ids = all.map((c) => c.state!.meId);
    expect(await send(p1, 'room:leave')).toEqual({ ok: true });
    await until(() => p3.notes.some((n) => n.text === 'P1 left the game. P3 plays on'));
    await until(() => p3.state!.players[1]?.name === 'P3');
    expect(p3.state!.seatId).toBe(ids[1]);
    expect(p3.state!.players.map((p) => p.id)).toEqual([ids[0], ids[1]]);
    expect(p0.notes.some((n) => n.forfeit)).toBe(false);
    // play it out: P0 and P2 take turns for their seat, P3 plays the other
    const ours = [p0, p2];
    let i = 0;
    while (p3.state!.phase === 'playing') {
      const v = nimOf(p3);
      const mover = v.turnId === ids[0] ? ours[i++ % 2] : p3;
      if ((await take(mover)).ok) await until(() => p3.state!.phase !== 'playing' || nimOf(p3).moves > v.moves);
      else await wait(20);
    }
    expect(p3.state!.phase).toBe('over');
    expect(p3.state!.winnerIds).toHaveLength(1);
  }, 60_000);

  it('a shared seat is held only once everyone playing it is offline, then it forfeits', async () => {
    const all = await started(4, 'nim', NIM);
    const [p0, p1, , p3] = all;
    const ids = all.map((c) => c.state!.meId);
    p1.socket.disconnect();
    await wait(400);
    expect(p0.state!.players[1]).toMatchObject({ connected: true, seatMsLeft: null });
    p3.socket.disconnect();
    await until(() => p0.state!.players[1]?.connected === false && p0.state!.players[1]?.seatMsLeft !== null);
    await until(() => p0.state!.phase === 'over', 8000);
    expect(p0.state!.winnerIds).toEqual([ids[0]]);
    await until(() => p0.notes.some((n) => n.forfeit?.playerId === ids[1] && n.forfeit.reason === 'offline'));
  }, 60_000);
});

describe('shared seats over sockets: the remove vote', () => {
  it("a partner starts a remove vote, the other seat's partner votes, the host approves and the seat plays on", async () => {
    const all = await started(4, 'nim', NIM);
    const [p0, p1, p2, p3] = all;
    const ids = all.map((c) => c.state!.meId);
    // P2 plays P0's seat: not a players entry, but in mates
    expect(p2.state!.mates?.map((m) => m.id)).toContain(ids[2]);
    expect(canStartRemoveVote(p2.state!, ids[1])).toBe(true);
    expect(await send(p2, 'room:voteRemove', { target: ids[1] })).toMatchObject({ ok: true });
    await until(() => p3.state!.vote?.canVote === true);
    expect(p3.state!.vote).toMatchObject({ target: ids[1], by: ids[2], yes: 1, needed: 2 });
    expect(await send(p3, 'room:vote', { yes: true })).toMatchObject({ ok: true });
    await until(() => p0.state!.vote?.awaitingHost === true);
    expect(await send(p0, 'room:voteApprove', { yes: true })).toMatchObject({ ok: true });
    await until(() => p3.state!.players[1]?.name === 'P3');
    expect(p3.state!.phase).toBe('playing');
    // P3 now plays P1's seat alone (the seat id stays)
    expect(p3.state!.seatId).toBe(ids[1]);
    expect(p3.state!.players.map((p) => p.id)).toEqual([ids[0], ids[1]]);
  }, 60_000);
});

describe('shared seats over sockets: asking to swap sides', () => {
  const sidesOf = (c: Client) => JSON.stringify(c.state!.sides);

  it('asks, no and yes with "sides" notes; the same side is refused; a bot says yes at once; the start forgets asks', async () => {
    const all = await lobby(3, 'uttt');
    const [p0, p1, p2] = all;
    const ids = all.map((c) => c.state!.meId);
    await until(() => sidesOf(p0) === JSON.stringify([[ids[0], ids[2]], [ids[1]]]));
    expect(await send(p0, 'room:swap', { memberId: ids[2] })).toEqual({ ok: false, error: "You're already on the same side" });
    expect(await send(p2, 'room:swap', { memberId: ids[1] })).toEqual({ ok: true });
    await until(() => p1.state!.swapAsks.length === 1 && p1.notes.some((n) => n.text === 'P2 asked P1 to swap sides'));
    expect(p1.state!.swapAsks).toEqual([{ fromId: ids[2], toId: ids[1] }]);
    expect(await send(p1, 'room:swapAnswer', { memberId: ids[2], accept: false })).toEqual({ ok: true });
    await until(() => p0.notes.some((n) => n.text === 'P1 said no to swapping') && p0.state!.swapAsks.length === 0);
    expect(sidesOf(p0)).toBe(JSON.stringify([[ids[0], ids[2]], [ids[1]]]));
    expect(await send(p2, 'room:swap', { memberId: ids[1] })).toEqual({ ok: true });
    await until(() => p1.state!.swapAsks.length === 1);
    expect(await send(p1, 'room:swapAnswer', { memberId: ids[2], accept: true })).toEqual({ ok: true });
    await until(() => p0.notes.some((n) => n.text === 'P2 and P1 swapped sides'));
    await until(() => sidesOf(p0) === JSON.stringify([[ids[0], ids[1]], [ids[2]]]));
    // a bot partner says yes at once
    expect(await send(p0, 'room:addBot')).toMatchObject({ ok: true });
    await until(() => (p0.state!.sides?.[1].length ?? 0) === 2);
    const bot = p0.state!.sides![1][1];
    const botName = p0.state!.players.find((p) => p.id === bot)!.name;
    expect(await send(p0, 'room:swap', { memberId: bot })).toEqual({ ok: true });
    await until(() => p2.notes.some((n) => n.text === `P0 and ${botName} swapped sides`));
    await until(() => sidesOf(p2) === JSON.stringify([[ids[1], bot], [ids[0], ids[2]]]));
    expect(p0.state!.swapAsks).toEqual([]);
    // an ask open at the start is gone
    expect(await send(p1, 'room:swap', { memberId: ids[2] })).toEqual({ ok: true });
    await until(() => p2.state!.swapAsks.length === 1);
    expect(await send(p0, 'room:start')).toEqual({ ok: true });
    await until(() => p2.state!.phase === 'playing' && p2.state!.swapAsks.length === 0);
    expect(await send(p2, 'room:swapAnswer', { memberId: ids[1], accept: true })).toEqual({ ok: false, error: 'That swap request has expired' });
  }, 60_000);

  it('a person leaving forgets their asks; 2v2 keeps its "places" words', async () => {
    const all = await lobby(4, 'nim');
    const [p0, p1, p2, p3] = all;
    const ids = all.map((c) => c.state!.meId);
    expect(await send(p2, 'room:swap', { memberId: ids[1] })).toEqual({ ok: true });
    await until(() => p1.state!.swapAsks.length === 1);
    expect(await send(p2, 'room:leave')).toMatchObject({ ok: true });
    await until(() => p1.state!.swapAsks.length === 0 && p1.state!.players.length === 3);
    // 2v2 teams: places, as before
    const teams = await lobby(4, 'bluff', { teams: true, pairs: false });
    const tids = teams.map((c) => c.state!.meId);
    expect(await send(teams[0], 'room:swap', { memberId: tids[1] })).toEqual({ ok: true });
    await until(() => teams[1].notes.some((n) => n.text === 'P0 asked P1 to swap places'));
    expect(await send(teams[1], 'room:swapAnswer', { memberId: tids[0], accept: true })).toEqual({ ok: true });
    await until(() => teams[2].notes.some((n) => n.text === 'P0 and P1 swapped places'));
    expect([p0, p3].every((c) => c.state!.sides!.length === 2)).toBe(true);
  }, 60_000);
});
