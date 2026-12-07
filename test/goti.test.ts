import { describe, expect, it } from 'vitest';
import { GotiGame } from '../src/games/goti/game.js';
import { gotiModule, parseGotiMove } from '../src/games/goti/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import type { GotiPiece, GotiStyle } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'goti', opts });
const name = (id: string | null) => id ?? '?';
/** A plays white, B black */
const fresh = (style: GotiStyle = 'classic', force = true, color = 'random') => new GotiGame(['A', 'B'], cfg({ style, force, color }), () => 0);
/** an empty board of this size with pieces at [row, col] */
function board(size: number, pieces: [number, number, GotiPiece][]): (GotiPiece | null)[] {
  const cells: (GotiPiece | null)[] = Array(size * size).fill(null);
  for (const [r, c, p] of pieces) cells[r * size + c] = p;
  return cells;
}
const at = (size: number) => (r: number, c: number) => r * size + c;
const sq8 = at(8);
const sq10 = at(10);
const sorted = (paths: number[][]) => paths.map((p) => p.join('-')).sort();
const over = (ev: GameEvent[]) => ev.some((e) => e.kind === 'gameOver');

describe('Goti Kood setup', () => {
  it('8 × 8: 12 each on dark squares, white first with 7 moves', () => {
    const g = fresh();
    const v = g.view();
    expect(v.size).toBe(8);
    expect(v.cells.filter((c) => c === 'w').length).toBe(12);
    expect(v.cells.filter((c) => c === 'b').length).toBe(12);
    expect(v.white).toBe('A');
    expect(v.turnId).toBe('A');
    expect(v.toMove).toBe('w');
    expect(v.legal.length).toBe(7);
    expect(v.mustCapture).toBe(true);
    expect(v.quietLimit).toBe(80);
  });

  it('international: 10 × 10 with 20 each, 9 opening moves, quiet limit 50', () => {
    const v = fresh('international').view();
    expect(v.size).toBe(10);
    expect(v.cells.filter((c) => c === 'w').length).toBe(20);
    expect(v.cells.filter((c) => c === 'b').length).toBe(20);
    expect(v.legal.length).toBe(9);
    expect(v.quietLimit).toBe(50);
  });

  it('host colour: White, Black, and on Play again the last loser plays white', () => {
    const seats = (hostA: boolean, a?: number | null, b?: number | null) => [
      { id: 'A', userId: null, name: 'A', bot: false, host: hostA, lastPlace: a },
      { id: 'B', userId: null, name: 'B', bot: false, host: !hostA, lastPlace: b },
    ];
    let g = fresh('classic', true, 'black');
    gotiModule.onStart!(g, seats(true));
    expect([g.white, g.black, g.turnId]).toEqual(['B', 'A', 'B']);
    g = fresh('classic', true, 'white');
    gotiModule.onStart!(g, seats(false));
    expect(g.white).toBe('B');
    g = fresh('classic', true, 'random');
    gotiModule.onStart!(g, seats(true, 1, 2));
    expect(g.white).toBe('B');
    g = new GotiGame(['A', 'B'], cfg(), () => 1);
    gotiModule.onStart!(g, seats(true, 2, 1));
    expect(g.white).toBe('A');
    // a draw last time: the random pick stays
    g = new GotiGame(['A', 'B'], cfg(), () => 1);
    gotiModule.onStart!(g, seats(true, 1, 1));
    expect(g.white).toBe('B');
  });

  it('parses moves and refuses bad payloads', () => {
    expect(parseGotiMove({ type: 'move', path: [40, 33] })).toEqual({ type: 'move', path: [40, 33], auto: false });
    expect(parseGotiMove({ type: 'drawAnswer', yes: true })).toEqual({ type: 'drawAnswer', yes: true });
    expect(parseGotiMove({ type: 'resign' })).toEqual({ type: 'resign' });
    expect(() => parseGotiMove({ type: 'move', path: [40] })).toThrow('That move is not allowed');
    expect(() => parseGotiMove({ type: 'move', path: [40, 'x'] })).toThrow('That move is not allowed');
    expect(() => parseGotiMove({ type: 'drawAnswer' })).toThrow('Invalid move');
    expect(() => parseGotiMove({ type: 'jump' })).toThrow('Invalid move');
  });

  it('turns and errors', () => {
    const g = fresh();
    expect(() => g.move('B', [sq8(2, 1), sq8(3, 0)])).toThrow('Not your turn');
    expect(() => g.move('C', [1, 2])).toThrow("You're not playing this game");
    expect(() => g.move('A', [sq8(5, 0), sq8(3, 2)])).toThrow('That move is not allowed');
    const ev = g.move('A', [sq8(5, 0), sq8(4, 1)]);
    expect(ev).toEqual([{ kind: 'goti', ev: { type: 'move', playerId: 'A', path: [40, 33], captured: [], crowned: false, auto: false } }]);
    expect(g.view()).toMatchObject({ turnId: 'B', toMove: 'b', moves: 1, last: { seq: 1, playerId: 'A', path: [40, 33], captured: [], crowned: false, auto: false } });
  });
});

