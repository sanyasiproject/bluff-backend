import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aimAt, DART_AIM_NOISE, decide, targetFor } from '../src/games/darts/brain.js';
import { DartsGame } from '../src/games/darts/game.js';
import { dartsModule, parseDartsMove } from '../src/games/darts/module.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import type { GameEvent } from '../src/tableTypes.js';
import { DART_RINGS, dartScore, DARTS_TURN_CHOICES, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import { playing, run } from './persist/movers.js';

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cfg = (start = 301, botLevel: BotLevel = 'expert', darts?: unknown) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'darts', opts: { start, ...(darts === undefined ? {} : { darts }) } }), botLevel });
const T20 = aimAt(20, (DART_RINGS.trebleIn + DART_RINGS.trebleOut) / 2);
const name = (id: string | null) => id ?? '?';

/** a game where A goes first and darts land exactly where aimed (3 darts a turn unless said) */
function table(start = 301, n = 2, darts: number = 3) {
  const ids = ['A', 'B', 'C', 'D'].slice(0, n);
  const g = new DartsGame(ids, cfg(start, 'expert', darts), () => 0, [], seeded(1));
  const at = (id: string, x: number, y: number) => g.throw(id, x, y, 0);
  return { g, at };
}

/** the pause passes: the next player steps up */
const next = (g: DartsGame) => dartsModule.auto(g)!.run();

/** a whole turn of misses (any number of darts a turn) */
function threeMisses(g: DartsGame, id: string): GameEvent[] {
  const out: GameEvent[] = [];
  while (g.turnId === id && !g.turnDone) out.push(...g.throw(id, 1.5, 1.5, 0));
  return out;
}

