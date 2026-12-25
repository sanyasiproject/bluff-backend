import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { PIN_TEXT, VOTE_ERROR_TEXT, type Announcement, type RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[]; kicked: unknown[] };
type Res = { ok: boolean; error?: string; code?: string; token?: string };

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

/** ip: a made-up client address (X-Forwarded-For), so PIN locks stay per test */
async function client(ip = '10.0.0.1'): Promise<Client> {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, auth: { games: ['ludo'] }, extraHeaders: { 'x-forwarded-for': ip } });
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

/** a host and others in one room */
async function lobby(names: string[], ip = '10.0.0.1') {
  const people = await Promise.all(names.map(() => client(ip)));
  const created = await send(people[0], 'room:create', { name: names[0] });
  for (const [i, p] of people.slice(1).entries()) expect(await send(p, 'room:join', { code: created.code, name: names[i + 1] })).toMatchObject({ ok: true });
  await until(() => people.every((p) => p.state?.players.length === names.length || (p.state?.players.length ?? 0) + (p.state?.watchers.length ?? 0) === names.length));
  return { people, code: created.code! };
}

describe('room PIN over sockets', () => {
  it('asks for the PIN, lets the right one in, never shows it to others, and rejoining needs none', async () => {
    const { people, code } = await lobby(['Host', 'Asha'], '10.1.0.1');
    const [host, asha] = people;
    expect(await send(asha, 'room:pin', { pin: '1234' })).toEqual({ ok: false, error: 'Only the host can do that' });
    expect(await send(host, 'room:pin', { pin: '12a4' })).toEqual({ ok: false, error: 'The PIN is 4 digits' });
    expect(await send(host, 'room:pin', { pin: '1234' })).toEqual({ ok: true });
    await until(() => asha.state?.locked === true && host.state?.pin === '1234');
    expect(asha.state!.pin).toBeNull();
    expect(asha.notes.some((n) => /locked the room with a PIN/.test(n.text))).toBe(true);

    const bina = await client('10.1.0.2');
    expect(await send(bina, 'room:join', { code, name: 'Bina' })).toEqual({ ok: false, error: PIN_TEXT.needed });
    expect(await send(bina, 'room:join', { code, name: 'Bina', pin: '9999' })).toEqual({ ok: false, error: PIN_TEXT.wrong });
    const joined = await send(bina, 'room:join', { code, name: 'Bina', pin: '1234' });
    expect(joined).toMatchObject({ ok: true });
    await until(() => bina.state?.players.length === 3);
    for (const c of [asha, bina]) expect(JSON.stringify(c.state)).not.toContain('1234');

    // a new connection takes the seat back with its token, no PIN
    bina.socket.disconnect();
    const again = await client('10.1.0.3');
    expect(await send(again, 'room:rejoin', { code, token: joined.token })).toEqual({ ok: true, code });
    await until(() => again.state?.meId !== undefined && again.state?.locked === true);

    expect(await send(host, 'room:pin', { pin: null })).toEqual({ ok: true });
    await until(() => asha.state?.locked === false);
    const chetan = await client('10.1.0.4');
    expect(await send(chetan, 'room:join', { code, name: 'Chetan' })).toMatchObject({ ok: true });
  });

  it('locks a network after 5 wrong PINs', async () => {
    const { people, code } = await lobby(['Host'], '10.2.0.1');
    expect(await send(people[0], 'room:pin', { pin: '4321' })).toEqual({ ok: true });
    const guesser = await client('10.2.0.9');
    for (let i = 0; i < 4; i++) expect(await send(guesser, 'room:join', { code, name: 'G', pin: `000${i}` })).toEqual({ ok: false, error: PIN_TEXT.wrong });
    expect(await send(guesser, 'room:join', { code, name: 'G', pin: '0009' })).toEqual({ ok: false, error: PIN_TEXT.locked });
    expect(await send(guesser, 'room:join', { code, name: 'G', pin: '4321' })).toEqual({ ok: false, error: PIN_TEXT.locked });
    // another network still gets in
    expect(await send(await client('10.2.0.10'), 'room:join', { code, name: 'Other', pin: '4321' })).toMatchObject({ ok: true });
  });
});

