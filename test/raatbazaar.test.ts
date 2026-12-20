import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/raatbazaar/brain.js';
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

describe('Raat Bazaar 2v2', () => {
  const four = ['A', 'B', 'C', 'D'];
  function teamSetUp(opts: object = {}, teams = true, bots: string[] = [], seed = 1) {
    const clock = { t: 1_000 };
    const g = new RaatBazaarGame(four, { ...cfg(opts), teams }, intOf(seed), bots, mulberry32(seed + 3), () => clock.t);
    return { g, clock };
  }
  /** a straight lane of junctions: A's and C's gates at 0, B's and D's at the far end */
  function onLine4(g: RaatBazaarGame, stalls: RaatStall[], n = 7) {
    g.nodes = Array.from({ length: n }, (_, i) => ({ x: i / (n - 1), y: 0.5 }));
    g.lanes = Array.from({ length: n - 1 }, (_, i) => [i, i + 1] as [number, number]);
    g.gates = [0, n - 1, 0, n - 1];
    g.stalls = stalls;
    g.runners = [0, 1, 2, 3].flatMap((seat) => [0, 1].map((k) => ({ seat, k, node: g.gates[seat], work: 0 })));
  }
  const put = (g: RaatBazaarGame, seat: number, k: number, node: number) => (g.runners.find((r) => r.seat === seat && r.k === k)!.node = node);
  /** one minute where A + C open the 5 together, A + B split the 3, and B + C + D split the 2 */
  function threeStalls(teams: boolean) {
    const s = teamSetUp({ markets: 1 }, teams);
    onLine4(s.g, [stall(2, 5), stall(4, 3), stall(5, 2)]);
    put(s.g, 0, 0, 2);
    put(s.g, 2, 0, 2);
    put(s.g, 0, 1, 4);
    put(s.g, 1, 0, 4);
    put(s.g, 1, 1, 5);
    put(s.g, 2, 1, 5);
    put(s.g, 3, 0, 5);
    s.g.setOrder('A', 0, 2);
    s.g.setOrder('A', 1, 4);
    s.g.setOrder('C', 0, 2);
    s.g.setOrder('C', 1, 5);
    s.g.setOrder('B', 0, 4);
    s.g.setOrder('B', 1, 5);
    s.g.setOrder('D', 0, 5);
    s.g.lock('D');
    const ev = tick(s.g, s.clock);
    return { ...s, ev };
  }

  it('teams are seats 0 & 2 against 1 & 3, with pooled scores, team scores and own scores in every view', () => {
    const { g } = teamSetUp();
    expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    const v = g.view('B', true);
    expect(v).toMatchObject({ teams: [['A', 'C'], ['B', 'D']], teamScores: [0, 0], ownScores: { A: 0, B: 0, C: 0, D: 0 } });
    expect(v.runners).toHaveLength(8);
    // orders stay secret from the partner too
    g.setOrder('A', 0, g.stalls[0].node);
    expect(g.view('C', true).myOrders).toEqual([null, null]);
    expect(g.view('W', false)).toMatchObject({ myOrders: null, teams: [['A', 'C'], ['B', 'D']] });
  });

  it('a stall splits between teams, not partners; a team share counts for its lower opening seat', () => {
    const { g, ev } = threeStalls(true);
    const full = raatPay(5, 1, false);
    expect(g.stalls[0]).toMatchObject({ openedBy: [0, 2], minute: 1, paid: full });
    expect(g.stalls[1]).toMatchObject({ openedBy: [0, 1], paid: Math.floor(raatPay(3, 1, false) / 2) });
    expect(g.stalls[2]).toMatchObject({ openedBy: [1, 2, 3], paid: Math.floor(raatPay(2, 1, false) / 2) });
    const own = { A: full + 28, B: 28 + 19, C: 19, D: 0 };
    const v = g.view('A', true);
    expect(v.ownScores).toEqual(own);
    expect(v.teamScores).toEqual([own.A + own.C, own.B + own.D]);
    expect(v.scores).toEqual({ A: own.A + own.C, C: own.A + own.C, B: own.B + own.D, D: own.B + own.D });
    expect(ev).toContainEqual({ kind: 'raatbazaar', ev: { type: 'minute', market: 1, minute: 1, opened: [{ stall: 0, seats: ['A', 'C'], each: full }, { stall: 1, seats: ['A', 'B'], each: 28 }, { stall: 2, seats: ['B', 'C', 'D'], each: 19 }] } });
    const minute = (opened: { stall: number; seats: string[]; each: number }[]) => ({ kind: 'raatbazaar', ev: { type: 'minute', market: 1, minute: 1, opened } }) as GameEvent;
    expect(raatbazaarModule.describe(g, minute([{ stall: 0, seats: ['A', 'C'], each: full }]), name)).toEqual(['play', `A and C open the 5 stall together: +${full} 🏮`]);
    expect(raatbazaarModule.describe(g, minute([{ stall: 1, seats: ['A', 'B'], each: 28 }]), name)).toEqual(['play', 'A and B split the 3 stall: 28 a team']);
    // every stall open: the market and the game end; the pooled team wins together
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['A', 'C']);
    expect(g.view('A', true).places).toEqual({ A: 1, C: 1, B: 2, D: 2 });
    expect(g.places).toEqual(['A', 'C', 'B', 'D']);
    expect(g.losers()).toEqual(['B', 'D']);
    expect(raatbazaarModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', `Game over. A and C win with ${own.A + own.C} 🎉`]);
    // best-score counters keep each player's own earnings
    expect(raatbazaarModule.tallies!(g, 'C')).toMatchObject({ bestScore: 19, stalls: 2 });
  });

  it('level teams tie: everyone still in shares 1st', () => {
    const { g, clock } = teamSetUp({ markets: 1 });
    onLine4(g, [stall(3, 4)]);
    put(g, 0, 0, 3);
    put(g, 1, 0, 3);
    g.setOrder('A', 0, 3);
    g.setOrder('B', 0, 3);
    for (const id of four) g.lock(id);
    tick(g, clock);
    expect(g.over).toBe(true);
    expect(g.view('A', true).teamScores).toEqual([38, 38]);
    expect(g.winners().sort()).toEqual(four);
    expect(g.view('A', true).places).toEqual({ A: 1, B: 1, C: 1, D: 1 });
    expect(raatbazaarModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. Both teams tie with 38 🤝']);
  });

  it("a leaver's runners go and their money stays in the pool; the partner plays on; a team fully gone is a walk-out", () => {
    const { g, clock } = teamSetUp({ markets: 1 });
    g.scores.set('C', 50);
    g.leave('C');
    expect(g.over).toBe(false);
    expect(g.runners.filter((r) => r.seat === 2)).toEqual([]);
    expect(g.view('A', true).teamScores).toEqual([50, 0]);
    expect(() => g.lock('C')).toThrow("You're not playing this game");
    g.setOrder('A', 0, g.stalls[0].node);
    tick(g, clock);
    expect(g.minute).toBe(1);
    g.leave('B');
    expect(g.over).toBe(false);
    g.leave('D');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['A']);
    expect(g.view('A', true).places).toEqual({ A: 1, B: 2, C: 2, D: 2 });
    expect(raatbazaarModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. A wins 🎉']);
    const w = teamSetUp();
    w.g.leave('B');
    w.g.leave('D');
    expect(w.g.winners()).toEqual(['A', 'C']);
    expect(raatbazaarModule.describe(w.g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. A and C win 🎉']);
    // a kick that empties a team: nobody wins
    const k = teamSetUp();
    k.g.leave('B');
    k.g.removePlayer('D');
    expect(k.g.over && k.g.aborted).toBe(true);
    expect(k.g.winners()).toEqual([]);
    expect(raatbazaarModule.describe(k.g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('a Hard bot leaves a stall its partner opens first and sends both runners elsewhere', () => {
    const { g } = teamSetUp({ markets: 1 });
    onLine4(g, [stall(1, 6), stall(5, 5), stall(6, 4)], 11);
    for (const k of [0, 1]) {
      put(g, 0, k, 3);
      put(g, 2, k, 1);
      put(g, 1, k, 10);
      put(g, 3, k, 10);
    }
    for (let s = 1; s <= 20; s++) {
      const want = decide(g.view('A', true), 'A', 'hard', mulberry32(s));
      expect(want).not.toContain(1);
      expect([...want].sort()).toEqual([5, 6]);
    }
  });

  it('bots play whole 2v2 games at every level; partners always share the result', () => {
    for (const level of ['normal', 'hard', 'expert'] as const) {
      const clock = { t: 0 };
      const g = new RaatBazaarGame(four, { ...cfg({ markets: 1 }), botLevel: level, teams: true }, intOf(7), four, mulberry32(9), () => clock.t);
      for (let s = g.nextStep(), n = 0; s && n < 500; s = g.nextStep(), n++) {
        clock.t = Math.max(clock.t, s.at);
        s.run();
      }
      expect(g.over).toBe(true);
      const v = g.view('A', true);
      expect(v.places.A).toBe(v.places.C);
      expect(v.places.B).toBe(v.places.D);
      expect(v.teamScores![0] + v.teamScores![1]).toBe(Object.values(v.ownScores!).reduce((a, b) => a + b, 0));
    }
  });

  it('the same 4-player game with teams off is unchanged: partners are rivals and split', () => {
    const { g } = threeStalls(false);
    expect(g.teams).toBeNull();
    expect(g.stalls[0]).toMatchObject({ openedBy: [0, 2], paid: Math.floor(raatPay(5, 1, false) / 2) });
    expect(g.stalls[2]).toMatchObject({ openedBy: [1, 2, 3], paid: Math.floor(raatPay(2, 1, false) / 3) });
    const v = g.view('A', true);
    expect(v).toMatchObject({ teams: null, teamScores: null, ownScores: null });
    expect(v.scores.A).toBe(g.scores.get('A'));
    expect(g.winners()).toEqual(['A']);
  });
});