describe('Darts rules', () => {
  it('scores the board: bull, outer bull, trebles, doubles, singles, miss', () => {
    expect(dartScore(0, 0)).toEqual({ ring: 'bull', number: 25, score: 50 });
    expect(dartScore(0, (DART_RINGS.bull + DART_RINGS.outerBull) / 2).score).toBe(25);
    expect(dartScore(T20.x, T20.y)).toEqual({ ring: 'treble', number: 20, score: 60 });
    const d16 = aimAt(16, (DART_RINGS.doubleIn + DART_RINGS.doubleOut) / 2);
    expect(dartScore(d16.x, d16.y)).toEqual({ ring: 'double', number: 16, score: 32 });
    const s3 = aimAt(3, 0.34);
    expect(dartScore(s3.x, s3.y)).toEqual({ ring: 'single', number: 3, score: 3 });
    expect(dartScore(1.1, 0).score).toBe(0);
  });

  it('three darts a turn, then the board shows them and the next player steps up', () => {
    const { g, at } = table();
    expect(g.turnId).toBe('A');
    expect(() => at('B', 0, 0)).toThrow('Not your turn');
    at('A', T20.x, T20.y);
    at('A', T20.x, T20.y);
    const ev = at('A', T20.x, T20.y);
    expect(g.left.get('A')).toBe(121);
    expect(ev.map((e) => (e.kind === 'darts' ? e.ev.type : e.kind))).toEqual(['throw', 'turnEnd']);
    expect(ev[1]).toMatchObject({ ev: { t180: true, total: 180, bust: false } });
    expect((g.stats.get('A')!.tallies as { t180: number }).t180).toBe(1);
    expect(dartsModule.describe(g, ev[1], name)).toEqual(['play', 'ONE HUNDRED AND EIGHTY! 🎯 A']);
    // the turn is done but still A's until the pause passes
    expect(g.turnDone).toBe(true);
    expect(g.view().thrown).toHaveLength(3);
    expect(() => at('A', 0, 0)).toThrow('Wait for the next turn');
    const step = dartsModule.auto(g)!;
    expect(step.delayMs).toBe(1600);
    step.run();
    expect(g.turnId).toBe('B');
    expect(g.view()).toMatchObject({ thrown: [], turnStart: 301, last: { seq: 3, playerId: 'A' } });
  });

  it('a bust undoes the turn and ends it', () => {
    const { g, at } = table();
    g.left.set('A', 70);
    g.turnStart = 70;
    at('A', T20.x, T20.y);
    expect(g.left.get('A')).toBe(10);
    const ev = at('A', T20.x, T20.y);
    expect(g.left.get('A')).toBe(70);
    expect(g.last).toMatchObject({ bust: true, score: 60, dart: 2 });
    expect(g.turnDone).toBe(true);
    expect(dartsModule.describe(g, ev[1], name)).toEqual(['pass', 'Bust! A stays on 70']);
  });

  it('exactly 0 checks out once the round is over; play goes on until one player is left', () => {
    const { g, at } = table(301, 3);
    g.left.set('A', 50);
    g.turnStart = 50;
    const ev = at('A', 0, 0);
    // B and C still get this round's turn
    expect(ev.map((e) => e.kind)).toEqual(['darts', 'darts']);
    expect(g.view()).toMatchObject({ places: {}, waiting: ['A'], round: 1 });
    expect(dartsModule.describe(g, ev[1], name)).toEqual(['finish', 'A hit zero! The rest finish the round']);
    next(g);
    expect(g.turnId).toBe('B');
    g.left.set('B', 3);
    g.turnStart = 3;
    const s3 = aimAt(3, 0.34);
    at('B', s3.x, s3.y);
    // B hit zero too: C's turn ends the round with a bull-off
    expect(g.view().waiting).toEqual(['A', 'B']);
    next(g);
    expect(g.turnId).toBe('C');
    const end = threeMisses(g, 'C');
    const off = end.find((e) => e.kind === 'darts' && e.ev.type === 'bullOff')!;
    expect(off).toEqual({ kind: 'darts', ev: { type: 'bullOff', ids: ['A', 'B'], place: 1, round: 1 } });
    expect(dartsModule.describe(g, off, name)).toEqual(['round', 'Bull-off! A and B: closest to the bull wins']);
    expect(g.view()).toMatchObject({ waiting: [], bullOff: { ids: ['A', 'B'], thrown: [], place: 1, round: 1 } });
    next(g);
    expect(g.turnId).toBe('A');
    at('A', 0, 0.3);
    expect(g.view().bullOff!.thrown).toEqual([expect.objectContaining({ playerId: 'A', dist: 0.3, dart: 1, bust: false })]);
    // scores stay as they are
    expect([g.left.get('A'), g.left.get('B')]).toEqual([0, 0]);
    next(g);
    expect(g.turnId).toBe('B');
    const fin = at('B', 0.1, 0);
    expect(fin.map((e) => e.kind)).toEqual(['darts', 'finish', 'finish', 'finish', 'gameOver']);
    expect(g.places).toEqual(['B', 'A', 'C']);
    expect(dartsModule.describe(g, fin[1], name)).toEqual(['finish', 'B wins the bull-off 🎯']);
    expect(dartsModule.describe(g, fin[2], name)).toBeNull();
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A', 'C']);
    expect([g.placeOf('B'), g.placeOf('A'), g.placeOf('C')]).toEqual([1, 2, 3]);
    expect(dartsModule.describe(g, fin[4], name)).toEqual(['over', 'Game over. B wins 🎉']);
    expect(dartsModule.tallies(g, 'A')).toEqual({ t180: 0, bulls: 1, checkouts: 1 });
  });

  it("a person's dart lands exactly where the sweep locked it", () => {
    const g = new DartsGame(['A', 'B'], cfg(), () => 0, [], seeded(9));
    g.throw('A', 0.3, 0.3);
    expect(g.last!.x).toBe(0.3);
    expect(g.last!.y).toBe(0.3);
  });

  it('parses throws and rejects bad ones', () => {
    expect(parseDartsMove({ type: 'throw', x: 0.1, y: -5 })).toEqual({ type: 'throw', x: 0.1, y: -2 });
    expect(() => parseDartsMove({ type: 'throw', x: 'a', y: 0 })).toThrow('Aim at the board');
    expect(() => parseDartsMove({ type: 'throw', x: NaN, y: 0 })).toThrow('Aim at the board');
    expect(() => parseDartsMove({ type: 'roll' })).toThrow('Invalid move');
  });

  it('a walk-out mid-turn hands the turn on; the last one left wins (3 darts a turn)', () => {
    const { g, at } = table();
    at('A', T20.x, T20.y);
    expect(g.leave('A').map((e) => e.kind)).toEqual(['finish', 'gameOver']);
    expect(g.left.get('A')).toBe(301);
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A']);
  });

  it('bots aim at an exact finish when one dart can do it', () => {
    for (let left = 1; left <= 60; left++) {
      const t = targetFor(left);
      const hit = dartScore(t.x, t.y).score;
      const one = left <= 20 || (left <= 60 && left % 3 === 0) || (left <= 40 && left % 2 === 0) || left === 25 || left === 50;
      if (one) expect(hit, `left ${left}`).toBe(left);
      else expect(hit, `left ${left}`).toBeLessThan(left);
    }
    expect(dartScore(targetFor(301).x, targetFor(301).y).score).toBe(60);
  });
});

