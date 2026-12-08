import { describe, expect, it } from 'vitest';
import { decide, pickCall } from '../src/games/bingo/brain.js';
import { BingoGame } from '../src/games/bingo/game.js';
import { bingoModule } from '../src/games/bingo/module.js';
import { mulberry32 } from '../src/rand.js';
import { BINGO_MAX, type BotLevel, type GameConfig } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (botLevel: BotLevel = 'normal'): GameConfig => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'bingo' }), botLevel });
const IDS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

/** a game of bots at these levels (one per seat) played to the end; returns the winner's seat */
function playOut(levels: BotLevel[], seed: number, starter = 0): { g: BingoGame; winner: number } {
  const r = mulberry32(seed);
  const ri = (n: number) => Math.floor(r() * n);
  const ids = IDS.slice(0, levels.length);
  const g = new BingoGame(ids, cfg(), ri, ids);
  g.startWith(ids[starter]);
  // bots get ready through the game's own steps
  for (let i = 0; i < ids.length && !g.over && g.phase === 'setup'; i++) bingoModule.auto(g)!.run();
  let guard = 0;
  while (!g.over) {
    const id = g.turnId!;
    bingoModule.move(g, id, bingoModule.botMove(g, id, levels[ids.indexOf(id)], r));
    if (++guard > BINGO_MAX) throw new Error('game did not end');
  }
  return { g, winner: ids.indexOf(g.winners()[0]) };
}

describe('Bingo bots', () => {
  it.each([2, 3, 4, 5, 6, 7, 8])('%i bots finish 200 games, every call legal, one winner', (n) => {
    const LV: BotLevel[] = ['normal', 'hard', 'expert'];
    for (let s = 0; s < 200; s++) {
      const { g, winner } = playOut(Array.from({ length: n }, (_, i) => LV[(i + s) % 3]), 1000 * n + s, s % n);
      expect(winner).toBeGreaterThanOrEqual(0);
      expect(g.places).toHaveLength(n);
      expect(new Set(g.called).size).toBe(g.called.length);
      expect(g.linesOf(g.winners()[0])).toBeGreaterThanOrEqual(5);
    }
  });

  it('Hard is deterministic and fast; every pick < 5 ms', () => {
    const { g } = playOut(['normal', 'normal'], 7);
    // replay the same calls on a fresh copy and check Hard's pick at each step
    const r = mulberry32(7);
    const ri = (n: number) => Math.floor(r() * n);
    const h = new BingoGame(['A', 'B'], cfg(), ri, ['A', 'B']);
    for (const id of ['A', 'B']) h.setGrid(id, g.grids.get(id)!);
    h.markReady('A');
    h.markReady('B');
    let slow = 0;
    for (const num of g.called) {
      if (h.over) break;
      const v = h.view(h.turnId!, true);
      const t = performance.now();
      const a = pickCall(v, 'hard', Math.random);
      const e = pickCall(v, 'expert', Math.random);
      slow = Math.max(slow, performance.now() - t);
      expect(pickCall(v, 'hard', () => 0.99)).toBe(a);
      expect(pickCall(v, 'expert', () => 0.01)).toBe(e);
      h.call(h.turnId!, num);
    }
    expect(slow).toBeLessThan(5);
  });

  it('Hard ties go to the lower number; a line-finishing number comes first', () => {
    const mine = Array.from({ length: 25 }, (_, i) => i + 1);
    const base = { phase: 'play', seats: ['A', 'B'], turnId: 'A', mine } as const;
    expect(pickCall({ ...base, called: [] } as never, 'hard', () => 0)).toBe(1);
    expect(pickCall({ ...base, called: [1, 2, 3, 4] } as never, 'hard', () => 0)).toBe(5);
    expect(pickCall({ ...base, called: [1, 2, 3, 4, 6, 7, 8, 9] } as never, 'expert', () => 0)).toBe(5);
  });

  it('Expert beats Normal clearly in 400 two-player games', () => {
    let wins = 0;
    for (let s = 0; s < 400; s++) {
      const expertSeat = s % 2;
      const levels: BotLevel[] = expertSeat === 0 ? ['expert', 'normal'] : ['normal', 'expert'];
      if (playOut(levels, 50_000 + s, (s >> 1) % 2).winner === expertSeat) wins++;
    }
    expect(wins / 400).toBeGreaterThanOrEqual(0.55);
  });

  it('bots decide from their own view only: other grids never change a pick', () => {
    const { g } = playOut(['normal', 'normal', 'normal'], 99);
    const h = new BingoGame(['A', 'B', 'C'], cfg(), () => 0, ['A', 'B', 'C']);
    for (const id of ['A', 'B', 'C']) h.setGrid(id, g.grids.get(id)!);
    for (const id of ['A', 'B', 'C']) h.markReady(id);
    for (let k = 0; k < 6; k++) h.call(h.turnId!, g.called[k]);
    const id = h.turnId!;
    const v = h.view(id, true);
    expect(v.grids).toEqual({});
    for (const lv of ['normal', 'hard', 'expert'] as BotLevel[]) {
      const pick = decide(v, id, lv, mulberry32(1));
      for (const o of ['A', 'B', 'C'].filter((x) => x !== id)) h.grids.set(o, [...h.grids.get(o)!].reverse());
      expect(decide(h.view(id, true), id, lv, mulberry32(1))).toEqual(pick);
      expect(bingoModule.botMove(h, id, lv, mulberry32(1))).toEqual({ ...pick, auto: false });
    }
  });
});
