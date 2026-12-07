import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MemberAccount } from '../src/models.js';
import { Room } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, WATCH_TALK_TEXT, type Announcement, type RoomMessage, type RoomView } from '../src/types.js';

const account = (name: string): MemberAccount => ({
  userId: `user-${name}`,
  username: name.toLowerCase(),
  coins: 1000,
  level: 1,
  stats: null,
  avatar: null,
  back: DEFAULT_CARD_BACK,
  table: DEFAULT_TABLE_THEME,
  habits: null,
});

describe('watcher talk (room)', () => {
  it('on by default; only the host switches it; muting drops watchers from voice at once, players stay', () => {
    const r = new Room('TALK');
    const host = r.addMember('Asha', account('Asha'));
    const ravi = r.addMember('Ravi', account('Ravi'));
    const meena = r.addMember('Meena', account('Meena'), true);
    for (const m of [host, ravi, meena]) m.socketId = `s-${m.id}`;
    expect(r.view(meena.id).watchTalk).toBe(true);
    r.setLive(meena.id, true, true);
    r.setLive(ravi.id, true);
    expect(r.view(host.id).watchers.find((w) => w.id === meena.id)).toMatchObject({ live: true, mic: true });
    expect(() => r.setWatchTalk(ravi.id, false)).toThrow('Only the host can do that');
    expect(r.setWatchTalk(host.id, false)).toBe(true);
    expect(r.setWatchTalk(host.id, false)).toBe(false);
    expect(r.isLive(meena.id)).toBe(false);
    expect(r.isLive(ravi.id)).toBe(true);
    expect(r.view(host.id)).toMatchObject({ watchTalk: false });
    expect(r.view(host.id).watchers[0]).toMatchObject({ live: false, mic: false });
    expect(() => r.setLive(meena.id, true)).toThrow(WATCH_TALK_TEXT.refused);
    expect(() => r.assertCanTalk(meena.id)).toThrow(WATCH_TALK_TEXT.refused);
    expect(() => r.assertCanTalk(ravi.id)).not.toThrow();
    // back on: they turn voice on again themselves
    r.setWatchTalk(host.id, true);
    expect(r.isLive(meena.id)).toBe(false);
    r.setLive(meena.id, true);
    expect(r.isLive(meena.id)).toBe(true);
  });

  it('mid-game, people not in the game are watchers too', () => {
    const r = new Room('TALK2');
    const host = r.addMember('Asha', account('Asha'));
    const ravi = r.addMember('Ravi', account('Ravi'));
    for (const m of [host, ravi]) m.socketId = `s-${m.id}`;
    r.start(host.id);
    const late = r.addMember('Late', account('Late'));
    late.socketId = 's-late';
    r.setWatchTalk(host.id, false);
    expect(() => r.assertCanTalk(late.id)).toThrow(WATCH_TALK_TEXT.refused);
    expect(() => r.assertCanTalk(ravi.id)).not.toThrow();
    r.setWatchTalk(host.id, true);
    expect(() => r.assertCanTalk(late.id)).not.toThrow();
  });
});

type Client = { socket: Socket; state: RoomView | null; notes: Announcement[]; msgs: RoomMessage[]; chats: unknown[]; throws: unknown[] };
type Res = { ok: boolean; error?: string; code?: string };

let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000, connectionsPerIp: 1_000 }, botSpeed: 0.01 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, extraHeaders: { 'x-forwarded-for': '10.30.0.1' } });
  const c: Client = { socket, state: null, notes: [], msgs: [], chats: [], throws: [] };
  socket.on('state', (s: RoomView) => (c.state = s));
  socket.on('announce', (n: Announcement) => c.notes.push(n));
  socket.on('room:msg', (m: RoomMessage) => c.msgs.push(m));
  socket.on('chat', (m: unknown) => c.chats.push(m));
  socket.on('throw', (m: unknown) => c.throws.push(m));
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

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('watcher talk over sockets', () => {
  it('host-only switch with a room note; muted watchers are refused, players never; on again lets them talk', async () => {
    const [host, ravi, wani] = [await client(), await client(), await client()];
    const { code } = await send(host, 'room:create', { name: 'Asha' });
    expect((await send(ravi, 'room:join', { code, name: 'Ravi' })).ok).toBe(true);
    expect((await send(wani, 'room:join', { code, name: 'Wani', watch: true })).ok).toBe(true);
    await until(() => host.state?.watchers.length === 1 && host.state.players.length === 2);
    expect(host.state!.watchTalk).toBe(true);

    // on by default: a watcher may chat
    expect(await send(wani, 'room:say', { text: 'hello' })).toEqual({ ok: true });
    await until(() => host.msgs.some((m) => m.text === 'hello'));

    expect(await send(ravi, 'room:watchTalk', { on: false })).toEqual({ ok: false, error: 'Only the host can do that' });
    expect(await send(host, 'room:watchTalk', { on: 'no' })).toMatchObject({ ok: false });
    expect(await send(host, 'room:watchTalk', { on: false })).toEqual({ ok: true });
    await until(() => wani.state?.watchTalk === false);
    await until(() => wani.notes.some((n) => n.text === WATCH_TALK_TEXT.off('Asha') && n.kind === 'room'));

    const raviId = ravi.state!.meId;
    await pause(750);
    expect(await send(wani, 'room:say', { text: 'still here' })).toEqual({ ok: false, error: WATCH_TALK_TEXT.refused });
    expect(await send(wani, 'chat:send', { kind: 'reaction', index: 0 })).toEqual({ ok: false, error: WATCH_TALK_TEXT.refused });
    expect(await send(wani, 'chat:throw', { to: raviId, index: 0 })).toEqual({ ok: false, error: WATCH_TALK_TEXT.refused });
    expect(await send(wani, 'voice:live', { on: true })).toMatchObject({ ok: false, error: WATCH_TALK_TEXT.refused });
    // players are never muted
    expect(await send(ravi, 'room:say', { text: 'players talk' })).toEqual({ ok: true });

    expect(await send(host, 'room:watchTalk', { on: true })).toEqual({ ok: true });
    await until(() => wani.state?.watchTalk === true);
    expect(host.notes.some((n) => n.text === WATCH_TALK_TEXT.on('Asha'))).toBe(true);
    expect(await send(wani, 'room:say', { text: 'back again' })).toEqual({ ok: true });
    await pause(750);
    expect(await send(wani, 'chat:throw', { to: raviId, index: 0 })).toEqual({ ok: true });
    await until(() => ravi.throws.length === 1);
  });
});
