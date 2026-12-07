import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/sikka/brain.js';
import { SikkaGame } from '../src/games/sikka/game.js';
import { parseSikkaMove, sikkaModule } from '../src/games/sikka/module.js';
import { sikkaSizeOf, type BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}, teams = false) => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'sikka', opts }), teams });
const name = (id: string | null) => id ?? '?';
const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
const IDS = ['A', 'B', 'C', 'D'];

/** a game with coins set from bottom-up column stacks (colour per coin) and `turn` to move */
function setUp(stacks: Record<number, readonly number[]>, players = 2, turn = 'A', teams = false, opts = {}): SikkaGame {
  const g = new SikkaGame(IDS.slice(0, players), cfg(opts, teams), () => 0);
  for (const [col, coins] of Object.entries(stacks)) {
    coins.forEach((c, k) => {
      g.cells[(g.rows - 1 - k) * g.cols + Number(col)] = c;
      g.moves++;
    });
  }
  g.turnId = turn;
  return g;
}

describe('Sikka Line rules', () => {
  it('board sizes follow the players, the line, Jodi and Bigger', () => {
    expect(sikkaSizeOf(2, 4, false, false)).toEqual({ cols: 7, rows: 6 });
    expect(sikkaSizeOf(3, 4, false, false)).toEqual({ cols: 9, rows: 7 });
    expect(sikkaSizeOf(4, 4, false, false)).toEqual({ cols: 10, rows: 8 });
    expect(sikkaSizeOf(4, 4, true, false)).toEqual({ cols: 7, rows: 6 });
    expect(sikkaSizeOf(2, 5, false, false)).toEqual({ cols: 9, rows: 7 });
    expect(sikkaSizeOf(4, 5, false, false)).toEqual({ cols: 11, rows: 9 });
    expect(sikkaSizeOf(4, 5, false, true)).toEqual({ cols: 12, rows: 10 });
    const g = new SikkaGame(['A', 'B', 'C'], cfg({ line: 5, board: 'big' }), () => 0);
    expect([g.cols, g.rows, g.line]).toEqual([11, 9, 5]);
    expect(g.view().cells).toHaveLength(99);
  });

  it('coins fall to the lowest free cell; turns go round; full columns and other turns are refused', () => {
    const g = new SikkaGame(['A', 'B'], cfg(), () => 1);
    expect(g.turnId).toBe('B');
    expect(g.starter).toBe('B');
    expect(() => g.drop('A', 3)).toThrow('Not your turn');
    expect(g.drop('B', 3)).toEqual([{ kind: 'sikka', ev: { type: 'drop', playerId: 'B', col: 3, row: 5, auto: false, blocked: false } }]);
    g.drop('A', 3);
    expect(g.view()).toMatchObject({ moves: 2, turnId: 'B', colors: [0, 1], teams: null, last: { seq: 2, playerId: 'A', col: 3, row: 4, auto: false } });
    expect(g.view().cells[5 * 7 + 3]).toBe(1);
    expect(g.view().cells[4 * 7 + 3]).toBe(0);
    expect(() => g.drop('B', 7)).toThrow('Pick a column on the board');
    expect(() => g.drop('B', -1)).toThrow('Pick a column on the board');
    expect(() => g.drop('Z', 0)).toThrow("You're not playing this game");
    for (let k = 0; k < 4; k++) g.drop(g.turnId!, 3);
    expect(() => g.drop(g.turnId!, 3)).toThrow('That column is full');
    expect(() => parseSikkaMove({ type: 'drop', col: 'x' })).toThrow('Pick a column on the board');
    expect(() => parseSikkaMove({ type: 'place' })).toThrow('Invalid move');
  });

  it.each([
    ['row', { 0: [0], 1: [0], 3: [0], 5: [1], 6: [1, 1] }, 2],
    ['column', { 2: [0, 0, 0], 5: [1, 1], 6: [1] }, 2],
    ['diagonal', { 0: [0], 1: [1, 0], 2: [1, 1, 0], 3: [1, 0, 1], 6: [0, 0] }, 3],
    ['anti-diagonal', { 6: [0], 5: [1, 0], 4: [1, 1, 0], 3: [1, 0, 1], 0: [0, 0] }, 3],
  ] as const)('a line in a %s wins at once and is shown', (_label, stacks, col) => {
    const g = setUp(stacks);
    const ev = g.drop('A', col);
    expect(ev.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B']);
    expect(g.view().win!.length).toBeGreaterThanOrEqual(4);
    expect(g.view()).toMatchObject({ winners: ['A'], places: { A: 1, B: 2 }, turnId: null });
    expect(sikkaModule.tallies(g, 'A')).toEqual({ lines: 1, blocks: 0 });
    expect(sikkaModule.describe(g, ev.at(-1)!, name)).toEqual(['over', `A lines up ${g.win!.length} and wins 🎉`]);
  });

  it('five in a row is needed with line 5, and a longer line counts', () => {
    const g = setUp({ 0: [0], 1: [0], 2: [0], 4: [0], 5: [0] }, 2, 'A', false, { line: 5 });
    expect(g.line).toBe(5);
    g.drop('A', 3);
    expect(g.win).toHaveLength(6);
    const four = setUp({ 0: [0], 1: [0], 2: [0] }, 2, 'A', false, { line: 5 });
    four.drop('A', 3);
    expect(four.over).toBe(false);
  });

  it('a drop on a rival winning cell counts as a block', () => {
    const g = setUp({ 0: [1], 1: [1], 2: [1], 6: [0] });
    const ev = g.drop('A', 3);
    expect(ev[0]).toMatchObject({ kind: 'sikka', ev: { blocked: true } });
    expect(sikkaModule.tallies(g, 'A')).toEqual({ lines: 0, blocks: 1 });
  });

  it('a full board with 2 players is a draw', () => {
    const g = new SikkaGame(['A', 'B'], cfg(), () => 0);
    // columns in pairs of 2 (no line of 4 anywhere), the last cell left empty
    for (let i = 0; i < 42; i++) g.cells[i] = (Math.floor((i % 7) / 1) + Math.floor(Math.floor(i / 7) / 2)) % 2;
    g.cells[3] = -1;
    g.moves = 41;
    g.turnId = 'A';
    expect(g.cells.some((c, i) => c !== -1 && sikkaRun(g, i) >= 4)).toBe(false);
    const ev = g.drop('A', 3);
    expect(g.draw).toBe(true);
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect([g.placeOf('A'), g.placeOf('B')]).toEqual([1, 1]);
    expect(sikkaModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'The board is full. It’s a draw 🤝']);
  });

  it('a full board with 3 players: the longest line wins, then turn order from the starter', () => {
    const g = new SikkaGame(['A', 'B', 'C'], cfg(), () => 1);
    expect(g.starter).toBe('B');
    for (let i = 0; i < g.cells.length; i++) g.cells[i] = (i % 9 + Math.floor(i / 9)) % 3;
    g.cells[0] = -1;
    g.moves = g.cells.length - 1;
    g.bestOf.set(0, 2);
    g.bestOf.set(1, 3);
    g.bestOf.set(2, 3);
    g.turnId = 'A';
    const ev = g.drop('A', 0);
    expect(g.draw).toBe(false);
    // B and C tie on 3; B started, so B wins
    expect(g.winners()).toEqual(['B']);
    expect(['A', 'B', 'C'].map((id) => g.placeOf(id))).toEqual([3, 1, 2]);
    expect(sikkaModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'The board is full. B wins with the longest line 🎉']);
  });

  it('3–4 players: the first line wins; the rest by longest line, then turn order after the winner', () => {
    const g = setUp({ 0: [2, 2, 2], 4: [1, 1], 5: [3, 3], 7: [0] }, 4, 'C');
    g.bestOf.set(0, 1);
    g.bestOf.set(1, 2);
    g.bestOf.set(3, 2);
    g.drop('C', 0);
    expect(g.winners()).toEqual(['C']);
    expect(IDS.map((id) => g.placeOf(id))).toEqual([4, 3, 1, 2]);
  });

  it('Jodi: partners share a colour, take turns A, B, A, B, and a team line wins for both', () => {
    const g = new SikkaGame(IDS, cfg({}, true), () => 0);
    expect([g.cols, g.rows]).toEqual([7, 6]);
    expect(g.view()).toMatchObject({ colors: [0, 1, 0, 1], teams: [['A', 'C'], ['B', 'D']] });
    const seen: string[] = [];
    for (const col of [0, 6, 1, 6, 2, 5]) {
      seen.push(g.turnId!);
      g.drop(g.turnId!, col);
    }
    expect(seen).toEqual(['A', 'B', 'C', 'D', 'A', 'B']);
    // C completes A's row
    const ev = g.drop('C', 3);
    expect(g.winners()).toEqual(['A', 'C']);
    expect(g.losers()).toEqual(['B', 'D']);
    expect(IDS.map((id) => g.placeOf(id))).toEqual([1, 2, 1, 2]);
    expect(g.view().best).toMatchObject({ A: 4, C: 4 });
    expect(sikkaModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'A and C line up 4 and win 🎉']);
  });

  it('a walk-out hands a 2-player game over; a Jodi walk-out ends it for the other team; a kick stops it', () => {
    const g = new SikkaGame(['A', 'B'], cfg(), () => 0);
    const ev = g.leave('B');
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B']);
    expect(sikkaModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'Game over. A wins 🎉']);
    const j = new SikkaGame(IDS, cfg({}, true), () => 0);
    j.leave('C');
    expect(j.winners()).toEqual(['B', 'D']);
    expect(j.losers()).toEqual(['A', 'C']);
    const k = new SikkaGame(['A', 'B'], cfg(), () => 0);
    k.removePlayer('B');
    expect(k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(sikkaModule.describe(k, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
  });

  it('3 players: a leaver is skipped, their coins stay; a kick leaving one stops the game', () => {
    const g = new SikkaGame(['A', 'B', 'C'], cfg(), () => 0);
    g.drop('A', 0);
    g.drop('B', 1);
    g.leave('C');
    expect(g.over).toBe(false);
    expect(g.turnId).toBe('A');
    expect(g.view().cells.filter((c) => c !== -1)).toHaveLength(2);
    g.removePlayer('B');
    expect(g.aborted).toBe(true);
  });

  it('a forfeited player who is then kicked stays forfeited, not kicked', () => {
    const g = new SikkaGame(['A', 'B', 'C'], cfg(), () => 0);
    g.leave('C');
    expect(g.removePlayer('C')).toEqual([]);
    expect(g.kicked.has('C')).toBe(false);
    expect(g.forfeited.has('C')).toBe(true);
  });

  it('a full board with 4 players: runners-up tie by turn order from the starter, not the winner', () => {
    // starter C (seat 2): order from the starter is C, D, A, B
    const g = new SikkaGame(IDS, cfg(), () => 2);
    expect(g.starter).toBe('C');
    for (let i = 0; i < g.cells.length; i++) g.cells[i] = (i % g.cols + Math.floor(i / g.cols)) % 4;
    g.cells[0] = -1;
    g.moves = g.cells.length - 1;
    // D has the longest line and wins; A, B, C tie
    for (const c of [0, 1, 2]) g.bestOf.set(c, 2);
    g.bestOf.set(3, 3);
    g.turnId = 'A';
    g.drop('A', 0);
    expect(g.winners()).toEqual(['D']);
    expect(IDS.map((id) => g.placeOf(id))).toEqual([3, 4, 2, 1]);
  });

  it('Play again: the worst last place starts (ties: the earliest seat)', () => {
    const g = new SikkaGame(['A', 'B', 'C'], cfg(), () => 0);
    const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace });
    sikkaModule.onStart!(g, [seat('A', 1), seat('B', 3), seat('C', 3)]);
    expect(g.turnId).toBe('B');
    expect(g.view().starter).toBe('B');
    const r = new SikkaGame(['A', 'B'], cfg(), () => 1);
    sikkaModule.onStart!(r, [seat('A', null), seat('B', null)]);
    expect(r.turnId).toBe('B');
  });

  it('a stand-in drop for a person is marked auto; a bot drop is not', () => {
    const g = new SikkaGame(['A', 'B'], cfg(), () => 0, ['B']);
    sikkaModule.move(g, 'A', sikkaModule.botMove(g, 'A', 'hard', () => 0.5));
    expect(g.last!.auto).toBe(true);
    sikkaModule.move(g, 'B', sikkaModule.botMove(g, 'B', 'hard', () => 0.5));
    expect(g.last!.auto).toBe(false);
    sikkaModule.move(g, 'A', { type: 'drop', col: 0 });
    expect(g.last!.auto).toBe(false);
  });
});

