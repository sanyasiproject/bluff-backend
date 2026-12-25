// Guards against misuse: one network per IPv6 /64, an account's seat only for that account, flooding connections cut off, the chat list and chat pace, forgotten lobbies on a full server
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientIpOf, networkOf } from '../src/clientIp.js';
import { createBluffServer } from '../src/server.js';
import { coinServer, MONGO, open as openAs, send as ask, type CoinServer } from './coins-helpers.js';
import { CHAT_SLOW_TEXT, IDLE_ROOM_TEXT, ROOM_CHAT_LENGTH, SEAT_SLOW_TEXT, type RoomKickedEvent, type RoomMessage, type RoomView } from '../src/types.js';

type Ack = { ok: boolean; error?: string; code?: string; token?: string; messages?: RoomMessage[] };
interface Client {
  socket: Socket;
  state: RoomView | null;
  kicked: RoomKickedEvent[];
  gone: boolean;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what = 'condition', ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}
const send = (c: Client, event: string, payload: object = {}) => c.socket.timeout(4000).emitWithAck(event, payload) as Promise<Ack>;

describe('one network', () => {
  it('an IPv6 /64 counts as one address; IPv4 stays whole, also when written inside IPv6', () => {
    expect(networkOf('2401:4900:1c5a:9f01:aaaa:bbbb:cccc:dddd')).toBe(networkOf('2401:4900:1c5a:9f01::1'));
    expect(networkOf('2401:4900:1c5a:9f01::1')).not.toBe(networkOf('2401:4900:1c5a:9f02::1'));
    expect(networkOf('2401:0db8:0000:0001:0:0:0:1')).toBe('2401:db8:0:1::/64');
    expect(networkOf('::1')).toBe('0:0:0:0::/64');
    expect(networkOf('::ffff:10.1.2.3')).toBe('10.1.2.3');
    expect(networkOf('10.1.2.3')).toBe('10.1.2.3');
    expect(clientIpOf({ 'cf-connecting-ip': '2401:4900:1c5a:9f01:1:2:3:4' }, 'x')).toBe('2401:4900:1c5a:9f01::/64');
    expect(clientIpOf({ 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }, 'x')).toBe('9.9.9.9');
    expect(clientIpOf({}, 'unknown')).toBe('unknown');
  });
});

describe('guards over sockets', () => {
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const open: Client[] = [];
  const client = async (token?: string, ip = '10.9.0.1'): Promise<Client> => {
    const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false, auth: { ready: true, ...(token && { token }) }, extraHeaders: { 'x-forwarded-for': ip } });
    const c: Client = { socket, state: null, kicked: [], gone: false };
    socket.on('state', (s: RoomView) => (c.state = s));
    socket.on('room:kicked', (k: RoomKickedEvent) => c.kicked.push(k));
    socket.on('disconnect', () => (c.gone = true));
    open.push(c);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    return c;
  };
  beforeAll(async () => {
    server = createBluffServer({
      limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 200 },
    });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    open.forEach((c) => c.socket.disconnect());
    server.close();
  });

  it('the chat list is cut to the newest lines when the room is full of long ones', async () => {
    const a = await client();
    const made = await send(a, 'room:create', { name: 'Asha' });
    const room = server.rooms.get(made.code!);
    const me = a.state!.meId;
    for (let i = 0; i < 3; i++) room.addMessage(me, `short ${i}`, false, true);
    expect((await send(a, 'room:messages')).messages!.map((m) => m.text)).toEqual(['short 0', 'short 1', 'short 2']);
    for (let i = 0; i < 500; i++) room.addMessage(me, `${i}`.padEnd(ROOM_CHAT_LENGTH, 'x'), false, true);
    const { messages } = await send(a, 'room:messages');
    expect(messages!.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(64 * 1024);
    expect(messages!.length).toBeGreaterThan(100);
    expect(messages!.at(-1)!.text.startsWith('499')).toBe(true);
  });

  it('chat: five in a short while, then "wait"; seat moves the same after four', async () => {
    const [a, b] = [await client(undefined, '10.9.0.2'), await client(undefined, '10.9.0.3')];
    const made = await send(a, 'room:create', { name: 'Asha' });
    expect((await send(b, 'room:join', { code: made.code, name: 'Bina' })).ok).toBe(true);
    for (let i = 0; i < 5; i++) {
      expect(await send(b, 'room:say', { text: `hello ${i}` })).toMatchObject({ ok: true });
      await wait(720);
    }
    expect(await send(b, 'room:say', { text: 'one more' })).toEqual({ ok: false, error: CHAT_SLOW_TEXT });
    // someone else's count is their own
    expect(await send(a, 'room:say', { text: 'hi' })).toMatchObject({ ok: true });
    for (let i = 0; i < 4; i++) expect(await send(b, 'room:watch', { watching: i % 2 === 0 })).toEqual({ ok: true });
    expect(await send(b, 'room:watch', { watching: true })).toEqual({ ok: false, error: SEAT_SLOW_TEXT });
  }, 15_000);

  it('a full server closes the lobby nobody has touched for longest, never a busy one', async () => {
    const [old, busy, late] = [await client(undefined, '10.9.1.1'), await client(undefined, '10.9.1.2'), await client(undefined, '10.9.1.3')];
    const [oldRoom, busyRoom] = [await send(old, 'room:create', { name: 'Old' }), await send(busy, 'room:create', { name: 'Busy' })];
    server.rooms.get(oldRoom.code!).activeAt = Date.now() - 11 * 60_000;
    while (!server.rooms.full) server.rooms.create('Filler', null, '');
    const made = await send(late, 'room:create', { name: 'Late' });
    expect(made.ok).toBe(true);
    await until(() => old.kicked.length === 1, 'the old lobby to hear it');
    expect(old.kicked[0]).toEqual({ code: oldRoom.code, cup: IDLE_ROOM_TEXT });
    expect(() => server.rooms.get(oldRoom.code!)).toThrow();
    expect(server.rooms.get(busyRoom.code!).members).toHaveLength(1);
    // nothing idle is left: the next one hears that the server is busy
    expect(await send(await client(undefined, '10.9.1.4'), 'room:create', { name: 'More' })).toEqual({ ok: false, error: 'Server is busy, try again later' });
  });
});