/** a whole bots-only game through auto(); returns the game, its events and the winner */
function botGame(levels: BotLevel[], start: 301 | 501, seed: number, darts?: number) {
  const ids = levels.map((_, i) => `b${i}`);
  const r = seeded(seed);
  const g = new DartsGame(ids, cfg(start, 'expert', darts), (m) => Math.floor(r() * m), ids, r);
  // each bot plays at its own level
  const level = new Map(ids.map((id, i) => [id, levels[i]]));
  const events: GameEvent[] = [];
  let steps = 0;
  while (!g.over) {
    if (++steps > 40_000) throw new Error('stuck');
    g.config.botLevel = level.get(g.turnId!)!;
    events.push(...dartsModule.auto(g)!.run());
  }
  return { g, events, winner: g.winners()[0] };
}

describe('Darts bots', () => {
  it('finish hundreds of games with 2 to 4 players at every level', () => {
    let games = 0;
    for (const start of [301, 501] as const) {
      for (const n of [2, 3, 4]) {
        for (const lv of ['normal', 'hard', 'expert'] as BotLevel[]) {
          for (let i = 0; i < 20; i++) {
            const { g } = botGame(Array(n).fill(lv), start, ++games * 31);
            expect(g.places).toHaveLength(n);
            // a bull-off's losers hit zero too
            expect([...g.left.values()].filter((v) => v === 0).length).toBeGreaterThanOrEqual(n - 1);
          }
        }
      }
    }
    expect(games).toBe(360);
  }, 60_000);

  it('levels are ordered: Expert beats Hard beats Normal most of the time', () => {
    const wins = (a: BotLevel, b: BotLevel) => {
      let w = 0;
      for (let i = 0; i < 200; i++) if (botGame([a, b], 301, 7000 + i).winner === 'b0') w++;
      return w / 200;
    };
    expect(DART_AIM_NOISE.expert).toBeLessThan(DART_AIM_NOISE.hard);
    expect(wins('expert', 'normal')).toBeGreaterThan(0.6);
    expect(wins('hard', 'normal')).toBeGreaterThan(0.55);
  }, 60_000);
});

