import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BombGame } from '../src/games/bomb/game.js';
import type { ChessTable } from '../src/games/chess/game.js';
import type { FruitGame } from '../src/games/fruit/game.js';
import type { SpikesGame } from '../src/games/spikes/game.js';
import type { WordHuntGame } from '../src/games/wordhunt/game.js';
import { moduleOf } from '../src/games/registry.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { resumeRoom, shiftTimes } from '../src/persist/resume.js';
import type { Room } from '../src/rooms.js';
import { playing, run } from './persist/movers.js';

const T0 = new Date('2026-11-28T10:00:00Z').getTime();

/** saved now, restored `downMs` later with the clocks resumed then */
function restart(r: Room, downMs: number, graceMs = 0): Room {
  const doc = roomDoc(r, Date.now())!;
  vi.setSystemTime(Date.now() + downMs);
  const back = roomFromDoc(doc);
  resumeRoom(back, doc.savedAt.getTime(), Date.now(), graceMs);
  return back;
}

/** runs the game's automatic steps that are due by now */
function due(r: Room): void {
  const mod = moduleOf(r.config.game as never);
  for (let i = 0; i < 50; i++) {
    const a = mod.auto(r.plugged!);
    if (!a || a.delayMs > 0) return;
    a.run();
  }
}

describe('clocks pause while the server is down', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }));
  afterEach(() => vi.useRealTimers());

  it('moves only clock times (not seeds, scores or Infinity)', () => {
    const obj = { at: T0 + 500, seed: 123_456_789, score: 40, never: Infinity, list: [T0, 3], map: new Map([['a', T0 - 1000]]) };
    shiftTimes(obj, T0, 60_000);
    expect(obj).toEqual({ at: T0 + 60_500, seed: 123_456_789, score: 40, never: Infinity, list: [T0 + 60_000, 3], map: new Map([['a', T0 + 59_000]]) });
  });

  it('chess: the side to move has the same time left after a minute down', () => {
    const r = playing('chess', 2, 0, { time: '5+0' });
    run(r, 6);
    vi.setSystemTime(Date.now() + 4_000);
    const g = r.plugged as ChessTable;
    const before = g.timeLeft(g.turn)!;
    expect(before).toBeLessThan(5 * 60_000);
    const b = restart(r, 60_000).plugged as ChessTable;
    expect(b.timeLeft(b.turn)).toBe(before);
    expect(b.timeLeft(b.turn === 'w' ? 'b' : 'w')).toBe(g.timeLeft(g.turn === 'w' ? 'b' : 'w'));
  });

  it('word hunt: the round keeps the time it had left', () => {
    const r = playing('wordhunt');
    due(r);
    vi.setSystemTime(Date.now() + 10_000);
    const clock = moduleOf('wordhunt').clock(r.plugged!);
    const left = clock ? clock.endsAt - Date.now() : null;
    const back = restart(r, 120_000);
    const after = moduleOf('wordhunt').clock(back.plugged!);
    expect(after ? after.endsAt - Date.now() : null).toBe(left);
    expect((back.plugged as WordHuntGame).round).toBe((r.plugged as WordHuntGame).round);
  });

  it('rang: game time left is kept', () => {
    const r = playing('rang', 2, 0);
    r.rang!.endsAt = Date.now() + 5 * 60_000;
    vi.setSystemTime(Date.now() + 30_000);
    const back = restart(r, 600_000);
    expect(back.rang!.endsAt! - Date.now()).toBe(4.5 * 60_000);
  });
});

describe('real-time games start their round again', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }));
  afterEach(() => vi.useRealTimers());

  it('fruit: the item on show comes back as the same round after the grace', () => {
    const r = playing('fruit');
    const g = r.plugged as FruitGame;
    vi.setSystemTime(Math.ceil(g.startsAt));
    due(r);
    vi.setSystemTime(Math.ceil(g.nextItemAt));
    due(r);
    expect(g.item).not.toBeNull();
    const round = g.round;
    const b = restart(r, 30_000, 3_000).plugged as FruitGame;
    expect(b.item).toBeNull();
    expect(b.round).toBe(round - 1);
    expect(b.nextItemAt).toBe(Date.now() + 3_000);
    vi.setSystemTime(Date.now() + 3_000);
    due(back(b));
    expect(b.item?.round).toBe(round);
    function back(x: FruitGame): Room {
      return { config: r.config, plugged: x } as unknown as Room;
    }
  });

  it('spikes: warned walls are called off and the next warning comes after the grace', () => {
    const r = playing('spikes');
    const g = r.plugged as SpikesGame;
    vi.setSystemTime(Math.ceil(g.startsAt));
    due(r);
    vi.setSystemTime(Math.ceil(g.nextWarnAt));
    due(r);
    expect(g.warnings.length).toBeGreaterThan(0);
    const b = restart(r, 20_000, 3_000).plugged as SpikesGame;
    expect(b.warnings).toEqual([]);
    expect(b.nextWarnAt).toBeGreaterThan(Date.now() + 3_000);
    expect([...b.lives.values()]).toEqual([...g.lives.values()]);
  });

  it('bomb: the same holder starts the round again with a fresh fuse', () => {
    const r = playing('bomb');
    const g = r.plugged as BombGame;
    vi.setSystemTime(Math.ceil(g.startsAt));
    due(r);
    expect(g.phase).toBe('play');
    const { round, holder } = g;
    const b = restart(r, 45_000, 3_000).plugged as BombGame;
    expect(b.round).toBe(round);
    expect(b.holder).toBe(holder);
    expect(b.roundAt).toBe(Date.now() + 3_000);
    expect(b.task).not.toBeNull();
    // nothing goes off during the grace
    expect(moduleOf('bomb').auto(b)!.delayMs).toBeGreaterThan(0);
  });
});
