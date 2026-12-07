import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/kanche/brain.js';
import { KancheGame } from '../src/games/kanche/game.js';
import { kancheModule, parseKancheMove } from '../src/games/kanche/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import {
  KANCHE_EMPTY,
  KANCHE_GREY,
  KANCHE_PILLAR,
  kancheEdge,
  kancheFreeEdges,
  kancheKhatra,
  kancheLocks,
  kancheLockSizeOf,
  kancheSupplyOf,
  kancheTilt,
  type KancheDir,
} from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'kanche', opts });
const name = (id: string | null) => id ?? '?';
/** A starts (rand 0) */
const fresh = (players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}) => new KancheGame(players, cfg(opts), () => 0);
/** [cell, dir] turns in order; cell -1: tilt only */
function play(g: KancheGame, turns: [number, KancheDir][]): GameEvent[] {
  return turns.flatMap(([cell, dir]) => {
    const id = g.turnId!;
    return [...(cell >= 0 ? g.place(id, cell) : []), ...g.tilt(id, dir)];
  });
}
const said = (g: KancheGame, events: GameEvent[]) => events.map((e) => kancheModule.describe(g, e, name)).filter((x) => x !== null);

describe('Kanche Jhatka setup', () => {
  it('Classic 7 × 7 with 4 pillars; 2 players lock 4 with 14 marbles each, 3 players lock 3', () => {
    const g = fresh();
    const v = g.view();
    expect(v.size).toBe(7);
    expect(v.cells.filter((c) => c === KANCHE_PILLAR)).toHaveLength(4);
    expect(v.cells.filter((c) => c === KANCHE_EMPTY)).toHaveLength(45);
    expect(v).toMatchObject({ lockSize: 4, grow: 'touch', supply: 14, round: 1, step: 'place', placed: null, turnId: 'A', starter: 'A', preview: true, glow: true });
    expect(v.left).toEqual({ A: 14, B: 14 });
    expect(fresh(['A', 'B', 'C']).view()).toMatchObject({ lockSize: 3, supply: 11 });
    expect(fresh(['A', 'B', 'C', 'D']).view()).toMatchObject({ lockSize: 3, supply: 9 });
  });

  it('options: tray size, pillars, lock size, grow rule, marbles, preview and glow', () => {
    const v = fresh(['A', 'B'], { tray: 8, pillars: false, lockSize: 3, grow: 'pair', marbles: 'more', preview: false, glow: false }).view();
    expect(v).toMatchObject({ size: 8, lockSize: 3, grow: 'pair', supply: 20, preview: false, glow: false, khatra: [] });
    expect(v.cells.every((c) => c === KANCHE_EMPTY)).toBe(true);
    expect(fresh(['A', 'B'], { tray: 6, marbles: 'fewer' }).view().supply).toBe(8);
    // capped so the tray keeps 4 cells spare: (36 - 4 pillars - 4) / 4
    expect(kancheSupplyOf(6, 4, true, 'more')).toBe(7);
    expect(kancheLockSizeOf(2, 'auto')).toBe(4);
    expect(kancheLockSizeOf(4, 4)).toBe(4);
  });

  it('a random seat starts; Play again: the worst last place starts (ties: the earliest seat)', () => {
    expect(new KancheGame(['A', 'B', 'C'], cfg(), (n) => n - 1).turnId).toBe('C');
    const g = fresh(['A', 'B', 'C']);
    const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace });
    kancheModule.onStart!(g, [seat('A', 1), seat('B', 3), seat('C', 3)]);
    expect(g.view()).toMatchObject({ starter: 'B', turnId: 'B' });
    const h = fresh(['A', 'B', 'C']);
    kancheModule.onStart!(h, [seat('A', null), seat('B', null), seat('C', null)]);
    expect(h.turnId).toBe('A');
  });
});

