import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aimAt } from '../src/games/darts/brain.js';
import { DARTS_AGAIN_ASKS, DARTS_AGAIN_FROM, DARTS_AGAIN_PAUSE_MS, DARTS_AGAIN_SPARE_MS, DARTS_BIG_PAUSE_MS, DARTS_TURN_PAUSE_MS, DartsGame } from '../src/games/darts/game.js';
import { dartsModule as mod } from '../src/games/darts/module.js';
import { PluggedDriver } from '../src/games/driver.js';
import { createLocalGame } from '../src/local/runner.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { DART_RINGS } from '../src/types.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';
import { playing, run } from './persist/movers.js';

const sale = mod.extra!;
const T20 = aimAt(20, (DART_RINGS.trebleIn + DART_RINGS.trebleOut) / 2);
const S3 = aimAt(3, 0.34);
const S20 = aimAt(20, 0.34);
const BULL = { x: 0, y: 0 };
const MISS = { x: 1.5, y: 1.5 };
type Spot = { x: number; y: number };
const name = (id: string | null) => id ?? '?';
const kinds = (events: GameEvent[]) => events.map((e) => (e.kind === 'darts' ? e.ev.type : e.kind));

/** A throws first; everyone in `buyers` can pay */
function table(n = 2, darts = 1, buyers = ['A', 'B', 'C', 'D', 'E', 'F'], bots: string[] = []) {
  const ids = ['A', 'B', 'C', 'D', 'E', 'F'].slice(0, n);
  const g = new DartsGame(ids, parseConfig({ decks: 1, bluffRule: 'one', game: 'darts', opts: { start: 301, darts } }), () => 0, bots, () => 0.5);
  const pay = (...who: string[]) => sale.setBuyers(g, new Set(who));
  pay(...buyers);
  const at = (id: string, p: Spot) => mod.move(g, id, { type: 'throw', ...p });
  const set = (id: string, left: number) => {
    g.left.set(id, left);
    if (g.turnId === id) g.turnStart = left;
  };
  const next = () => mod.auto(g)!.run();
  const offer = (id: string) => sale.offer(g, id);
  const buy = (id: string) => sale.buy(g, id);
  return { g, at, set, next, offer, buy, pay };
}

/** everyone 40 from zero, where a poor dart is on offer */
const closeIn = (g: DartsGame) => {
  for (const id of g.order) g.left.set(id, 40);
  g.turnStart = 40;
};

/** what a taken-back dart must restore */
const state = (g: DartsGame) => {
  const { last: _last, ...view } = g.view();
  return JSON.stringify({ view, played: [...g.played], stats: [...g.stats], turnDone: g.turnDone });
};

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-23T10:00:00Z') }));
afterEach(() => vi.useRealTimers());

