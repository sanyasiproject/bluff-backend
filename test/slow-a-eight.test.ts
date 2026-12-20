// Khazana Khoj, Colour Wars, Sea Battle and Darts with 6 to 8 players: deals, turn order round 8, places 1 to 8, bots, and casual rooms
import { describe, expect, it } from 'vitest';
import { ColorWarGame } from '../src/games/colorwar/game.js';
import { colorwarModule } from '../src/games/colorwar/module.js';
import { DARTS_BIG_PAUSE_MS, DARTS_TURN_PAUSE_MS, DartsGame } from '../src/games/darts/game.js';
import { dartsModule } from '../src/games/darts/module.js';
import { KhazanaGame } from '../src/games/khazana/game.js';
import { CELLS, makeMap, onEdge } from '../src/games/khazana/map.js';
import { khazanaModule } from '../src/games/khazana/module.js';
import { andMask, countMask, dealTips, FULL, poolOf, tipAllows, tipMask, TIPS_NEEDED_BIG, type Mask } from '../src/games/khazana/tips.js';
import type { GameModule, PluggedGame } from '../src/games/module.js';
import { maybeModule } from '../src/games/registry.js';
import { decide } from '../src/games/seabattle/brain.js';
import { SEA_BOT_READY_MS, SeaGame } from '../src/games/seabattle/game.js';
import { seabattleModule } from '../src/games/seabattle/module.js';
import { mulberry32 } from '../src/rand.js';
import { Room } from '../src/rooms.js';
import { seaShipCells, type BotLevel, type GameConfig, type GameKind } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const ids = (n: number) => Array.from({ length: n }, (_, i) => `P${i}`);
const cfg = (game: GameKind, opts: Record<string, unknown> = {}, botLevel: BotLevel = 'hard'): GameConfig => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game, opts }), botLevel });
const randInt = (r: () => number) => (m: number) => Math.floor(r() * m);

/** the meeting cells of some tips */
const meet = (map: ReturnType<typeof makeMap>, tips: string[]): Mask => tips.reduce<Mask>((m, t) => andMask(m, tipMask(map, t)), FULL);

