import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/khazana/brain.js';
import { KhazanaGame } from '../src/games/khazana/game.js';
import { CELLS, dist } from '../src/games/khazana/map.js';
import { khazanaModule } from '../src/games/khazana/module.js';
import { tipAllows } from '../src/games/khazana/tips.js';
import { mulberry32 } from '../src/rand.js';
import { KHAZANA_DRIVE, KHAZANA_REACH, type BotLevel, type KhazanaMoveInput, type KhazanaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'khazana', opts });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const seeded = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const view = (g: KhazanaGame, id: string): KhazanaView => (khazanaModule.view(g, id, true) as { khazana: KhazanaView }).khazana;

/** a whole bot game; every move goes through the module, so an illegal one throws */
function play(levels: BotLevel[], seed: number, opts: Record<string, string | number | boolean> = {}) {
  const r = mulberry32(seed);
  const ids = levels.map((_, i) => `P${i}`);
  const g = new KhazanaGame(ids, cfg(opts), (m) => Math.floor(r() * m), ids);
  let moves = 0;
  while (!g.over) {
    const id = g.turnId!;
    khazanaModule.move(g, id, khazanaModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++moves > 1000) throw new Error('game did not end');
  }
  return { g, winner: g.winnerId ? ids.indexOf(g.winnerId) : -1, moves };
}

/** head to head, seats swapped every other game: games won by the first level */
function duel(a: BotLevel, b: BotLevel, games: number, opts: Record<string, string | number | boolean> = {}): number {
  let won = 0;
  for (let i = 0; i < games; i++) {
    const swap = i % 2 === 1;
    const { winner } = play(swap ? [b, a] : [a, b], 5000 + i, opts);
    if (winner === (swap ? 1 : 0)) won++;
  }
  return won;
}