describe('Goti Kood classic', () => {
  it('men capture forward only, and a capture must be taken', () => {
    const g = fresh();
    // white man at (5,2); black men at (4,3) ahead and (6,1) behind
    g.setPosition(board(8, [[5, 2, 'w'], [4, 3, 'b'], [6, 1, 'b'], [0, 7, 'b']]));
    expect(sorted(g.view().legal)).toEqual(sorted([[sq8(5, 2), sq8(3, 4)]]));
    expect(() => g.move('A', [sq8(5, 2), sq8(4, 1)])).toThrow('You must capture');
    const ev = g.move('A', [sq8(5, 2), sq8(3, 4)]);
    expect(ev[0]).toMatchObject({ ev: { captured: [sq8(4, 3)] } });
    expect(g.view().cells[sq8(4, 3)]).toBeNull();
    expect(g.view().taken).toEqual({ w: 1, b: 0 });
    expect(gotiModule.tallies(g, 'A')).toEqual({ captures: 1, kings: 0, multi: 0 });
  });

  it('must capture off: a quiet move is allowed, but a chain still goes to its end', () => {
    const g = fresh('classic', false);
    g.setPosition(board(8, [[7, 0, 'w'], [6, 1, 'b'], [4, 3, 'b'], [0, 1, 'b']]));
    const legal = sorted(g.view().legal);
    expect(legal).toContain([sq8(7, 0), sq8(5, 2), sq8(3, 4)].join('-'));
    expect(g.view().mustCapture).toBe(false);
    // stopping half way is not a move
    expect(() => g.move('A', [sq8(7, 0), sq8(5, 2)])).toThrow('That move is not allowed');
    const h = fresh('classic', false);
    h.setPosition(board(8, [[5, 2, 'w'], [4, 3, 'b'], [0, 1, 'b']]));
    h.move('A', [sq8(5, 2), sq8(4, 1)]);
    expect(h.view().cells[sq8(4, 3)]).toBe('b');
  });

  it('a multi-jump chain takes every piece in one move, and 3+ is announced', () => {
    const g = fresh();
    g.setPosition(board(8, [[7, 0, 'w'], [6, 1, 'b'], [4, 3, 'b'], [2, 5, 'b'], [0, 1, 'b']]));
    const path = [sq8(7, 0), sq8(5, 2), sq8(3, 4), sq8(1, 6)];
    expect(g.view().legal).toEqual([path]);
    const ev = g.move('A', path);
    expect(ev[0]).toMatchObject({ ev: { captured: [sq8(6, 1), sq8(4, 3), sq8(2, 5)] } });
    expect(gotiModule.describe(g, ev[0], name)).toEqual(['play', 'A takes 3 in one go! 🔥']);
    expect(gotiModule.tallies(g, 'A')).toEqual({ captures: 3, kings: 0, multi: 1 });
  });

  it('a man crowned mid-jump stops there, even if a king could take more', () => {
    const g = fresh();
    // after (2,1)x(1,2) to (0,3) a king could take (1,4) backward
    g.setPosition(board(8, [[2, 1, 'w'], [1, 2, 'b'], [1, 4, 'b'], [5, 0, 'b']]));
    expect(g.view().legal).toEqual([[sq8(2, 1), sq8(0, 3)]]);
    const ev = g.move('A', [sq8(2, 1), sq8(0, 3)]);
    expect(ev[0]).toMatchObject({ ev: { crowned: true } });
    expect(gotiModule.describe(g, ev[0], name)).toEqual(['play', 'A gets a king 👑']);
    expect(g.view().cells[sq8(0, 3)]).toBe('W');
    expect(gotiModule.tallies(g, 'A').kings).toBe(1);
  });

  it('kings step one square and capture by an adjacent jump only', () => {
    const g = fresh();
    g.setPosition(board(8, [[4, 3, 'W'], [0, 7, 'b']]));
    expect(g.view().legal.length).toBe(4);
    const h = fresh();
    // an enemy two squares away can't be taken by a classic king
    h.setPosition(board(8, [[6, 1, 'W'], [4, 3, 'b']]));
    expect(h.view().legal.every((p) => p.length === 2 && Math.abs(p[1] - p[0]) <= 9)).toBe(true);
    h.setPosition(board(8, [[5, 2, 'W'], [6, 3, 'b']]));
    expect(h.view().legal).toEqual([[sq8(5, 2), sq8(7, 4)]]);
  });
});

