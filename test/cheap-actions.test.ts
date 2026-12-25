import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountInfo } from '../src/models.js';
import { DEFAULT_ROOM_LIMITS, RoomManager } from '../src/rooms.js';
import { registerHandlers } from '../src/socket.js';
import { SEAT_SLOW_TEXT, type RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null; states: number };
type Res = { ok: boolean; error?: string; code?: string; token?: string };

let io: Server;
let rooms: RoomManager;
let stop: () => void;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  const http = createServer();
  io = new Server(http);
  rooms = new RoomManager({ ...DEFAULT_ROOM_LIMITS, createsPerIp: 10_000, liveRoomsPerIp: 10_000 });
  const handlers = registerHandlers(io, rooms, {
    // any token is an account of that name
    resolveUser: async (t) => ({ id: `u-${t}`, username: t, displayName: t[0].toUpperCase() + t.slice(1) }),
    getAccounts: async (ids) => new Map(ids.map((id) => [id, { coins: 1000, level: 50, avatar: null, habits: null } as unknown as AccountInfo])),
  });
  stop = handlers.stop;
  await new Promise<void>((resolve) => http.listen(0, resolve));
  url = `http://localhost:${(http.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  stop();
  void io.close();
});

async function client(token: string): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { token, ready: true } }), state: null, states: 0 };
  c.socket.on('state', (s: RoomView) => {
    c.state = s;
    c.states++;
  });
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

const send = (c: Client, event: string, payload: object = {}): Promise<Res> => c.socket.timeout(2000).emitWithAck(event, payload);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(10);
  }
}

let n = 0;
/** a lobby of two accounts: the host and one more player */
async function lobby() {
  const id = ++n;
  const [host, other] = [await client(`asha${id}`), await client(`ravi${id}`)];
  const { code } = await send(host, 'room:create', {});
  expect((await send(other, 'room:join', { code })).ok).toBe(true);
  await until(() => host.state?.players.length === 2 && other.state?.players.length === 2);
  return { host, other, code: code!, room: rooms.get(code!) };
}
const slow = { ok: false, error: SEAT_SLOW_TEXT };

describe('small actions that send the room to everyone have a limit per person (item 52)', () => {
  it('room:ready: ready and not ready a few times is fine, the 9th in 10 s is refused, and only for that person', async () => {
    const { host, other, room } = await lobby();
    // honest use: on, off, on, off, on, off
    for (let i = 0; i < 6; i++) expect(await send(other, 'room:ready', { ready: i % 2 === 0 })).toEqual({ ok: true });
    expect(await send(other, 'room:ready', { ready: true })).toEqual({ ok: true });
    expect(await send(other, 'room:ready', { ready: false })).toEqual({ ok: true });
    const seen = host.states;
    expect(await send(other, 'room:ready', { ready: true })).toEqual(slow);
    expect(await send(other, 'room:ready', { ready: true })).toEqual(slow);
    // refused before anything changed or went out
    expect(room.members[1].ready).toBe(false);
    await wait(60);
    expect(host.states).toBe(seen);
    // another person's own count is untouched, and so are this person's other actions
    expect(await send(host, 'room:watchTalk', { on: false })).toEqual({ ok: true });
    expect(await send(other, 'voice:live', { on: true, mic: true })).toMatchObject({ ok: true });
  });

  it('voice:live: mic on and off a few times is fine; past the limit turning on is refused but turning off always works', async () => {
    const { host, other, room } = await lobby();
    const id = other.state!.meId;
    // honest use: join with the mic, mute, unmute, mute, unmute, leave, join again
    for (const p of [{ on: true, mic: true }, { on: true, mic: false }, { on: true, mic: true }, { on: true, mic: false }, { on: true, mic: true }, { on: false }, { on: true, mic: true }]) {
      expect(await send(other, 'voice:live', p)).toMatchObject({ ok: true });
    }
    expect(await send(other, 'voice:live', { on: true, mic: false })).toMatchObject({ ok: true });
    expect(room.isLive(id)).toBe(true);
    expect(await send(other, 'voice:live', { on: true, mic: true })).toEqual(slow);
    expect(room.micOn(id)).toBe(false);
    // off is never refused, and the room hears it because it changed something
    expect(await send(other, 'voice:live', { on: false })).toMatchObject({ ok: true });
    expect(room.isLive(id)).toBe(false);
    await until(() => host.state?.players.find((p) => p.id === id)?.live === false);
    // off again changes nothing: still answered, but nothing is sent to anyone
    const seen = host.states;
    expect(await send(other, 'voice:live', { on: false })).toMatchObject({ ok: true });
    await wait(60);
    expect(host.states).toBe(seen);
  });

  it('room:pin and room:watchTalk: the host’s 9th in 10 s is refused', async () => {
    const { host, room } = await lobby();
    for (let i = 0; i < 8; i++) expect(await send(host, 'room:pin', { pin: i % 2 === 0 ? '1234' : null })).toEqual({ ok: true });
    expect(await send(host, 'room:pin', { pin: '9999' })).toEqual(slow);
    expect(room.pin).toBeNull();
    for (let i = 0; i < 8; i++) expect(await send(host, 'room:watchTalk', { on: i % 2 === 1 })).toEqual({ ok: true });
    expect(await send(host, 'room:watchTalk', { on: false })).toEqual(slow);
    expect(room.watchTalk).toBe(true);
  });

  it('ludo:look and game:looks: only changes count; past the limit the pick is kept and goes out with the room’s next change', async () => {
    const { host, other, room } = await lobby();
    expect(await send(host, 'room:config', { decks: 1, bluffRule: 'one', game: 'ludo' })).toEqual({ ok: true });
    const me = room.members[1];
    const base = { ...me.ludoLook };
    // the same look again and again never counts: nothing changes, nothing is sent
    for (let i = 0; i < 12; i++) expect(await send(other, 'ludo:look', base)).toEqual({ ok: true });
    // eight real changes pass (a person trying dice out)
    const DICE = ['ruby', 'neon', 'gold', 'jade', 'ivory', 'ruby', 'neon', 'gold'];
    for (const dice of DICE) expect(await send(other, 'ludo:look', { ...base, dice })).toEqual({ ok: true });
    await until(() => host.state?.players.find((p) => p.id === me.id)?.ludoLook?.dice === 'gold');
    const seen = host.states;
    expect(await send(other, 'ludo:look', { ...base, dice: 'jade' })).toEqual(slow);
    // the pick is kept all the same, only the push to everyone is held back
    expect(me.ludoLook.dice).toBe('jade');
    await wait(60);
    expect(host.states).toBe(seen);
    // the room's next change carries it
    expect(await send(host, 'room:watchTalk', { on: false })).toEqual({ ok: true });
    await until(() => host.state?.players.find((p) => p.id === me.id)?.ludoLook?.dice === 'jade');

    // game:looks: its own count, and a call that changes nothing in this room's game is free
    for (let i = 0; i < 12; i++) expect(await send(other, 'game:looks', {})).toEqual({ ok: true });
  });
});
