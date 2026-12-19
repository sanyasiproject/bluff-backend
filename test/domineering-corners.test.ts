import { describe, expect, it } from 'vitest';
import { domCornerFits, domCorners, domPlaces } from '../src/games/domineering/core.js';
import { DomineeringGame } from '../src/games/domineering/game.js';
import { domineeringModule as mod, parseDomineeringMove } from '../src/games/domineering/module.js';
import { roomCodec } from '../src/persist/classes.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { domineeringCornerCells, type DomineeringCorner } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number | boolean>;
const cfg = (opts: Opts = {}, teams = false) => parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering', teams, opts });
const name = (id: string | null) => id ?? '?';
/** A lays down and moves first (rand 0) */
const fresh = (opts: Opts = {}) => new DomineeringGame(['A', 'B'], cfg(opts), () => 0);
const corners = (opts: Opts = {}) => fresh({ pieces: 'corners', ...opts });
const said = (g: DomineeringGame, events: GameEvent[]) => events.map((e) => mod.describe(g, e, name)).filter((x) => x !== null);
const place = (g: DomineeringGame, id: string, cell: number) => mod.move(g, id, { type: 'place', cell });
const corner = (g: DomineeringGame, id: string, cell: number, c: number) => mod.move(g, id, { type: 'corner', cell, corner: c });
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
/** every square covered but these */
const only = (g: DomineeringGame, free: number[]) => g.cells.forEach((_, i) => (g.cells[i] = free.includes(i) ? -1 : 0));

describe('Domineering corners off: as before', () => {
  it('default pieces are dominoes; corner moves are refused; the view gains laid and last.corner', () => {
    const g = fresh();
    expect(g.view()).toMatchObject({ pieces: 'dominoes', laid: [], options: { A: 42, B: 42 } });
    expect(fresh({ pieces: 'weird' }).view().pieces).toBe('dominoes');
    expect(err(() => corner(g, 'A', 0, 0))).toBe('Corners are off in this game');
    place(g, 'A', 0);
    expect(g.view()).toMatchObject({ laid: [{ seat: 0, cells: [0, 7] }], last: { cell: 0, dir: 'down', corner: null }, options: { A: 40, B: 40 } });
    expect(g.cornersOpen()).toEqual([]);
  });
});

describe('Domineering corner geometry', () => {
  it('all 4 turns: the named square of the 2x2 box stays empty', () => {
    // box at 7 on 6 x 6: 7 top-left, 8 top-right, 14 bottom-right, 13 bottom-left
    expect(([0, 1, 2, 3] as DomineeringCorner[]).map((k) => domineeringCornerCells(6, 7, k))).toEqual([
      [8, 14, 13], [7, 14, 13], [7, 8, 13], [7, 8, 14],
    ]);
  });

  it('edges: the box must sit wholly on the board', () => {
    const cells = new Array(36).fill(-1);
    for (const k of [0, 1, 2, 3]) {
      expect(domCornerFits(cells, 6, 0, k)).toBe(true);
      expect(domCornerFits(cells, 6, 28, k)).toBe(true);
      // last column, last row, past the end, before the start, not a square
      for (const cell of [5, 11, 30, 34, 35, 36, -1, 1.5]) expect(domCornerFits(cells, 6, cell, k)).toBe(false);
    }
    expect(domCornerFits(cells, 6, 0, 4)).toBe(false);
    expect(domCornerFits(cells, 6, 0, -1)).toBe(false);
    // 25 boxes, 4 turns each
    expect(domCorners(cells, 6)).toHaveLength(100);
    cells[7] = 0;
    // corners 1-3 of box 7 and the box corners that need 7 are gone; corner 0 of box 7 still fits
    expect(domCornerFits(cells, 6, 7, 0)).toBe(true);
    expect(domCornerFits(cells, 6, 7, 1)).toBe(false);
    expect(domCornerFits(cells, 6, 0, 2)).toBe(true);
    expect(domCornerFits(cells, 6, 0, 0)).toBe(false);
  });

  it('a corner that fits always leaves both a down and an across domino, so corners never save a stuck player', () => {
    const r = mulberry32(5);
    for (let t = 0; t < 2000; t++) {
      const cells = Array.from({ length: 36 }, () => (r() < 0.6 ? 0 : -1));
      if (domCorners(cells, 6).length === 0) continue;
      expect(domPlaces(cells, 6, 'down').length).toBeGreaterThan(0);
      expect(domPlaces(cells, 6, 'across').length).toBeGreaterThan(0);
    }
  });
});

