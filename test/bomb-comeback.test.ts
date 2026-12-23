import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOMB_BACK_MS, BOMB_COMEBACK_MS, type BombGame } from '../src/games/bomb/game.js';
import { bombModule } from '../src/games/bomb/module.js';
import { PluggedDriver } from '../src/games/driver.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { resumeRoom } from '../src/persist/resume.js';
import type { Room } from '../src/rooms.js';
import type { GameEvent } from '../src/tableTypes.js';
import { BOMB_BREAK_MS, EXTRA_NOTES, type BombView, type GameConfig } from '../src/types.js';
import { playing } from './persist/movers.js';

const T0 = new Date('2026-12-23T10:00:00Z').getTime();
const sale = bombModule.extra!;
const rng = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const bomb = (g: BombGame) => (bombModule.view(g, 'a', true) as { bomb: BombView }).bomb;

function create(ids: string[], buyers: string[] | null = ids, bots: string[] = []): BombGame {
  const r = rng(7);
  const g = bombModule.create(ids, { game: 'bomb', botLevel: 'hard', opts: { hearts: 2 } } as unknown as GameConfig, (n) => Math.floor(r() * n), bots);
  if (buyers) sale.setBuyers(g, new Set(buyers));
  return g;
}

/** plays the next automatic step at its time */
function step(g: BombGame): GameEvent[] {
  const a = bombModule.auto(g)!;
  vi.setSystemTime(Date.now() + Math.ceil(a.delayMs));
  return a.run();
}

/** the bomb goes off in this player's hands, on their last heart */
function blow(g: BombGame, id: string): GameEvent[] {
  while (g.phase !== 'play') step(g);
  for (let i = 0; g.holder !== id && i < 20; i++) bombModule.move(g, g.holder!, { type: 'answer', task: g.task!.task.id, choice: g.task!.answer });
  expect(g.holder).toBe(id);
  g.hearts.set(id, 1);
  g.botPlan = null;
  for (;;) {
    const events = step(g);
    if (g.phase !== 'play') return events;
  }
}