describe('Kanche Jhatka turns', () => {
  it('place on an empty edge cell, move it, then tilt; the turn timer key moves only on the tilt', () => {
    const g = fresh();
    expect(() => g.place('B', 0)).toThrow('Not your turn');
    expect(() => g.place('A', 8)).toThrow('Drop it on an empty edge cell');
    expect(() => g.place('A', 49)).toThrow('Drop it on an empty edge cell');
    expect(() => g.tilt('A', 'down')).toThrow('Place a marble first');
    const key = kancheModule.turnKey(g);
    expect(g.place('A', 0)).toEqual([{ kind: 'kanche', ev: { type: 'place', playerId: 'A', cell: 0 } }]);
    expect(g.view()).toMatchObject({ step: 'tilt', placed: 0, left: { A: 13, B: 14 } });
    // a re-pick moves the same marble
    g.place('A', 6);
    expect(g.view()).toMatchObject({ placed: 6, left: { A: 13, B: 14 } });
    expect(g.cells[0]).toBe(KANCHE_EMPTY);
    expect(g.cells[6]).toBe(0);
    expect(kancheModule.turnKey(g)).toBe(key);
    const ev = g.tilt('A', 'down');
    expect(ev).toEqual([{ kind: 'kanche', ev: { type: 'tilt', playerId: 'A', placed: 6, dir: 'down', moves: [[6, 48]], locked: [], gifts: {}, lost: false, auto: false } }]);
    expect(kancheModule.turnKey(g)).not.toBe(key);
    expect(g.view()).toMatchObject({ turnId: 'B', step: 'place', placed: null, round: 1, lastDir: { A: 'down', B: null } });
    expect(g.view().last).toMatchObject({ seq: 1, playerId: 'A', placed: 6, dir: 'down', moves: [[6, 48]] });
  });

  it('worked example (Classic, 2 players): a lock of 4, then a tilt that grows mine and gifts 4', () => {
    const g = fresh();
    // A builds down column 0 and row 6; B down column 6
    play(g, [[0, 'down'], [6, 'down'], [1, 'down'], [5, 'down'], [35, 'down'], [41, 'down']]);
    expect(g.score.get('A')).toBe(0);
    const lock = play(g, [[28, 'down']]);
    expect(g.view().locked).toEqual([28, 35, 42, 43]);
    expect(g.view()).toMatchObject({ score: { A: 4, B: 0 }, selfLocked: { A: 4 }, biggest: { A: 4 } });
    expect(said(g, lock)).toEqual([['play', 'Jam gaya! A locks 4 🔒']]);
    // B rolls a marble to the top right; A's next tilt brings it down onto B's three
    play(g, [[3, 'right']]);
    expect(g.cells[6]).toBe(1);
    const gift = play(g, [[0, 'down']]);
    expect(g.view().last).toMatchObject({ locked: [21, 34, 41, 47, 48], gifts: { B: 4 } });
    expect(g.view()).toMatchObject({ score: { A: 5, B: 4 }, selfLocked: { A: 5, B: 0 }, gifted: { A: 0, B: 4 }, biggest: { A: 5, B: 4 } });
    expect(said(g, gift)).toEqual([['play', 'Jam gaya! A locks 1 🔒 · Gift! A locked 4 for B 🎁']]);
    expect(g.stats.get('A')!.tallies).toEqual({ locked: 5, gifts: 4, bestGroup: 5 });
    expect(g.stats.get('B')!.tallies).toEqual({ locked: 4, gifts: 0, bestGroup: 4 });
    // locked marbles never move again
    const before = [...g.cells];
    play(g, [[2, 'up']]);
    for (const i of g.view().locked) expect(g.cells[i]).toBe(before[i]);
  });

  it('no free edge cell: the turn is a tilt at once and the marble is lost', () => {
    const g = fresh();
    for (let i = 0; i < g.cells.length; i++) {
      if (kancheEdge(i, 7) && i !== 0) {
        g.cells[i] = KANCHE_GREY;
        g.locked[i] = true;
      }
    }
    play(g, [[0, 'up']]);
    expect(kancheFreeEdges(g.cells, 7)).toEqual([]);
    expect(g.view()).toMatchObject({ turnId: 'B', step: 'tilt', placed: null });
    expect(() => g.place('B', 0)).toThrow('Drop it on an empty edge cell');
    const ev = g.tilt('B', 'down');
    expect(ev[0]).toMatchObject({ kind: 'kanche', ev: { type: 'tilt', placed: null, lost: true } });
    expect(g.view()).toMatchObject({ left: { A: 13, B: 13 }, lost: { A: 0, B: 1 } });
    // a bot or a timeout sends a turn with no cell
    expect(decide(g, 'A', 'hard', Math.random)).toMatchObject({ type: 'turn', cell: null });
  });

  it('the last round is announced once; the game ends after everyone has placed every marble', () => {
    const g = fresh(['A', 'B'], { tray: 6, marbles: 'fewer' });
    expect(g.supply).toBe(8);
    const events: GameEvent[] = [];
    while (!g.over) {
      const id = g.turnId!;
      events.push(...kancheModule.move(g, id, decide(g, id, 'normal', Math.random)));
    }
    const lines = said(g, events);
    expect(lines.filter(([k]) => k === 'round')).toEqual([['round', 'Aakhri Chakkar! Last round']]);
    const v = g.view();
    expect(v.left).toEqual({ A: 0, B: 0 });
    expect(v.round).toBe(8);
    expect(Object.values(v.places).sort()).toEqual([1, 2]);
    expect(g.winners()).toEqual([g.places[0]]);
    expect(g.losers()).toEqual([g.places[1]]);
    expect(lines.at(-1)).toEqual(['over', `${g.places[0]} wins with ${g.score.get(g.places[0])} locked marbles 🎉`]);
  });
});