describe('Domineering corner moves', () => {
  it('either side lays a corner; cells, laid, last and options follow', () => {
    const g = corners();
    // 42 dominoes and 36 boxes x 4 corners each on 7 x 7
    expect(g.view()).toMatchObject({ pieces: 'corners', options: { A: 186, B: 186 } });
    const events = corner(g, 'A', 0, 2);
    expect(events).toEqual([{ kind: 'domineering', ev: { type: 'place', playerId: 'A', cell: 0, dir: 'down', auto: false } }]);
    expect([g.cells[0], g.cells[1], g.cells[7], g.cells[8]]).toEqual([0, 0, 0, -1]);
    expect(g.view()).toMatchObject({ turnId: 'B', moves: 1, laid: [{ seat: 0, cells: [0, 1, 7] }], last: { seq: 1, playerId: 'A', cell: 0, dir: 'down', corner: 2, auto: false } });
    const v = g.view();
    expect(v.options.A).toBe(domPlaces(g.cells, 7, 'down').length + domCorners(g.cells, 7).length);
    expect(v.options.B).toBe(domPlaces(g.cells, 7, 'across').length + domCorners(g.cells, 7).length);
    corner(g, 'B', 8, 0);
    place(g, 'A', 14);
    expect(g.view().laid).toEqual([{ seat: 0, cells: [0, 1, 7] }, { seat: 1, cells: [9, 16, 15] }, { seat: 0, cells: [14, 21] }]);
    expect(g.view().last).toMatchObject({ cell: 14, dir: 'down', corner: null });
    // corners don't count as dominoes
    expect(mod.tallies(g, 'A')).toEqual({ dominoes: 1 });
    expect(mod.tallies(g, 'B')).toEqual({ dominoes: 0 });
  });

  it('bad corners: off the board, on a laid piece, not a turn, not your turn', () => {
    const g = corners();
    expect(err(() => corner(g, 'B', 0, 0))).toBe('Not your turn');
    expect(err(() => corner(g, 'A', 6, 0))).toBe("That corner doesn't fit there");
    expect(err(() => corner(g, 'A', 42, 1))).toBe("That corner doesn't fit there");
    expect(err(() => corner(g, 'A', 48, 1))).toBe("That corner doesn't fit there");
    expect(err(() => corner(g, 'A', 0, 4))).toBe("That corner doesn't fit there");
    expect(err(() => corner(g, 'A', 1.5, 0))).toBe("That corner doesn't fit there");
    expect(err(() => mod.move(g, 'A', { type: 'corner', cell: 0 }))).toBe("That corner doesn't fit there");
    place(g, 'A', 8);
    // 8 and 15 are taken: box 7 holds both, so no turn of it fits; box 1 needs 8 unless 8 is its empty square
    for (const k of [0, 1, 2, 3]) expect(err(() => corner(g, 'B', 7, k))).toBe("That corner doesn't fit there");
    expect(err(() => corner(g, 'B', 1, 0))).toBe("That corner doesn't fit there");
    expect(err(() => corner(g, 'B', 14, 0))).toBe("That corner doesn't fit there");
    expect(corner(g, 'B', 1, 3)).toHaveLength(1);
    expect(parseDomineeringMove({ type: 'corner', cell: 3, corner: 1, auto: true })).toEqual({ type: 'corner', cell: 3, corner: 1, auto: true });
    expect(err(() => mod.move(g, 'A', { type: 'turn', cell: 0 }))).toBe('Invalid move');
  });
});