describe('Bomb Pass: come back with one heart', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: T0 }));
  afterEach(() => vi.useRealTimers());

  it('offered to the player who just went out with two others alive, in a longer break everyone sees', () => {
    const g = create(['a', 'b', 'c']);
    blow(g, 'b');
    const now = Date.now();
    const v = bomb(g);
    expect(v.nextAt).toBe(now + BOMB_COMEBACK_MS);
    expect(v.comeback).toEqual({ playerId: 'b', until: now + BOMB_COMEBACK_MS - 700 });
    expect(v.places).toEqual({ b: 3 });
    expect(sale.offer(g, 'b')).toEqual({ ms: BOMB_COMEBACK_MS - 700 });
    expect(sale.offer(g, 'a')).toBeNull();
    expect(sale.offer(g, 'c')).toBeNull();
    // yes until the real end, though the shown time is over
    vi.setSystemTime(now + BOMB_COMEBACK_MS - 100);
    expect(sale.offer(g, 'b')).toEqual({ ms: 0 });
    vi.setSystemTime(now + BOMB_COMEBACK_MS);
    expect(sale.offer(g, 'b')).toBeNull();
    // nobody bought: the next round starts without them
    step(g);
    expect(bomb(g)).toMatchObject({ phase: 'play', holder: 'c' });
    expect(bomb(g).comeback).toBeUndefined();
    expect(() => sale.buy(g, 'b')).toThrow();
    expect(g.hearts.get('b')).toBe(0);
  });

  it('nothing changes in every other case', () => {
    const usual = (g: BombGame, id: string) => {
      expect(bomb(g).nextAt).toBe(Date.now() + BOMB_BREAK_MS);
      expect('comeback' in bomb(g)).toBe(false);
      expect(sale.offer(g, id)).toBeNull();
    };
    // buyers never set (the offline runner), an empty set, someone else, a bot
    for (const g of [create(['a', 'b', 'c'], null), create(['a', 'b', 'c'], []), create(['a', 'b', 'c'], ['a', 'c']), create(['a', 'b', 'c'], ['a', 'b', 'c'], ['b'])]) {
      blow(g, 'b');
      usual(g, 'b');
      // able to pay only later: too late for this break
      sale.setBuyers(g, new Set(['a', 'b', 'c']));
      usual(g, 'b');
    }
    // a heart left
    const g = create(['a', 'b', 'c']);
    while (g.phase !== 'boom') step(g);
    usual(g, g.lastBoom!.playerId);
    // one other alive: the game ends as before
    const two = create(['a', 'b']);
    expect(blow(two, 'b').at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect(sale.offer(two, 'b')).toBeNull();
    expect(two.places).toEqual(['a', 'b']);
  });

  it('buying brings them fully back and cuts the break; a second time is not offered, and places stay right', () => {
    const g = create(['a', 'b', 'c', 'd']);
    sale.setBuyers(g, new Set(['a']));
    blow(g, 'd');
    step(g);
    blow(g, 'a');
    expect(bomb(g).places).toEqual({ d: 4, a: 3 });
    vi.setSystemTime(Date.now() + 1_000);
    const key = bombModule.turnKey(g);
    const events = sale.buy(g, 'a');
    expect(events).toEqual([{ kind: 'bomb', ev: { type: 'back', playerId: 'a' } }]);
    expect(bombModule.describe(g, events[0], () => 'Asha')).toEqual(['play', EXTRA_NOTES.comeback('Asha')]);
    expect(bombModule.turnKey(g)).not.toBe(key);
    expect(bombModule.auto(g)!.delayMs).toBe(BOMB_BACK_MS);
    const v = bomb(g);
    expect(v.hearts.a).toBe(1);
    expect(v.places).toEqual({ d: 4 });
    expect(v.comeback).toBeUndefined();
    expect(g.outOrder).toEqual(['d']);
    expect(g.alive('a') && g.inPlay('a')).toBe(true);
    expect(g.placeOf('a')).toBeNull();
    expect(sale.offer(g, 'a')).toBeNull();
    expect(() => sale.buy(g, 'a')).toThrow();
    // the bomb goes round to them again
    step(g);
    expect(g.holder).toBe('b');
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      seen.add(g.holder!);
      bombModule.move(g, g.holder!, { type: 'answer', task: g.task!.task.id, choice: g.task!.answer });
    }
    expect([...seen].sort()).toEqual(['a', 'b', 'c']);
    // out again with two others alive: the usual break
    expect(blow(g, 'a')[0]).toMatchObject({ ev: { type: 'boom', playerId: 'a', out: true, place: 3 } });
    expect(sale.offer(g, 'a')).toBeNull();
    expect(bomb(g).nextAt).toBe(Date.now() + BOMB_BREAK_MS);
    blow(g, 'c');
    expect(g.over).toBe(true);
    expect(g.places).toEqual(['b', 'c', 'a', 'd']);
    expect(bomb(g).places).toEqual({ a: 3, b: 1, c: 2, d: 4 });
    expect(g.winners()).toEqual(['b']);
    expect(bombModule.tallies(g, 'a')).toMatchObject({ booms: 2 });
  });

  it('a returned player can win, and each player has their own offer', () => {
    const g = create(['a', 'b', 'c']);
    blow(g, 'a');
    sale.buy(g, 'a');
    blow(g, 'b');
    expect(sale.offer(g, 'b')).not.toBeNull();
    step(g);
    blow(g, 'c');
    expect(g.winners()).toEqual(['a']);
    expect(g.places).toEqual(['a', 'c', 'b']);
    expect(g.losers()).toEqual(['b', 'c']);
  });

  it('a late buy never makes the break longer', () => {
    const g = create(['a', 'b', 'c']);
    blow(g, 'b');
    const end = g.nextAt!;
    vi.setSystemTime(end - 500);
    sale.buy(g, 'b');
    expect(g.nextAt).toBe(end);
  });

  it('paying from someone who can no longer pay for more still works: the offer is theirs until it ends', () => {
    const g = create(['a', 'b', 'c']);
    blow(g, 'b');
    sale.setBuyers(g, new Set());
    expect(sale.offer(g, 'b')).not.toBeNull();
    sale.buy(g, 'b');
    expect(g.alive('b')).toBe(true);
  });

  it('leaving or being removed during the offer ends it and the wait', () => {
    for (const go of [(g: BombGame) => g.leave('b'), (g: BombGame) => g.removePlayer('b')]) {
      const g = create(['a', 'b', 'c']);
      blow(g, 'b');
      const key = bombModule.turnKey(g);
      expect(go(g)).toEqual([]);
      expect(bombModule.turnKey(g)).not.toBe(key);
      expect(sale.offer(g, 'b')).toBeNull();
      expect(bomb(g).comeback).toBeUndefined();
      expect(bombModule.auto(g)!.delayMs).toBe(BOMB_BACK_MS);
      expect(() => sale.buy(g, 'b')).toThrow();
      step(g);
      expect(g.phase).toBe('play');
      blow(g, 'a');
      expect(g.winners()).toEqual(['c']);
    }
  });

  it('others leaving during the offer: it stays with two alive, and ends with the game when one is left', () => {
    const g = create(['a', 'b', 'c', 'd']);
    blow(g, 'b');
    g.leave('a');
    expect(sale.offer(g, 'b')).not.toBeNull();
    g.leave('c');
    expect(g.over).toBe(true);
    expect(sale.offer(g, 'b')).toBeNull();
    expect(bomb(g).comeback).toBeUndefined();
    expect(g.places).toEqual(['d', 'b']);
    // after the buy, the returned player is one of those left
    const h = create(['a', 'b', 'c']);
    blow(h, 'b');
    sale.buy(h, 'b');
    h.leave('a');
    expect(h.over).toBe(false);
    h.leave('c');
    expect(h.winners()).toEqual(['b']);
    // stopped by the host during the offer
    const s = create(['a', 'b', 'c']);
    blow(s, 'b');
    s.close();
    expect(sale.offer(s, 'b')).toBeNull();
    expect(bomb(s).comeback).toBeUndefined();
  });

  /** a room of three people whose second player just went out */
  function room(buyers = true): { r: Room; g: BombGame; id: string } {
    const r = playing('bomb', 3, 0, { hearts: 2 });
    const g = r.plugged as BombGame;
    if (buyers) sale.setBuyers(g, new Set(g.order));
    const id = g.order[1];
    blow(g, id);
    return { r, g, id };
  }

  it('the driver starts the next round after the cut break, not the long one', () => {
    const { r, g, id } = room();
    const driver: PluggedDriver = new PluggedDriver({ onMove: () => {}, onChat: () => {} }, () => true);
    for (const m of r.members) m.socketId = `s-${m.id}`;
    driver.wake(r);
    vi.advanceTimersByTime(1_000);
    sale.buy(g, id);
    driver.wake(r);
    vi.advanceTimersByTime(BOMB_BACK_MS - 10);
    expect(g.phase).toBe('boom');
    vi.advanceTimersByTime(20);
    expect(g.phase).toBe('play');
    driver.stop();
  });

  it('a restart in the middle: the offer goes on with the time left, and used stays used', () => {
    const { r, id } = room();
    const down = (x: Room) => {
      const doc = roomDoc(x, Date.now())!;
      vi.setSystemTime(Date.now() + 60_000);
      const back = roomFromDoc(doc);
      resumeRoom(back, doc.savedAt.getTime(), Date.now(), 3_000);
      return back;
    };
    vi.setSystemTime(Date.now() + 1_000);
    const b = down(r);
    const g = b.plugged as BombGame;
    expect(sale.offer(g, id)).toEqual({ ms: BOMB_COMEBACK_MS - 1_700 });
    sale.buy(g, id);
    const c = down(b).plugged as BombGame;
    blow(c, id);
    expect(sale.offer(c, id)).toBeNull();
  });

  it('a game saved before comebacks plays on', () => {
    const { r } = room(false);
    const doc = roomDoc(r, Date.now())!;
    const old = JSON.parse(doc.state, (_k, v) => {
      if (v && typeof v === 'object') for (const k of ['buyers', 'backUsed', 'backFor']) delete v[k];
      return v;
    });
    const g = roomFromDoc({ ...doc, state: JSON.stringify(old) }).plugged as BombGame;
    expect('backFor' in g || 'buyers' in g || 'backUsed' in g).toBe(false);
    expect(bomb(g).comeback).toBeUndefined();
    for (const id of g.order) expect(sale.offer(g, id)).toBeNull();
    step(g);
    expect(g.phase).toBe('play');
    // three alive again, so the offer works from the next BOOM on
    g.hearts.set(g.order[1], 1);
    g.outOrder.length = 0;
    sale.setBuyers(g, new Set(g.order));
    blow(g, g.order[0]);
    sale.buy(g, g.order[0]);
    expect(g.alive(g.order[0])).toBe(true);
  });
});

describe('Bomb Pass: the first bomb', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: T0 }));
  afterEach(() => vi.useRealTimers());

  it('never goes to a player who left or was removed in the countdown', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed * 7919);
      const g = bombModule.create(['a', 'b', 'c', 'd'], { game: 'bomb', botLevel: 'hard', opts: {} } as unknown as GameConfig, (n) => Math.floor(r() * n), []);
      if (seed % 2) g.leave('b');
      else g.removePlayer('b');
      step(g);
      expect(g.phase).toBe('play');
      expect(g.alive(g.holder!), `seed ${seed}: ${g.holder}`).toBe(true);
    }
  });
});
