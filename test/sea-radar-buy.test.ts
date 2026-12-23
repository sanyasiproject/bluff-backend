import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluggedDriver } from '../src/games/driver.js';
import { SeaGame } from '../src/games/seabattle/game.js';
import { seabattleModule } from '../src/games/seabattle/module.js';
import { roomCodec } from '../src/persist/classes.js';
import type { Room } from '../src/rooms.js';
import { EXTRA_NOTES, SEA_FLEET, SEA_TURN_MS, type GameConfig, type SeaShip, type SeaView } from '../src/types.js';
import { playing } from './persist/movers.js';

const rng = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const FLEET: SeaShip[] = SEA_FLEET.map((len, i) => ({ x: 0, y: i * 2, len, v: false }));
const extra = seabattleModule.extra!;

function setup(ids: string[], opts: Record<string, unknown> = { powers: 'on' }, bots: string[] = []) {
  let t = 1e12;
  const config = { game: 'seabattle', botLevel: 'hard', opts } as unknown as GameConfig;
  const g = new SeaGame(ids, config, () => 0, bots, rng(1), () => t);
  return { g, pass: (ms: number) => (t += ms) };
}

/** everyone places FLEET and readies; a goes first */
function battle(ids: string[], opts?: Record<string, unknown>, bots?: string[]) {
  const s = setup(ids, opts, bots);
  for (const id of ids) {
    s.g.place(id, FLEET);
    s.g.markReady(id);
  }
  return s;
}

const seaOf = (g: SeaGame, me: string, seated = true): SeaView => {
  const v = seabattleModule.view(g, me, seated);
  if (v.kind !== 'seabattle') throw new Error('kind');
  return v.seabattle;
};

describe('Sea Battle: when a radar can be bought', () => {
  it('only on my own turn, with no limit but the turn', () => {
    const { g } = battle(['a', 'b', 'c']);
    expect(extra.kind).toBe('radar');
    expect(extra.offer(g, 'a')).toEqual({ ms: null });
    for (const id of ['b', 'c', 'watcher']) {
      expect(extra.offer(g, id)).toBeNull();
      expect(() => extra.buy(g, id)).toThrow();
    }
    g.fire('a', 'b', 9, 9);
    expect(extra.offer(g, 'a')).toBeNull();
    expect(extra.offer(g, 'b')).toEqual({ ms: null });
  });

  it('not while placing ships, not when the game is over', () => {
    const { g } = setup(['a', 'b']);
    expect(extra.offer(g, 'a')).toBeNull();
    g.markReady('a');
    expect(extra.offer(g, 'a')).toBeNull();
    g.markReady('b');
    expect(extra.offer(g, 'a')).toEqual({ ms: null });
    g.leave('b');
    expect(g.over).toBe(true);
    expect(extra.offer(g, 'a')).toBeNull();
    expect(() => extra.buy(g, 'a')).toThrow();
  });

  it('only with Powers on', () => {
    const { g } = battle(['a', 'b'], { powers: 'off' });
    expect(extra.offer(g, 'a')).toBeNull();
    expect(() => extra.buy(g, 'a')).toThrow();
    expect(g.held.get('a')).toEqual([]);
  });

  it('not with 2 held; again once one is used', () => {
    const { g } = battle(['a', 'b']);
    g.held.set('a', ['torpedo', 'radar']);
    expect(extra.offer(g, 'a')).toBeNull();
    g.radar('a', 'b', 5, 5);
    expect(extra.offer(g, 'a')).toEqual({ ms: null });
  });

  it('once a game each, even after it is used', () => {
    const { g } = battle(['a', 'b']);
    extra.buy(g, 'a');
    expect(extra.offer(g, 'a')).toBeNull();
    expect(() => extra.buy(g, 'a')).toThrow();
    g.radar('a', 'b', 5, 5);
    expect(extra.offer(g, 'a')).toBeNull();
    g.fire('a', 'b', 9, 9);
    expect(extra.offer(g, 'b')).toEqual({ ms: null });
    g.fire('b', 'a', 9, 9);
    expect(extra.offer(g, 'a')).toBeNull();
  });

  it('bots never', () => {
    const { g } = battle(['a', 'b'], undefined, ['a']);
    expect(g.turnId).toBe('a');
    extra.setBuyers(g, new Set(['a', 'b']));
    expect(extra.offer(g, 'a')).toBeNull();
  });
});

