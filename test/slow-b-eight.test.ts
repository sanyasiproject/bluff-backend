import { describe, expect, it } from 'vitest';
import { decide as dotsDecide } from '../src/games/dots/brain.js';
import { DotsGame } from '../src/games/dots/game.js';
import { dotsModule } from '../src/games/dots/module.js';
import { decide as gomokuDecide, firstWinner } from '../src/games/gomoku/brain.js';
import { GomokuGame } from '../src/games/gomoku/game.js';
import { gomokuModule } from '../src/games/gomoku/module.js';
import { decide as sikkaDecide } from '../src/games/sikka/brain.js';
import { SikkaGame } from '../src/games/sikka/game.js';
import { sikkaModule } from '../src/games/sikka/module.js';
import { decide as tapuDecide } from '../src/games/tapu/brain.js';
import { TapuGame } from '../src/games/tapu/game.js';
import { tapuModule } from '../src/games/tapu/module.js';
import { dotsSizeOf, gomokuCentre, gomokuSizeOf, gomokuWinOf, sikkaSizeOf, tapuMoves, tapuSizeOf, tapuStarts, type BotLevel, type GameKind } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

// Sikka Line, Five in a Row, Dots and Boxes and Tapu at 6 to 8 seats (casual rooms); 2 to 5 play as before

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

const cfg = (game: GameKind, opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game, opts });
const IDS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
const ids = (n: number) => IDS.slice(0, n);
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const levelsFor = (n: number, seed: number) => ids(n).map((_, i) => LEVELS[(seed + i) % 3]);
/** places 1..n, each once (shared places allowed when sharing) */
const placesOf = (places: Record<string, number>) => Object.values(places).sort((a, b) => a - b);

describe('Sikka Line at 6 to 8', () => {
  it('board sizes: 2 to 4 as before, 5 one size up, 6 to 8 share the next; line 5 and Bigger go further', () => {
    expect(sikkaSizeOf(4, 4, false, false)).toEqual({ cols: 10, rows: 8 });
    expect(sikkaSizeOf(4, 5, false, true)).toEqual({ cols: 12, rows: 10 });
    expect(sikkaSizeOf(5, 4, false, false)).toEqual({ cols: 11, rows: 9 });
    for (const n of [6, 7, 8]) {
      expect(sikkaSizeOf(n, 4, false, false)).toEqual({ cols: 12, rows: 10 });
      expect(sikkaSizeOf(n, 5, false, false)).toEqual({ cols: 13, rows: 11 });
      expect(sikkaSizeOf(n, 5, false, true)).toEqual({ cols: 14, rows: 12 });
    }
  });

  it('8 players: 8 colours, turns go round all 8, a line wins and everyone is placed', () => {
    const g = new SikkaGame(ids(8), cfg('sikka'), () => 0);
    expect([g.cols, g.rows]).toEqual([12, 10]);
    expect(g.colors).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(g.teams).toBeNull();
    const seen: string[] = [];
    for (let k = 0; k < 9; k++) {
      seen.push(g.turnId!);
      g.drop(g.turnId!, k % g.cols);
    }
    expect(seen).toEqual([...ids(8), 'A']);
    expect(() => new SikkaGame(ids(9), cfg('sikka'), () => 0)).toThrow('Sikka Line needs 2 to 8 players');
    // Jodi is for 4 only: 8 with teams on play solo colours
    expect(new SikkaGame(ids(8), { ...cfg('sikka'), teams: true }, () => 0).teams).toBeNull();
  });

  it.each([6, 8])('%i bots finish 30 games with a line or a full board; every seat placed', (n) => {
    let lines = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const r = seeded(seed);
      const levels = levelsFor(n, seed);
      const g = new SikkaGame(ids(n), cfg('sikka', { line: seed % 5 === 0 ? 5 : 4 }), (m) => Math.floor(r() * m));
      let moves = 0;
      while (!g.over) {
        const id = g.turnId!;
        sikkaModule.move(g, id, sikkaDecide(g, id, levels[ids(n).indexOf(id)], r, 3));
        if (++moves > g.cells.length) throw new Error('too many drops');
      }
      if (g.win) lines++;
      else expect(g.full).toBe(true);
      expect(g.winners()).toHaveLength(1);
      expect(placesOf(g.view().places)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    }
    expect(lines).toBeGreaterThan(0);
  }, 240_000);

  it('8 seats: Expert places ahead of Normal on average', () => {
    const sum = { normal: 0, expert: 0 };
    for (let seed = 1; seed <= 16; seed++) {
      const r = seeded(seed + 300);
      const lv = (id: string): BotLevel => ((ids(8).indexOf(id) + seed) % 2 ? 'expert' : 'normal');
      const g = new SikkaGame(ids(8), cfg('sikka'), (m) => Math.floor(r() * m));
      while (!g.over) sikkaModule.move(g, g.turnId!, sikkaDecide(g, g.turnId!, lv(g.turnId!), r, 8));
      for (const id of ids(8)) sum[lv(id) as 'normal' | 'expert'] += g.placeOf(id)!;
    }
    expect(sum.expert).toBeLessThan(sum.normal);
  }, 120_000);
});

