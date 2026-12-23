// Cups end to end over sockets and HTTP (needs MongoDB): make, join, start, play match rooms, results, the champion's trophy.
import { io as connect } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import type { CupCard, MyCupsResponse, PublicUser } from '../src/types.js';
import { cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_socket_${Date.now()}`;

describe.skipIf(!MONGO)('cups over sockets', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const players: Player[] = [];
  let n = 0;
  const join = async (name: string) => {
    const p = await player(url, server.app, `${name.toLowerCase()}${++n}`, name);
    players.push(p);
    return p;
  };

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
  }, 60_000);

  it('guests are asked to log in; a server without accounts has no cups', async () => {
    const guest = connect(url, { transports: ['websocket'], forceNew: true });
    await new Promise<void>((r) => guest.once('connect', () => r()));
    expect((await send(guest, 'cup:create', { settings: cupRules() })).error).toBe('Log in to play cups');
    guest.disconnect();
    const bare = createBluffServer({});
    await new Promise<void>((r) => bare.httpServer.listen(0, r));
    const s = connect(`http://localhost:${(bare.httpServer.address() as AddressInfo).port}`, { transports: ['websocket'], forceNew: true });
    await new Promise<void>((r) => s.once('connect', () => r()));
    expect((await send(s, 'cup:open', { code: 'ABCDE' })).error).toBe('Cups need accounts on this server');
    expect((await request(bare.app).get('/api/cups/ABCDE')).status).toBe(503);
    s.disconnect();
    bare.close();
  }, 30_000);

  it('refuses bad settings with a plain reason', async () => {
    const a = await join('Asha');
    expect((await send(a, 'cup:create', { settings: cupRules({ name: '  ' }) })).error).toBe('Give your cup a name');
    expect((await send(a, 'cup:create', { settings: cupRules({ format: 'nope' as never }) })).error).toBe('Pick knockout, points table, groups or an open cup');
    expect((await send(a, 'cup:create', { settings: { ...cupRules(), games: { mode: 'one', list: [{ game: 'rmcs' }] } } })).error).toContain('Raja Mantri');
    expect((await send(a, 'cup:create', {})).error).toBeTruthy();
  }, 30_000);

  it('a knockout of 3: free pass, semi-final, final; the champion gets the trophy and everyone a cup played', async () => {
    const a = await join('Aarav');
    const b = await join('Bina');
    const c = await join('Chetan');
    const cup = await lobby(a, [b, c], cupRules({ draw: 'host', name: 'Diwali Cup' }));
    expect(cup.entrants.map((e) => e.id)).toEqual([a.id, b.id, c.id]);
    expect((await send(b, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).error).toBe('Only the host can do that');
    expect((await send(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    let now = await fresh(a, cup.code);
    expect(now.status).toBe('running');
    const semi = matchOf(now, b.id, c.id);
    expect(semi.status).toBe('ready');
    await until(() => b.readies.some((r) => r.match.id === semi.id) && c.readies.some((r) => r.match.id === semi.id), 3000, 'cup:ready');
    // the bye's side waits for the final
    expect(a.readies.length).toBe(0);
    const pb = await send(b, 'cup:play', { id: cup.id, match: semi.id });
    expect(pb.error).toBeUndefined();
    const pc = await send(c, 'cup:play', { id: cup.id, match: semi.id });
    expect(pc.code).toBe(pb.code);
    await until(() => b.state?.phase === 'playing' && c.state?.phase === 'playing', 3000, 'auto start');
    expect(b.state?.cupMatch?.matchId).toBe(semi.id);
    expect(b.state?.strict).toBe(true);
    // a cup room's seats belong to the cup
    expect((await send(b, 'room:addBot')).error).toBe('This is a cup match: the cup decides who plays');
    // Stop in a cup room is your own forfeit: Bina loses
    expect((await send(b, 'room:lobby')).ok).toBe(true);
    await until(() => c.state?.phase === 'over', 3000, 'game over');
    await until(() => a.readies.length > 0, 3000, 'final ready');
    now = await fresh(a, cup.code);
    expect(now.matches.find((m) => m.id === semi.id)?.result?.places[0]).toEqual([c.id]);
    const fin = now.matches.find((m) => m.label === 'Final')!;
    expect(fin.status).toBe('ready');
    expect(c.state?.cupMatch?.decided).toBe('Chetan beat Bina');
    const pa = await send(a, 'cup:play', { id: cup.id, match: fin.id });
    expect(pa.error).toBeUndefined();
    expect((await send(c, 'cup:play', { id: cup.id, match: fin.id })).code).toBe(pa.code);
    await until(() => a.state?.phase === 'playing' && a.state.code === pa.code, 3000, 'final start');
    expect((await send(c, 'room:lobby')).ok).toBe(true);
    await until(() => a.cup?.status === 'done', 3000, 'cup done');
    expect(a.cup?.championId).toBe(a.id);
    expect(a.cup?.podium[0]).toEqual([a.id]);
    // stats and the trophy are written once, in the background
    const meOf = async (p: Player) => (await request(server.app).get('/api/me').set('Authorization', `Bearer ${p.token}`)).body.user as PublicUser;
    let me = await meOf(a);
    for (let i = 0; i < 100 && (me.stats.cupsWon ?? 0) < 1; i++) {
      await wait(20);
      me = await meOf(a);
    }
    expect(me.stats.cupsWon).toBe(1);
    expect(me.stats.cupsPlayed).toBe(1);
    expect(me.trophies?.[0]).toMatchObject({ cupId: cup.id, name: 'Diwali Cup', trophy: 'gold', format: 'knockout', sides: 3, teams: false, partner: null });
    // a knockout of 3 won with one match (the bye doesn't count): 3 + 2 × 1 = 5, Bronze
    expect(me.trophies?.[0]).toMatchObject({ kind: 'knockout', tier: 'bronze', players: 3, wins: 1 });
    expect(me.stats.cupKinds).toEqual({ knockout: 1 });
    const bUser = await meOf(b);
    expect(bUser.stats.cupsPlayed).toBe(1);
    expect(bUser.stats.cupsWon ?? 0).toBe(0);
    expect(bUser.trophies).toEqual([]);
    // my cups and the public card
    const mine = (await request(server.app).get('/api/me/cups').set('Authorization', `Bearer ${a.token}`)).body as MyCupsResponse;
    expect(mine.cups[0]).toMatchObject({ code: cup.code, status: 'done', mine: 'champion', championName: 'Aarav', sides: 3, kind: 'knockout' });
    expect(mine.trophies.length).toBe(1);
    const card = (await request(server.app).get(`/api/cups/${cup.code}`)).body as CupCard;
    expect(card).toMatchObject({ code: cup.code, name: 'Diwali Cup', hostName: 'Aarav', mine: null, status: 'done' });
    // first names only: the link's page shows them to anyone with the code
    expect(card.people).toEqual(['Aarav', 'Bina', 'Chetan'].map((name) => ({ name, avatar: null })));
    expect(JSON.stringify(card)).not.toContain(a.username);
    expect((await request(server.app).get('/api/cups/ZZZZZ')).status).toBe(404);
  }, 30_000);
});
