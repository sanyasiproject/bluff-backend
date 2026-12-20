import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import type { Card, GameKind, RoomView } from '../src/types.js';

type Client = { socket: Socket; state: RoomView | null };
type Res = { ok: boolean; error?: string; code?: string };

let server: ReturnType<typeof createBluffServer>;
let url = '';
const opened: Client[] = [];

beforeAll(async () => {
  server = createBluffServer({ limits: { createsPerIp: 10_000, liveRoomsPerIp: 10_000 }, botSpeed: 0.004 });
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  opened.forEach((c) => c.socket.disconnect());
  server.close();
});

async function client(): Promise<Client> {
  const c: Client = { socket: connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true } }), state: null };
  c.socket.on('state', (s: RoomView) => (c.state = s));
  await new Promise<void>((resolve) => c.socket.once('connect', () => resolve()));
  opened.push(c);
  return c;
}

/** the per-player rate limit can refuse a machine-fast move: wait a moment and send it again */
async function send(c: Client, event: string, payload: object = {}): Promise<Res> {
  for (let i = 0; ; i++) {
    const res: Res = await c.socket.timeout(2000).emitWithAck(event, payload);
    if (res.error !== 'Too fast, slow down' || i >= 15) return res;
    await new Promise((r) => setTimeout(r, 300 + 100 * i));
  }
}

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** something that changes with every move, so a move can wait for its answer */
const moment = (v: RoomView) => `${v.phase}|${v.turnId}|${v.crazy7?.last?.id ?? ''}|${v.rang?.last?.id ?? ''}|${v.lastPlay?.id ?? ''}|${v.pileCount}|${v.hand.length}`;

/** the person's simple, legal move on their turn */
async function myMove(c: Client): Promise<void> {
  const v = c.state!;
  if (v.config.game === 'crazy7') {
    const x = v.crazy7!;
    if (x.auto) return;
    if (x.canCall) await send(c, 'c7:call');
    const res = x.playable.length > 0 ? await send(c, 'c7:play', { cardId: x.playable[0] }) : x.canPass ? await send(c, 'c7:pass') : await send(c, 'c7:pick');
    expect(res.error ?? 'ok').toBe('ok');
    return;
  }
  if (v.config.game === 'rang') {
    const x = v.rang!;
    if (x.auto) return;
    if (x.canCall) await send(c, 'rang:call');
    let res: Res;
    if (x.canChallenge) res = await send(c, 'rang:challenge');
    else if (x.playable.length > 0) {
      const card = x.hand.find((k) => k.id === x.playable[0])!;
      res = await send(c, 'rang:play', { cardId: card.id, color: card.color === null ? 'green' : undefined });
    } else res = x.canPass ? await send(c, 'rang:pass') : await send(c, 'rang:pick');
    expect(res.error ?? 'ok').toBe('ok');
    return;
  }
  // Bluff, played honestly: real cards of the round's rank, else pass, else one card
  const rank = v.roundRank;
  const real = rank ? v.hand.filter((x) => x.rank === rank) : [];
  if (rank && real.length === 0 && v.lastPlay) {
    await send(c, 'game:pass');
    return;
  }
  const cards: Card[] = rank ? (real.length > 0 ? real : [v.hand[0]]) : v.hand.filter((x) => x.rank === v.hand[0].rank);
  await send(c, 'game:play', { cardIds: cards.map((x) => x.id), rank: rank ? undefined : cards[0].rank });
}

/** one person and bots up to `seats`, playing the whole game */
async function playWithBots(game: GameKind, seats: number) {
  const me = await client();
  expect(await send(me, 'room:create', { name: 'Asha' })).toMatchObject({ ok: true });
  expect(await send(me, 'room:config', { game, decks: 1, bluffRule: 'one', stake: 0 })).toEqual({ ok: true });
  for (let i = 1; i < seats; i++) expect(await send(me, 'room:addBot')).toEqual({ ok: true });
  if (seats === 8) expect(await send(me, 'room:addBot')).toEqual({ ok: false, error: 'All 8 seats are taken' });
  await until(() => me.state!.players.length === seats);
  expect(await send(me, 'room:start')).toEqual({ ok: true });
  await until(() => me.state!.phase === 'playing');
  const start = me.state!;
  expect(start.players).toHaveLength(seats);
  // two decks from 6 players on, though the room says one
  expect(start.config.decks).toBe(2);
  // Bluff deals all 104, the first seats one more; only a play of my own changes my hand
  const seat = start.players.findIndex((p) => p.id === start.meId);
  if (game === 'bluff') expect(start.hand).toHaveLength(Math.floor(104 / seats) + (seat < 104 % seats ? 1 : 0));
  const end = Date.now() + 80_000;
  while (me.state!.phase === 'playing' && Date.now() < end) {
    const v = me.state!;
    if (v.turnId === v.meId) {
      const was = moment(v);
      await myMove(me);
      await until(() => moment(me.state!) !== was, 10_000).catch(() => {});
    } else await new Promise((r) => setTimeout(r, 5));
  }
  expect(me.state!.phase).toBe('over');
  return me.state!;
}

describe('card games at 6 and 8 seats over sockets', () => {
  for (const game of ['bluff', 'crazy7', 'rang'] as GameKind[]) {
    for (const seats of [6, 8]) {
      it(`${game}: a person and bots fill a casual room to ${seats} and finish the game`, async () => {
        const over = await playWithBots(game, seats);
        expect(over.players).toHaveLength(seats);
        expect(over.config.decks).toBe(2);
      }, 90_000);
    }
  }
});