describe('Kanche Jhatka simulator', () => {
  // a 5 × 5 tray, row 0 at the top
  const E = KANCHE_EMPTY;
  const none = (n: number) => new Array<boolean>(n).fill(false);

  it('a tilt rolls every loose marble to the wall, a pillar, a locked or a stopped marble, keeping the order', () => {
    const P = KANCHE_PILLAR;
    // row 0: . 0 . 1 .   row 1: . . P . 0
    const cells = [E, 0, E, 1, E, E, E, P, E, 0, ...new Array<number>(15).fill(E)];
    const t = kancheTilt(cells, none(25), 5, 'right');
    expect(t.cells.slice(0, 5)).toEqual([E, E, E, 0, 1]);
    expect(t.moves).toEqual([[3, 4], [1, 3]]);
    // the pillar stops a marble on its own side
    expect(kancheTilt(cells, none(25), 5, 'left').cells.slice(5, 10)).toEqual([E, E, P, 0, E]);
  });

  it('grey marbles roll and block but never lock', () => {
    const G = KANCHE_GREY;
    const cells = [G, G, G, G, ...new Array<number>(21).fill(E)];
    expect(kancheLocks(cells, none(25), 5, 3, 'touch')).toEqual([]);
    expect(kancheTilt(cells, none(25), 5, 'down').cells.slice(20)).toEqual([G, G, G, G, E]);
    expect(kancheKhatra(cells, none(25), 5, 3, 'touch')).toEqual([]);
  });

  it('touch: one loose marble joins a locked group; pair: it takes two loose ones together', () => {
    // locked 0 0 0 in row 4, a loose 0 next to them
    const cells = new Array<number>(25).fill(E);
    const locked = none(25);
    for (const i of [20, 21, 22]) {
      cells[i] = 0;
      locked[i] = true;
    }
    cells[23] = 0;
    expect(kancheLocks(cells, locked, 5, 3, 'touch')).toEqual([23]);
    expect(kancheLocks(cells, locked, 5, 3, 'pair')).toEqual([]);
    cells[18] = 0;
    expect(kancheLocks(cells, locked, 5, 3, 'pair')).toEqual([18, 23]);
    // a group of loose marbles needs the lock size
    const loose = [0, 0, E, E, E, ...new Array<number>(20).fill(E)];
    expect(kancheLocks(loose, none(25), 5, 3, 'touch')).toEqual([]);
    loose[2] = 0;
    expect(kancheLocks(loose, none(25), 5, 3, 'touch')).toEqual([0, 1, 2]);
  });

  it('khatra: loose marbles one tilt from locking, where they are now', () => {
    // 0 0 on the floor and one more 0 up in column 2
    const cells = new Array<number>(25).fill(E);
    cells[20] = 0;
    cells[21] = 0;
    cells[7] = 0;
    expect(kancheKhatra(cells, none(25), 5, 3, 'touch')).toEqual([7, 20, 21]);
  });
});

