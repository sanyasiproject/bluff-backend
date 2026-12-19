import { describe, expect, it } from 'vitest';
import { decide, DOM_CORNER, DomBoard, pickCell } from '../src/games/domineering/brain.js';
import { domCornerFits, domFits } from '../src/games/domineering/core.js';
import { DomineeringGame } from '../src/games/domineering/game.js';
import { domineeringModule as mod } from '../src/games/domineering/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel, DomineeringMoveInput } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (size: number, teams = false) => parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering', teams, opts: { size, pieces: 'corners' } });
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];

/** the move is legal for id right now */
const fits = (g: DomineeringGame, id: string, m: DomineeringMoveInput) =>
  m.type === 'corner' ? domCornerFits(g.cells, g.size, m.cell, m.corner) : domFits(g.cells, g.size, m.cell, g.dirOf(id));

/** plays one corners game to the end; levels by seat; Expert thinks for at most budgetMs; down: who lays down (default: random) */
function playOut(ids: string[], levels: BotLevel[], seed: number, size: number, budgetMs: number, down?: string) {
  const r = mulberry32(seed);
  const g = new DomineeringGame(ids, cfg(size, ids.length === 4), (m) => Math.floor(r() * m), ids);
  if (down) {
    g.down = down;
    g.across = ids.find((id) => id !== down)!;
    g.turnSeat = ids.indexOf(down);
    g.turnId = down;
  }
  let corners = 0;
  while (!g.over) {
    const id = g.turnId!;
    const m = decide(g, id, levels[ids.indexOf(id)], r, budgetMs);
    expect(fits(g, id, m), JSON.stringify(m)).toBe(true);
    if (m.type === 'corner') corners++;
    mod.move(g, id, m);
    if (g.moves > size * size) throw new Error('too many turns');
  }
  return { g, corners };
}

describe('Domineering corners: the bot board', () => {
  it('corners join the moves of both sides; play and undo give the same board and key back', () => {
    const b = new DomBoard(6, new Array(36).fill(-1), 0, true);
    expect(b.cornerCount()).toBe(100);
    expect(b.moves(0)).toHaveLength(130);
    expect(b.moves(1)).toHaveLength(130);
    // counts stay dominoes only (corners are the same for both sides)
    expect(b.count(0)).toBe(30);
    expect(new DomBoard(6, new Array(36).fill(-1), 0).moves(0)).toHaveLength(30);
    const key = b.key();
    // box 7, corner 2: squares 7, 8, 13
    const m = DOM_CORNER + 7 * 4 + 2;
    b.play(m, 0);
    expect([b.occ[7], b.occ[8], b.occ[13], b.occ[14]]).toEqual([1, 1, 1, 0]);
    expect(b.side).toBe(1);
    expect(b.key()).not.toBe(key);
    b.undo(m, 0);
    expect(b.key()).toBe(key);
    expect([...b.occ].every((x) => x === 0)).toBe(true);
  });

  it('Hard and Expert find the only winning move, a corner', () => {
    // free: 20-23, 26, 28, 32, 34; down's corner 21, 22, 28 leaves across nothing, every other move loses
    const cells = new Array(36).fill(0);
    for (const i of [20, 21, 22, 23, 26, 28, 32, 34]) cells[i] = -1;
    for (const level of ['hard', 'expert'] as BotLevel[]) {
      for (let k = 0; k < 5; k++) expect(pickCell(new DomBoard(6, cells, 0, true), level, Math.random, 20)).toBe(DOM_CORNER + 21 * 4 + 3);
    }
    const g = new DomineeringGame(['A', 'B'], cfg(6), () => 0, ['A', 'B']);
    g.cells.forEach((_, i) => (g.cells[i] = cells[i]));
    expect(decide(g, 'A', 'expert', Math.random, 20)).toEqual({ type: 'corner', cell: 21, corner: 3 });
    mod.move(g, 'A', decide(g, 'A', 'hard', Math.random));
    expect(g.view()).toMatchObject({ winner: 'A', last: { cell: 21, corner: 3 } });
  });
});

describe('Domineering corners: bots finish games', () => {
  it('150 seeded duels of every level pairing: legal moves, corners laid, one winner and a stuck loser', () => {
    let corners = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const out = playOut(['X', 'Y'], [LEVELS[seed % 3], LEVELS[(seed >> 2) % 3]], seed, [6, 7, 8][seed % 3], 2);
      const { g } = out;
      corners += out.corners;
      expect(g.winners()).toHaveLength(1);
      expect(g.stuck).toBe(g.order.find((id) => id !== g.winner));
      expect(g.view().options[g.stuck!]).toBe(0);
      expect(g.view().laid).toHaveLength(g.moves);
    }
    expect(corners).toBeGreaterThan(150);
  }, 120_000);

  it('2 vs 2 with corners: bots lay their team direction or corners and one team wins', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const { g } = playOut(['A', 'B', 'C', 'D'], [LEVELS[seed % 3], LEVELS[(seed + 1) % 3], LEVELS[(seed + 2) % 3], LEVELS[seed % 3]], seed + 100, [6, 7, 8][seed % 3], 2);
      expect(g.winnerIds).toEqual(g.teams![g.teamOf(g.winnerIds[0])]);
      expect(g.teamOf(g.stuck!)).not.toBe(g.teamOf(g.winnerIds[0]));
      expect(g.view().laid.every((p) => p.cells.length === 2 || p.cells.length === 3)).toBe(true);
    }
  }, 120_000);
});

describe('Domineering corners: bot levels and time', () => {
  const duel = (a: BotLevel, b: BotLevel, games: number, budgetMs: number) => {
    let wins = 0;
    for (let seed = 1; seed <= games; seed++) {
      if (playOut(['X', 'Y'], [a, b], seed + 3000, [6, 7, 8][seed % 3], budgetMs).g.winner === 'X') wins++;
    }
    return wins;
  };

  it('Hard and Expert beat Normal clearly', () => {
    expect(duel('hard', 'normal', 60, 8)).toBeGreaterThanOrEqual(48);
    expect(duel('expert', 'normal', 60, 8)).toBeGreaterThanOrEqual(51);
  }, 120_000);

  it('Expert beats Hard, each playing both roles on the same boards', () => {
    let expert = 0;
    let hard = 0;
    for (let seed = 1; seed <= 20; seed++) {
      for (const down of ['X', 'Y']) {
        if (playOut(['X', 'Y'], ['expert', 'hard'], seed + 5000, [6, 7, 8][seed % 3], 15, down).g.winner === 'X') expert++;
        else hard++;
      }
    }
    expect(expert, `${expert} to ${hard}`).toBeGreaterThan(hard);
  }, 120_000);

  it('on an open 8 x 8 (about 250 moves): Hard is deterministic and under 50 ms; Expert keeps to about 150 ms', () => {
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
