// Who sees live state (needs MongoDB): friend requests show none, a cup's page shows it to its people only; the friends list and search limits.
import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { friendRoutes } from '../src/http/routes/friends.js';
import { Presence } from '../src/presence.js';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import type { CupView, FriendsResponse, FriendView } from '../src/types.js';
import { befriend, cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_live_privacy_${Date.now()}`;

describe.skipIf(!MONGO)('live state is for friends and for a cup\'s own people', () => {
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
  const bearer = (p: Player) => ({ Authorization: `Bearer ${p.token}` });
  const friendsOf = async (p: Player) => (await request(server.app).get('/api/friends').set(bearer(p))).body as FriendsResponse;
  const ask = (from: Player, to: Player) => request(server.app).post('/api/friends/request').set(bearer(from)).send({ username: to.username }).expect(200);
  const QUIET: Partial<FriendView> = { online: false, lastSeen: null, inRoom: null, roomPhase: null };

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
  }, 60_000);

  it('a friend request, either way, shows nothing live; an accepted friend does', async () => {
    const [me, asked, asker, friend] = [await join('Mira'), await join('Asha'), await join('Kabir'), await join('Farah')];
    await ask(me, asked);
    await ask(asker, me);
    await befriend(server.app, me, friend);
    // all three are online and each sits in a room of their own
    for (const p of [asked, asker, friend]) expect((await send(p, 'room:create', {})).ok).toBe(true);

    const mine = await friendsOf(me);
    expect(mine.outgoing).toHaveLength(1);
    expect(mine.outgoing[0]).toMatchObject({ id: asked.id, ...QUIET });
    expect(mine.incoming).toHaveLength(1);
    expect(mine.incoming[0]).toMatchObject({ id: asker.id, ...QUIET });
    expect(mine.friends).toHaveLength(1);
    expect(mine.friends[0]).toMatchObject({ id: friend.id, online: true, lastSeen: null, inRoom: 'other', roomPhase: 'lobby' });

    // the other side of each request sees no more about me
    expect((await send(me, 'room:create', {})).ok).toBe(true);
    expect((await friendsOf(asked)).incoming[0]).toMatchObject({ id: me.id, ...QUIET });
    expect((await friendsOf(asker)).outgoing[0]).toMatchObject({ id: me.id, ...QUIET });

    // once they say yes, it shows
    await request(server.app).post(`/api/friends/${me.id}/accept`).set(bearer(asked)).expect(204);
    const now = await friendsOf(me);
    expect(now.outgoing).toHaveLength(0);
    expect(now.friends.find((f) => f.id === asked.id)).toMatchObject({ online: true, inRoom: 'other', roomPhase: 'lobby' });
  }, 30_000);

  it('a friend request tells nothing after they go offline either', async () => {
    const [me, asked, pal] = [await join('Nitin'), await join('Ojas'), await join('Pari')];
    await ask(me, asked);
    await befriend(server.app, pal, asked);
    asked.socket.disconnect();
    // their friend sees them gone, with the time
    let seen: FriendView | undefined;
    for (let i = 0; i < 200 && seen?.online !== false; i++) seen = (await friendsOf(pal)).friends[0];
    expect(seen).toMatchObject({ id: asked.id, online: false });
    expect(seen!.lastSeen).not.toBeNull();
    expect((await friendsOf(me)).outgoing[0]).toMatchObject({ id: asked.id, ...QUIET });
  }, 30_000);

  it("a cup's page: its host and entrants see who is online, someone with only the code does not", async () => {
    const [host, entrant, away, stranger] = [await join('Hema'), await join('Eshan'), await join('Anu'), await join('Sunil')];
    const cup = await lobby(host, [entrant, away], cupRules());
    const onlineIn = (v: CupView) => v.entrants.filter((e) => e.online).map((e) => e.id).sort();
    const here = [host.id, entrant.id, away.id].sort();

    // opening the page
    expect(onlineIn((await send(host, 'cup:open', { code: cup.code })).cup!)).toEqual(here);
    expect(onlineIn((await send(entrant, 'cup:open', { code: cup.code })).cup!)).toEqual(here);
    const seen = (await send(stranger, 'cup:open', { code: cup.code })).cup!;
    expect(seen.entrants.map((e) => e.id).sort()).toEqual(here);
    expect(onlineIn(seen)).toEqual([]);

    // the live updates that follow: a change in the lobby goes to all three followers
    for (const p of [host, entrant, stranger]) p.updates.length = 0;
    expect((await send(host, 'cup:settings', { id: cup.id, settings: cupRules({ maxSides: 6 }) })).ok).toBe(true);
    await until(() => [host, entrant, stranger].every((p) => p.updates.some((u) => u.settings.maxSides === 6)), 4000, 'the update');
    expect(onlineIn(host.cup!)).toEqual(here);
    expect(onlineIn(entrant.cup!)).toEqual(here);
    expect(stranger.updates.every((u) => onlineIn(u).length === 0)).toBe(true);
    expect(stranger.cup!.entrants).toHaveLength(3);

    // coming into the cup shows it; leaving hides it again
    const joined = (await send(stranger, 'cup:join', { code: cup.code })).cup!;
    expect(onlineIn(joined)).toEqual([...here, stranger.id].sort());
    await until(() => !!stranger.cup && onlineIn(stranger.cup).length === 4, 4000, 'the update as an entrant');
    stranger.updates.length = 0;
    expect((await send(stranger, 'cup:leave', { id: cup.id })).ok).toBe(true);
    await until(() => stranger.updates.some((u) => u.entrants.length === 3), 4000, 'the update after leaving');
    expect(stranger.updates.every((u) => onlineIn(u).length === 0)).toBe(true);
    expect(onlineIn(host.cup!)).toEqual(here);
  }, 30_000);

  it('a running cup: who is at a table reaches its people, not a stranger with the code', async () => {
    const [host, one, two, stranger] = [await join('Ravi'), await join('Tara'), await join('Uma'), await join('Vik')];
    const cup = await lobby(host, [one, two], cupRules({ draw: 'host' }));
    expect((await send(host, 'cup:seeds', { id: cup.id, order: [host.id, one.id, two.id] })).ok).toBe(true);
    expect((await send(host, 'cup:start', { id: cup.id })).ok).toBe(true);
    const semi = matchOf(await fresh(host, cup.code), one.id, two.id);
    // one of the two takes their seat; the other hasn't come yet
    expect((await send(one, 'cup:play', { id: cup.id, match: semi.id })).error).toBeUndefined();
    const atTable = (v: CupView) => v.matches.find((m) => m.id === semi.id)!.tables.flatMap((t) => t.here ?? []);
    await until(() => !!host.cup && host.cup.status === 'running' && atTable(host.cup).includes(one.id), 4000, 'Tara at the table');
    expect(atTable(await fresh(host, cup.code))).toEqual([one.id]);
    expect(atTable(await fresh(two, cup.code))).toEqual([one.id]);
    const seen = await fresh(stranger, cup.code);
    expect(atTable(seen)).toEqual([]);
    expect(seen.entrants.some((e) => e.online)).toBe(false);
    // the same in the updates that follow
    stranger.updates.length = 0;
    expect((await send(two, 'cup:play', { id: cup.id, match: semi.id })).error).toBeUndefined();
    await until(() => !!host.cup && atTable(host.cup).length === 2 && stranger.updates.length > 0, 4000, 'both at the table');
    expect(stranger.updates.every((u) => atTable(u).length === 0 && !u.entrants.some((e) => e.online))).toBe(true);
  }, 30_000);

  it('the friends list: 60 a minute per account', async () => {
    const [me, other] = [await join('Lata'), await join('Omar')];
    const get = (p: Player) => request(server.app).get('/api/friends').set(bearer(p));
    for (let i = 0; i < 60; i++) expect((await get(me)).status).toBe(200);
    const refused = await get(me);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe("You're opening your friends too fast. Wait a minute and try again");
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    // someone else's count is their own
    expect((await get(other)).status).toBe(200);
  }, 30_000);

  it('friend search: 30 a minute per account (its own count, beside the shared one)', async () => {
    const [me, other] = [await join('Gauri'), await join('Imran')];
    // the same routes with the shared count left open, so this one shows
    const onError: ErrorRequestHandler = (err, _req, res, _next) => void res.status((err as { status?: number }).status ?? 500).json({ error: (err as Error).message });
    const app = express().use('/api/friends', friendRoutes(store, new Presence(), () => {}, () => null, (_req, _res, next) => next(), () => {})).use(onError);
    const search = (p: Player) => request(app).get('/api/friends/search?q=zz').set(bearer(p));
    for (let i = 0; i < 30; i++) expect((await search(me)).status).toBe(200);
    const refused = await search(me);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe("You're searching too fast. Wait a minute and try again");
    expect((await search(other)).status).toBe(200);
  }, 30_000);
});