describe('Goti Kood russian', () => {
  it('men capture backward too', () => {
    const g = fresh('russian');
    g.setPosition(board(8, [[4, 3, 'w'], [5, 2, 'b'], [0, 7, 'b']]));
    expect(g.view().legal).toEqual([[sq8(4, 3), sq8(6, 1)]]);
  });

  it('flying kings move far and land on any empty square beyond the piece they take', () => {
    const g = fresh('russian');
    g.setPosition(board(8, [[7, 0, 'W'], [0, 1, 'b']]));
    expect(g.view().legal.length).toBe(7);
    g.setPosition(board(8, [[7, 0, 'W'], [4, 3, 'b'], [0, 1, 'b']]));
    expect(sorted(g.view().legal)).toEqual(sorted([[56, sq8(3, 4)], [56, sq8(2, 5)], [56, sq8(1, 6)], [56, sq8(0, 7)]]));
  });

  it('a man crowned mid-chain keeps taking as a king', () => {
    const g = fresh('russian');
    // (2,1)x(1,2) lands on (0,3) crowned, then flies down-right over (2,5)
    g.setPosition(board(8, [[2, 1, 'w'], [1, 2, 'b'], [2, 5, 'b'], [7, 0, 'b']]));
    const legal = sorted(g.view().legal);
    expect(legal).toEqual(sorted([[sq8(2, 1), sq8(0, 3), sq8(3, 6)], [sq8(2, 1), sq8(0, 3), sq8(4, 7)]]));
    const ev = g.move('A', [sq8(2, 1), sq8(0, 3), sq8(4, 7)]);
    expect(ev[0]).toMatchObject({ ev: { captured: [sq8(1, 2), sq8(2, 5)], crowned: true } });
    expect(g.view().cells[sq8(4, 7)]).toBe('W');
  });

  it('taken pieces stay until the chain ends: they block and are never jumped twice; the start square is free', () => {
    const g = fresh('russian');
    const men: [number, number][] = [[3, 2], [3, 4], [5, 4], [5, 2]];
    g.setPosition(board(8, [[4, 1, 'W'], ...men.map(([r, c]) => [r, c, 'b'] as [number, number, GotiPiece])]));
    const legal = g.view().legal;
    expect(legal.length).toBeGreaterThan(0);
    for (const p of legal) expect(p.length).toBe(5);
    expect(legal.some((p) => p.at(-1) === sq8(4, 1))).toBe(true);
    const ev = g.move('A', legal[0]);
    expect((ev[0] as Extract<GameEvent, { kind: 'goti' }>).ev).toMatchObject({ type: 'move' });
    const caps = g.view().last!.captured;
    expect([...caps].sort()).toEqual(men.map(([r, c]) => sq8(r, c)).sort());
    // black has nothing left: white wins
    expect(over(ev)).toBe(true);
    expect(g.view()).toMatchObject({ end: 'nomoves', winner: 'A', legal: [], turnId: null });
    expect(gotiModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'B has no moves left. A wins 🎉']);
  });

  it('free choice of capture: no maximum rule', () => {
    const g = fresh('russian');
    // one capture takes 1, another takes 2
    g.setPosition(board(8, [[5, 0, 'w'], [4, 1, 'b'], [5, 6, 'w'], [4, 5, 'b'], [2, 5, 'b'], [0, 1, 'b']]));
    const lens = g.view().legal.map((p) => p.length);
    expect(lens).toContain(2);
    expect(lens).toContain(3);
  });
});