describe('Kanche Jhatka leaving, ranking and moves', () => {
  it('a leaver goes grey (locked marbles stay as walls), is skipped, and ranks below the rest', () => {
    const g = fresh(['A', 'B', 'C']);
    play(g, [[0, 'down'], [6, 'down'], [3, 'down']]);
    g.locked[42] = true;
    expect(g.leave('B')).toEqual([]);
    expect(g.cells[48]).toBe(KANCHE_GREY);
    expect(g.view()).toMatchObject({ gone: ['B'], left: { A: 10, B: 0, C: 10 }, turnId: 'A' });
    // B's turn never comes again
    play(g, [[1, 'up']]);
    expect(g.turnId).toBe('C');
    g.place('C', 4);
    // a walk-out in C's turn passes it on; one player left wins
    expect(g.leave('C')).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(g.cells[4]).toBe(KANCHE_GREY);
    expect(g.winners()).toEqual(['A']);
    expect(g.places).toEqual(['A', 'C', 'B']);
    expect([g.placeOf('A'), g.placeOf('C'), g.placeOf('B')]).toEqual([1, 2, 3]);
    expect(g.losers().sort()).toEqual(['B', 'C']);
  });

  it('a kick that leaves one player stops the game; a walk-out with 2 hands it over', () => {
    const k = fresh();
    expect(k.removePlayer('B')).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(k.losers()).toEqual([]);
    expect(kancheModule.describe(k, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
    const w = fresh();
    w.leave('A');
    expect(w.winners()).toEqual(['B']);
    expect(w.losers()).toEqual(['A']);
    const c = fresh();
    c.close();
    expect(kancheModule.describe(c, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. Only bots are left playing']);
  });

  it('ties: biggest group, then self-locked, then fewer lost, then the later seat from the starter', () => {
    const g = fresh(['A', 'B', 'C', 'D']);
    const set = (m: Map<string, number>, v: number[]) => ['A', 'B', 'C', 'D'].forEach((id, i) => m.set(id, v[i]));
    set(g.score, [5, 5, 5, 5]);
    set(g.biggest, [4, 4, 4, 4]);
    set(g.selfLocked, [3, 3, 3, 3]);
    set(g.lost, [0, 0, 0, 0]);
    g.starter = 'C';
    // from C: C, D, A, B; the later seat wins
    expect(g.ranking()).toEqual(['B', 'A', 'D', 'C']);
    set(g.lost, [1, 0, 0, 0]);
    expect(g.ranking()).toEqual(['B', 'D', 'C', 'A']);
    set(g.selfLocked, [3, 3, 4, 3]);
    expect(g.ranking()[0]).toBe('C');
    set(g.biggest, [4, 5, 4, 4]);
    expect(g.ranking()[0]).toBe('B');
    set(g.score, [6, 5, 5, 5]);
    expect(g.ranking()[0]).toBe('A');
  });

  it('game:move payloads are checked', () => {
    expect(parseKancheMove({ type: 'place', cell: 3 })).toEqual({ type: 'place', cell: 3 });
    expect(parseKancheMove({ type: 'tilt', dir: 'left' })).toEqual({ type: 'tilt', dir: 'left' });
    expect(parseKancheMove({ type: 'turn', cell: null, dir: 'up' })).toEqual({ type: 'turn', cell: null, dir: 'up' });
    expect(() => parseKancheMove({ type: 'tilt', dir: 'sideways' })).toThrow('Pick a way to tilt');
    expect(() => parseKancheMove({ type: 'place', cell: 'x' })).toThrow('Drop it on an empty edge cell');
    expect(() => parseKancheMove({ type: 'jump' })).toThrow('Invalid move');
    const g = fresh();
    g.over = true;
    expect(() => g.place('A', 0)).toThrow('The game is over');
  });

  it('a timeout after placing only tilts; Hard is quick and the same every time', () => {
    const g = fresh();
    play(g, [[0, 'down'], [6, 'down'], [1, 'down']]);
    g.place('B', 5);
    expect(decide(g, 'B', 'hard', Math.random)).toMatchObject({ type: 'tilt' });
    const h = fresh(['A', 'B', 'C', 'D'], { tray: 8 });
    play(h, [[0, 'down'], [7, 'down'], [3, 'right'], [56, 'up']]);
    const t0 = performance.now();
    const m = decide(h, h.turnId!, 'hard', Math.random);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(decide(h, h.turnId!, 'hard', Math.random)).toEqual(m);
    // the timer's stand-in move for a person is auto; a turn the person sends is not
    const stand = kancheModule.botMove(h, h.turnId!, 'hard', Math.random);
    expect(stand).toMatchObject({ ...m, auto: true });
    expect(kancheModule.move(h, h.turnId!, stand)[0]).toMatchObject({ kind: 'kanche', ev: { type: 'tilt', auto: true } });
    expect(kancheModule.move(h, h.turnId!, decide(h, h.turnId!, 'hard', Math.random))[0]).toMatchObject({ kind: 'kanche', ev: { type: 'tilt', auto: false } });
    // a timeout tilt after a manual place is auto too
    const t = kancheModule.botMove(g, 'B', 'hard', Math.random);
    expect(kancheModule.move(g, 'B', t)[0]).toMatchObject({ kind: 'kanche', ev: { type: 'tilt', auto: true } });
    expect(g.last?.auto).toBe(true);
  });

  it('a forfeited player who is then kicked stays forfeited and is listed once', () => {
    const g = fresh(['A', 'B', 'C']);
    g.leave('C');
    expect(g.removePlayer('C')).toEqual([]);
    expect(g.kicked.has('C')).toBe(false);
    expect(g.ranking().filter((id) => id === 'C')).toHaveLength(1);
  });
});