/** places 1 to n, each once */
const allPlaces = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('Khazana Khoj with 5 to 8 hunters', () => {
  it('every deal: distinct tips, all true at the treasure, meeting only there; up to 6 none spare, 7 and 8 at least 5 needed', () => {
    for (const n of [5, 6, 7, 8]) {
      for (const hard of [false, true]) {
        let dealt = 0;
        for (let seed = 1; dealt < 6 && seed < 60; seed++) {
          const r = mulberry32(seed * 31 + n);
          const map = makeMap(randInt(r));
          const pool = poolOf(map, hard);
          const d = dealTips(map, pool, n, randInt(r));
          if (!d) continue;
          dealt++;
          expect(new Set(d.tips).size).toBe(n);
          for (const t of d.tips) expect(tipAllows(map, t, d.treasure)).toBe(true);
          expect(countMask(meet(map, d.tips))).toBe(1);
          const needed = d.tips.filter((_, j) => countMask(meet(map, d.tips.filter((__, k) => k !== j))) >= 2).length;
          expect(needed, `n=${n}`).toBeGreaterThanOrEqual(n <= 6 ? n : TIPS_NEEDED_BIG);
        }
        expect(dealt, `n=${n} hard=${hard}`).toBe(6);
      }
    }
  });

  it('8 hunters: every jeep starts on its own edge cell; 9 are refused', () => {
    const r = mulberry32(8);
    const g = new KhazanaGame(ids(8), cfg('khazana'), randInt(r), []);
    const starts = Object.values(g.jeeps);
    expect(new Set(starts).size).toBe(8);
    for (const c of starts) expect(onEdge(c) && c >= 0 && c < CELLS).toBe(true);
    expect(Object.keys(g.tipOf)).toHaveLength(8);
    expect(() => new KhazanaGame(ids(9), cfg('khazana'), randInt(r), [])).toThrow('Khazana Khoj needs 2 to 8 players');
  });

  it('the turn goes round all 8 seats in order (a stuck jeep is skipped once)', () => {
    const r = mulberry32(3);
    const order = ids(8);
    const g = new KhazanaGame(order, cfg('khazana', { tips: 'normal' }), randInt(r), order);
    const seen: string[] = [];
    let guard = 0;
    while (!g.over && seen.length < 16 && guard++ < 200) {
      const id = g.turnId!;
      if (g.step === 'act') seen.push(id);
      const stuck = [...g.stuck];
      khazanaModule.move(g, id, khazanaModule.botMove(g, id, 'hard', r));
      if (g.over || g.turnId === id) continue;
      // the turn passed: the next seat round the table, skipping jeeps that were stuck
      const at = order.indexOf(id);
      const next = [1, 2, 3, 4, 5, 6, 7].map((k) => order[(at + k) % 8]).find((p) => !stuck.includes(p));
      expect(g.turnId).toBe(next);
    }
    expect(new Set(seen).size).toBe(8);
  });

  it('6 and 8 bots (every level) and 7 bots with a timed-out person finish quickly: the finder 1st, everyone else 2nd', () => {
    const t = Date.now();
    let found = 0;
    for (let seed = 1; seed <= 16; seed++) {
      const r = mulberry32(seed * 13);
      const n = seed % 2 ? 8 : 6;
      const order = ids(n);
      const bots = seed % 4 === 1 ? order.slice(1) : order;
      const levels = order.map((_, i) => LEVELS[(seed + i) % 3]);
      const g = new KhazanaGame(order, cfg('khazana', { tips: seed % 3 ? 'normal' : 'hard', helper: seed % 5 !== 0 }), randInt(r), bots);
      let moves = 0;
      while (!g.over) {
        const id = g.turnId!;
        const m = khazanaModule.botMove(g, id, levels[order.indexOf(id)], r) as { auto: boolean };
        // a person's move is the stand-in (auto), a bot's never is
        expect(m.auto).toBe(!bots.includes(id));
        khazanaModule.move(g, id, m);
        expect(++moves).toBeLessThan(800);
      }
      if (g.found) {
        found++;
        expect(g.places).toHaveLength(n);
        expect(order.map((id) => g.placeOf(id)).sort()).toEqual([1, ...new Array(n - 1).fill(2)]);
      }
    }
    expect(found).toBeGreaterThanOrEqual(15);
    expect(Date.now() - t).toBeLessThan(40_000);
  }, 60_000);

  it('levels stay ordered at a table of 6: one Expert wins more often than a Normal seat does', () => {
    let expert = 0;
    let normal = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const r = mulberry32(900 + seed);
      const order = ids(6);
      // the Expert moves round the table
      const at = seed % 6;
      const g = new KhazanaGame(order, cfg('khazana'), randInt(r), order);
      while (!g.over) {
        const id = g.turnId!;
        khazanaModule.move(g, id, khazanaModule.botMove(g, id, order.indexOf(id) === at ? 'expert' : 'normal', r));
      }
      if (g.winnerId === order[at]) expert++;
      else if (g.winnerId) normal++;
    }
    // 5 Normal seats share the rest: the Expert alone beats the average Normal seat by far
    expect(expert).toBeGreaterThan(normal / 5 + 3);
  }, 60_000);
});