describe('Goti Kood international', () => {
  it('must take the most pieces when force is on, any when off', () => {
    const g = fresh('international');
    g.setPosition(board(10, [[6, 1, 'w'], [5, 2, 'b'], [6, 7, 'w'], [5, 6, 'b'], [3, 6, 'b'], [0, 1, 'b']]));
    expect(g.view().legal).toEqual([[sq10(6, 7), sq10(4, 5), sq10(2, 7)]]);
    expect(() => g.move('A', [sq10(6, 1), sq10(4, 3)])).toThrow('Take the most pieces you can');
    expect(() => g.move('A', [sq10(6, 1), sq10(5, 0)])).toThrow('You must capture');
    const h = fresh('international', false);
    h.setPosition(board(10, [[6, 1, 'w'], [5, 2, 'b'], [6, 7, 'w'], [5, 6, 'b'], [3, 6, 'b'], [0, 1, 'b']]));
    const legal = sorted(h.view().legal);
    expect(legal).toContain([sq10(6, 1), sq10(4, 3)].join('-'));
    expect(legal).toContain([sq10(6, 1), sq10(5, 0)].join('-'));
  });

  it('a man passing the far row mid-chain is not crowned; ending there crowns', () => {
    const g = fresh('international');
    // (2,3)x(1,4) to (0,5), then back down x(1,6) to (2,7): it passed the crown row
    g.setPosition(board(10, [[2, 3, 'w'], [1, 4, 'b'], [1, 6, 'b'], [9, 0, 'b']]));
    expect(g.view().legal).toEqual([[sq10(2, 3), sq10(0, 5), sq10(2, 7)]]);
    const ev = g.move('A', [sq10(2, 3), sq10(0, 5), sq10(2, 7)]);
    expect(ev[0]).toMatchObject({ ev: { crowned: false } });
    expect(g.view().cells[sq10(2, 7)]).toBe('w');
    const h = fresh('international');
    h.setPosition(board(10, [[2, 3, 'w'], [1, 4, 'b'], [9, 0, 'b']]));
    const e2 = h.move('A', [sq10(2, 3), sq10(0, 5)]);
    expect(e2[0]).toMatchObject({ ev: { crowned: true } });
    expect(h.view().cells[sq10(0, 5)]).toBe('W');
  });

  it('flying kings count in the maximum (kings weigh the same as men)', () => {
    const g = fresh('international');
    g.setPosition(board(10, [[9, 0, 'W'], [6, 3, 'b'], [4, 5, 'B'], [8, 7, 'w'], [7, 8, 'b'], [0, 1, 'b']]));
    const legal = g.view().legal;
    expect(legal.every((p) => p[0] === sq10(9, 0))).toBe(true);
    expect(legal.every((p) => p.length === 3)).toBe(true);
  });
});

