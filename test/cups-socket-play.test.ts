// Cup match rooms (needs MongoDB): best-of series in one room, the time to join, leaving, two taps at once, replaced games, chess aborts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { ChessTable } from '../src/games/chess/game.js';
import type { Store } from '../src/services/store.js';
import type { CupView } from '../src/types.js';
import { admin, cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_play_${Date.now()}`;

describe.skipIf(!MONGO)('cup match rooms', () => {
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
  /** three players; the host has the free pass, the other two meet in the semi-final */
  const three = async (names: [string, string, string], over: Parameters<typeof cupRules>[0] = {}) => {
    const [a, b, c] = [await join(names[0]), await join(names[1]), await join(names[2])];
    const cup = await lobby(a, [b, c], cupRules({ draw: 'host', ...over }));
    expect((await send(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    const now = await fresh(a, cup.code);
    return { a, b, c, cup: now, semi: matchOf(now, b.id, c.id) };
  };
  const both = async (cup: CupView, match: string, x: Player, y: Player) => {
    const rx = await send(x, 'cup:play', { id: cup.id, match });
    const ry = await send(y, 'cup:play', { id: cup.id, match });
    expect(rx.error ?? ry.error).toBeUndefined();
    expect(ry.code).toBe(rx.code);
    await until(() => x.state?.phase === 'playing' && y.state?.phase === 'playing', 3000, 'auto start');
    return rx.code!;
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

  it('a best-of-3 plays on in the same room until someone wins 2', async () => {
    const { b, c, cup, semi } = await three(['Ira', 'Jai', 'Kavi'], { bestOf: 3 });
    const room = await both(cup, semi.id, b, c);
    expect((await send(b, 'room:lobby')).ok).toBe(true);
    await until(() => c.state?.cupMatch?.nextGameAt != null, 3000, 'next game time');
    expect(c.state?.cupMatch?.score).toEqual([
      { name: 'Jai', wins: 0 },
      { name: 'Kavi', wins: 1 },
    ]);
    await until(() => b.state?.phase === 'playing' && b.state.code === room, 3000, 'game 2');
    expect((await send(c, 'room:lobby')).ok).toBe(true);
    await until(() => (c.state?.cupMatch?.score ?? []).every((s) => s.wins === 1), 3000, '1-1');
    await until(() => b.state?.phase === 'playing', 3000, 'game 3');
    expect(b.state?.code).toBe(room);
    expect((await send(b, 'room:lobby')).ok).toBe(true);
    await until(() => c.state?.cupMatch?.decided === 'Kavi beat Jai 2–1', 3000, 'decided');
    const now = await fresh(c, cup.code);
    expect(now.matches.find((m) => m.id === semi.id)?.games.length).toBe(3);
  }, 30_000);

  it('live voice in a cup match room; the admin\'s cup voice switch drops and refuses it there only', async () => {
    const put = await admin(server.app, `cupvoice_boss${++n}`);
    const { a, b, c, cup, semi } = await three(['Om', 'Pia', 'Raj']);
    await both(cup, semi.id, b, c);
    expect((await send(b, 'voice:live', { on: true, mic: true })).ok).toBe(true);
    await until(() => !!c.state?.players.find((p) => p.id === b.state?.meId)?.live, 3000, 'b live');
    expect((await put({ chat: { cupVoice: false } })).status).toBe(200);
    // dropped at once, and refused while it's off
    await until(() => !c.state?.players.some((p) => p.live), 3000, 'cup voice dropped');
    expect(await send(b, 'voice:live', { on: true })).toMatchObject({ ok: false, error: 'Voice is turned off in cups for now' });
    expect((await send(b, 'voice:live', { on: false })).ok).toBe(true);
    // an ordinary room keeps voice
    const d = await join('Sia');
    const made = await send(a, 'room:create', {});
    expect((await send(d, 'room:join', { code: made.code })).ok).toBe(true);
    expect((await send(a, 'voice:live', { on: true })).ok).toBe(true);
    expect((await put({ chat: { cupVoice: true } })).status).toBe(200);
    expect((await send(b, 'voice:live', { on: true })).ok).toBe(true);
  }, 30_000);

  it('time to join: the one who came wins when the other never joins, and that lobby closes', async () => {
    const { a, b, c, cup, semi } = await three(['Lata', 'Mohan', 'Neha'], { turnUpMin: 3 });
    expect(semi.deadline).toBeGreaterThan(Date.now());
    expect((await send(b, 'cup:play', { id: cup.id, match: semi.id })).ok).toBe(true);
    await until(() => a.readies.length > 0, 4000, 'final ready');
    const now = await fresh(a, cup.code);
    const done = now.matches.find((m) => m.id === semi.id)!;
    expect(done.result).toEqual({ places: [[b.id], [c.id]], how: 'walkover' });
    expect(done.absent).toEqual([c.id]);
    expect(now.feed.some((f) => f.text === "Mohan won, Neha didn't come")).toBe(true);
    await until(() => b.kicked.length > 0, 3000, 'room closed');
    expect(b.kicked[0].cup).toBe("Mohan won, Neha didn't come");
  }, 30_000);

  it('leaving a running cup: walkovers for the others, the host role passes on', async () => {
    const { a, b, c, cup, semi } = await three(['Om', 'Pia', 'Ravi']);
    expect((await send(a, 'cup:leave', { id: cup.id })).ok).toBe(true);
    let now = await fresh(b, cup.code);
    expect(now.hostId).toBe(b.id);
    expect(now.gone).toEqual([a.id]);
    expect(now.entrants.find((e) => e.id === a.id)?.left).toBe(true);
    await both(cup, semi.id, b, c);
    // leaving mid-game is that game's forfeit too
    expect((await send(c, 'cup:leave', { id: cup.id })).ok).toBe(true);
    await until(() => b.cup?.status === 'done', 3000, 'cup done');
    now = await fresh(b, cup.code);
    expect(now.championId).toBe(b.id);
    expect(now.matches.find((m) => m.label === 'Final')?.result?.how).toBe('walkover');
  }, 30_000);

  it('two Play taps at once open one room', async () => {
    const { b, c, cup, semi } = await three(['Sia', 'Tara', 'Uma']);
    const [x, y, z] = await Promise.all([
      send(b, 'cup:play', { id: cup.id, match: semi.id }),
      send(c, 'cup:play', { id: cup.id, match: semi.id }),
      send(b, 'cup:play', { id: cup.id, match: semi.id }),
    ]);
    expect([x.error, y.error, z.error]).toEqual([undefined, undefined, undefined]);
    expect(new Set([x.code, y.code, z.code]).size).toBe(1);
    expect(z.token).toBe(x.token);
    expect(server.rooms.all().filter((r) => r.cupMatch?.cupId === cup.id).length).toBe(1);
  }, 30_000);

  it("a result from a game the host replaced doesn't count", async () => {
    const { a, b, c, cup, semi } = await three(['Vik', 'Wes', 'Yash']);
    const code = await both(cup, semi.id, b, c);
    const room = server.rooms.get(code);
    const old = room.gameId;
    const record = room.snapshot('finished')!;
    expect((await send(a, 'cup:host', { id: cup.id, match: semi.id, action: 'replay' })).ok).toBe(true);
    await until(() => room.phase === 'playing' && room.gameId !== old, 3000, 'new game');
    server.cups()!.onGame(room, { ...record, gameId: old }, 'finished');
    await wait(150);
    const now = await fresh(a, cup.code);
    const m = now.matches.find((x) => x.id === semi.id)!;
    expect(m.status).toBe('live');
    expect(m.games).toEqual([]);
    expect(m.tables[0].gameId).toBe(room.gameId);
  }, 30_000);

  it('chess: the side that never made a first move loses', async () => {
    const { b, c, cup, semi } = await three(['Zoya', 'Arun', 'Bela'], { games: { mode: 'one', list: [{ game: 'chess' }] } });
    const code = await both(cup, semi.id, b, c);
    const g = server.rooms.get(code).plugged as unknown as ChessTable;
    const white = server.rooms.get(code).members.find((m) => m.id === g.colors.w)!.userId!;
    const black = white === b.id ? c : b;
    g.abortAt = Date.now() - 1;
    expect((await send(black, 'game:move', { kind: 'chess', move: { type: 'claimTimeout' } })).ok).toBe(true);
    await until(() => black.state?.cupMatch?.decided != null, 3000, 'decided');
    const m = (await fresh(b, cup.code)).matches.find((x) => x.id === semi.id)!;
    expect(m.result?.places[0]).toEqual([black.id]);
    expect(m.absent).toEqual([white]);
  }, 30_000);

  it('a points table: nobody came is void (no points), the rest are played; the top of the table wins', async () => {
    const [a, b, c] = [await join('Gopal'), await join('Hema'), await join('Indu')];
    const cup = await lobby(a, [b, c], cupRules({ format: 'league', playoff: 'none', rounds: 0, turnUpMin: 3, draw: 'host' }));
    expect((await send(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    const by = (id: string) => [a, b, c].find((p) => p.id === id)!;
    let first: string | null = null;
    const played = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const now = await fresh(a, cup.code);
      if (now.status === 'done') break;
      for (const m of now.matches.filter((x) => x.status === 'ready')) {
        first ??= m.id;
        if (m.id === first || played.has(m.id)) continue;
        played.add(m.id);
        const [x, y] = m.slots.map((s) => by(s.side!));
        const code = (await send(x, 'cup:play', { id: cup.id, match: m.id })).code;
        expect((await send(y, 'cup:play', { id: cup.id, match: m.id })).code).toBe(code);
        await until(() => x.state?.phase === 'playing' && x.state.code === code, 3000, 'start');
        expect((await send(x, 'room:lobby')).ok).toBe(true);
      }
      await wait(30);
    }
    const end = await fresh(a, cup.code);
    expect(end.status).toBe('done');
    const voided = end.matches.find((m) => m.id === first)!;
    expect(voided.result?.how).toBe('void');
    const rows = end.tables.league;
    expect(rows.reduce((t, r) => t + r.played, 0)).toBe(2 * (end.matches.length - 1));
    expect(end.championId).toBe(rows[0].side);
    expect(rows[0].points).toBe(Math.max(...rows.map((r) => r.points)));
  }, 30_000);
});