describe('Darts a turn and fair rounds', () => {
  it('darts a turn: 1 by default, or 2 or 3 as the host picks; anything else is 1', () => {
    expect(DARTS_TURN_CHOICES).toEqual([1, 2, 3]);
    for (const [darts, per] of [[undefined, 1], [1, 1], [2, 2], [3, 3], [4, 1], ['3', 1]] as const) {
      const g = new DartsGame(['A', 'B'], cfg(301, 'expert', darts), () => 0, [], seeded(1));
      expect(g.view().perTurn, String(darts)).toBe(per);
      // the turn ends after that many darts
      expect(threeMisses(g, 'A').filter((e) => e.kind === 'darts' && e.ev.type === 'throw')).toHaveLength(per);
      expect(g.turnDone).toBe(true);
      expect(g.turnId).toBe('A');
      next(g);
      expect(g.turnId).toBe('B');
    }
  });

  it('every round starts from the same seat; a late seat still gets its turn after an early seat hits zero, and can hit zero too', () => {
    // C starts; seats A B C D
    const g = new DartsGame(['A', 'B', 'C', 'D'], cfg(301, 'expert', 1), (n) => 2 % n, [], seeded(1));
    const turns: string[] = [];
    for (let k = 0; k < 8; k++) {
      turns.push(g.turnId!);
      threeMisses(g, g.turnId!);
      next(g);
    }
    expect(turns).toEqual(['C', 'D', 'A', 'B', 'C', 'D', 'A', 'B']);
    expect(g.view().round).toBe(3);
    g.left.set('C', 50);
    g.turnStart = 50;
    g.throw('C', 0, 0, 0);
    expect(g.view().waiting).toEqual(['C']);
    for (const id of ['D', 'A']) {
      next(g);
      expect(g.turnId).toBe(id);
      threeMisses(g, id);
    }
    next(g);
    expect(g.turnId).toBe('B');
    g.left.set('B', 50);
    g.turnStart = 50;
    // the round's last seat hits zero as well: a bull-off in the round's order
    const ev = g.throw('B', 0, 0, 0);
    expect(ev.at(-1)).toEqual({ kind: 'darts', ev: { type: 'bullOff', ids: ['C', 'B'], place: 1, round: 1 } });
    next(g);
    expect(g.turnId).toBe('C');
  });

  it('a bull-off: closest first; an exact tie throws again among the tied for their shared places', () => {
    const { g, at } = table(301, 4, 1);
    for (const id of ['A', 'B', 'C']) {
      g.left.set(id, 50);
      g.turnStart = 50;
      at(id, 0, 0);
      next(g);
    }
    threeMisses(g, 'D');
    expect(g.view().bullOff).toEqual({ ids: ['A', 'B', 'C'], thrown: [], place: 1, round: 1 });
    next(g);
    // a bull-off dart is a dart like any other for the views and the timers
    const [seq, key] = [g.seq, dartsModule.turnKey(g)];
    at('A', 0.1, 0);
    expect(g.last!.seq).toBe(seq + 1);
    expect(dartsModule.turnKey(g)).not.toBe(key);
    next(g);
    at('B', 0, 0.1);
    next(g);
    const ev = at('C', 0.05, 0);
    // C is closest; A and B landed exactly as far: they throw again for 2nd and 3rd
    expect(ev.map((e) => (e.kind === 'darts' ? e.ev.type : e.kind))).toEqual(['throw', 'finish', 'bullOff']);
    expect(dartsModule.describe(g, ev[1], name)).toEqual(['finish', 'C wins the bull-off 🎯']);
    expect(dartsModule.describe(g, ev[2], name)).toEqual(['round', 'Still tied! A and B throw again']);
    expect(g.view().bullOff).toEqual({ ids: ['A', 'B'], thrown: [], place: 2, round: 2 });
    next(g);
    expect(g.turnId).toBe('A');
    at('A', 0.2, 0);
    next(g);
    const end = at('B', 0.15, 0);
    expect(end.map((e) => e.kind)).toEqual(['darts', 'finish', 'finish', 'finish', 'gameOver']);
    expect(dartsModule.describe(g, end[1], name)).toEqual(['finish', 'B wins the bull-off for 2nd 🎯']);
    expect(g.places).toEqual(['C', 'B', 'A', 'D']);
    expect(g.winners()).toEqual(['C']);
  });

  it('two tied pairs: each pair throws again in turn for its places', () => {
    const { g, at } = table(301, 4, 1);
    for (const id of ['A', 'B', 'C', 'D']) {
      g.left.set(id, 50);
      g.turnStart = 50;
      at(id, 0, 0);
      if (id !== 'D') next(g);
    }
    expect(g.view().bullOff).toMatchObject({ ids: ['A', 'B', 'C', 'D'], place: 1 });
    for (const [id, x] of [['A', 0.1], ['B', -0.1], ['C', 0.3], ['D', -0.3]] as const) {
      next(g);
      at(id, x, 0);
    }
    expect(g.view().bullOff).toMatchObject({ ids: ['A', 'B'], place: 1, round: 2 });
    next(g);
    at('A', 0.4, 0);
    next(g);
    const ev = at('B', 0.2, 0);
    expect(g.places).toEqual(['B', 'A']);
    expect(ev.at(-1)).toEqual({ kind: 'darts', ev: { type: 'bullOff', ids: ['C', 'D'], place: 3, round: 2 } });
    next(g);
    at('C', 0.1, 0);
    next(g);
    at('D', 0.5, 0);
    expect(g.over).toBe(true);
    expect(g.places).toEqual(['B', 'A', 'C', 'D']);
  });

  it('later places work the same: a lone zero takes the next place, a shared one a bull-off for it', () => {
    const { g, at } = table(301, 3, 1);
    g.left.set('A', 50);
    g.turnStart = 50;
    at('A', 0, 0);
    next(g);
    threeMisses(g, 'B');
    next(g);
    const r1 = threeMisses(g, 'C');
    expect(r1.filter((e) => e.kind === 'finish')).toEqual([{ kind: 'finish', playerId: 'A', place: 1 }]);
    expect(dartsModule.describe(g, r1.at(-1)!, name)).toEqual(['finish', 'A checked out first! 🏆']);
    expect(g.over).toBe(false);
    // round 2 starts at the next seat still in play
    next(g);
    expect(g.view()).toMatchObject({ round: 2, turnId: 'B' });
    for (const id of ['B', 'C']) {
      g.left.set(id, 25);
      g.turnStart = 25;
      at(id, 0, 0.1);
      if (id === 'B') next(g);
    }
    const off = g.view().bullOff!;
    expect(off).toMatchObject({ ids: ['B', 'C'], place: 2 });
    expect(dartsModule.describe(g, { kind: 'darts', ev: { type: 'bullOff', ids: off.ids, place: 2, round: 1 } }, name)).toEqual(['round', 'Bull-off! B and C: closest to the bull takes 2nd']);
    next(g);
    at('B', 0.3, 0);
    next(g);
    at('C', 0, 0.2);
    expect(g.over).toBe(true);
    expect(g.places).toEqual(['A', 'C', 'B']);
    expect(g.winners()).toEqual(['A']);
  });

  it('leaving while waiting on zero or in a bull-off: the leaver loses; a lone tied player takes the better place', () => {
    // a waiting player walks out: they lose, the round carries on
    const w = table(301, 3, 1);
    w.g.left.set('A', 50);
    w.g.turnStart = 50;
    w.at('A', 0, 0);
    expect(w.g.leave('A')).toEqual([]);
    expect(w.g.view()).toMatchObject({ waiting: [], turnId: 'A' });
    next(w.g);
    expect(w.g.turnId).toBe('B');
    expect(w.g.losers()).toEqual(['A']);
    // a bull-off thrower walks out on their go: the other takes 1st, the rest play on
    const { g, at } = table(301, 4, 1);
    for (const id of ['A', 'B']) {
      g.left.set(id, 50);
      g.turnStart = 50;
      at(id, 0, 0);
      next(g);
    }
    threeMisses(g, 'C');
    next(g);
    threeMisses(g, 'D');
    next(g);
    expect(g.turnId).toBe('A');
    const ev = g.leave('A');
    expect(ev).toEqual([{ kind: 'finish', playerId: 'B', place: 1 }]);
    expect(dartsModule.describe(g, ev[0], name)).toEqual(['finish', 'B wins the bull-off 🎯']);
    // round 2 starts at the next seat still in play
    expect(g.view()).toMatchObject({ bullOff: null, turnId: 'C', round: 2 });
    expect(g.over).toBe(false);
  });

  it('two players: a walk-out or a kick while the other waits on zero gives them the win', () => {
    for (const how of ['leave', 'removePlayer'] as const) {
      const { g, at } = table(301, 2, 1);
      g.left.set('A', 50);
      g.turnStart = 50;
      at('A', 0, 0);
      next(g);
      const ev = g[how]('B');
      expect(ev.map((e) => e.kind), how).toEqual(['finish', 'gameOver']);
      expect(g.aborted).toBe(false);
      expect(g.winners()).toEqual(['A']);
    }
  });

  it("bots and a timed-out person's stand-in aim at the bull in a bull-off, with their level's spread", () => {
    const { g, at } = table(301, 2, 1);
    for (const id of ['A', 'B']) {
      g.left.set(id, 50);
      g.turnStart = 50;
      at(id, 0, 0);
      if (id === 'A') next(g);
    }
    next(g);
    expect(g.bullOff).not.toBeNull();
    const spread = (level: BotLevel) => {
      const r = seeded(5);
      let sx = 0;
      let d = 0;
      for (let i = 0; i < 2_000; i++) {
        const m = decide(g, 'A', level, r);
        sx += m.x;
        d += Math.hypot(m.x, m.y);
      }
      return { mean: sx / 2_000, dist: d / 2_000 };
    };
    const [n, h, e] = [spread('normal'), spread('hard'), spread('expert')];
    for (const s of [n, h, e]) expect(Math.abs(s.mean)).toBeLessThan(0.02);
    expect(e.dist).toBeLessThan(h.dist);
    expect(h.dist).toBeLessThan(n.dist);
    // the turn timer's stand-in throws the same way, through the move
    const ev = dartsModule.move(g, 'A', dartsModule.botMove(g, 'A', 'hard', seeded(2)));
    expect(ev[0]).toMatchObject({ kind: 'darts', ev: { type: 'throw', dart: { playerId: 'A', dist: expect.any(Number) } } });
    expect(g.left.get('A')).toBe(0);
  });

  it('bots finish hundreds of games in each darts-a-turn setting, with equal turns before every checkout and some bull-offs', () => {
    for (const darts of DARTS_TURN_CHOICES) {
      let games = 0;
      let bullOffs = 0;
      for (const n of [2, 3, 4]) {
        for (const lv of ['normal', 'hard', 'expert'] as BotLevel[]) {
          for (let i = 0; i < 12; i++) {
            const { g, events } = botGame(Array(n).fill(lv), 301, 900 + ++games * 17 + darts, darts);
            expect(g.perTurn).toBe(darts);
            expect(g.places).toHaveLength(n);
            // when the first place is given, everyone has had as many turns
            const turns = new Map<string, number>();
            for (const e of events) {
              if (e.kind === 'darts' && e.ev.type === 'turnEnd') turns.set(e.ev.playerId, (turns.get(e.ev.playerId) ?? 0) + 1);
              if (e.kind === 'darts' && e.ev.type === 'bullOff') bullOffs++;
              if (e.kind === 'finish' && e.place === 1) {
                expect(new Set(g.order.map((id) => turns.get(id) ?? 0)).size, `game ${games}`).toBe(1);
                break;
              }
            }
          }
        }
      }
      expect(games).toBe(108);
      expect(bullOffs, `darts ${darts}`).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe('Darts after a server restart', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-13T10:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('saves and restores mid-bull-off', () => {
    const r = playing('darts', 2, 0, { start: 301, darts: 1 });
    const g = r.plugged as DartsGame;
    for (const id of g.order) g.left.set(id, 50);
    g.turnStart = 50;
    // both hit zero in round 1
    for (let k = 0; k < 2; k++) {
      g.throw(g.turnId!, 0, 0, 0);
      g.nextTurn();
    }
    expect(g.bullOff).not.toBeNull();
    const room = roomFromDoc(roomDoc(r, Date.now())!);
    const back = room.plugged as DartsGame;
    expect(back.view()).toEqual(g.view());
    // the bull-off is thrown to the end on the restored table
    run(room, 200);
    expect(back.over).toBe(true);
    expect(back.places).toHaveLength(2);
  });

  it('a room saved mid-game before fair rounds loads with three darts a turn and plays to the end', () => {
    const r = playing('darts', 3, 0, { start: 301 });
    run(r, 5);
    const g = r.plugged as DartsGame;
    const on = g.turnId;
    // what an older server saved: none of the new fields
    for (const k of ['perTurn', 'starter', 'round', 'roundOrder', 'played', 'waiting', 'bullOff', 'bullQueue', 'bullPlaced']) delete (g as unknown as Record<string, unknown>)[k];
    const room = roomFromDoc(roomDoc(r, Date.now())!);
    const back = room.plugged as DartsGame;
    expect(back.view()).toMatchObject({ perTurn: 3, round: 1, waiting: [], bullOff: null, turnId: on });
    run(room, 20_000);
    expect(back.over).toBe(true);
    expect(back.places).toHaveLength(3);
  });
});
