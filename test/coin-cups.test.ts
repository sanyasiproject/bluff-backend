// Cup matches never cost coins to play, whatever their game costs; messages in a match room do (MongoDB)
import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { UserDoc } from '../src/db/documents.js';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import { COIN_TEXT } from '../src/types.js';
import { admin, cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';
import './no-rescue.js';

const DB = `bluff_test_coin_cups_${Date.now()}`;

describe.skipIf(!MONGO)('coins in cup match rooms', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let mongo: MongoClient;
  const players: Player[] = [];

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
    mongo = new MongoClient(MONGO!);
    await mongo.connect();
  }, 60_000);
  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await mongo?.close();
    await dropDb(DB);
  }, 60_000);

  const users = () => mongo.db(DB).collection<UserDoc>('users');
  const join = async (username: string, name: string) => {
    const p = await player(url, server.app, username, name, undefined, { coins: true });
    await users().updateOne({ _id: new ObjectId(p.id) }, { $set: { coins: 1000 } });
    players.push(p);
    return p;
  };
  const coinsOf = async (p: Player) => (await users().findOne({ _id: new ObjectId(p.id) }))!.coins;

  it('both games of a match are free, their room shows no price and hears no price change; an emoji costs as anywhere', async () => {
    const put = await admin(server.app, 'coin_cup_boss');
    await put({ coins: { fixed: { uttt: 200 } } }).expect(200);
    const take = vi.spyOn(store.gameFees, 'take');
    // the host has the free pass, the other two meet in the semi-final
    const [host, a, b] = [await join('coin_cup_h', 'Host'), await join('coin_cup_a', 'Asha'), await join('coin_cup_b', 'Ravi')];
    const notes: string[] = [];
    a.socket.on('announce', (n: { text: string }) => notes.push(n.text));
    const cup = await lobby(host, [a, b], cupRules({ bestOf: 3, draw: 'host' }));
    expect((await send(host, 'cup:seeds', { id: cup.id, order: [host.id, a.id, b.id] })).ok).toBe(true);
    expect((await send(host, 'cup:start', { id: cup.id })).error).toBeUndefined();
    const match = matchOf(await fresh(a, cup.code), a.id, b.id);
    for (const p of [a, b]) expect((await send(p, 'cup:play', { id: cup.id, match: match.id })).error).toBeUndefined();
    await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing', 5000, 'the first game');
    const code = a.state!.code;
    expect('fee' in a.state! || 'fee' in b.state!).toBe(false);

    await put({ coins: { fixed: { uttt: 900 } } }).expect(200);
    expect(await send(a, 'chat:send', { kind: 'reaction', index: 0 })).toEqual({ ok: true, coins: 990 });
    // Ravi gives up the first game; the next one starts by itself
    expect((await send(b, 'room:lobby')).ok).toBe(true);
    await until(() => (a.state?.cupMatch?.score ?? []).some((x) => x.wins === 1), 5000, 'the first result');
    await until(() => a.state?.phase === 'playing' && a.state.code === code, 5000, 'the second game');
    await wait(50);
    expect(take).not.toHaveBeenCalled();
    take.mockRestore();
    expect(server.rooms.get(code).feePaid.size).toBe(0);
    expect(notes.some((t) => t.includes('🪙') || t === COIN_TEXT.back(200))).toBe(false);
    expect('fee' in a.state!).toBe(false);
    expect([await coinsOf(a), await coinsOf(b)]).toEqual([990, 1000]);
  }, 30_000);
});