// the longest line through a coin, for the draw board check
function sikkaRun(g: SikkaGame, at: number): number {
  let best = 0;
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 1]]) {
    let n = 1;
    const c = g.cells[at];
    for (let k = 1; ; k++) {
      const x = (at % g.cols) + dx * k;
      const y = Math.floor(at / g.cols) + dy * k;
      if (x < 0 || y < 0 || x >= g.cols || y >= g.rows || g.cells[y * g.cols + x] !== c) break;
      n++;
    }
    best = Math.max(best, n);
  }
  return best;
}

describe('Sikka Line bots', () => {
  it.each(LEVELS)('%s takes a win and blocks a line', (level) => {
    for (let seed = 1; seed <= 10; seed++) {
      const r = () => ((seed * 9301 + 49297) % 233280) / 233280;
      const win = setUp({ 0: [0, 0, 0], 4: [1, 1, 1] });
      expect(decide(win, 'A', level, r, 30)).toEqual({ type: 'drop', col: 0 });
      const block = setUp({ 2: [1], 3: [1], 4: [1], 6: [0] });
      expect([1, 5]).toContain(decide(block, 'A', level, r, 30).col);
    }
  });

  it.each(LEVELS)('%s never drops under a rival winning cell when it can help it', (level) => {
    // B's row one up from the bottom wins at column 3, right above its empty bottom cell
    const g = setUp({ 0: [0, 1], 1: [1, 1], 2: [0, 1] });
    expect(g.cells[4 * 7 + 3]).toBe(-1);
    for (let seed = 1; seed <= 10; seed++) expect(decide(g, 'A', level, () => seed / 11, 30).col).not.toBe(3);
  });
});