describe('Goti Kood endings', () => {
  it('draw offers: own turn only, once per move, a move says no, the other answers', () => {
    const g = fresh();
    expect(() => g.drawOfferBy('B')).toThrow('Not your turn');
    expect(() => g.drawAnswer('B', true)).toThrow('No draw offer to answer');
    const ev = gotiModule.move(g, 'A', { type: 'drawOffer' });
    expect(gotiModule.describe(g, ev[0], name)).toEqual(['room', 'A offers a draw 🤝']);
    expect(g.view().drawOffer).toBe('A');
    expect(() => g.drawOfferBy('A')).toThrow('You already offered a draw');
    expect(() => g.drawAnswer('A', true)).toThrow('No draw offer to answer');
    // the offer stays while A moves; B's move says no
    g.move('A', [sq8(5, 0), sq8(4, 1)]);
    expect(g.view().drawOffer).toBe('A');
    const e2 = g.move('B', [sq8(2, 7), sq8(3, 6)]);
    expect(e2[1]).toEqual({ kind: 'goti', ev: { type: 'draw', playerId: 'B', what: 'declined' } });
    expect(gotiModule.describe(g, e2[1], name)).toEqual(['room', 'B says no to a draw']);
    expect(g.view().drawOffer).toBeNull();
    // a new move: a new offer is fine
    g.drawOfferBy('A');
    const no = g.drawAnswer('B', false);
    expect(no).toEqual([{ kind: 'goti', ev: { type: 'draw', playerId: 'B', what: 'declined' } }]);
    expect(() => g.drawOfferBy('A')).toThrow('You already offered a draw');
    g.move('A', [sq8(5, 2), sq8(4, 3)]);
    g.drawOfferBy('B');
    const yes = g.drawAnswer('A', true);
    expect(over(yes)).toBe(true);
    expect(g.view()).toMatchObject({ draw: true, end: 'agreed', winner: null });
    expect(gotiModule.describe(g, yes.at(-1)!, name)).toEqual(['over', 'Draw agreed 🤝']);
    expect([g.placeOf('A'), g.placeOf('B')]).toEqual([1, 1]);
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect(() => g.move('B', [1, 2])).toThrow('The game is over');
  });

  it('a bot answers a draw offer through auto()', () => {
    const g = new GotiGame(['A', 'B'], cfg(), () => 0, ['B']);
    expect(gotiModule.auto(g)).toBeNull();
    g.drawOfferBy('A');
    const step = gotiModule.auto(g)!;
    expect(step.delayMs).toBe(1200);
    // too early in the game: no
    expect(step.run()).toEqual([{ kind: 'goti', ev: { type: 'draw', playerId: 'B', what: 'declined' } }]);
    expect(gotiModule.auto(g)).toBeNull();
    // later and level: yes
    g.setPosition(board(8, [[7, 0, 'W'], [0, 7, 'B']]));
    g.moves = 40;
    g.drawOfferBy('A');
    expect(over(gotiModule.auto(g)!.run())).toBe(true);
    expect(g.end).toBe('agreed');
  });

  it('the same position three times is a draw', () => {
    const g = fresh();
    g.setPosition(board(8, [[7, 0, 'W'], [0, 7, 'B']]));
    const shuffle = [[56, 49], [7, 14], [49, 56], [14, 7]];
    let ev: GameEvent[] = [];
    for (let i = 0; i < 8 && !g.over; i++) ev = g.move(g.turnId!, shuffle[i % 4]);
    expect(g.over).toBe(true);
    expect(g.moves).toBe(8);
    expect(g.end).toBe('repetition');
    expect(gotiModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'Same position three times. It’s a draw 🤝']);
  });

  it('40 moves each with no capture or man move is a draw (international: 25)', () => {
    for (const style of ['classic', 'international'] as GotiStyle[]) {
      const g = fresh(style);
      const n = style === 'international' ? 10 : 8;
      g.setPosition(board(n, [[n - 1, 0, 'W'], [0, 1, 'B']]));
      g.quiet = style === 'international' ? 49 : 79;
      const ev = g.move('A', [(n - 1) * n, (n - 2) * n + 1]);
      expect(g.end).toBe('quiet');
      expect(g.view().quiet).toBe(g.view().quietLimit);
      const line = style === 'international' ? '25 king moves each with no capture. It’s a draw 🤝' : '40 moves each with no capture. It’s a draw 🤝';
      expect(gotiModule.describe(g, ev.at(-1)!, name)).toEqual(['over', line]);
    }
  });

  it('a man move resets the quiet count', () => {
    const g = fresh();
    g.setPosition(board(8, [[7, 0, 'W'], [0, 7, 'B'], [5, 4, 'w']]));
    g.move('A', [56, 49]);
    g.move('B', [7, 14]);
    expect(g.quiet).toBe(2);
    g.move('A', [sq8(5, 4), sq8(4, 3)]);
    expect(g.quiet).toBe(0);
  });

  it('resign, walk-out and kick', () => {
    let g = fresh();
    const ev = gotiModule.move(g, 'B', { type: 'resign' });
    expect(g.view()).toMatchObject({ end: 'resign', winner: 'A' });
    expect(gotiModule.describe(g, ev.at(-1)!, name)).toEqual(['over', 'B resigns. A wins 🎉']);
    expect([g.winners(), g.losers(), g.placeOf('A'), g.placeOf('B')]).toEqual([['A'], ['B'], 1, 2]);
    g = fresh();
    const left = g.leave('A');
    expect(g.view()).toMatchObject({ end: 'left', winner: 'B' });
    expect(gotiModule.describe(g, left.at(-1)!, name)).toEqual(['over', 'Game over. B wins 🎉']);
    expect(g.losers()).toEqual(['A']);
    g = fresh();
    const kick = g.removePlayer('B');
    expect(g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect(gotiModule.describe(g, kick.at(-1)!, name)).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
    g = fresh();
    const closed = g.close();
    expect(gotiModule.describe(g, closed.at(-1)!, name)).toEqual(['over', 'Game over. Only bots are left playing']);
  });

  it('turnKey moves on with every move, offer and answer', () => {
    const g = fresh();
    const keys = new Set([gotiModule.turnKey(g)]);
    g.drawOfferBy('A');
    keys.add(gotiModule.turnKey(g));
    g.drawAnswer('B', false);
    keys.add(gotiModule.turnKey(g));
    g.move('A', [sq8(5, 0), sq8(4, 1)]);
    keys.add(gotiModule.turnKey(g));
    expect(keys.size).toBe(4);
  });
});
