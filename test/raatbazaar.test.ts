import { describe, expect, it } from 'vitest';
import { RAAT_MIN_MS, RAAT_START_MS, RaatBazaarGame } from '../src/games/raatbazaar/game.js';
import { RAAT_BIG, raatMap } from '../src/games/raatbazaar/map.js';
import { parseRaatBazaarMove, raatbazaarModule } from '../src/games/raatbazaar/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { RAAT_JUNCTIONS, RAAT_LOCK_MS, RAAT_MINUTES, RAAT_STALLS, raatDistances, raatPay, type RaatStall } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: object = {}) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'raatbazaar', opts }), botLevel: 'normal' as const });
const intOf = (seed: number) => {
  const r = mulberry32(seed);
  return (n: number) => Math.floor(r() * n);
};
const name = (id: string | null) => id ?? '?';

function setUp(ids = ['A', 'B'], opts: object = {}, bots: string[] = [], seed = 1) {
  const clock = { t: 1_000 };
  const g = new RaatBazaarGame(ids, cfg(opts), intOf(seed), bots, mulberry32(seed + 3), () => clock.t);
  return { g, clock };
}

const stall = (node: number, rate: number, setup = false): RaatStall => ({ node, rate, setup, openedBy: [], minute: null, paid: 0 });

/** a straight lane of junctions 0..n-1: A's gate at 0, B's at the far end */
function onLine(g: RaatBazaarGame, stalls: RaatStall[], n = 7) {
  g.nodes = Array.from({ length: n }, (_, i) => ({ x: i / (n - 1), y: 0.5 }));
  g.lanes = Array.from({ length: n - 1 }, (_, i) => [i, i + 1] as [number, number]);
  g.gates = [0, n - 1];
  g.stalls = stalls;
  g.runners = [0, 1].flatMap((seat) => [0, 1].map((k) => ({ seat, k, node: g.gates[seat], work: 0 })));
}

/** runs the next timed step */
function tick(g: RaatBazaarGame, clock: { t: number }): GameEvent[] {
  const s = g.nextStep()!;
  clock.t = Math.max(clock.t, s.at);
  return s.run();
}

const at = (g: RaatBazaarGame, seat: number, k: number) => g.runners.find((r) => r.seat === seat && r.k === k)!.node;

describe('Raat Bazaar map', () => {
  it.each([2, 3, 4, 5])('%i players: junctions, gates, stalls, every gate sees the same market', (P) => {
    const rand = intOf(P * 11);
    for (let i = 0; i < 30; i++) {
      const advanced = i % 2 === 1;
      const m = raatMap(P, advanced, rand);
      expect(m.nodes).toHaveLength(RAAT_JUNCTIONS[P] + P);
      expect(m.stalls).toHaveLength(RAAT_STALLS[P]);
      expect(new Set(m.gates).size).toBe(P);
      for (const n of m.nodes) expect(n.x >= 0 && n.x <= 1 && n.y >= 0 && n.y <= 1).toBe(true);
      const nodes = m.stalls.map((s) => s.node);
      expect(new Set(nodes).size).toBe(nodes.length);
      for (const s of m.stalls) {
        expect(m.gates).not.toContain(s.node);
        expect(s.rate).toBeGreaterThanOrEqual(2);
        expect(s.rate).toBeLessThanOrEqual(9);
        expect(s.openedBy).toEqual([]);
      }
      const d = raatDistances(m.nodes.length, m.lanes);
      expect(d.every((row) => row.every((x) => Number.isFinite(x)))).toBe(true);
      // big stalls apart
      const big = m.stalls.filter((s) => s.rate >= RAAT_BIG);
      for (const a of big) for (const b of big) if (a !== b) expect(d[a.node][b.node]).toBeGreaterThan(1);
      // rotational fairness: every gate has the same walks to the same stalls
      const sig = m.gates.map((g) => m.stalls.map((s) => `${d[g][s.node]}:${s.rate}:${s.setup}`).sort().join('|'));
      expect(new Set(sig).size).toBe(1);
      const setups = m.stalls.filter((s) => s.setup).length;
      if (advanced) {
        expect(setups).toBeGreaterThanOrEqual(Math.floor(m.stalls.length / 5));
        expect(setups).toBeLessThanOrEqual(Math.ceil(m.stalls.length / 2));
      } else expect(setups).toBe(0);
    }
  });

  it('a new game starts at market 1 with both runners of every seat at its gate', () => {
    const { g } = setUp(['A', 'B', 'C']);
    const v = g.view('A', true);
    expect(v).toMatchObject({ market: 1, markets: 3, minute: 0, minutes: RAAT_MINUTES, advanced: false, myOrders: [null, null] });
    expect(v.runners).toHaveLength(6);
    for (const r of v.runners) expect(r.node).toBe(v.gates[r.seat]);
    expect(v.lock.endsAt).toBe(1_000 + RAAT_START_MS + RAAT_LOCK_MS);
    expect(setUp(['A', 'B'], { markets: 1, advanced: true }).g.view('A', true)).toMatchObject({ markets: 1, advanced: true });
  });
});