describe('Khazana bots', () => {
  it('hundreds of seeded games (2-4 players, every level, both tip modes, helper on and off) finish quickly with legal moves', () => {
    const t = Date.now();
    let found = 0;
    for (let seed = 1; seed <= 240; seed++) {
      const r = mulberry32(seed * 7);
      const n = 2 + (seed % 3);
      const levels = Array.from({ length: n }, () => LEVELS[Math.floor(r() * 3)]);
      const { g, moves } = play(levels, seed, { tips: seed % 2 ? 'hard' : 'normal', helper: seed % 5 !== 0 });
      expect(g.over).toBe(true);
      expect(moves).toBeGreaterThan(0);
      if (g.found) {
        found++;
        expect(g.places.length).toBe(n);
      } else expect(g.capped).toBe(true);
    }
    expect(found).toBeGreaterThan(230);
    expect(Date.now() - t).toBeLessThan(30_000);
  }, 60_000);

  it('Expert beats Normal clearly; Hard beats Normal; Expert beats Hard', () => {
    expect(duel('expert', 'normal', 120)).toBeGreaterThanOrEqual(90);
    expect(duel('expert', 'normal', 60, { tips: 'hard' })).toBeGreaterThanOrEqual(42);
    expect(duel('hard', 'normal', 100)).toBeGreaterThanOrEqual(65);
    expect(duel('expert', 'hard', 100)).toBeGreaterThanOrEqual(62);
  }, 60_000);

  it('Expert digs only when it is clearly likely, so failed digs are rare and 2-player games take some thinking', () => {
    let digs = 0;
    let failed = 0;
    let turns = 0;
    const games = 60;
    for (let i = 0; i < games; i++) {
      const r = mulberry32(300 + i);
      const g = new KhazanaGame(['A', 'B'], cfg(), (m) => Math.floor(r() * m), ['A', 'B']);
      while (!g.over) {
        const id = g.turnId!;
        for (const e of khazanaModule.move(g, id, khazanaModule.botMove(g, id, 'expert', r))) {
          if (e.kind !== 'khazana' || e.ev.type !== 'dig') continue;
          digs++;
          if (!e.ev.found) failed++;
        }
      }
      // the finder's last turn counts too
      turns += (g.turns.A + g.turns.B + 1) / 2;
    }
    expect(failed / digs).toBeLessThan(0.2);
    expect(turns / games).toBeGreaterThanOrEqual(4);
  });

  it('the stand-in plays the leak step too, on a cell my tip rules out', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const g = new KhazanaGame(['A', 'B'], cfg(), seeded(seed));
      g.turnId = 'A';
      const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => !tipAllows(g.map, g.tipOf.B, x))!;
      g.jeeps.A = c;
      g.ask('A', c, 'B');
      expect(g.step).toBe('leak');
      for (const level of LEVELS) {
        const m = khazanaModule.botMove(g, 'A', level, mulberry32(seed)) as KhazanaMoveInput & { auto: boolean };
        expect(m.type).toBe('leak');
        expect(m.auto).toBe(true);
        expect(tipAllows(g.map, g.tipOf.A, m.cell)).toBe(false);
      }
      khazanaModule.move(g, 'A', khazanaModule.botMove(g, 'A', 'hard', mulberry32(seed)));
      expect([g.turnId, g.step]).toEqual(['B', 'act']);
    }
  });

  it('bots decide only from their own view: swapping a rival\'s hidden tip (and the treasure) changes nothing', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const { g } = (() => {
        const r = mulberry32(seed);
        const game = new KhazanaGame(['A', 'B', 'C'], cfg(), (m) => Math.floor(r() * m), ['A', 'B', 'C']);
        for (let i = 0; i < 5 && !game.over; i++) khazanaModule.move(game, game.turnId!, khazanaModule.botMove(game, game.turnId!, 'normal', r));
        return { g: game };
      })();
      if (g.over) continue;
      const me = g.turnId!;
      const rival = g.order.find((p) => p !== me)!;
      const marks = g.marks.filter((m) => m.playerId === rival);
      const other = g.pool.find((id) => !Object.values(g.tipOf).includes(id) && marks.every((m) => tipAllows(g.map, id, m.cell) === (m.kind === 'yes')));
      if (!other) continue;
      for (const level of LEVELS) {
        const before = decide(view(g, me), me, level, mulberry32(99));
        const real = g.tipOf[rival];
        g.tipOf[rival] = other;
        expect(decide(view(g, me), me, level, mulberry32(99))).toEqual(before);
        g.tipOf[rival] = real;
      }
    }
  });

  it('Expert and Hard dig a cell they have pinned down, driving to reach it', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const g = new KhazanaGame(['A', 'B'], cfg(), seeded(seed + 40));
      g.turnId = 'A';
      // B has answered about every cell: B's tip is known, so the treasure is too
      for (let c = 0; c < CELLS; c++) g.marks.push({ cell: c, playerId: 'B', kind: tipAllows(g.map, g.tipOf.B, c) ? 'yes' : 'no' });
      const start = Array.from({ length: CELLS }, (_, x) => x).find((x) => dist(x, g.treasure) === KHAZANA_DRIVE + KHAZANA_REACH)!;
      g.jeeps.A = start;
      for (const level of ['hard', 'expert'] as BotLevel[]) {
        const m = decide(view(g, 'A'), 'A', level, mulberry32(seed)) as KhazanaMoveInput & { jeep?: number };
        expect(m).toMatchObject({ type: 'dig', cell: g.treasure });
        expect(dist(start, m.jeep!)).toBeLessThanOrEqual(KHAZANA_DRIVE);
        expect(dist(m.jeep!, g.treasure)).toBeLessThanOrEqual(KHAZANA_REACH);
      }
      khazanaModule.move(g, 'A', decide(view(g, 'A'), 'A', 'expert', mulberry32(seed)));
      expect([g.over, g.found, g.winnerId]).toEqual([true, true, 'A']);
    }
  });
});