describe('Sea Battle: a bought radar', () => {
  it('is held like an earned one; the turn, its clock and the planned step stay as they were', () => {
    const { g, pass } = battle(['a', 'b', 'c']);
    pass(5_000);
    const before = { key: seabattleModule.turnKey(g), view: seaOf(g, 'a') };
    const events = extra.buy(g, 'a');
    expect(events).toEqual([{ kind: 'seabattle', ev: { type: 'bought', playerId: 'a' } }]);
    expect(seabattleModule.turnKey(g)).toBe(before.key);
    expect(seabattleModule.auto(g)!.delayMs).toBe(SEA_TURN_MS - 5_000);
    // nothing but the held list changed, for the buyer, a rival and a watcher
    expect(seaOf(g, 'a')).toEqual({ ...before.view, held: { a: ['radar'], b: [], c: [] } });
    for (const [me, seated] of [['b', true], ['zz', false]] as const) {
      expect(seaOf(g, me, seated).held.a).toEqual(['radar']);
      expect(seaOf(g, me, seated).seas.a.ships).toHaveLength(0);
    }
  });

  it('everybody hears who bought it, and nothing else', () => {
    const { g } = battle(['a', 'b']);
    const [e] = extra.buy(g, 'a');
    expect(seabattleModule.describe(g, e, (id) => (id === 'a' ? 'Asha' : 'Someone'))).toEqual(['play', EXTRA_NOTES.radar('Asha')]);
  });

  it('really scans: the count is only for the scanner and the turn goes on', () => {
    const { g } = battle(['a', 'b']);
    extra.buy(g, 'a');
    seabattleModule.move(g, 'a', { type: 'radar', target: 'b', x: 1, y: 1 });
    expect(seaOf(g, 'a').radars).toEqual([{ target: 'b', x: 0, y: 0, count: 6 }]);
    expect(seaOf(g, 'b').radars).toEqual([]);
    expect(seaOf(g, 'b').last!.count).toBeUndefined();
    expect(g.held.get('a')).toEqual([]);
    expect(g.turnId).toBe('a');
    expect(() => g.radar('a', 'b', 5, 5)).toThrow('no radar');
  });

  it('time out after buying: the shot is played, the radar stays for the next turn', () => {
    const { g } = battle(['a', 'b']);
    extra.buy(g, 'a');
    seabattleModule.auto(g)!.run();
    expect(g.last).toMatchObject({ by: 'a', kind: 'fire', auto: true });
    expect(g.held.get('a')).toContain('radar');
  });

  it('against bots: the person buys, uses it, and the game plays to its end with bots never buying', () => {
    const { g } = battle(['a', 'b', 'c'], undefined, ['b', 'c']);
    extra.buy(g, 'a');
    seabattleModule.move(g, 'a', { type: 'radar', target: 'b', x: 4, y: 4 });
    for (let n = 0; !g.over && n < 3000; n++) {
      for (const id of ['b', 'c']) expect(extra.offer(g, id)).toBeNull();
      seabattleModule.auto(g)!.run();
    }
    expect(g.over).toBe(true);
    expect([...g.bought!]).toEqual(['a']);
  });
});

describe('Sea Battle radar: saved games', () => {
  /** a room in battle, saved and read back; edit changes the saved fields */
  function reload(edit: (f: Record<string, unknown>) => void = () => {}, before: (g: SeaGame) => void = () => {}) {
    const r = playing('seabattle', 2);
    const g = r.plugged as SeaGame;
    for (const id of g.order) if (g.phase === 'place') g.markReady(id);
    before(g);
    const doc = JSON.parse(JSON.stringify(roomCodec.encode(r))) as { $f: { plugged: { $f: Record<string, unknown> } } };
    edit(doc.$f.plugged.$f);
    return (roomCodec.decode(doc) as Room).plugged as SeaGame;
  }

  it('a game saved by the older server sells one radar', () => {
    const g = reload((f) => {
      expect(f).toHaveProperty('bought');
      delete f.bought;
    });
    expect(g.bought).toBeUndefined();
    const id = g.turnId!;
    expect(extra.offer(g, id)).toEqual({ ms: null });
    extra.buy(g, id);
    expect(g.held.get(id)).toEqual(['radar']);
    expect(extra.offer(g, id)).toBeNull();
  });

  it('a bought radar and who bought it survive a restart', () => {
    const g = reload(undefined, (x) => void extra.buy(x, x.turnId!));
    const id = g.turnId!;
    expect(g.held.get(id)).toEqual(['radar']);
    expect(extra.offer(g, id)).toBeNull();
  });
});

describe('Sea Battle radar: the driver', () => {
  afterEach(() => void vi.useRealTimers());

  it('waking it after a buy keeps the running turn step: it still fires when the turn really ends', () => {
    vi.useFakeTimers({ now: 1e12 });
    const config = { game: 'seabattle', botLevel: 'hard', opts: { powers: 'on' } } as unknown as GameConfig;
    const g = new SeaGame(['a', 'b'], config, () => 0);
    for (const id of ['a', 'b']) g.markReady(id);
    const room = { plugged: g, config, members: [{ id: 'a', bot: false, socketId: 's' }], isBot: () => false } as unknown as Room;
    const onMove = vi.fn();
    const driver = new PluggedDriver({ onMove, onChat: () => {} }, () => true);
    driver.wake(room);
    vi.advanceTimersByTime(12_000);
    extra.buy(g, 'a');
    driver.wake(room);
    vi.advanceTimersByTime(SEA_TURN_MS - 12_000 - 1);
    expect(onMove).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onMove).toHaveBeenCalledTimes(1);
    driver.stop();
  });
});