describe('Raat Bazaar minutes', () => {
  it('runners walk a lane a minute and open the stall they stand on; orders to it clear', () => {
    const { g, clock } = setUp();
    onLine(g, [stall(3, 7), stall(5, 2)], 8);
    g.setOrder('A', 0, 3);
    expect(g.isLocked('A')).toBe(false);
    g.setOrder('A', 1, 0);
    expect(g.isLocked('A')).toBe(true);
    g.setOrder('B', 0, 3);
    g.setOrder('B', 1, 7);
    // everyone locked: the minute ends RAAT_MIN_MS after it opens
    expect(g.nextStep()!.at).toBe(g.openAt + RAAT_MIN_MS);
    tick(g, clock);
    expect([at(g, 0, 0), at(g, 1, 0), at(g, 0, 1)]).toEqual([1, 6, 0]);
    tick(g, clock);
    tick(g, clock);
    expect(at(g, 0, 0)).toBe(3);
    expect(at(g, 1, 0)).toBe(4);
    expect(g.stalls[0].openedBy).toEqual([]);
    const ev = tick(g, clock);
    // A opens at minute 4: 7 x 16
    expect(g.stalls[0]).toMatchObject({ openedBy: [0], minute: 4, paid: raatPay(7, 4, false) });
    expect(g.scores.get('A')).toBe(112);
    expect(ev).toContainEqual({ kind: 'raatbazaar', ev: { type: 'minute', market: 1, minute: 4, opened: [{ stall: 0, seats: ['A'], each: 112 }] } });
    expect(g.orders.get('A')![0]).toBeNull();
    expect(g.orders.get('B')![0]).toBeNull();
    expect(() => g.setOrder('B', 0, 3)).toThrow('That stall is already open');
  });

  it('two seats opening one stall in the same minute split it, rounding down; one seat with both runners gets it all', () => {
    const { g, clock } = setUp();
    onLine(g, [stall(3, 5), stall(1, 3)]);
    g.setOrder('A', 0, 3);
    g.setOrder('A', 1, 1);
    g.setOrder('B', 0, 3);
    g.setOrder('B', 1, 3);
    for (let i = 0; i < 4; i++) tick(g, clock);
    // minute 4: 5 x 16 = 80 split two ways
    expect(g.stalls.find((s) => s.node === 3)).toMatchObject({ openedBy: [0, 1], minute: 4, paid: 40 });
    expect(g.scores.get('B')).toBe(40);
    const odd = setUp();
    onLine(odd.g, [stall(3, 3)]);
    odd.g.setOrder('A', 0, 3);
    odd.g.setOrder('A', 1, 3);
    odd.g.setOrder('B', 0, 3);
    odd.g.setOrder('B', 1, 3);
    for (let i = 0; i < 4; i++) tick(odd.g, odd.clock);
    // 3 x 16 = 48 -> 24 each; with 3 x 15 = 45 it would round down
    expect(odd.g.scores.get('A')).toBe(24);
    expect(Math.floor(raatPay(3, 5, false) / 2)).toBe(22);
  });

  it('a setup stall takes two minutes of work, pays double, and walking away resets the work', () => {
    const { g, clock } = setUp(['A', 'B'], { advanced: true });
    onLine(g, [stall(1, 4, true)]);
    g.setOrder('A', 0, 1);
    g.setOrder('A', 1, 0);
    g.lock('B');
    tick(g, clock);
    expect(at(g, 0, 0)).toBe(1);
    g.lock('B');
    tick(g, clock);
    expect(g.runners.find((r) => r.seat === 0 && r.k === 0)!.work).toBe(1);
    expect(g.stalls[0].openedBy).toEqual([]);
    // walks off and back: the work starts again
    g.setOrder('A', 0, 2);
    g.lock('B');
    tick(g, clock);
    expect(g.runners.find((r) => r.seat === 0 && r.k === 0)!.work).toBe(0);
    g.setOrder('A', 0, 1);
    g.lock('B');
    tick(g, clock);
    g.lock('B');
    tick(g, clock);
    expect(g.stalls[0].openedBy).toEqual([]);
    g.lock('B');
    tick(g, clock);
    expect(g.stalls[0]).toMatchObject({ openedBy: [0], minute: 6, paid: raatPay(4, 6, true) });
    expect(g.scores.get('A')).toBe(4 * 2 * 14);
  });

  it('standing orders: a lock is harmless twice, orders may change after it, and stand-ins fill only empty orders', () => {
    const { g, clock } = setUp();
    onLine(g, [stall(2, 6), stall(5, 4)]);
    expect(g.lock('A')).toEqual([{ kind: 'raatbazaar', ev: { type: 'lock', playerId: 'A', auto: false } }]);
    expect(g.lock('A')).toEqual([]);
    g.setOrder('A', 1, 2);
    expect(g.view('B', true).lock.locked).toEqual(['A']);
    // B never chose: at the deadline the weakest brain sends both of B's runners
    expect(g.nextStep()!.at).toBe(g.endsAt);
    const ev = tick(g, clock);
    expect(ev).toContainEqual({ kind: 'raatbazaar', ev: { type: 'lock', playerId: 'B', auto: true } });
    expect(g.orders.get('B')!.every((o) => o !== null)).toBe(true);
    expect(at(g, 1, 0)).toBe(5);
    // A's runner 0 had no order and A had locked: it stays at the gate
    expect(at(g, 0, 0)).toBe(0);
    expect(at(g, 0, 1)).toBe(1);
  });

  it('refuses bad orders', () => {
    const { g } = setUp(['A', 'B'], {}, [], 2);
    expect(() => g.setOrder('A', 2, 0)).toThrow('Pick one of your runners');
    expect(() => g.setOrder('A', 0, 999)).toThrow('Pick a junction on the map');
    expect(() => g.setOrder('Z', 0, 0)).toThrow("You're not playing this game");
    expect(() => parseRaatBazaarMove({ type: 'order', runner: 0, node: 'x' })).toThrow('Pick a junction on the map');
    expect(() => parseRaatBazaarMove({ type: 'jump' })).toThrow('Invalid move');
    expect(parseRaatBazaarMove({ type: 'order', runner: 1, node: null })).toEqual({ type: 'order', runner: 1, node: null });
  });

  it('rivals never see my orders; watchers see none', () => {
    const { g } = setUp(['A', 'B', 'C']);
    g.setOrder('A', 0, g.stalls[0].node);
    expect(g.view('A', true).myOrders).toEqual([g.stalls[0].node, null]);
    expect(g.view('B', true).myOrders).toEqual([null, null]);
    expect(g.view('W', false).myOrders).toBeNull();
    expect(JSON.stringify(g.view('B', true))).not.toContain('"orders"');
  });
});

