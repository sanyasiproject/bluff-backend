import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/bingo/brain.js';
import { BingoGame } from '../src/games/bingo/game.js';
import { bingoModule, parseBingoMove } from '../src/games/bingo/module.js';
import { mulberry32 } from '../src/rand.js';
import { bingoDoneLines, bingoFill, bingoFull, type GameConfig } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}, extra: Partial<GameConfig> = {}): GameConfig => ({ ...parseConfig({ decks: 1, bluffRule: 'one', game: 'bingo', opts }), ...extra });
const name = (id: string | null) => id ?? '?';
const ID = Array.from({ length: 25 }, (_, i) => i + 1);
const T0 = 1_000_000;

/** a test clock that tests move by hand */
function clock() {
  const c = { t: T0, now: () => c.t };
  return c;
}

/** a game in play with these grids (identity grid by default) and `turn` to call */
function playing(grids: Record<string, number[]>, turn: string, bots: string[] = []): BingoGame {
  const ids = Object.keys(grids);
  const g = new BingoGame(ids, cfg(), () => 0, bots);
  for (const id of ids) bingoModule.move(g, id, { type: 'grid', grid: grids[id] });
  g.startWith(turn);
  for (const id of ids) g.markReady(id);
  return g;
}

/** a seeded full grid */
const seededGrid = (seed: number): number[] => {
  const r = mulberry32(seed);
  const g = bingoFill([], (n) => Math.floor(r() * n));
  // keep it slow: under 5 lines with the numbers the tests call
  return bingoDoneLines(g, [...Array.from({ length: 17 }, (_, i) => i + 1), 21, 22]).length < 4 ? g : seededGrid(seed + 100);
};

/** call these numbers in turn (whoever's turn it is) */
function callAll(g: BingoGame, nums: number[]) {
  const out = [];
  for (const n of nums) out.push(...g.call(g.turnId!, n));
  return out;
}