describe('Colour Wars with 6 to 8 colours', () => {
  it('8 players: everyone places first in seat order, the turn wraps round 8; 9 are refused', () => {
    const order = ids(8);
    const g = new ColorWarGame(order, cfg('colorwar', { size: 7 }), () => 0);
    expect(g.view()).toMatchObject({ size: 7, firstMove: order, alive: order, turnId: 'P0' });
    order.forEach((id, i) => g.tap(id, i * 6));
    expect(g.view().firstMove).toEqual([]);
    expect(g.turnId).toBe('P0');
    g.tap('P0', 0);
    expect(g.turnId).toBe('P1');
    expect(() => new ColorWarGame(ids(9), cfg('colorwar'), () => 0)).toThrow('Colour Wars needs 2 to 8 players');
  });

  it('6 and 8 bots finish on every board; the places run 1 to n, the first out last', () => {
    for (const n of [6, 8]) {
      for (const size of [5, 7, 8]) {
        for (let seed = 1; seed <= (size === 8 ? 2 : 4); seed++) {
          const r = mulberry32(seed * 7 + size + n);
          const order = ids(n);
          const g = new ColorWarGame(order, cfg('colorwar', { size }), randInt(r), order, r);
          let taps = 0;
          while (!g.over) {
            const id = g.turnId!;
            colorwarModule.move(g, id, colorwarModule.botMove(g, id, LEVELS[(seed + order.indexOf(id)) % 3], r));
            expect(++taps).toBeLessThan(5000);
          }
          expect(g.winners()).toHaveLength(1);
          expect(order.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(allPlaces(n));
          // the first knocked out comes last
          expect(g.placeOf(g.outs[0])).toBe(n);
          expect(g.view().places[g.winners()[0]]).toBe(1);
        }
      }
    }
  }, 60_000);
});

describe('Darts with 6 to 8 throwers', () => {
  it('a round goes round all 8 seats from the starter; big tables pause less between turns and bots throw sooner', () => {
    const order = ids(8);
    const r = mulberry32(5);
    const g = new DartsGame(order, cfg('darts', { start: 301, darts: 1 }), () => 3, [], r);
    expect(g.starter).toBe('P3');
    const turns: string[] = [];
    for (let i = 0; i < 9; i++) {
      turns.push(g.turnId!);
      g.throw(g.turnId!, 1.5, 1.5, 0);
      expect(dartsModule.auto(g)!.delayMs).toBe(DARTS_BIG_PAUSE_MS);
      dartsModule.auto(g)!.run();
    }
    expect(turns).toEqual(['P3', 'P4', 'P5', 'P6', 'P7', 'P0', 'P1', 'P2', 'P3']);
    expect(g.round).toBe(2);
    const bots = new DartsGame(order, cfg('darts'), () => 0, order, r);
    expect(dartsModule.auto(bots)!.delayMs).toBeLessThan(1_300);
    // 5 or fewer: as before
    const five = new DartsGame(ids(5), cfg('darts', { darts: 1 }), () => 0, [], r);
    five.throw('P0', 1.5, 1.5, 0);
    expect(dartsModule.auto(five)!.delayMs).toBe(DARTS_TURN_PAUSE_MS);
    expect(() => new DartsGame(ids(9), cfg('darts'), () => 0)).toThrow('Darts needs 2 to 8 players');
  });

  it('6 and 8 bots finish 301 and 501 at 1 and 3 darts a turn; places 1 to n', () => {
    let bulls = 0;
    for (const n of [6, 8]) {
      for (const [start, darts] of [[301, 1], [301, 3], [501, 1], [501, 3]]) {
        for (let seed = 1; seed <= 3; seed++) {
          const r = mulberry32(seed * 101 + start + darts + n);
          const order = ids(n);
          const g = new DartsGame(order, cfg('darts', { start, darts }, LEVELS[seed % 3]), randInt(r), order, r);
          let steps = 0;
          while (!g.over) {
            if (g.bullOff) bulls++;
            dartsModule.auto(g)!.run();
            expect(++steps).toBeLessThan(20_000);
          }
          expect(g.places).toHaveLength(n);
          expect(order.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(allPlaces(n));
          expect(Object.keys(g.view().places)).toHaveLength(n);
        }
      }
    }
    expect(bulls).toBeGreaterThan(0);
  }, 60_000);
});

describe('Sea Battle with 6 to 8 fleets', () => {
  const setup = (n: number, bots: number, seed = 1) => {
    let now = 1e12;
    const r = mulberry32(seed);
    const order = ids(n);
    const g = new SeaGame(order, cfg('seabattle', {}, LEVELS[seed % 3]), randInt(r), order.slice(n - bots), r, () => now);
    return { g, order, tick: (ms: number) => (now += ms) };
  };

  it('big tables: every bot gets ready at once; 5 or fewer one after another as before; 9 are refused', () => {
    const big = setup(8, 7);
    const step = seabattleModule.auto(big.g)!;
    expect(step.delayMs).toBe(SEA_BOT_READY_MS);
    step.run();
    expect(big.order.filter((id) => big.g.ready.has(id))).toEqual(big.order.slice(1));
    expect(big.g.phase).toBe('place');
    big.g.markReady('P0');
    expect(big.g.phase).toBe('battle');
    const five = setup(5, 4);
    seabattleModule.auto(five.g)!.run();
    expect(five.g.ready.size).toBe(1);
    expect(() => setup(9, 0)).toThrow('Sea Battle needs 2 to 8 players');
  });

  it('every bot at the table and the time running out: all 8 fleets are placed and the battle starts', () => {
    const { g, tick } = setup(8, 0);
    const step = seabattleModule.auto(g)!;
    tick(step.delayMs);
    step.run();
    expect(g.phase).toBe('battle');
    expect([...g.fleets.values()].every((f) => f && f.length === 5)).toBe(true);
  });

  it('8 fleets: Hard and Expert bots spread their fire over the wounded fleets; 4 fleets still finish off the first one', () => {
    const targetsAt = (n: number, level: BotLevel) => {
      const { g, order } = setup(n, 0, 3);
      for (const id of order) g.markReady(id);
      // P1 and P2 each have a ship hit but still afloat
      for (const id of ['P1', 'P2']) {
        const [x, y] = seaShipCells(g.fleets.get(id)![0])[0];
        g.shots.get(id)![y * 10 + x] = 2;
      }
      const v = seabattleModule.view(g, order[n - 1], true);
      if (v.kind !== 'seabattle') throw new Error('kind');
      const seen = new Set<string>();
      for (let s = 1; s <= 40; s++) seen.add((decide(v.seabattle, order[n - 1], level, mulberry32(s)) as { target: string }).target);
      return seen;
    };
    for (const level of ['hard', 'expert'] as const) {
      expect(targetsAt(8, level)).toEqual(new Set(['P1', 'P2']));
      expect(targetsAt(4, level)).toEqual(new Set(['P1']));
    }
  });

  it('6 and 8 fleets (bots, a timed-out person) fight to the end; quicker bot shots; places 1 to n', () => {
    for (const n of [6, 8]) {
      for (let seed = 1; seed <= 4; seed++) {
        const { g, order, tick } = setup(n, n - (seed % 2), seed * 17 + n);
        let steps = 0;
        while (!g.over) {
          const step = seabattleModule.auto(g)!;
          if (g.phase === 'battle' && g.bots.has(g.turnId!)) expect(step.delayMs).toBeLessThan(1_200);
          tick(step.delayMs);
          step.run();
          expect(++steps).toBeLessThan(5_000);
        }
        expect(g.winners()).toHaveLength(1);
        expect(order.map((id) => g.placeOf(id)).sort((a, b) => a! - b!)).toEqual(allPlaces(n));
        const v = seabattleModule.view(g, order[0], true);
        if (v.kind !== 'seabattle') throw new Error('kind');
        expect(Object.keys(v.seabattle.places)).toHaveLength(n);
      }
    }
  }, 60_000);
});

describe('a casual room seats 6 and 8 for these games and plays to the end', () => {
  /** a host who picked the game, then bots up to n seats */
  function room(game: GameKind, n: number, opts: Record<string, unknown> = {}) {
    const r = new Room('SLOWA');
    const host = r.addMember('Host');
    host.games = [game];
    r.setConfig(host.id, parseConfig({ decks: 1, bluffRule: 'one', game, opts }));
    for (let i = 1; i < n; i++) r.addBot(host.id, `Bot${i}`);
    return { r, host };
  }

  /** every timed step runs at once; the person (and Khazana's bots) play the Hard brain's move */
  function finish(mod: GameModule<PluggedGame>, g: PluggedGame, rand: () => number) {
    const game = g as PluggedGame & { over: boolean; turnId: string | null };
    for (let k = 0; !game.over; k++) {
      expect(k).toBeLessThan(20_000);
      const step = mod.auto(g);
      if (step) {
        step.run();
        continue;
      }
      const id = game.turnId!;
      mod.move(g, id, mod.botMove(g, id, 'hard', rand));
    }
  }

  const GAMES: [GameKind, Record<string, unknown>][] = [['khazana', {}], ['colorwar', { size: 5 }], ['seabattle', {}], ['darts', { darts: 3 }]];

  for (const [game, opts] of GAMES) {
    it(`${game}: 6 and 8 seats start with bots filling the table; Start refuses nothing; places 1 to 8 (Khazana: finder first)`, () => {
      for (const n of [6, 8]) {
        const { r, host } = room(game, n, opts);
        expect(r.seatLimit).toBe(8);
        expect(r.players()).toHaveLength(n);
        r.start(host.id);
        const g = r.plugged as PluggedGame & { order: string[]; over: boolean };
        expect(g.order).toHaveLength(n);
        const view = r.view(host.id).plugged;
        expect(view?.kind).toBe(game);
        finish(maybeModule(game)!, g, mulberry32(n * 7));
        const places = g.order.map((id) => g.placeOf(id));
        if (game === 'khazana') expect(places.filter((p) => p === 1).length).toBeGreaterThanOrEqual(1);
        else expect(places.sort((a, b) => a! - b!)).toEqual(allPlaces(n));
      }
    }, 60_000);
  }
});