describe('Raat Bazaar markets and the end', () => {
  it('a market ends after minute 20, the next opens on a new map, and three markets add up', () => {
    const { g, clock } = setUp();
    const first = JSON.stringify(g.nodes);
    let markets = 0;
    let guard = 0;
    while (!g.over && guard++ < 200) {
      const ev = tick(g, clock);
      if (ev.some((e) => e.kind === 'raatbazaar' && e.ev.type === 'market')) {
        markets++;
        expect(g.minute).toBe(0);
        for (const r of g.runners) expect(r.node).toBe(g.gates[r.seat]);
      }
      if (g.nextAt !== null) {
        expect(g.minute === RAAT_MINUTES || g.stalls.every((s) => s.openedBy.length > 0)).toBe(true);
        expect(() => g.lock('A')).toThrow('The next market is opening');
        expect(g.view('A', true).lock.endsAt).toBeNull();
      }
    }
    expect(markets).toBe(2);
    expect(g.over).toBe(true);
    expect(g.market).toBe(3);
    expect(JSON.stringify(g.nodes)).not.toBe(first);
    expect(g.moves).toBeGreaterThan(3);
    expect(g.places).toHaveLength(2);
  });

  it('a market closes early once every stall is open; one market only with markets 1', () => {
    const { g, clock } = setUp(['A', 'B'], { markets: 1 });
    onLine(g, [stall(1, 5), stall(5, 5)]);
    g.setOrder('A', 0, 1);
    g.setOrder('A', 1, 1);
    g.setOrder('B', 0, 5);
    g.setOrder('B', 1, 5);
    tick(g, clock);
    tick(g, clock);
    expect(g.over).toBe(true);
    // equal scores share 1st
    expect(g.winners()).toEqual(['A', 'B']);
    expect(g.view('A', true).places).toEqual({ A: 1, B: 1 });
    expect(g.view('A', true).winnerIds).toEqual(['A', 'B']);
    expect(raatbazaarModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', `Game over. A and B share 1st with ${raatPay(5, 2, false)} 🎉`]);
  });

  it('a leaver takes their runners off the map, keeps their score and places last; a kick with two left aborts', () => {
    const { g, clock } = setUp(['A', 'B', 'C'], { markets: 1 });
    g.scores.set('C', 500);
    g.leave('C');
    expect(g.runners.filter((r) => r.seat === 2)).toEqual([]);
    expect(g.view('A', true).out).toEqual(['C']);
    expect(g.view('C', true).myOrders).toBeNull();
    expect(() => g.lock('C')).toThrow("You're not playing this game");
    g.scores.set('A', 10);
    let guard = 0;
    while (!g.over && guard++ < 100) tick(g, clock);
    expect(g.placeOf('C')).toBe(3);
    expect(g.losers()).toContain('C');
    const k = setUp(['A', 'B']);
    k.g.removePlayer('B');
    expect(k.g.over && k.g.aborted).toBe(true);
    expect(k.g.winners()).toEqual([]);
    const w = setUp(['A', 'B']);
    w.g.leave('B');
    expect(w.g.winners()).toEqual(['A']);
    expect(raatbazaarModule.describe(w.g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. A wins 🎉']);
  });

  it('bots decide before the minute ends, from their own view', () => {
    const { g, clock } = setUp(['A', 'B1', 'B2'], {}, ['B1', 'B2']);
    const step = g.nextStep()!;
    expect(step.at).toBeLessThan(g.openAt + RAAT_MIN_MS);
    const ev = tick(g, clock);
    expect(ev[0]).toMatchObject({ kind: 'raatbazaar', ev: { type: 'lock', auto: false } });
    tick(g, clock);
    expect(g.locked.has('B1') && g.locked.has('B2')).toBe(true);
    // the person still choosing: the minute waits for the deadline
    expect(g.nextStep()!.at).toBe(g.endsAt);
  });

  it('announces split and big stalls and new markets', () => {
    const { g } = setUp();
    onLine(g, [stall(1, 8), stall(2, 3)]);
    const big = { kind: 'raatbazaar', ev: { type: 'minute', market: 1, minute: 3, opened: [{ stall: 0, seats: ['A'], each: 136 }] } } as GameEvent;
    expect(raatbazaarModule.describe(g, big, name)).toEqual(['play', 'A opens the 8 stall: +136 🏮']);
    const split = { kind: 'raatbazaar', ev: { type: 'minute', market: 1, minute: 3, opened: [{ stall: 1, seats: ['A', 'B'], each: 25 }] } } as GameEvent;
    expect(raatbazaarModule.describe(g, split, name)).toEqual(['play', 'A and B split the 3 stall: 25 each']);
    expect(raatbazaarModule.describe(g, { kind: 'raatbazaar', ev: { type: 'market', market: 2 } }, name)).toEqual(['round', 'Market 2 of 3 opens 🏮']);
    expect(raatbazaarModule.describe(g, { kind: 'raatbazaar', ev: { type: 'lock', playerId: 'A', auto: false } }, name)).toBeNull();
  });
});