describe('Bingo setup', () => {
  it('setup time follows the option; grids start empty; everyone sees only their own grid', () => {
    const c = clock();
    const g = new BingoGame(['A', 'B'], cfg(), () => 1, [], c.now);
    expect(g.setupSec).toBe(60);
    expect(g.starter).toBe('B');
    expect(new BingoGame(['A', 'B'], cfg({ setup: 30 })).setupSec).toBe(30);
    expect(new BingoGame(['A', 'B'], cfg({ setup: 90 })).setupSec).toBe(90);
    const v = g.view('A', true);
    expect(v).toMatchObject({ phase: 'setup', setupSec: 60, setupEndsAt: T0 + 60_000, turnId: null, callEndsAt: null, grids: {}, now: T0 });
    expect(v.mine).toEqual(Array(25).fill(0));
    bingoModule.move(g, 'A', { type: 'grid', grid: [7, ...Array(24).fill(0)] });
    expect(g.view('A', true).mine![0]).toBe(7);
    expect(g.view('B', true).mine![0]).toBe(0);
    expect(g.view('W', false).mine).toBeNull();
    expect(JSON.stringify(g.view('B', true))).not.toContain('[7,');
    expect(JSON.stringify(g.view('W', false))).not.toContain('[7,');
  });

  it('grid, auto and ready moves: errors and locking', () => {
    const g = new BingoGame(['A', 'B', 'C'], cfg(), () => 0);
    expect(() => bingoModule.move(g, 'A', { type: 'grid', grid: [1, 1, ...Array(23).fill(0)] })).toThrow('Put each number 1 to 25 once');
    expect(() => bingoModule.move(g, 'A', { type: 'grid', grid: [26, ...Array(24).fill(0)] })).toThrow('Put each number 1 to 25 once');
    expect(() => bingoModule.move(g, 'A', { type: 'grid', grid: [1, 2] })).toThrow('Put each number 1 to 25 once');
    expect(() => bingoModule.move(g, 'Z', { type: 'grid', grid: ID })).toThrow("You're not playing this game");
    expect(() => bingoModule.move(g, 'A', { type: 'call', num: 3 })).toThrow('Arrange your grid first');
    expect(() => bingoModule.move(g, 'A', { type: 'jump' })).toThrow('Invalid move');
    bingoModule.move(g, 'A', { type: 'grid', grid: [5, ...Array(24).fill(0)] });
    bingoModule.move(g, 'A', { type: 'auto' });
    expect(bingoFull(g.grids.get('A')!)).toBe(true);
    expect(g.grids.get('A')![0]).toBe(5);
    const evs = bingoModule.move(g, 'B', { type: 'ready' });
    expect(evs).toEqual([{ kind: 'bingo', ev: { type: 'ready', playerId: 'B', auto: false } }]);
    expect(bingoFull(g.grids.get('B')!)).toBe(true);
    expect(() => bingoModule.move(g, 'B', { type: 'grid', grid: ID })).toThrow('Your grid is locked');
    expect(() => bingoModule.move(g, 'B', { type: 'auto' })).toThrow('Your grid is locked');
    expect(() => bingoModule.move(g, 'B', { type: 'ready' })).toThrow('Your grid is locked');
    expect(g.view('A', true).ready).toEqual({ A: false, B: true, C: false });
    bingoModule.move(g, 'A', { type: 'ready' });
    const start = bingoModule.move(g, 'C', { type: 'ready' });
    expect(start.at(-1)).toEqual({ kind: 'bingo', ev: { type: 'start', starter: 'A' } });
    expect(bingoModule.describe(g, start.at(-1)!, name)).toEqual(['round', 'Grids ready. A calls first 🔢']);
    expect(() => bingoModule.move(g, 'A', { type: 'grid', grid: ID })).toThrow('Setup is over');
    expect(() => bingoModule.move(g, 'C', { type: 'auto' })).toThrow('Setup is over');
    expect(() => parseBingoMove({ type: 'call', num: 'x' })).toThrow('Pick a number from 1 to 25');
  });

  it('setup time up: every grid is completed at random and everyone counts as ready', () => {
    const c = clock();
    const g = new BingoGame(['A', 'B'], cfg({ setup: 30 }), () => 0, [], c.now);
    bingoModule.move(g, 'A', { type: 'grid', grid: [9, ...Array(24).fill(0)] });
    const a = bingoModule.auto(g)!;
    expect(a.delayMs).toBe(30_000);
    c.t += 30_000;
    const evs = a.run();
    expect(evs.map((e) => (e.kind === 'bingo' ? e.ev.type : e.kind))).toEqual(['ready', 'ready', 'start']);
    expect(evs[0]).toEqual({ kind: 'bingo', ev: { type: 'ready', playerId: 'A', auto: true } });
    expect(g.phase).toBe('play');
    expect(g.grids.get('A')![0]).toBe(9);
    expect(bingoFull(g.grids.get('A')!) && bingoFull(g.grids.get('B')!)).toBe(true);
    expect(g.view('A', true)).toMatchObject({ turnId: 'A', callSec: 20, callEndsAt: c.t + 20_000 });
  });

  it('bots get ready 1–3 s in (Expert at once), then the setup end waits for people', () => {
    const c = clock();
    const g = new BingoGame(['A', 'B', 'C'], cfg({}, { botLevel: 'normal' }), (n) => n - 1, ['B', 'C'], c.now);
    const first = bingoModule.auto(g)!;
    expect(first.delayMs).toBe(3000);
    c.t += 3000;
    expect(first.run()).toEqual([{ kind: 'bingo', ev: { type: 'ready', playerId: 'B', auto: true } }]);
    bingoModule.auto(g)!.run();
    expect(g.ready.has('C')).toBe(true);
    expect(bingoModule.auto(g)!.delayMs).toBe(57_000);
    const x = new BingoGame(['A', 'B'], cfg({}, { botLevel: 'expert' }), () => 0, ['B'], c.now);
    expect(bingoModule.auto(x)!.delayMs).toBe(0);
    expect(bingoModule.botMove(x, 'B', 'expert', Math.random)).toMatchObject({ type: 'ready' });
  });
});

