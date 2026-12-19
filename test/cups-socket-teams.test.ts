// Team cups' ways to play (needs MongoDB): a game of 4 adding up places, two boards at once then the captains' decider, Pair up; repeated names.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import type { CupSettings, CupView, UtttView } from '../src/types.js';
import { cupRules, dropDb, fresh, lobby, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_teams_${Date.now()}`;

describe.skipIf(!MONGO)('team cups', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const players: Player[] = [];
  let n = 0;
  const join = async (name: string) => {
    const p = await player(url, server.app, `${name.toLowerCase().replace(/\W/g, '')}${++n}`, name, undefined, { pairs: true });
    players.push(p);
    return p;
  };
  /** two teams of two: [captain, partner] each, the host's pairs */
  const teams = async (names: string[], game: 'gomoku' | 'uttt' | 'fruit', over: Partial<CupSettings> = {}) => {
    const ps = [];
    for (const x of names) ps.push(await join(x));
    const [a0, a1, b0, b1] = ps;
    // the host's draw: team order is the pairs' order, so A's captain sits first
    const cup = await lobby(a0, [a1, b0, b1], cupRules({ teams: true, maxSides: 2, draw: 'host', games: { mode: 'one', list: [{ game }] }, ...over }));
    expect((await send(a0, 'cup:teams', { id: cup.id, pairs: [[a0.id, a1.id], [b0.id, b1.id]] })).ok).toBe(true);
    expect((await send(a0, 'cup:start', { id: cup.id })).ok).toBe(true);
    const now = await fresh(a0, cup.code);
    return { a0, a1, b0, b1, cup: now, fin: now.matches[0] };
  };
  const stop = async (p: Player) => expect((await send(p, 'room:lobby')).ok).toBe(true);

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
  }, 60_000);

  it('a game of 4: one room seated A, B, A, B; the team with more place points wins', async () => {
    const { a0, a1, b0, b1, cup, fin } = await teams(['Asha', 'Amar', 'Bala', 'Bindu'], 'gomoku');
    const sideA = fin.slots.find((s) => cup.members![s.side!].includes(a0.id))!.side!;
    expect(fin.tables.map((t) => t.board)).toEqual([0]);
    const seats = fin.tables[0].players;
    expect([seats[0], seats[2]].sort()).toEqual(cup.members![fin.slots[0].side!].slice().sort());
    const codes = await Promise.all([a0, a1, b0, b1].map((p) => send(p, 'cup:play', { id: cup.id, match: fin.id })));
    expect(new Set(codes.map((c) => c.code)).size).toBe(1);
    await until(() => a0.state?.phase === 'playing', 3000, 'start');
    // seats follow the table: the room's players in table order
    const order = a0.state!.players.map((p) => players.find((x) => x.name === p.name)!.id);
    expect(order).toEqual(seats);
    await stop(b0);
    await stop(a1);
    await stop(b1);
    await until(() => a0.cup?.status === 'done', 3000, 'done');
    expect(a0.cup?.championId).toBe(sideA);
    // walk-outs rank by when they left: Bala first (4th), Amar (3rd), Bindu (2nd)
    expect(a0.cup?.matches[0].games[0].pts).toEqual({ [sideA]: 6, [fin.slots.find((s) => s.side !== sideA)!.side!]: 4 });
  }, 30_000);

  it('two boards at once; level boards go to the captains in a decider, in the first board room', async () => {
    const { a0, a1, b0, b1, cup, fin } = await teams(['Chetan', 'Chhavi', 'Dhruv', 'Diya'], 'uttt');
    expect(fin.tables.map((t) => [t.board, ...t.players])).toEqual([
      [1, a0.id, b0.id],
      [2, a1.id, b1.id],
    ]);
    const r1 = (await send(a0, 'cup:play', { id: cup.id, match: fin.id })).code;
    expect((await send(b0, 'cup:play', { id: cup.id, match: fin.id })).code).toBe(r1);
    const r2 = (await send(a1, 'cup:play', { id: cup.id, match: fin.id })).code;
    expect((await send(b1, 'cup:play', { id: cup.id, match: fin.id })).code).toBe(r2);
    expect(r2).not.toBe(r1);
    await until(() => a0.state?.phase === 'playing' && a1.state?.phase === 'playing', 3000, 'both boards');
    expect(a0.state?.cupMatch?.board).toBe(1);
    expect((await send(a0, 'cup:watch', { id: cup.id, match: fin.id, board: 2 })).error).toBe("You're in a game in room " + r1 + '. Finish it or leave it first');
    await stop(b0);
    await until(() => (a0.cup?.matches[0]?.tables.find((t) => t.board === 1)?.status ?? '') === 'done', 3000, 'board 1');
    expect(a0.cup?.matches[0]?.status).toBe('live');
    await stop(a1);
    await until(() => (a0.cup?.matches[0]?.tables ?? []).some((t) => t.board === 3), 3000, 'decider');
    const now: CupView = await fresh(a0, cup.code);
    const decider = now.matches[0].tables.find((t) => t.board === 3)!;
    expect(decider.players).toEqual([a0.id, b0.id]);
    expect(decider.room).toBe(r1);
    expect(now.feed.some((f) => f.text.includes('captains play the decider'))).toBe(true);
    expect((await send(a1, 'cup:play', { id: cup.id, match: fin.id })).error).toBe('Your captains play the decider');
    // the decider starts by itself in board 1's room
    await until(() => a0.state?.phase === 'playing' && a0.state.cupMatch?.board === 3, 4000, 'decider start');
    await stop(b0);
    await until(() => a0.cup?.status === 'done', 3000, 'done');
    expect(a0.cup?.championId).toBe(fin.slots.find((s) => now.members![s.side!].includes(a0.id))!.side);
  }, 30_000);

  it('two players with one name share a room as "Rahul" and "Rahul 2"', async () => {
    const [h, r1, r2] = [await join('Host'), await join('Rahul'), await join('Rahul')];
    const cup = await lobby(h, [r1, r2], cupRules({ draw: 'host' }));
    expect((await send(h, 'cup:seeds', { id: cup.id, order: [h.id, r1.id, r2.id] })).ok).toBe(true);
    expect((await send(h, 'cup:start', { id: cup.id })).ok).toBe(true);
    const semi = (await fresh(h, cup.code)).matches.find((m) => m.status === 'ready')!;
    expect((await send(r1, 'cup:play', { id: cup.id, match: semi.id })).ok).toBe(true);
    expect((await send(r2, 'cup:play', { id: cup.id, match: semi.id })).ok).toBe(true);
    await until(() => (r2.state?.players.length ?? 0) === 2, 3000, 'seated');
    expect(r2.state!.players.map((p) => p.name).sort()).toEqual(['Rahul', 'Rahul 2']);
    // a watcher who isn't in the match only watches
    expect((await send(h, 'cup:watch', { id: cup.id, match: semi.id })).ok).toBe(true);
    await until(() => (h.state?.watchers.length ?? 0) === 1, 3000, 'watching');
    expect(h.state?.watchers[0].name).toBe('Host');
  }, 30_000);

  const utttOf = (p: Player) => (p.state!.plugged as { kind: 'uttt'; uttt: UtttView }).uttt;
  /** the seat on turn's place in its first open cell, sent by this player */
  const place = async (p: Player) => {
    const v = utttOf(p);
    const board = v.active[0];
    const cell = [4, 0, 2, 6, 8, 1, 3, 5, 7].find((k) => v.cells[board * 9 + k] === null)!;
    expect(await send(p, 'game:move', { kind: 'uttt', move: { type: 'place', board, cell } })).toEqual({ ok: true });
    await until(() => utttOf(p).moves > v.moves, 3000, 'move');
  };

  it('Pair up: one room, each team sharing a seat; either partner moves for it; the winning seat wins the match for its team', async () => {
    const { a0, a1, b0, b1, cup, fin } = await teams(['Gita', 'Gopal', 'Hari', 'Hema'], 'uttt', { pairs: true });
    expect(cup.settings.pairs).toBe(true);
    const sideOf = (p: Player) => fin.slots.find((s) => cup.members![s.side!].includes(p.id))!.side!;
    expect(fin.tables.map((t) => [t.board, ...t.players])).toEqual([[0, a0.id, b0.id, a1.id, b1.id]]);
    const codes = await Promise.all([a0, a1, b0, b1].map((p) => send(p, 'cup:play', { id: cup.id, match: fin.id })));
    expect(new Set(codes.map((c) => c.code)).size).toBe(1);
    await until(() => [a0, a1, b0, b1].every((p) => p.state?.phase === 'playing'), 3000, 'start');
    const [ma0, ma1, mb0, mb1] = [a0, a1, b0, b1].map((p) => p.state!.meId);
    expect(a1.state!.config.pairs).toBe(true);
    expect(a1.state!.sides).toEqual([[ma0, ma1], [mb0, mb1]]);
    expect([a0, a1, b0, b1].map((p) => p.state!.seatId)).toEqual([ma0, ma0, mb0, mb0]);
    expect(a1.state!.players.map((p) => p.name)).toEqual(['Gita & Gopal', 'Hari & Hema']);
    // the cup decides the sides: no moves, shuffles or swaps
    expect((await send(a1, 'room:swap', { memberId: mb0 })).error).toBe('This is a cup match: the cup decides who plays');
    expect((await send(a1, 'room:side', { side: 1 })).error).toBe('This is a cup match: the cup decides who plays');
    // the partners take turns for their seats (each move once everyone's view has the last one)
    for (let i = 0; i < 4; i++) {
      await until(() => [a0, a1, b0, b1].every((p) => utttOf(p).moves === i), 3000, 'views');
      const turn = utttOf(a0).turnId;
      await place(turn === ma0 ? (i < 2 ? a1 : a0) : i < 2 ? b1 : b0);
    }
    expect(utttOf(a0).moves).toBe(4);
    // Hema stops: on a cup table that gives up her seat, so Gita & Gopal win
    await stop(b1);
    await until(() => a0.cup?.status === 'done', 3000, 'done');
    expect(a0.cup?.championId).toBe(sideOf(a0));
    const done = await fresh(a0, cup.code);
    expect(done.matches[0].result).toEqual({ places: [[sideOf(a0)], [sideOf(b0)]], how: 'played' });
    expect(done.matches[0].tables[0].places).toEqual([[sideOf(a0)], [sideOf(b0)]]);
  }, 30_000);

  it("Pair up: once the time to join runs out, a team with one person here plays its seat alone", async () => {
    const { a0, b0, b1, cup, fin } = await teams(['Isha', 'Ishan', 'Jai', 'Jaya'], 'uttt', { pairs: true, turnUpMin: 5 });
    const sideB = fin.slots.find((s) => cup.members![s.side!].includes(b0.id))!.side!;
    for (const p of [a0, b0, b1]) expect((await send(p, 'cup:play', { id: cup.id, match: fin.id })).ok).toBe(true);
    await until(() => a0.state?.sides?.flat().length === 3, 3000, 'seated');
    expect(a0.state!.sides).toEqual([[a0.state!.meId], [b0.state!.meId, b1.state!.meId]]);
    // Ishan may still come: no start before the time to join (5 × 150 ms here)
    await wait(300);
    expect(a0.state!.phase).toBe('lobby');
    await until(() => a0.state?.phase === 'playing', 5000, 'start without Ishan');
    expect(a0.state!.players.map((p) => p.name)).toEqual(['Isha', 'Jai & Jaya']);
    await stop(a0);
    await until(() => a0.cup?.status === 'done', 3000, 'done');
    expect(a0.cup?.championId).toBe(sideB);
    expect((await fresh(a0, cup.code)).matches[0].result?.how).toBe('played');
  }, 30_000);
});
