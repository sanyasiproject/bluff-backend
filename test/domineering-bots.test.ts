import { describe, expect, it } from 'vitest';
import { decide, DomBoard, pickCell } from '../src/games/domineering/brain.js';
import { domFits } from '../src/games/domineering/core.js';
import { DomineeringGame } from '../src/games/domineering/game.js';
import { domineeringModule } from '../src/games/domineering/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (size: number) => parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering', opts: { size } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** plays one game to the end; Expert thinks for at most budgetMs; down: who lays down (default: random) */
function playOut(levels: [BotLevel, BotLevel], seed: number, size: number, budgetMs: number, down?: 'X' | 'Y'): DomineeringGame {
  const r = mulberry32(seed);
  const g = new DomineeringGame(['X', 'Y'], cfg(size), (m) => Math.floor(r() * m), ['X', 'Y']);
  if (down) {
    g.down = down;
    g.across = down === 'X' ? 'Y' : 'X';
    g.turnId = down;
  }
  let turns = 0;
  while (!g.over) {
    const id = g.turnId!;
    const m = decide(g, id, levels[id === 'X' ? 0 : 1], r, budgetMs);
    expect(domFits(g.cells, g.size, m.cell, g.dirOf(id))).toBe(true);
    domineeringModule.move(g, id, m);
    if (++turns > size * size) throw new Error('too many turns');
  }
  return g;
}

describe('Domineering bot board', () => {
  it('moves, counts and safe dominoes; play and undo give the same board and key back', () => {
    const cells = new Array(36).fill(-1);
    const b = new DomBoard(6, cells, 0);
    expect(b.count(0)).toBe(30);
    expect(b.count(1)).toBe(30);
    // nothing is safe on an open board
    expect(b.safe(0)).toBe(0);
    expect(b.safe(1)).toBe(0);
    const key = b.key();
    b.play(13, 0);
    expect(b.side).toBe(1);
    expect(b.count(1)).toBe(26);
    expect(b.key()).not.toBe(key);
    b.undo(13, 0);
    expect(b.key()).toBe(key);
    expect([...b.occ].every((x) => x === 0)).toBe(true);
    // columns 0 and 2 walled in on both sides: 3 safe dominoes down each, none across
    const walled = new Array(36).fill(-1).map((_, i) => (i % 6 === 1 || i % 6 === 3 ? 0 : -1));
    expect(new DomBoard(6, walled, 0).safe(0)).toBe(6);
    expect(new DomBoard(6, walled, 0).safe(1)).toBe(0);
  });

  it('Hard and Expert find the only winning move', () => {
    // down at 15 takes across's last spot; down at 0 lets across in and leaves down stuck
    const cells = new Array(36).fill(0);
    for (const i of [0, 6, 14, 15, 21]) cells[i] = -1;
    for (const level of ['hard', 'expert'] as BotLevel[]) {
      for (let k = 0; k < 5; k++) expect(pickCell(new DomBoard(6, cells, 0), level, Math.random, 20)).toBe(15);
    }
  });
});

describe('Domineering bots finish games', () => {
  it('300 seeded games of every level pairing end with one winner and a stuck loser', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const g = playOut([LEVELS[seed % 3], LEVELS[(seed >> 2) % 3]], seed, [6, 7, 8][seed % 3], 2);
      expect(g.winners()).toHaveLength(1);
      expect(g.stuck).toBe(g.order.find((id) => id !== g.winner));
      expect(g.placesOf(g.stuck!)).toEqual([]);
      expect(g.view().places).toEqual({ [g.winner!]: 1, [g.stuck!]: 2 });
    }
  }, 120_000);
});

describe('Domineering bot levels', () => {
  const duel = (a: BotLevel, b: BotLevel, games: number, budgetMs: number) => {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      const g = playOut([a, b], seed + 3000, [6, 7, 8][seed % 3], budgetMs);
      if (g.winner === 'X') wins++;
    }
    return wins;
  };

  it('Expert beats Normal in at least 85 of 100 games', () => {
    expect(duel('expert', 'normal', 100, 8)).toBeGreaterThanOrEqual(85);
  }, 120_000);

  it('Hard beats Normal clearly', () => {
    expect(duel('hard', 'normal', 100, 8)).toBeGreaterThanOrEqual(75);
  }, 120_000);

  it('Expert beats Hard: down moves first and mostly wins, so each plays both roles on the same boards', () => {
    let expert = 0;
    let hard = 0;
    for (let seed = 1; seed <= 30; seed++) {
      for (const down of ['X', 'Y'] as const) {
        const g = playOut(['expert', 'hard'], seed + 4000, [6, 7, 8][seed % 3], 15, down);
        if (g.winner === 'X') expert++;
        else hard++;
      }
    }
    // about 39 to 21 when run alone
    expect(expert, `${expert} to ${hard}`).toBeGreaterThan(hard);
  }, 120_000);

  it('Hard (the turn timer stand-in) is deterministic and under 50 ms; Expert keeps to about 150 ms', () => {
    const g = new DomineeringGame(['A', 'B'], cfg(8), () => 0);
    let t = performance.now();
    const first = decide(g, 'A', 'hard', Math.random);
    expect(performance.now() - t).toBeLessThan(50);
    expect(decide(g, 'A', 'hard', Math.random)).toEqual(first);
    t = performance.now();
    decide(g, 'A', 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(250);
  });
});
