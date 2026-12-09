// Cup lobbies and hosts (needs MongoDB): limits, teams, rules, leaving, invites, again, coalesced updates, maintenance, host tools.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import type { MyCupsResponse, PublicUser } from '../src/types.js';
import { admin, befriend, cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_lobby_${Date.now()}`;

describe.skipIf(!MONGO)('cup lobbies and hosts', () => {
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

  it('limits: a full cup, hosting 2 cups, being in 6', async () => {
    const [h, x, y, z] = [await join('Hari'), await join('Xena'), await join('Yuvi'), await join('Zara')];
    const one = await lobby(h, [x, y], cupRules({ maxSides: 3 }));
    expect((await send(z, 'cup:join', { code: one.code })).error).toBe('This cup is full');
    expect((await send(x, 'cup:join', { code: one.code })).cup?.id).toBe(one.id);
    expect((await send(h, 'cup:create', { settings: cupRules() })).ok).toBe(true);
    expect((await send(h, 'cup:create', { settings: cupRules() })).error).toBe('You host 2 cups. Finish one first');
    const hosts = [await join('Ajay'), await join('Bobby'), await join('Chiru')];
    const codes: string[] = [];
    for (const host of hosts) for (let i = 0; i < 2; i++) codes.push((await send(host, 'cup:create', { settings: cupRules() })).cup!.code);
    for (const code of codes) expect((await send(z, 'cup:join', { code })).ok).toBe(true);
    expect((await send(z, 'cup:create', { settings: cupRules() })).error).toBe("You're in 6 cups. Finish one first");
    expect((await send(z, 'cup:join', { code: one.code })).error).toBe('This cup is full');
  }, 30_000);

  it('the lobby: rules can change but not below who joined; the host passes on; alone, the host ends it', async () => {
    const [h, x, y, z] = [await join('Dev'), await join('Esha'), await join('Faiz'), await join('Gita')];
    const cup = await lobby(h, [x, y, z], cupRules({ draw: 'host' }));
    expect((await send(h, 'cup:settings', { id: cup.id, settings: cupRules({ maxSides: 3 }) })).error).toBe('4 players have joined. Pick 4 or more');
    expect((await send(h, 'cup:seeds', { id: cup.id, order: [z.id, y.id, x.id, h.id] })).ok).toBe(true);
    expect((await fresh(h, cup.code)).sides).toEqual([z.id, y.id, x.id, h.id]);
    expect((await send(h, 'cup:settings', { id: cup.id, settings: cupRules({ format: 'league', draw: 'host', playoff: 'none' }) })).ok).toBe(true);
    let now = await fresh(h, cup.code);
    expect(now.settings.format).toBe('league');
    expect(now.sides).toEqual([h.id, x.id, y.id, z.id]);
    expect((await send(x, 'cup:remove', { id: cup.id, entrant: y.id })).error).toBe('Only the host can do that');
    expect((await send(h, 'cup:remove', { id: cup.id, entrant: y.id })).ok).toBe(true);
    expect((await send(h, 'cup:leave', { id: cup.id })).ok).toBe(true);
    now = await fresh(x, cup.code);
    expect(now.hostId).toBe(x.id);
    expect(now.entrants.map((e) => e.id)).toEqual([x.id, z.id]);
    expect((await send(z, 'cup:leave', { id: cup.id })).ok).toBe(true);
    expect((await send(x, 'cup:leave', { id: cup.id })).ok).toBe(true);
    now = await fresh(x, cup.code);
    expect(now.status).toBe('ended');
    expect(now.endedWhy).toBe('host');
  }, 30_000);

  it('teams: the host pairs some, the rest pair at random; a 2v2 game seats partners across', async () => {
    const [p1, p2, p3, p4] = [await join('Kiran'), await join('Lalit'), await join('Manu'), await join('Nila')];
    const cup = await lobby(p1, [p2, p3, p4], cupRules({ teams: true, maxSides: 4, games: { mode: 'one', list: [{ game: 'ludo' }] } }));
    expect((await send(p1, 'cup:teams', { id: cup.id, pairs: [[p1.id, p2.id]] })).ok).toBe(true);
    let now = await fresh(p1, cup.code);
    expect(now.teams).toEqual([{ id: 't1', name: 'Team Sher', emoji: '🦁', color: '#ff8a3d', members: [p1.id, p2.id] }]);
    expect(now.entrants.find((e) => e.id === p3.id)?.team).toBeNull();
    expect((await send(p1, 'cup:start', { id: cup.id })).ok).toBe(true);
    now = await fresh(p1, cup.code);
    expect(now.teams.map((t) => t.members.slice().sort())).toEqual([[p1.id, p2.id].sort(), [p3.id, p4.id].sort()]);
    const fin = now.matches[0];
    expect(fin.label).toBe('Final');
    const seats = fin.tables[0].players;
    expect(new Set([seats[0], seats[2]])).toEqual(new Set(now.members![fin.slots[0].side!]));
    const codes = await Promise.all([p1, p2, p3, p4].map((p) => send(p, 'cup:play', { id: cup.id, match: fin.id })));
    expect(new Set(codes.map((c) => c.code)).size).toBe(1);
    await until(() => p1.state?.phase === 'playing', 3000, 'start');
    const view = p1.state!;
    const team = view.teams!.find((t) => t.includes(view.meId))!;
    const partner = view.players.find((p) => p.id !== view.meId && team.includes(p.id))!;
    expect(partner.name).toBe('Lalit');
    expect((await send(p3, 'room:lobby')).ok).toBe(true);
    await until(() => p1.cup?.status === 'done', 3000, 'done');
    expect(p1.cup?.championId).toBe('t1');
    let u: PublicUser | null = null;
    for (let i = 0; i < 100 && !u?.trophies?.length; i++) {
      await wait(20);
      u = (await request(server.app).get('/api/me').set('Authorization', `Bearer ${p2.token}`)).body.user as PublicUser;
    }
    expect(u!.trophies![0]).toMatchObject({ teams: true, partner: 'Kiran', sides: 2 });
  }, 30_000);

  it('invites go to friends only (cup:invited); again makes a new lobby with the same rules and invites everyone', async () => {
    const [h, f, s, x] = [await join('Ishan'), await join('Juhi'), await join('Kunal'), await join('Leela')];
    await befriend(server.app, h, f);
    const cup = await lobby(h, [x], cupRules({ name: 'Holi Cup' }));
    expect((await send(h, 'cup:invite', { id: cup.id, userId: s.id })).error).toBe('You can only invite friends');
    expect((await send(h, 'cup:invite', { id: cup.id, userId: f.id })).ok).toBe(true);
    await until(() => f.invites.length === 1, 3000, 'invite');
    expect(f.invites[0]).toEqual({ cupId: cup.id, code: cup.code, name: 'Holi Cup', fromId: h.id, fromName: 'Ishan' });
    expect((await send(h, 'cup:invite', { id: cup.id, userId: f.id })).error).toBe('You just invited them. Try again in a few seconds');
    expect((await send(x, 'cup:again', { id: cup.id })).error).toBe('Only the host can do that');
    expect((await send(h, 'cup:again', { id: cup.id })).error).toBe('A new cup can start once this one is over');
    expect((await send(h, 'cup:end', { id: cup.id })).ok).toBe(true);
    const again = await send(h, 'cup:again', { id: cup.id });
    expect(again.cup?.settings.name).toBe('Holi Cup');
    expect(again.cup?.status).toBe('lobby');
    await until(() => x.invites.some((i) => i.code === again.cup!.code), 3000, 'again invite');
    expect((await fresh(h, cup.code)).nextCode).toBe(again.cup!.code);
    expect((await send(h, 'cup:again', { id: cup.id })).cup?.code).toBe(again.cup!.code);
  }, 30_000);

  it('cup:update is sent together for changes close in time', async () => {
    const [h, x, y, w] = [await join('Mira'), await join('Nikhil'), await join('Ojas'), await join('Pari')];
    const cup = await lobby(h, [x, y], cupRules({ draw: 'host' }));
    expect((await send(w, 'cup:open', { code: cup.code })).ok).toBe(true);
    await wait(400);
    w.updates.length = 0;
    const orders = [
      [x.id, y.id, h.id],
      [y.id, h.id, x.id],
      [h.id, y.id, x.id],
      [y.id, x.id, h.id],
      [x.id, h.id, y.id],
      [h.id, x.id, y.id],
    ];
    const acks = await Promise.all(orders.map((order) => send(h, 'cup:seeds', { id: cup.id, order })));
    expect(acks.every((a) => a.ok)).toBe(true);
    await wait(700);
    expect(w.updates.length).toBeGreaterThan(0);
    expect(w.updates.length).toBeLessThan(orders.length);
    expect(w.updates.at(-1)?.sides).toEqual(orders.at(-1));
    expect((await send(w, 'cup:close', { id: cup.id })).ok).toBe(true);
  }, 30_000);

  it('maintenance stops new cups and joins; a switched-off game is refused', async () => {
    const put = await admin(server.app, 'cups_admin');
    const [h, x] = [await join('Qadir'), await join('Rina')];
    const cup = await lobby(h, [], cupRules());
    await put({ maintenance: { on: true } }).expect(200);
    expect((await send(h, 'cup:create', { settings: cupRules() })).error).toContain('maintenance');
    expect((await send(x, 'cup:join', { code: cup.code })).error).toContain('maintenance');
    await put({ maintenance: { on: false } }).expect(200);
    await put({ games: { uttt: { enabled: false } } }).expect(200);
    expect((await send(h, 'cup:create', { settings: cupRules() })).error).toBe('Ultimate Tic-Tac-Toe is switched off right now. Pick another game');
    await put({ games: { uttt: { enabled: true } } }).expect(200);
    expect((await send(x, 'cup:join', { code: cup.code })).ok).toBe(true);
  }, 30_000);

  it('host tools: give a match away, start with whoever is here; my own match waits for its time to join', async () => {
    const names = ['Sunil', 'Tanvi', 'Usha', 'Varun', 'Wasim', 'Arjun', 'Bhanu', 'Charu'];
    const [h, ...rest] = await Promise.all(names.map((x) => join(x)));
    const cup = await lobby(h, rest, cupRules({ draw: 'host', turnUpMin: 10 }));
    // h is seed 3: every first-round match is real (1v8, 4v5, 2v7, 3v6)
    const order = [rest[0].id, rest[1].id, h.id, ...rest.slice(2).map((p) => p.id)];
    expect((await send(h, 'cup:seeds', { id: cup.id, order })).ok).toBe(true);
    expect((await send(h, 'cup:start', { id: cup.id })).ok).toBe(true);
    let now = await fresh(h, cup.code);
    const own = now.matches.find((m) => m.status === 'ready' && m.slots.some((s) => s.side === h.id))!;
    const other = now.matches.filter((m) => m.status === 'ready' && !m.slots.some((s) => s.side === h.id));
    expect(other.length).toBe(3);
    expect((await send(h, 'cup:host', { id: cup.id, match: own.id, action: 'walkover', side: h.id })).error).toBe('This is your own match: wait until its time to join runs out');
    expect((await send(h, 'cup:host', { id: cup.id, match: own.id, action: 'startNow' })).error).toBe('This is your own match: wait until its time to join runs out');
    const [m1, m2] = other;
    const [s1, s2] = m1.slots.map((s) => s.side!);
    expect((await send(rest[3], 'cup:host', { id: cup.id, match: m1.id, action: 'walkover', side: s2 })).error).toBe('Only the host can do that');
    expect((await send(h, 'cup:host', { id: cup.id, match: m1.id, action: 'startNow' })).error).toBe('Nobody is here yet');
    expect((await send(h, 'cup:host', { id: cup.id, match: m1.id, action: 'walkover', side: s2 })).ok).toBe(true);
    now = await fresh(h, cup.code);
    expect(now.matches.find((m) => m.id === m1.id)?.result).toEqual({ places: [[s2], [s1]], how: 'walkover' });
    const [t1, t2] = m2.slots.map((s) => s.side!);
    const first = players.find((p) => p.id === t1)!;
    expect((await send(first, 'cup:play', { id: cup.id, match: m2.id })).ok).toBe(true);
    expect((await send(h, 'cup:host', { id: cup.id, match: m2.id, action: 'startNow' })).ok).toBe(true);
    now = await fresh(h, cup.code);
    const done = now.matches.find((m) => m.id === m2.id)!;
    expect(done.result).toEqual({ places: [[t1], [t2]], how: 'walkover' });
    expect(done.absent).toEqual([t2]);
  }, 30_000);

  it('my cups over HTTP, cup:mine counts and a nudge', async () => {
    const [h, b, c] = [await join('Xavi'), await join('Yamini'), await join('Zubin')];
    const cup = await lobby(h, [b, c], cupRules({ draw: 'host', turnUpMin: 10 }));
    let mine = (await request(server.app).get('/api/me/cups').set('Authorization', `Bearer ${b.token}`)).body as MyCupsResponse;
    expect(mine.cups.find((x) => x.code === cup.code)?.mine).toBe('lobby');
    expect((await send(h, 'cup:seeds', { id: cup.id, order: [h.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(h, 'cup:start', { id: cup.id })).ok).toBe(true);
    await until(() => b.mine.some((m) => m.ready === 1), 3000, 'cup:mine');
    const semi = matchOf(await fresh(h, cup.code), b.id, c.id);
    mine = (await request(server.app).get('/api/me/cups').set('Authorization', `Bearer ${b.token}`)).body as MyCupsResponse;
    const card = mine.cups.find((x) => x.code === cup.code)!;
    expect(card.mine).toBe('ready');
    expect(card.next?.label).toBe(semi.label);
    expect(card.next?.deadline).toBe(semi.deadline);
    const pub = (await request(server.app).get(`/api/cups/${cup.code}`).set('Authorization', `Bearer ${h.token}`)).body;
    expect(pub.mine).toBe('waiting');
    expect((await send(b, 'cup:play', { id: cup.id, match: semi.id })).ok).toBe(true);
    const before = c.readies.length;
    expect((await send(b, 'cup:nudge', { id: cup.id, match: semi.id })).count).toBe(1);
    await until(() => c.readies.length === before + 1, 3000, 'nudge');
    expect((await send(b, 'cup:nudge', { id: cup.id, match: semi.id })).error).toBe('You just nudged them. Try again in a minute');
  }, 30_000);

  it('a game switched off after a match is ready: the next game in the list, else the match pauses until it is back', async () => {
    const put = await admin(server.app, 'cups_admin_two');
    const [h, b, c] = [await join('Anya'), await join('Bhavin'), await join('Charvi')];
    const cup = await lobby(h, [b, c], cupRules({ draw: 'host', games: { mode: 'surprise', list: [{ game: 'uttt' }, { game: 'gomoku' }] } }));
    expect((await send(h, 'cup:seeds', { id: cup.id, order: [h.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(h, 'cup:start', { id: cup.id })).ok).toBe(true);
    const semi = matchOf(await fresh(h, cup.code), b.id, c.id);
    const was = semi.game!.game;
    const other = was === 'uttt' ? 'gomoku' : 'uttt';
    await put({ games: { [was]: { enabled: false } } }).expect(200);
    expect((await send(b, 'cup:play', { id: cup.id, match: semi.id })).error).toContain('switched off');
    let game = was;
    for (let i = 0; i < 100 && game === was; i++) {
      await wait(20);
      game = (await fresh(h, cup.code)).matches.find((m) => m.id === semi.id)!.game!.game;
    }
    expect(game).toBe(other);
    expect((await send(b, 'cup:play', { id: cup.id, match: semi.id })).ok).toBe(true);
    // nothing left to play: paused, and back when the game is
    await put({ games: { [other]: { enabled: false } } }).expect(200);
    let hold: string | null | undefined = null;
    for (let i = 0; i < 100 && !hold; i++) {
      await wait(20);
      hold = (await fresh(h, cup.code)).matches.find((m) => m.id === semi.id)!.hold;
    }
    expect(hold).toMatch(/^Paused: .* is switched off$/);
    await put({ games: { uttt: { enabled: true }, gomoku: { enabled: true } } }).expect(200);
    for (let i = 0; i < 100 && hold; i++) {
      await wait(20);
      hold = (await fresh(h, cup.code)).matches.find((m) => m.id === semi.id)!.hold;
    }
    expect(hold).toBeNull();
  }, 30_000);
});