describe('Five in a Row at 6 to 8', () => {
  it('2 to 5 need five, 6 to 8 need four; 3 or more play on 19 × 19', () => {
    expect([2, 3, 4, 5, 6, 7, 8].map(gomokuWinOf)).toEqual([5, 5, 5, 5, 4, 4, 4]);
    expect([2, 3, 5, 6, 8].map(gomokuSizeOf)).toEqual([15, 19, 19, 19, 19]);
    expect(new GomokuGame(ids(5), cfg('gomoku'), () => 0).view().win).toBe(5);
    expect(new GomokuGame(ids(6), cfg('gomoku'), () => 0).view().win).toBe(4);
    expect(() => new GomokuGame(ids(9), cfg('gomoku'), () => 0)).toThrow('Five in a Row needs 2 to 8 players');
  }, 30_000);

  it('8 players: turns go round all 8; four in a row wins and the rest are placed by their longest line', () => {
    const g = new GomokuGame(ids(8), cfg('gomoku'), () => 0);
    const s = g.size;
    g.place('A', gomokuCentre(s));
    const seen = ['A'];
    for (let k = 0; k < 8; k++) {
      seen.push(g.turnId!);
      g.place(g.turnId!, k * 2);
    }
    expect(seen).toEqual([...ids(8), 'A']);
    // B lines up three across row 5; its fourth stone wins
    const four = new GomokuGame(ids(8), cfg('gomoku'), () => 0);
    for (const x of [3, 4, 5]) four.cells[5 * s + x] = 1;
    four.moves = 3;
    four.best.set('B', 3);
    four.best.set('C', 2);
    four.turnId = 'B';
    const ev = four.place('B', 5 * s + 6);
    expect(four.winners()).toEqual(['B']);
    expect(four.view().line).toHaveLength(4);
    expect(gomokuModule.describe(four, ev.at(-1)!, (id) => id ?? '?')).toEqual(['over', 'B makes 4 in a row and wins 🎉']);
    expect(four.view().places.B).toBe(1);
    expect(four.view().places.C).toBe(2);
    expect(placesOf(four.view().places)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // a real five only: the four does not count as one
    expect(gomokuModule.tallies(four, 'B')).toEqual({ fives: 0, blocks: 0 });
    // with 5 players four is not yet a win
    const five = new GomokuGame(ids(5), cfg('gomoku'), () => 0);
    for (const x of [3, 4, 5]) five.cells[5 * s + x] = 1;
    five.moves = 3;
    five.turnId = 'B';
    five.place('B', 5 * s + 6);
    expect(five.over).toBe(false);
  });

  it('firstWinner: each player in turn wins with a point left, else stops the nearest rival after them', () => {
    // the next player has one point: the player after them is out of reach, the one before (me) must act
    expect(firstWinner([new Set([10]), new Set(), new Set()])).toBe(0);
    // the third has two points; the two before stop one each
    expect(firstWinner([new Set(), new Set(), new Set([1, 2]), new Set()])).toBe(-1);
    // the third has three: two stops are not enough
    expect(firstWinner([new Set(), new Set(), new Set([1, 2, 3]), new Set()])).toBe(2);
  });

  it('8 seats: Hard and Expert stop a rival the players in between cannot stop alone', () => {
    // C (two seats after A) has an open three on a four-to-win board: two points, and only B moves in between
    for (const level of ['hard', 'expert'] as const) {
      const g = new GomokuGame(ids(8), cfg('gomoku'), () => 0);
      const s = g.size;
      for (const x of [7, 8, 9]) g.cells[9 * s + x] = 2;
      g.cells[0] = 0;
      g.moves = 4;
      g.turnId = 'A';
      expect([9 * s + 6, 9 * s + 10]).toContain(gomokuDecide(g, 'A', level, seeded(1)).at);
    }
  });

  it.each([6, 8])('%i bots finish 20 games with a line (or a full board)', (n) => {
    for (let seed = 1; seed <= 20; seed++) {
      const r = seeded(seed);
      const levels = levelsFor(n, seed);
      const g = new GomokuGame(ids(n), cfg('gomoku'), (m) => Math.floor(r() * m));
      let moves = 0;
      while (!g.over) {
        const id = g.turnId!;
        gomokuModule.move(g, id, gomokuModule.botMove(g, id, levels[ids(n).indexOf(id)], r));
        if (++moves > g.size * g.size) throw new Error('too many stones');
      }
      expect(g.winner !== null || g.draw).toBe(true);
      if (g.winner) expect(g.view().line!.length).toBeGreaterThanOrEqual(4);
      expect(Object.keys(g.view().places)).toHaveLength(n);
    }
  }, 240_000);

  it('8 seats: Expert wins more than Normal', () => {
    const wins = { normal: 0, expert: 0 };
    for (let seed = 1; seed <= 24; seed++) {
      const r = seeded(seed + 500);
      const lv = (id: string): BotLevel => ((ids(8).indexOf(id) + seed) % 2 ? 'expert' : 'normal');
      const g = new GomokuGame(ids(8), cfg('gomoku'), (m) => Math.floor(r() * m));
      while (!g.over) gomokuModule.move(g, g.turnId!, gomokuDecide(g, g.turnId!, lv(g.turnId!), r));
      if (g.winner) wins[lv(g.winner) as 'normal' | 'expert']++;
    }
    expect(wins.expert).toBeGreaterThan(wins.normal);
  }, 240_000);
});

describe('Dots and Boxes at 6 to 8', () => {
  it('6 or more players get at least 6 × 6; 2 to 5 keep the board picked', () => {
    expect([4, 5, 6, 8, 10].map((s) => dotsSizeOf(s, 5))).toEqual([4, 5, 6, 8, 10]);
    expect([4, 5, 6, 8, 10].map((s) => dotsSizeOf(s, 6))).toEqual([6, 6, 6, 8, 10]);
    expect(dotsSizeOf(undefined, 8)).toBe(6);
    expect(new DotsGame(ids(8), cfg('dots', { size: 4 }), () => 0).size).toBe(6);
    expect(new DotsGame(ids(5), cfg('dots', { size: 4 }), () => 0).size).toBe(4);
    expect(() => new DotsGame(ids(9), cfg('dots'), () => 0)).toThrow('Dots and Boxes needs 2 to 8 players');
  });

  it('8 players: a line without a box passes the turn round all 8', () => {
    const g = new DotsGame(ids(8), cfg('dots', { size: 6 }), () => 0);
    const seen: string[] = [];
    // flat lines along the top two rows of dots: at most two sides of a box, so none closes
    for (let k = 0; k < 9; k++) {
      seen.push(g.turnId!);
      g.draw(g.turnId!, k);
    }
    expect(g.boxes.size).toBe(0);
    expect(seen).toEqual([...ids(8), 'A']);
  });

  it.each([6, 8])('%i bots finish 30 games: every box taken, every seat placed', (n) => {
    for (let seed = 1; seed <= 30; seed++) {
      const r = seeded(seed);
      const levels = levelsFor(n, seed);
      const size = [4, 6, 8][seed % 3];
      const g = new DotsGame(ids(n), cfg('dots', { size }), (m) => Math.floor(r() * m));
      while (!g.over) dotsModule.move(g, g.turnId!, dotsDecide(g, g.turnId!, levels[ids(n).indexOf(g.turnId!)], r));
      expect(g.size).toBe(Math.max(6, size));
      expect([...g.scores.values()].reduce((a, b) => a + b, 0)).toBe(g.size * g.size);
      expect(ids(n).every((id) => (g.placeOf(id) ?? 0) >= 1)).toBe(true);
      expect(g.winners().length).toBeGreaterThan(0);
    }
  }, 120_000);

  it('8 seats: Expert takes more boxes than Normal', () => {
    const boxes = { normal: 0, expert: 0 };
    for (let seed = 1; seed <= 20; seed++) {
      const r = seeded(seed + 700);
      const lv = (id: string): BotLevel => ((ids(8).indexOf(id) + seed) % 2 ? 'expert' : 'normal');
      const g = new DotsGame(ids(8), cfg('dots', { size: 6 }), (m) => Math.floor(r() * m));
      while (!g.over) dotsModule.move(g, g.turnId!, dotsDecide(g, g.turnId!, lv(g.turnId!), r));
      for (const id of ids(8)) boxes[lv(id) as 'normal' | 'expert'] += g.scores.get(id)!;
    }
    expect(boxes.expert).toBeGreaterThan(boxes.normal);
  });
});

describe('Tapu at 6 to 8', () => {
  it('2 to 5 keep the island picked; 6 or more get it 2 tiles bigger each way', () => {
    expect([2, 4, 5].map((n) => tapuSizeOf(7, n))).toEqual([7, 7, 7]);
    expect([6, 7, 8].map((n) => tapuSizeOf(7, n))).toEqual([9, 9, 9]);
    expect(tapuSizeOf(8, 8)).toBe(10);
    expect(new TapuGame(ids(8), cfg('tapu', { size: 8 }), () => 0).size).toBe(10);
    expect(() => new TapuGame(ids(9), cfg('tapu'), () => 0)).toThrow('Tapu needs 2 to 8 players');
  });

  it('5 to 8 start round a ring one tile in: all apart, 8 a quarter turn from each other', () => {
    for (const size of [7, 8, 9, 10]) {
      for (const n of [5, 6, 7, 8]) {
        const s = tapuStarts(size, n);
        expect(new Set(s).size).toBe(n);
        // one tile in from the edge, each with all 8 steps free at the start
        for (const at of s) expect(tapuMoves(Array(size * size).fill(true), s, size, at)).toHaveLength(8);
      }
      // 8 starts: turning the board a quarter turn maps the set onto itself
      const e = size - 1;
      const s8 = tapuStarts(size, 8);
      const turned = s8.map((at) => (at % size) * size + (e - Math.floor(at / size)));
      expect([...turned].sort((a, b) => a - b)).toEqual([...s8].sort((a, b) => a - b));
    }
    // 2 to 4 as before
    expect(tapuStarts(7, 4)).toEqual([0, 6, 48, 42]);
  });

  it.each([6, 8])('%i bots finish 12 games: one left, places 1 to %i', (n) => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = seeded(seed);
      const levels = levelsFor(n, seed);
      const g = new TapuGame(ids(n), cfg('tapu', { size: seed % 2 ? 7 : 8 }), (m) => Math.floor(r() * m));
      let turns = 0;
      while (!g.over) {
        const id = g.turnId!;
        const lv = levels[ids(n).indexOf(id)];
        tapuModule.move(g, id, tapuDecide(g, id, lv, r, lv === 'normal' ? undefined : 3));
        if (++turns > g.size * g.size) throw new Error('too many turns');
      }
      expect(g.winners()).toHaveLength(1);
      expect(placesOf(g.view().places)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    }
  }, 240_000);
});