describe('Bingo play', () => {
  it('turns go round from the starter; every grid is marked; errors', () => {
    const g = playing({ A: ID, B: [...ID].reverse(), C: seededGrid(3) }, 'B');
    expect(g.turnId).toBe('B');
    expect(() => bingoModule.move(g, 'A', { type: 'call', num: 1 })).toThrow('Not your turn');
    expect(() => bingoModule.move(g, 'B', { type: 'call', num: 0 })).toThrow('Pick a number from 1 to 25');
    expect(() => bingoModule.move(g, 'B', { type: 'call', num: 26 })).toThrow('Pick a number from 1 to 25');
    const evs = bingoModule.move(g, 'B', { type: 'call', num: 1 });
    expect(evs).toEqual([{ kind: 'bingo', ev: { type: 'call', playerId: 'B', num: 1, lines: { A: 0, B: 0, C: 0 }, auto: false } }]);
    expect(bingoModule.describe(g, evs[0], name)).toEqual(['play', 'B calls 1']);
    expect(g.turnId).toBe('C');
    expect(() => bingoModule.move(g, 'C', { type: 'call', num: 1 })).toThrow('That number was already called');
    callAll(g, [2, 3, 4, 5]);
    // 1–5 is A's top row and B's bottom row
    expect(g.view('W', false).lines).toEqual({ A: 1, B: 1, C: bingoDoneLines(g.grids.get('C')!, g.called).length });
    expect(g.view('A', true).last).toEqual({ seq: 5, playerId: 'C', num: 5, auto: false });
    expect(g.turnId).toBe('A');
  });

  it('the first to 5 lines wins; places by lines, then seat order after the caller', () => {
    const g = playing({ A: seededGrid(1), B: ID, C: seededGrid(2) }, 'A');
    // B's rows 1–3, column 1 and the rising diagonal
    const evs = callAll(g, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 21, 17]);
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['B']);
    expect(g.bingo).toEqual(['B']);
    const over = evs.at(-1)!;
    expect(over).toEqual({ kind: 'gameOver', loserId: null });
    expect(bingoModule.describe(g, over, name)).toEqual(['over', 'BINGO! B wins 🎉']);
    const la = g.linesOf('A');
    const lc = g.linesOf('C');
    expect(Math.max(la, lc)).toBeLessThan(5);
    // C made the 18th call: ties go C, then A
    expect(g.last!.playerId).toBe('C');
    const rest = la > lc ? ['A', 'C'] : ['C', 'A'];
    expect(g.places).toEqual(['B', ...rest]);
    expect(g.placeOf('B')).toBe(1);
    expect(g.losers().sort()).toEqual(['A', 'C']);
    const v = g.view('W', false);
    expect(v.phase).toBe('over');
    expect(Object.keys(v.grids).sort()).toEqual(['A', 'B', 'C']);
    expect(v.winner).toBe('B');
    expect(v.places.B).toBe(1);
    expect(bingoModule.tallies(g, 'B')).toEqual({ lines: 5, calls: 6 });
    expect(bingoModule.tallies(g, 'A')).toEqual({ lines: la, calls: 6 });
    expect(() => bingoModule.move(g, 'A', { type: 'call', num: 25 })).toThrow('The game is over');
  });

  it('several reach 5 on one call: the caller wins if among them, else the next after the caller', () => {
    const pre = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 21, 17];
    const caller = playing({ A: ID, B: ID, C: seededGrid(9) }, 'A');
    caller.called = [...pre];
    caller.turnId = 'B';
    caller.call('B', 22);
    expect(caller.bingo).toEqual(['A', 'B']);
    expect(caller.winners()).toEqual(['B']);
    expect(caller.places.slice(0, 2)).toEqual(['B', 'A']);
    const next = playing({ A: ID, B: seededGrid(9), C: ID }, 'A');
    next.called = [...pre];
    next.turnId = 'B';
    expect(bingoDoneLines(next.grids.get('B')!, [...pre, 22]).length).toBeLessThan(5);
    next.call('B', 22);
    expect(next.bingo).toEqual(['A', 'C']);
    expect(next.winners()).toEqual(['C']);
    expect(next.places.slice(0, 2)).toEqual(['C', 'A']);
  });

  it('a player reaching 4 lines is called out (shown, not spoken)', () => {
    const g = playing({ A: ID, B: seededGrid(4) }, 'A');
    g.called = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
    g.turnId = 'A';
    const evs = g.call('A', 21);
    expect(g.linesOf('A')).toBe(4);
    expect(bingoModule.describe(g, evs[0], name)).toEqual(['room', 'A needs one more line! 👀']);
    // still at 4 next call: back to the plain call line
    const n = [18, 19, 20, 23, 24, 25].find((x) => !g.called.includes(x) && bingoDoneLines(ID, [...g.called, x]).length === 4)!;
    const more = g.call(g.turnId!, n);
    if (!g.over && g.linesOf('B') !== 4) expect(bingoModule.describe(g, more[0], name)).toEqual(['play', `B calls ${n}`]);
  });

  it('the call timer: room turn seconds when on, else 20; a person times out to an auto call; a bot turn waits for the driver', () => {
    const c = clock();
    const g = new BingoGame(['A', 'B'], cfg({}, { turnTimer: true, turnSec: 15 } as Partial<GameConfig>), () => 0, ['B'], c.now);
    expect(g.callSec).toBe(15);
    g.markReady('A');
    g.markReady('B', true);
    expect(g.turnId).toBe('A');
    const a = bingoModule.auto(g)!;
    expect(a.delayMs).toBe(15_000);
    c.t += 15_000;
    const evs = a.run();
    expect(evs[0]).toMatchObject({ kind: 'bingo', ev: { type: 'call', playerId: 'A', auto: true } });
    expect(g.last!.auto).toBe(true);
    expect(bingoModule.tallies(g, 'A').calls).toBe(1);
    expect(g.turnId).toBe('B');
    expect(bingoModule.auto(g)).toBeNull();
    const m = bingoModule.botMove(g, 'B', 'hard', () => 0.5) as { type: string; auto: boolean };
    expect(m).toMatchObject({ type: 'call', auto: false });
    bingoModule.move(g, 'B', m);
    expect(g.last!.auto).toBe(false);
    expect(g.view('A', true).callEndsAt).toBe(c.t + 15_000);
    // a person's stand-in move from the room is marked auto
    bingoModule.move(g, 'A', bingoModule.botMove(g, 'A', 'hard', () => 0.5));
    expect(g.last!.auto).toBe(true);
    expect(new BingoGame(['A', 'B'], cfg()).callSec).toBe(20);
    expect(bingoModule.turnKey(g)).toBe(`${g.stepSeq}|B`);
  });
});