describe('remove vote over sockets', () => {
  it('passes in the lobby once the host approves: the target is removed and kept out for a while', async () => {
    const { people, code } = await lobby(['Host', 'Asha', 'Bina', 'Chetan'], '10.3.0.1');
    const [host, asha, bina, chetan] = people;
    const target = chetan.state!.meId;
    expect(await send(asha, 'room:voteRemove', { target })).toEqual({ ok: true });
    await until(() => host.state?.vote?.target === target);
    expect(host.state!.vote).toMatchObject({ by: asha.state!.meId, yes: 1, needed: 2, canVote: false, myVote: null });
    expect(asha.notes.some((n) => n.vote?.outcome === 'started')).toBe(true);
    expect(await send(chetan, 'room:vote', { yes: false })).toEqual({ ok: false, error: "You can't vote on your own removal" });
    expect(await send(bina, 'room:voteRemove', { target: asha.state!.meId })).toEqual({ ok: false, error: 'A vote is already running' });
    expect(await send(host, 'room:voteApprove', { yes: true })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.notWaiting });
    expect(await send(bina, 'room:vote', { yes: true })).toEqual({ ok: true });
    await until(() => host.state?.vote?.awaitingHost === true);
    expect(host.notes.some((n) => n.vote?.outcome === 'approve')).toBe(true);
    expect(await send(asha, 'room:voteApprove', { yes: true })).toEqual({ ok: false, error: 'Only the host can do that' });
    expect(await send(host, 'room:voteApprove', { yes: true })).toEqual({ ok: true });
    await until(() => chetan.kicked.length === 1 && host.state?.players.length === 3);
    expect(chetan.kicked[0]).toEqual({ code, vote: true, banMin: 10 });
    expect(host.state!.vote).toBeNull();
    expect(host.notes.find((n) => n.vote?.outcome === 'passed')?.text).toBe('The vote passed: Chetan was removed');
    // same network and name: kept out; the account-free guest under another name is a new person
    expect(await send(chetan, 'room:join', { code, name: 'Chetan' })).toMatchObject({ ok: false, error: expect.stringMatching(/voted out of this room/) });
  });

  it('fails when time runs out, then the same target waits', async () => {
    const { people } = await lobby(['Host', 'Asha', 'Bina', 'Chetan'], '10.4.0.1');
    const [host, asha, bina, chetan] = people;
    const target = chetan.state!.meId;
    expect(await send(host, 'room:voteRemove', { target })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.hostStarts });
    expect(await send(asha, 'room:voteRemove', { target })).toEqual({ ok: true });
    await until(() => host.notes.some((n) => n.vote?.outcome === 'failed'), VOTE_MS + 2000);
    expect(host.state!.vote).toBeNull();
    expect(host.state!.players).toHaveLength(4);
    expect(await send(bina, 'room:voteRemove', { target })).toMatchObject({ ok: false, error: expect.stringMatching(/just voted on/) });
  });

  it('the host is never voted out 1v1', async () => {
    const { people } = await lobby(['Host', 'Asha'], '10.5.0.1');
    expect(await send(people[0], 'room:addBot')).toEqual({ ok: true });
    expect(await send(people[1], 'room:voteRemove', { target: people[0].state!.meId })).toEqual({ ok: false, error: VOTE_ERROR_TEXT.hostNever });
  });

  it('mid-game on a casual table the target forfeits through the leaving path, and the game plays on', async () => {
    const { people } = await lobby(['Host', 'Asha', 'Bina'], '10.6.0.1');
    const [host, asha, bina] = people;
    expect(await send(host, 'room:config', { game: 'ludo', decks: 1, bluffRule: 'one', stake: 0, opts: { mode: 'quick' } })).toEqual({ ok: true });
    expect(await send(host, 'room:start')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'));
    const target = bina.state!.meId;
    // Asha is the only voter, so her yes goes straight to the host
    expect(await send(asha, 'room:voteRemove', { target })).toEqual({ ok: true });
    await until(() => host.state?.vote?.awaitingHost === true);
    expect(await send(host, 'room:voteApprove', { yes: true })).toEqual({ ok: true });
    await until(() => bina.kicked.length === 1 && host.notes.some((n) => n.forfeit?.reason === 'removed'));
    expect(bina.kicked[0]).toMatchObject({ vote: true, banMin: 10, forfeit: true });
    const forfeit = host.notes.find((n) => n.forfeit?.reason === 'removed')!;
    expect(forfeit.forfeit).toEqual({ playerId: target, name: 'Bina', reason: 'removed' });
    await until(() => host.state?.leftPlayers.some((l) => l.id === target) === true);
    expect(host.state!.phase).toBe('playing');
  });
});