describe('Domineering end with corners', () => {
  it('options count dominoes and corners; whoever has nothing on their turn loses', () => {
    const g = corners({ size: 6 });
    // free: the down spot 0-6 and the L hole 20, 21, 26 (a domino each way and one corner)
    only(g, [0, 6, 20, 21, 26]);
    // A fills the L hole with a corner: only 0-6 is left and B has nothing across
    const events = corner(g, 'A', 20, 2);
    expect(said(g, events)).toEqual([['over', 'B has no room for a domino. A wins 🎉']]);
    const h = corners({ size: 6 });
    only(h, [0, 6, 20, 21, 26]);
    // A takes 0-6 instead: B still has across 20-21 and the corner
    place(h, 'A', 0);
    expect(h.over).toBe(false);
    expect(h.view()).toMatchObject({ turnId: 'B', options: { A: 2, B: 2 } });
    // B lays the corner: A (down) has nothing left
    expect(said(h, corner(h, 'B', 20, 2))).toEqual([['over', 'A has no room for a domino. B wins 🎉']]);
    expect(h.view()).toMatchObject({ winner: 'B', turnId: null, places: { B: 1, A: 2 }, options: { A: 0, B: 0 } });
    expect(err(() => corner(h, 'A', 0, 0))).toBe('The game is over');
  });

  it('down to the last piece is told', () => {
    const g = corners({ size: 6 });
    only(g, [0, 6, 30, 31]);
    expect(said(g, place(g, 'A', 0))).toEqual([['play', 'B has room for just one more domino 😬']]);
    const h = corners({ size: 6 });
    // an L hole gives B a domino and a corner: two options, no warning
    only(h, [0, 6, 20, 21, 26]);
    expect(said(h, place(h, 'A', 0))).toEqual([]);
  });

  it('2 vs 2 with corners: the team with nothing loses', () => {
    const g = new DomineeringGame(['A', 'B', 'C', 'D'], cfg({ size: 6, pieces: 'corners' }, true), () => 0);
    only(g, [0, 6, 1, 7, 8]);
    // A's corner 1, 7, 8 leaves only 0-6 for down: across (B) is stuck
    const events = corner(g, 'A', 1, 1);
    expect(said(g, events)).toEqual([['over', 'B has no room for a domino. A and C win 🎉']]);
    expect(g.view()).toMatchObject({ winnerIds: ['A', 'C'], places: { A: 1, C: 1, B: 2, D: 2 }, laid: [{ seat: 0, cells: [1, 8, 7] }] });
  });
});

describe('Domineering corners save and restore', () => {
  const roundTrip = (g: DomineeringGame) => roomCodec.decode(JSON.parse(JSON.stringify(roomCodec.encode(g)))) as DomineeringGame;

  it('a corners game comes back the same and plays on', () => {
    const g = corners({ size: 6 });
    corner(g, 'A', 0, 1);
    place(g, 'B', 3);
    const back = roundTrip(g);
    expect(back).toBeInstanceOf(DomineeringGame);
    expect(back.view()).toEqual(g.view());
    corner(back, 'A', 14, 0);
    expect(back.view().laid).toHaveLength(3);
  });

  it('a game saved before corners plays on with dominoes, laid rebuilt from the board', () => {
    const g = new DomineeringGame(['A', 'B', 'C', 'D'], cfg({}, true), () => 0);
    place(g, 'A', 0);
    place(g, 'B', 1);
    place(g, 'C', 14);
    const saved = JSON.parse(JSON.stringify(roomCodec.encode(g))) as { $f: Record<string, unknown> & { last: Record<string, unknown> } };
    delete saved.$f.pieces;
    delete saved.$f.laid;
    delete saved.$f.last.corner;
    const back = roomCodec.decode(saved) as DomineeringGame;
    expect(back.view()).toMatchObject({
      pieces: 'dominoes',
      laid: [{ seat: 0, cells: [0, 7] }, { seat: 1, cells: [1, 2] }, { seat: 2, cells: [14, 21] }],
      last: { cell: 14, dir: 'down', corner: null },
    });
    expect(err(() => corner(back, 'D', 3, 0))).toBe('Corners are off in this game');
    place(back, 'D', 3);
    expect(back.view().laid.at(-1)).toEqual({ seat: 3, cells: [3, 4] });
  });
});