describe('Bingo leaving, kicks and Play again', () => {
  it('a walk-out in 2 players hands the game over; a kick stops it', () => {
    const g = playing({ A: ID, B: seededGrid(5) }, 'A');
    g.call('A', 1);
    const evs = g.leave('B');
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['A']);
    expect(bingoModule.describe(g, evs.at(-1)!, name)).toEqual(['over', 'Game over. A wins 🎉']);
    expect(g.losers()).toEqual(['B']);
    expect(g.placeOf('B')).toBe(2);
    const k = playing({ A: ID, B: seededGrid(5) }, 'A');
    k.removePlayer('B');
    expect(k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(k.losers()).toEqual([]);
    expect(bingoModule.describe(k, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
    const s = new BingoGame(['A', 'B'], cfg(), () => 0);
    s.leave('A');
    expect(s.winners()).toEqual(['B']);
  });

  it('3+ players: a leaver is skipped and cannot win, their grid still gets marked; leavers rank last', () => {
    const g = playing({ A: ID, B: ID, C: seededGrid(6), D: seededGrid(7) }, 'A');
    g.call('A', 1);
    expect(g.turnId).toBe('B');
    g.leave('B');
    expect(g.turnId).toBe('C');
    expect(g.inPlay('B')).toBe(false);
    g.leave('D');
    expect(g.over).toBe(false);
    expect(() => g.call('B', 2)).toThrow("You're not playing this game");
    // B's grid matches A's: A reaches 5 first, B can't win
    for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 21, 17, 22]) {
      if (g.over) break;
      g.call(g.turnId!, n);
    }
    expect(g.winners()).toEqual(['A']);
    expect(g.linesOf('B')).toBe(g.linesOf('A'));
    expect(g.bingo).toEqual(['A']);
    // D left after B: D ranks above B
    expect(g.places.slice(2)).toEqual(['D', 'B']);
    expect(g.placeOf('B')).toBe(4);
    expect(g.losers().sort()).toEqual(['B', 'C', 'D']);
  });

  it('a leave during setup can start play when everyone left is ready', () => {
    const g = new BingoGame(['A', 'B', 'C'], cfg(), () => 0);
    g.markReady('A');
    g.markReady('C');
    const evs = g.leave('B');
    expect(evs.at(-1)).toEqual({ kind: 'bingo', ev: { type: 'start', starter: 'A' } });
    expect(bingoFull(g.grids.get('B')!)).toBe(true);
    const k = new BingoGame(['A', 'B', 'C'], cfg(), () => 0);
    k.removePlayer('A');
    expect(k.over).toBe(false);
    k.markReady('B');
    k.markReady('C');
    // the starter left: the next seat calls first
    expect(k.turnId).toBe('B');
    k.removePlayer('B');
    expect(k.aborted).toBe(true);
  });

  it('a forfeited player who is then kicked stays forfeited; close with only bots left', () => {
    const g = playing({ A: ID, B: ID, C: ID }, 'A');
    g.leave('B');
    expect(g.removePlayer('B')).toEqual([]);
    expect(g.kicked.has('B')).toBe(false);
    const evs = g.close();
    expect(g.winners()).toEqual([]);
    expect(bingoModule.describe(g, evs.at(-1)!, name)).toEqual(['over', 'Game over. Only bots are left playing']);
    expect(g.close()).toEqual([]);
  });

  it('Play again: the worst last place calls first; 2 players: the loser; no history or all equal: random', () => {
    const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace });
    const g = new BingoGame(['A', 'B', 'C'], cfg(), () => 0);
    bingoModule.onStart!(g, [seat('A', 1), seat('B', 3), seat('C', 3)]);
    expect(g.starter).toBe('B');
    g.markReady('A');
    g.markReady('B');
    g.markReady('C');
    expect(g.turnId).toBe('B');
    const two = new BingoGame(['A', 'B'], cfg(), () => 0);
    bingoModule.onStart!(two, [seat('A', 2), seat('B', 1)]);
    expect(two.starter).toBe('A');
    const none = new BingoGame(['A', 'B'], cfg(), () => 1);
    bingoModule.onStart!(none, [seat('A', null), seat('B', null)]);
    expect(none.starter).toBe('B');
    const tie = new BingoGame(['A', 'B'], cfg(), () => 1);
    bingoModule.onStart!(tie, [seat('A', 1), seat('B', 1)]);
    expect(tie.starter).toBe('B');
  });

  it('views: grids hidden from others and watchers until the end; lines public', () => {
    const g = playing({ A: ID, B: [...ID].reverse() }, 'A');
    g.call('A', 1);
    const b = g.view('B', true);
    expect(b.mine).toEqual([...ID].reverse());
    expect(b.grids).toEqual({});
    expect(b.lines).toEqual({ A: 0, B: 0 });
    const w = g.view('W', false);
    expect(w.mine).toBeNull();
    expect(w.grids).toEqual({});
    expect(g.view('A', false).mine).toBeNull();
    // a bot decides from its own view only: the same pick with other grids changed
    const pick = decide(g.view('B', true), 'B', 'hard', () => 0);
    g.grids.set('A', seededGrid(11));
    expect(decide(g.view('B', true), 'B', 'hard', () => 0)).toEqual(pick);
  });
});