describe.skipIf(!MONGO)("an account's seat", () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('abuse_seat');
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  it('opens only for that account, whoever knows its seat token; a guest seat still opens with its token', async () => {
    const [asha, ravi] = [await s.person('Asha'), await s.person('Ravi')];
    const made = await ask(asha, 'room:create', { name: 'Asha' });
    const seat = { code: made.code, token: made.token };
    const gone = { ok: false, error: 'Your seat in this room is gone' };
    const [stranger, again] = [await openAs(s.url, 'Guest', null, {}), await openAs(s.url, 'Asha', asha, { coins: true })];
    try {
      expect(await ask(stranger, 'room:rejoin', seat)).toEqual(gone);
      expect(await ask(ravi, 'room:rejoin', seat)).toEqual(gone);
      // those tries did not throw the owner out
      expect(asha.socket.connected).toBe(true);
      expect(s.server.rooms.get(made.code!).members[0].socketId).toBe(asha.socket.id);
      expect(await ask(again, 'room:rejoin', seat)).toEqual({ ok: true, code: made.code });
      // a guest's own seat works as before
      const mine = await ask(stranger, 'room:create', { name: 'Gita' });
      const other = await openAs(s.url, 'Gita', null, {});
      expect(await ask(other, 'room:rejoin', { code: mine.code, token: mine.token })).toEqual({ ok: true, code: mine.code });
      other.socket.disconnect();
    } finally {
      stranger.socket.disconnect();
      again.socket.disconnect();
    }
  });
});

describe('flooding', () => {
  it('a connection far past the limit is cut; a network cut three times waits before it can connect again', async () => {
    const server = createBluffServer({ limits: { connectionsPerIp: 200 } });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
    const dial = (ip: string) => connect(url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { 'x-forwarded-for': ip } });
    const sockets: Socket[] = [];
    try {
      for (let round = 0; round < 3; round++) {
        const s = dial('10.8.0.1');
        sockets.push(s);
        await new Promise<void>((resolve, reject) => (s.once('connect', () => resolve()), s.once('connect_error', reject)));
        let gone = false;
        s.on('disconnect', () => (gone = true));
        // a person never gets here: 30 fast taps only hear "too fast"
        const calm = (await Promise.all(Array.from({ length: 60 }, () => s.timeout(4000).emitWithAck('room:ready', { ready: true }) as Promise<Ack>))).filter((r) => r.error === 'Too fast, slow down');
        expect(calm.length).toBeGreaterThan(0);
        expect(gone).toBe(false);
        for (let i = 0; i < 200; i++) s.emit('room:ready', { ready: true });
        await until(() => gone, 'the flooding connection to be cut');
      }
      const refused = await new Promise<string>((resolve) => {
        const s = dial('10.8.0.1');
        sockets.push(s);
        s.once('connect', () => resolve('connected'));
        s.once('connect_error', (err) => resolve(err.message));
      });
      expect(refused).toBe('Too many connections from your network');
      // another network is not touched
      const other = dial('10.8.0.2');
      sockets.push(other);
      await new Promise<void>((resolve, reject) => (other.once('connect', () => resolve()), other.once('connect_error', reject)));
    } finally {
      sockets.forEach((s) => s.disconnect());
      server.close();
    }
  }, 20_000);
});
