// Cups across a restart (needs MongoDB): the next server loads unfinished cups, gives deadlines a grace, and sends lost live tables back to waiting.
import { io as connect } from 'socket.io-client';
import { afterAll, describe, expect, it } from 'vitest';
import type { CupView } from '../src/types.js';
import { cupRules, dropDb, fresh, FAST, lobby, matchOf, MONGO, player, send, startServer, until, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_restart_${Date.now()}`;

describe.skipIf(!MONGO)('cups across a restart', () => {
  const closers: (() => void | Promise<void>)[] = [];

  afterAll(async () => {
    for (const c of closers.reverse()) await c();
    await dropDb(DB);
  }, 60_000);

  it('a live match goes back to ready after the grace; a deadline due during it moves after it; play goes on', async () => {
    const one = await startServer(DB, { ...FAST, liveGraceMs: 600, minuteMs: 100 });
    closers.push(() => one.store.close());
    const ps: Player[] = [];
    const join = async (name: string) => {
      const p = await player(one.url, one.server.app, name.toLowerCase(), name);
      ps.push(p);
      return p;
    };
    const [a, b, c] = [await join('Anil'), await join('Bharat'), await join('Chitra')];
    const cup = await lobby(a, [b, c], cupRules({ draw: 'host', turnUpMin: 3 }));
    expect((await send(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id] })).ok).toBe(true);
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    const semi = matchOf(await fresh(a, cup.code), b.id, c.id);
    const code = (await send(b, 'cup:play', { id: cup.id, match: semi.id })).code;
    expect((await send(c, 'cup:play', { id: cup.id, match: semi.id })).code).toBe(code);
    await until(() => b.state?.phase === 'playing', 3000, 'start');
    await until(() => (b.cup ?? cup).matches.find((m) => m.id === semi.id)?.status === 'live', 3000, 'live');
    // a second cup with a match ready and its time to join running
    const [d, e, f] = [await join('Dipa'), await join('Eknath'), await join('Farah')];
    const other = await lobby(d, [e, f], cupRules({ draw: 'host', turnUpMin: 3 }));
    expect((await send(d, 'cup:seeds', { id: other.id, order: [d.id, e.id, f.id] })).ok).toBe(true);
    expect((await send(d, 'cup:start', { id: other.id })).ok).toBe(true);
    const due = matchOf(await fresh(d, other.code), e.id, f.id);
    expect(due.deadline).toBeLessThan(Date.now() + 3 * 100 + 50);

    // the old server stops; the next one starts on the same database
    one.server.freeze();
    await Promise.allSettled(one.server.pending());
    for (const p of ps) p.socket.disconnect();
    one.server.close();
    const bootAt = Date.now();
    const two = await startServer(DB, { ...FAST, liveGraceMs: 600 }, one.store);
    closers.push(() => two.server.close());
    const s = connect(two.url, { transports: ['websocket'], forceNew: true, auth: { token: b.token, ready: true, games: ['uttt'] } });
    closers.push(() => void s.disconnect());
    await new Promise<void>((r) => s.once('connect', () => r()));
    const open = async (code: string) => (await send(s, 'cup:open', { code })).cup as CupView;
    let now = await open(cup.code);
    expect(now.matches.find((m) => m.id === semi.id)?.status).toBe('live');
    // boot moves it in the background
    let moved = (await open(other.code)).matches.find((m) => m.id === due.id)!;
    for (let i = 0; i < 40 && (moved.deadline ?? 0) < bootAt + 600; i++) {
      await new Promise((r) => setTimeout(r, 25));
      moved = (await open(other.code)).matches.find((m) => m.id === due.id)!;
    }
    expect(moved.deadline).toBeGreaterThanOrEqual(bootAt + 600);
    for (let i = 0; i < 200 && now.matches.find((m) => m.id === semi.id)?.status !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      now = await open(cup.code);
    }
    const back = now.matches.find((m) => m.id === semi.id)!;
    expect(back.status).toBe('ready');
    expect(back.tables[0].status).toBe('waiting');
    expect(back.replays).toBe(1);
    // play goes on: the old room is gone, so the first player back opens a new one
    const again = await send(s, 'cup:play', { id: cup.id, match: semi.id });
    expect(again.error).toBeUndefined();
    expect(again.code).not.toBe(code);
  }, 30_000);
});