describe('Darts: throw that dart again', () => {
  it('after each dart of a turn: no limit until the next dart, and everything goes back', () => {
    for (const nth of [1, 2, 3]) {
      const { g, at, set, offer, buy } = table(2, 3);
      set('A', 150);
      // the turn's last dart is on offer only when it was a poor one
      const [spot, score] = nth < 3 ? [BULL, 50] : [S3, 3];
      expect(offer('A')).toBeNull();
      for (let k = 1; k < nth; k++) at('A', BULL);
      const before = state(g);
      const [seq, key] = [g.seq, mod.turnKey(g)];
      at('A', spot);
      expect(offer('B')).toBeNull();
      expect(offer('A')).toEqual({ ms: nth < 3 ? null : DARTS_AGAIN_PAUSE_MS - DARTS_AGAIN_SPARE_MS });
      const thrownKey = mod.turnKey(g);
      const ev = buy('A');
      expect(ev).toEqual([{ kind: 'darts', ev: { type: 'again', playerId: 'A', dart: expect.objectContaining({ dart: nth, score, playerId: 'A' }) } }]);
      expect(mod.describe(g, ev[0], name)).toEqual(['play', '🎯 A throws that dart again']);
      expect(state(g)).toBe(before);
      expect(g.view().last).toBeNull();
      // a fresh turn clock, and the dart to throw
      expect([key, thrownKey]).not.toContain(mod.turnKey(g));
      expect(mod.auto(g)).toBeNull();
      expect(g.turnId).toBe('A');
      at('A', S20);
      expect(g.last).toMatchObject({ seq: seq + 2, dart: nth, score: 20 });
      expect(g.left.get('A')).toBe(150 - 50 * (nth - 1) - 20);
      // once a game
      expect(offer('A')).toBeNull();
      expect(() => buy('A')).toThrow("You can't buy this right now");
    }
  });

  it('a good last dart stays: no offer that is gone before anyone can decide, and the usual pause', () => {
    const { g, at, buy, offer, pay } = table(2, 3);
    for (let k = 0; k < 3; k++) at('A', T20);
    expect(offer('A')).toBeNull();
    expect(() => buy('A')).toThrow("You can't buy this right now");
    pay('A');
    expect([offer('A'), mod.auto(g)!.delayMs, mod.tallies(g, 'A').t180]).toEqual([null, DARTS_TURN_PAUSE_MS, 1]);
  });

  it('after a bust: the darts before it count again, with 4 s to decide', () => {
    const { g, at, set, offer, buy } = table(2, 3);
    set('A', 70);
    at('A', T20);
    const before = state(g);
    at('A', T20);
    expect(g.left.get('A')).toBe(70);
    expect(mod.auto(g)!.delayMs).toBe(DARTS_AGAIN_PAUSE_MS);
    expect(offer('A')).toEqual({ ms: DARTS_AGAIN_PAUSE_MS - DARTS_AGAIN_SPARE_MS });
    buy('A');
    expect(state(g)).toBe(before);
    expect(g.left.get('A')).toBe(10);
    // busting again ends the turn as usual
    at('A', T20);
    expect(g.turnDone).toBe(true);
    expect(mod.auto(g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
  });

  it('the offer ends with the pause and when the next player steps up', () => {
    const { g, at, set, offer, next } = table();
    set('A', 40);
    at('A', MISS);
    vi.advanceTimersByTime(1_000);
    expect(offer('A')).toEqual({ ms: 2_300 });
    vi.advanceTimersByTime(2_500);
    // the app's time is up, the server still says yes until the real end
    expect(offer('A')).toEqual({ ms: 0 });
    vi.advanceTimersByTime(500);
    expect(offer('A')).toBeNull();
    next();
    expect(g.turnId).toBe('B');
    expect(offer('A')).toBeNull();
  });

  it('pause lengths: longer only for a poor dart close to zero, of a buyer who has not used it', () => {
    const cases: [number, Spot, string[], number, number][] = [
      [2, MISS, ['A'], 40, DARTS_AGAIN_PAUSE_MS],
      [2, S3, ['A'], DARTS_AGAIN_FROM, DARTS_AGAIN_PAUSE_MS],
      [2, S3, ['A'], DARTS_AGAIN_FROM + 1, DARTS_TURN_PAUSE_MS],
      [2, MISS, ['A'], 301, DARTS_TURN_PAUSE_MS],
      [2, S20, ['A'], 40, DARTS_TURN_PAUSE_MS],
      [2, MISS, ['B'], 40, DARTS_TURN_PAUSE_MS],
      [2, MISS, [], 40, DARTS_TURN_PAUSE_MS],
      [6, MISS, ['A'], 40, DARTS_AGAIN_PAUSE_MS],
      [6, MISS, ['A'], 301, DARTS_BIG_PAUSE_MS],
      [6, S20, ['A'], 40, DARTS_BIG_PAUSE_MS],
      [6, MISS, [], 40, DARTS_BIG_PAUSE_MS],
    ];
    for (const [n, spot, buyers, left, ms] of cases) {
      const { g, at, set, offer } = table(n, 1, buyers);
      set('A', left);
      at('A', spot);
      expect(mod.auto(g)!.delayMs, `${n} ${spot.x} ${buyers} ${left}`).toBe(ms);
      expect(offer('A') !== null).toBe(ms === DARTS_AGAIN_PAUSE_MS);
    }
  });

  it("left unused twice at a turn's end: asked no more there, so the table stops waiting; between darts it stays", () => {
    const { g, at, set, next, offer } = table();
    for (let k = 0; k <= DARTS_AGAIN_ASKS; k++) {
      set('A', 40);
      at('A', MISS);
      expect(offer('A') !== null).toBe(k < DARTS_AGAIN_ASKS);
      expect(mod.auto(g)!.delayMs).toBe(k < DARTS_AGAIN_ASKS ? DARTS_AGAIN_PAUSE_MS : DARTS_TURN_PAUSE_MS);
      next();
      // each seat counts for itself
      set('B', 40);
      at('B', k < DARTS_AGAIN_ASKS ? S20 : MISS);
      expect(offer('B') !== null).toBe(k === DARTS_AGAIN_ASKS);
      next();
    }
    const m = table(2, 3);
    m.g.unused = new Map([['A', DARTS_AGAIN_ASKS]]);
    m.at('A', MISS);
    expect(m.offer('A')).toEqual({ ms: null });
  });

  it('turnKey changes when the pause does, and a new plan never moves its end', () => {
    const { g, at, set, pay, offer } = table();
    set('A', 40);
    at('A', MISS);
    const long = mod.turnKey(g);
    pay('A', 'B');
    expect(mod.turnKey(g)).toBe(long);
    vi.advanceTimersByTime(1_000);
    // they can't pay any more: what's left of the usual pause
    pay('B');
    expect(mod.turnKey(g)).not.toBe(long);
    expect(offer('A')).toBeNull();
    expect(mod.auto(g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS - 1_000);
    pay('A');
    expect(mod.auto(g)!.delayMs).toBe(DARTS_AGAIN_PAUSE_MS - 1_000);
    vi.advanceTimersByTime(2_000);
    pay();
    expect(mod.auto(g)!.delayMs).toBe(0);
    // a good dart: same pause, same key
    const t = table();
    t.at('A', S20);
    const key = mod.turnKey(t.g);
    t.pay();
    expect(mod.turnKey(t.g)).toBe(key);
    // mid-turn, who can pay never restarts the turn clock
    const m = table(2, 3);
    m.at('A', MISS);
    const mid = mod.turnKey(m.g);
    m.pay();
    expect(mod.turnKey(m.g)).toBe(mid);
  });

  it("the round's last dart: the places wait for the pause, also when someone already hit zero", () => {
    const { g, at, set, next, offer, buy } = table(3);
    set('A', 50);
    at('A', BULL);
    next();
    at('B', S20);
    next();
    set('C', 40);
    const ev = at('C', MISS);
    expect(kinds(ev)).toEqual(['throw', 'turnEnd']);
    expect(g.view()).toMatchObject({ waiting: ['A'], places: {}, turnId: 'C' });
    expect(offer('C')).not.toBeNull();
    buy('C');
    set('C', 50);
    // the dart thrown again wins: a bull-off with A, at once
    expect(kinds(at('C', BULL))).toEqual(['throw', 'turnEnd', 'bullOff']);
    expect(g.view().bullOff).toMatchObject({ ids: ['A', 'C'], place: 1 });
    expect(offer('C')).toBeNull();
    next();
    expect(g.turnId).toBe('A');
  });

  it('not bought: the round ends with the pause (places, the next round, game over)', () => {
    const three = table(3);
    three.set('A', 50);
    three.at('A', BULL);
    three.next();
    three.at('B', S20);
    three.next();
    three.set('C', 40);
    three.at('C', MISS);
    expect(three.next()).toEqual([{ kind: 'finish', playerId: 'A', place: 1 }]);
    expect(three.g.view()).toMatchObject({ round: 2, turnId: 'B', waiting: [], places: { A: 1 } });
    const two = table(2);
    two.set('A', 50);
    two.at('A', BULL);
    two.next();
    two.set('B', 40);
    expect(kinds(two.at('B', MISS))).toEqual(['throw', 'turnEnd']);
    expect(two.g.over).toBe(false);
    expect(kinds(two.next())).toEqual(['finish', 'finish', 'gameOver']);
    expect(two.g.places).toEqual(['A', 'B']);
    expect(two.offer('B')).toBeNull();
    // two on zero: the bull-off starts after the pause, its first thrower at once
    const four = table(3);
    for (const id of ['A', 'B']) {
      four.set(id, 50);
      four.at(id, BULL);
      four.next();
    }
    four.set('C', 40);
    four.at('C', MISS);
    expect(kinds(four.next())).toEqual(['bullOff']);
    expect(four.g.view()).toMatchObject({ turnId: 'A', thrown: [], bullOff: { ids: ['A', 'B'], thrown: [] } });
  });

  it('no offer open: the round ends with its last dart, as before', () => {
    const { g, at, set, next, pay, offer } = table(2, 1, ['A']);
    set('A', 50);
    at('A', BULL);
    next();
    expect(kinds(at('B', MISS))).toEqual(['throw', 'turnEnd', 'finish', 'finish', 'gameOver']);
    expect(g.over).toBe(true);
    pay('A', 'B');
    expect(offer('B')).toBeNull();
    // the round already ended: someone who can pay only now is too late
    const t = table(3, 1, []);
    t.set('A', 50);
    t.at('A', BULL);
    t.next();
    t.at('B', S20);
    t.next();
    expect(kinds(t.at('C', MISS))).toEqual(['throw', 'turnEnd', 'finish']);
    t.pay('C');
    expect(t.offer('C')).toBeNull();
    expect(mod.auto(t.g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
  });

  it('not for a winning dart, a bull-off dart, a bot, or a dart the clock threw', () => {
    const { g, at, set, next, offer } = table(2);
    for (const id of ['A', 'B']) {
      set(id, 50);
      at(id, BULL);
      expect(offer(id)).toBeNull();
      expect(mod.auto(g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
      next();
    }
    expect(g.bullOff).not.toBeNull();
    at('A', { x: 0.5, y: 0 });
    expect(offer('A')).toBeNull();
    expect(mod.auto(g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);

    const b = table(2, 1, ['A', 'B'], ['A']);
    mod.auto(b.g)!.run();
    expect(b.g.turnDone).toBe(true);
    expect(b.offer('A')).toBeNull();

    // the turn timer's dart, and a person's dart before it
    const c = table(2, 3);
    c.set('A', 66);
    c.at('A', S3);
    expect(c.offer('A')).not.toBeNull();
    mod.move(c.g, 'A', mod.botMove(c.g, 'A', 'hard', () => 0.5));
    expect(c.offer('A')).toBeNull();
    c.at('A', S3);
    expect(c.offer('A')).not.toBeNull();
  });

  it('each seat has its own one, and rounds stay fair', () => {
    const { g, at, set, next, buy } = table(3);
    for (const id of g.order) set(id, 60);
    const turns = new Map<string, number>();
    for (let k = 0; k < 9; k++) {
      const id = g.turnId!;
      at(id, k < 3 ? S3 : S20);
      if (k < 3) {
        buy(id);
        expect(g.turnId).toBe(id);
        at(id, S3);
      }
      turns.set(id, (turns.get(id) ?? 0) + 1);
      next();
    }
    expect([...turns]).toEqual([['A', 3], ['B', 3], ['C', 3]]);
    expect(g.view()).toMatchObject({ round: 4, left: { A: 17, B: 17, C: 17 } });
  });

  it('leaving during the pause: the places come first, as without the wait', () => {
    const last = (n: number, buyers?: string[]) => {
      const t = table(n, 1, buyers);
      const events: GameEvent[] = [];
      t.set('A', 50);
      t.at('A', BULL);
      t.next();
      for (const id of ['B', 'C', 'D'].slice(0, n - 1)) {
        t.set(id, 40);
        events.push(...t.at(id, MISS));
        if (id !== t.g.order[n - 1]) t.next();
      }
      return { ...t, events };
    };
    for (const how of ['leave', 'removePlayer'] as const) {
      // the thrower or the one on zero goes: A had won already
      for (const who of ['A', 'B']) {
        const { g } = last(2);
        expect(kinds(g[how](who)), `${how} ${who}`).toEqual(['finish', 'finish', 'gameOver']);
        expect(g.winners()).toEqual(['A']);
        expect(g.aborted).toBe(false);
      }
      // everything ends just as at a table where nobody can pay (the room lets a placed player leave, never kicks them)
      for (const [n, who] of [[3, 'A'], [3, 'C'], [4, 'A'], [4, 'D']] as const) {
        const [t, plain] = [last(n), last(n, [])];
        expect(kinds(t.events)).not.toContain('finish');
        const all = [...t.events, ...t.g[how](who)];
        expect(all, `${how} ${n} ${who}`).toEqual([...plain.events, ...(plain.g.placeOf(who) === null ? plain.g[how](who) : plain.g.leave(who))]);
        expect(t.g.view()).toEqual(plain.g.view());
        expect([t.g.winners(), t.g.losers(), t.g.placeOf('B')]).toEqual([plain.g.winners(), plain.g.losers(), plain.g.placeOf('B')]);
        expect(t.offer(who)).toBeNull();
      }
      // someone else goes: the thrower can still decide, in the same time
      const f = last(4);
      vi.advanceTimersByTime(1_000);
      expect(f.g[how]('B')).toEqual([]);
      expect(f.offer('D')).toEqual({ ms: 2_300 });
      expect(mod.auto(f.g)!.delayMs).toBe(3_000);
      f.buy('D');
      // used now: the round ends with the dart itself
      expect(f.at('D', S20).at(-1)).toEqual({ kind: 'finish', playerId: 'A', place: 1 });
      f.next();
      expect(f.g.view()).toMatchObject({ turnId: 'C', round: 2 });
    }
  });

  it('leaving mid-round during the pause: the next player steps up after the usual pause; down to one player ends the game', () => {
    const { g, at, set, next, offer } = table(3);
    set('A', 40);
    at('A', MISS);
    expect(offer('A')).not.toBeNull();
    expect(g.leave('A')).toEqual([]);
    expect(offer('A')).toBeNull();
    expect(mod.auto(g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
    next();
    expect(g.turnId).toBe('B');
    // only the thrower is left: they win at once
    set('B', 40);
    at('B', MISS);
    expect(offer('B')).not.toBeNull();
    expect(g.leave('C').map((e) => e.kind)).toEqual(['finish', 'gameOver']);
    expect(offer('B')).toBeNull();
  });

  it('the driver plays the longer pause, and follows when it gets shorter', () => {
    const room = playing('darts', 2, 0, { start: 301, darts: 1 });
    room.members.forEach((m) => (m.socketId = 's'));
    const g = room.plugged as DartsGame;
    const [first, second] = [g.turnId!, g.order.find((id) => id !== g.turnId)!];
    closeIn(g);
    let moves = 0;
    const driver = new PluggedDriver({ onMove: () => void moves++, onChat: () => {} }, () => true);
    sale.setBuyers(g, new Set([first, second]));
    g.throw(first, 1.5, 1.5);
    driver.wake(room);
    vi.advanceTimersByTime(3_900);
    expect([moves, g.turnId]).toEqual([0, first]);
    vi.advanceTimersByTime(200);
    expect([moves, g.turnId]).toEqual([1, second]);
    g.throw(second, 1.5, 1.5);
    driver.wake(room);
    vi.advanceTimersByTime(1_000);
    sale.setBuyers(g, new Set());
    driver.wake(room);
    vi.advanceTimersByTime(500);
    expect(g.turnId).toBe(second);
    vi.advanceTimersByTime(200);
    expect(g.turnId).toBe(first);
    driver.stop();
  });

  it('offline games never offer it and keep their pauses', () => {
    const r = createLocalGame('darts', { start: 301, darts: 1 }, [{ id: 'p', name: 'P' }, { id: 'q', name: 'Q' }]);
    const g = r.game as DartsGame;
    closeIn(g);
    r.move(g.turnId!, { kind: 'darts', move: { type: 'throw', ...MISS } } as never);
    expect(sale.offer(g, g.turnId!)).toBeNull();
    expect(mod.auto(g)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
  });
});

describe('Darts: throw again and saved games', () => {
  it('an open offer comes back with its time left, and one used stays used', () => {
    const r = playing('darts', 2, 0, { start: 301, darts: 1 });
    const g = r.plugged as DartsGame;
    closeIn(g);
    const id = g.turnId!;
    sale.setBuyers(g, new Set([id]));
    g.throw(id, 1.5, 1.5);
    const back = roomFromDoc(roomDoc(r, Date.now())!).plugged as DartsGame;
    expect(sale.offer(back, id)).toEqual(sale.offer(g, id));
    expect(kinds(sale.buy(back, id))).toEqual(['again']);
    back.throw(id, 1.5, 1.5);
    expect(sale.offer(back, id)).toBeNull();
  });

  it('a game saved by the older server plays on, and the next dart is on offer', () => {
    const r = playing('darts', 2, 0, { start: 301, darts: 1 });
    const g = r.plugged as DartsGame;
    closeIn(g);
    const id = g.turnId!;
    g.throw(id, 1.5, 1.5);
    for (const k of ['buyers', 'rethrown', 'undo']) delete (g as unknown as Record<string, unknown>)[k];
    const room = roomFromDoc(roomDoc(r, Date.now())!);
    const back = room.plugged as DartsGame;
    expect(mod.turnKey(back)).toBe(`${back.stepSeq}|${id}`);
    expect(sale.offer(back, id)).toBeNull();
    sale.setBuyers(back, new Set(back.order));
    expect(sale.offer(back, id)).toBeNull();
    expect(mod.auto(back)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
    mod.auto(back)!.run();
    const other = back.turnId!;
    expect(other).not.toBe(id);
    back.throw(other, 1.5, 1.5);
    expect(sale.offer(back, other)).not.toBeNull();
    run(room, 20_000);
    expect(back.over).toBe(true);
  });
});
