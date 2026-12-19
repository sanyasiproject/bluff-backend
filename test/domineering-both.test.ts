import { describe, expect, it } from 'vitest';
import { DOM_ACROSS, DomBoard, decide, mirrorMove } from '../src/games/domineering/brain.js';
import { domCornerFits, domFits } from '../src/games/domineering/core.js';
import { cramValue } from '../src/games/domineering/cram.js';
import { DomineeringGame } from '../src/games/domineering/game.js';
import { domineeringModule as mod, parseDomineeringMove } from '../src/games/domineering/module.js';
import { roomCodec } from '../src/persist/classes.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import type { BotLevel, DomineeringMoveInput } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number | boolean>;
const cfg = (opts: Opts = {}, teams = false) => parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering', teams, opts: { lay: 'both', ...opts } });
const name = (id: string | null) => id ?? '?';
const said = (g: DomineeringGame, events: GameEvent[]) => events.map((e) => mod.describe(g, e, name)).filter((x) => x !== null);
/** A lays down (moves first), B across; both ways on unless opts say otherwise */
const duel = (opts: Opts = {}) => new DomineeringGame(['A', 'B'], cfg(opts), () => 0);
const team = (opts: Opts = {}) => new DomineeringGame(['A', 'B', 'C', 'D'], cfg(opts, true), () => 0);
const place = (g: DomineeringGame, id: string, cell: number, dir?: 'down' | 'across') => mod.move(g, id, { type: 'place', cell, ...(dir ? { dir } : {}) });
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

describe('Domineering both ways: the rules', () => {
  it("the lobby option: 'own' by default, 'both' lets anyone lay either way; options count both directions", () => {
    expect(new DomineeringGame(['A', 'B'], parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering' }), () => 0).view()).toMatchObject({ lay: 'own', options: { A: 42, B: 42 }, left: [] });
    expect(duel({ lay: 'odd' }).view().lay).toBe('own');
    const v = duel().view();
    expect(v).toMatchObject({ lay: 'both', roles: { A: 'down', B: 'across' }, turnId: 'A', options: { A: 84, B: 84 }, left: [] });
    // corners on too: 6 x 6 boxes, 4 turns each
    expect(duel({ pieces: 'corners' }).view().options).toEqual({ A: 84 + 144, B: 84 + 144 });
  });

  it('every player lays down or across; the move must say which', () => {
    const g = duel({ size: 6 });
    expect(err(() => place(g, 'A', 0))).toBe('Pick down or across');
    expect(err(() => mod.move(g, 'A', { type: 'place', cell: 0, dir: 'up' }))).toBe('Pick down or across');
    expect(err(() => place(g, 'A', 30, 'down'))).toBe('No room for a domino down there');
    // A (down by role) lays across, B (across by role) lays down
    expect(place(g, 'A', 0, 'across')).toEqual([{ kind: 'domineering', ev: { type: 'place', playerId: 'A', cell: 0, dir: 'across', auto: false } }]);
    expect(err(() => place(g, 'A', 2, 'down'))).toBe('Not your turn');
    place(g, 'B', 2, 'down');
    const v = g.view();
    expect([v.cells[0], v.cells[1], v.cells[2], v.cells[8]]).toEqual([0, 0, 1, 1]);
    expect(v.laid).toEqual([{ seat: 0, cells: [0, 1] }, { seat: 1, cells: [2, 8] }]);
    expect(v.last).toMatchObject({ playerId: 'B', cell: 2, dir: 'down', corner: null });
    expect(parseDomineeringMove({ type: 'place', cell: 3, dir: 'across' })).toEqual({ type: 'place', cell: 3, dir: 'across', auto: false });
  });

  it("own way: a dir is optional, but only your own way: 'You lay down in this game'", () => {
    const g = duel({ lay: 'own', size: 6 });
    expect(err(() => place(g, 'A', 0, 'across'))).toBe('You lay down in this game');
    place(g, 'A', 0, 'down');
    expect(err(() => place(g, 'B', 2, 'down'))).toBe('You lay across in this game');
    place(g, 'B', 2);
    expect(g.view().last).toMatchObject({ playerId: 'B', dir: 'across' });
  });

  it('whoever can lay nothing either way loses', () => {
    const g = duel({ size: 6 });
    // a free 1 x 3 strip down column 0 and one across pair: A takes the pair, B takes the strip, A is stuck
    only(g, [0, 6, 12, 33, 34]);
    expect(g.optionsOf('A')).toBe(3);
    place(g, 'A', 33, 'across');
    const ev = place(g, 'B', 0, 'down');
    expect(ev.at(-2)).toEqual({ kind: 'domineering', ev: { type: 'stuck', playerId: 'A' } });
    expect(said(g, ev).at(-1)).toEqual(['over', 'A has no room for a domino. B wins 🎉']);
    expect(g.view()).toMatchObject({ winner: 'B', winnerIds: ['B'], places: { B: 1, A: 2 }, options: { A: 0, B: 0 } });
  });

  it('2 vs 2: partners lay either way too and a team with no room loses', () => {
    const g = team({ size: 6 });
    expect(g.view()).toMatchObject({ lay: 'both', format: 'teams', options: { A: 60, B: 60, C: 60, D: 60 } });
    only(g, [0, 1, 6, 7, 20, 21]);
    place(g, 'A', 20, 'across');
    place(g, 'B', 0, 'down');
    const ev = place(g, 'C', 1, 'down');
    expect(said(g, ev).at(-1)).toEqual(['over', 'D has no room for a domino. A and C win 🎉']);
    expect(g.view()).toMatchObject({ winnerIds: ['A', 'C'], places: { A: 1, C: 1, B: 2, D: 2 } });
  });

  it('L corners still work with both ways; leavers are listed in left', () => {
    const g = duel({ size: 6, pieces: 'corners' });
    mod.move(g, 'A', { type: 'corner', cell: 7, corner: 2 });
    expect(g.view().laid).toEqual([{ seat: 0, cells: [7, 8, 13] }]);
    place(g, 'B', 0, 'across');
    expect(said(g, g.leave('A'))).toEqual([['over', 'Game over. B wins 🎉']]);
    expect(g.view()).toMatchObject({ out: ['A'], left: ['A'], winnerIds: ['B'] });
  });

  it('a game saved before both ways revives laying its own way', () => {
    const g = new DomineeringGame(['A', 'B'], parseConfig({ decks: 1, bluffRule: 'one', game: 'domineering' }), () => 0);
    const saved = JSON.stringify(roomCodec.encode(g)).replace('"lay":"own",', '');
    expect(saved).not.toContain('"lay"');
    const back = roomCodec.decode(JSON.parse(saved)) as DomineeringGame;
    expect(back.lay).toBe('own');
    expect(err(() => place(back, 'A', 0, 'across'))).toBe('You lay down in this game');
  });
});

/** the move is legal for id right now (both ways: a domino must name its way) */
const fits = (g: DomineeringGame, m: DomineeringMoveInput) =>
  m.type === 'corner' ? domCornerFits(g.cells, g.size, m.cell, m.corner) : !!m.dir && domFits(g.cells, g.size, m.cell, m.dir);

/** one both-ways game of bots to the end; levels by seat; Expert thinks for at most budgetMs */
function playOut(ids: string[], levels: BotLevel[], seed: number, opts: Opts, budgetMs?: number) {
  const r = mulberry32(seed);
  const g = new DomineeringGame(ids, cfg(opts, ids.length === 4), (m) => Math.floor(r() * m), ids);
  while (!g.over) {
    const id = g.turnId!;
    const m = decide(g, id, levels[ids.indexOf(id)], r, budgetMs);
    expect(fits(g, m), JSON.stringify(m)).toBe(true);
    mod.move(g, id, m);
    if (g.moves > g.size * g.size) throw new Error('too many turns');
  }
  return g;
}

describe('Domineering both ways: the bots', () => {
  it('Grundy values: a lone domino 1, a 2 x 2 box 0 (2 with corners), a 1 x 4 strip 2; the board XORs its regions', () => {
    const cells = (free: number[]) => Array.from({ length: 36 }, (_, i) => (free.includes(i) ? 0 : 1));
    expect(cramValue(cells([0, 1]), 6, false)).toEqual({ x: 1, open: 0 });
    expect(cramValue(cells([0, 1, 6, 7]), 6, false)).toEqual({ x: 0, open: 0 });
    expect(cramValue(cells([0, 1, 6, 7]), 6, true)).toEqual({ x: 2, open: 0 });
    expect(cramValue(cells([0, 1, 2, 3]), 6, false)).toEqual({ x: 2, open: 0 });
    expect(cramValue(cells([0, 1, 2, 3, 30, 31]), 6, false)).toEqual({ x: 3, open: 0 });
    // the open board is too big to solve
    expect(cramValue(new Array(36).fill(0), 6, false)).toEqual({ x: 0, open: 1 });
    // a solved board: lost for the side to move when the XOR is 0
    const b = new DomBoard(6, cells([0, 1, 6, 7]).map((v) => (v ? 0 : -1)), 0, false, true);
    expect(b.moves(0)).toEqual([0, 1, DOM_ACROSS + 0, DOM_ACROSS + 6]);
    expect(b.moves(1)).toEqual(b.moves(0));
    expect(b.evaluate()).toBeLessThan(0);
  });

  it('Hard and Expert find the only winning move: the middle of a 1 x 4 strip, across', () => {
    for (const level of ['hard', 'expert'] as BotLevel[]) {
      for (let k = 0; k < 5; k++) {
        const g = duel({ size: 6 });
        only(g, [0, 1, 2, 3]);
        expect(decide(g, 'A', level, Math.random, 20)).toEqual({ type: 'place', cell: 1, dir: 'across' });
      }
    }
  });

  it('Expert copies the other player turned half round on an even board (that wins for sure)', () => {
    const g = duel({ size: 6 });
    place(g, 'A', 0, 'down');
    // squares 0 and 6 mirror to 35 and 29
    expect(mirrorMove(new DomBoard(6, g.cells, 1, false, true))).toBe(29);
    expect(decide(g, 'B', 'expert', Math.random)).toEqual({ type: 'place', cell: 29, dir: 'down' });
    // odd boards have no such move
    const h = duel({ size: 7 });
    place(h, 'A', 0, 'down');
    expect(mirrorMove(new DomBoard(7, h.cells, 1, false, true))).toBeNull();
  });

  it('bots lay legal pieces either way in duels and 2 vs 2, with and without corners, and one side wins', () => {
    const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
    let across = 0;
    let down = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const opts = { size: [6, 7, 8][seed % 3], pieces: seed % 2 ? 'corners' : 'dominoes' };
      const ids = seed % 4 === 0 ? ['A', 'B', 'C', 'D'] : ['X', 'Y'];
      const g = playOut(ids, ids.map((_, i) => LEVELS[(seed + i) % 3]), seed, opts, 5);
      expect(g.view().options[g.stuck!]).toBe(0);
      if (g.teams) expect(g.winnerIds).toEqual(g.teams[g.teamOf(g.winnerIds[0])]);
      else expect(g.winners()).toHaveLength(1);
      for (const p of g.laid) if (p.cells.length === 2) p.cells[1] - p.cells[0] === 1 ? across++ : down++;
    }
    // the seats lay both ways, whatever their role
    expect(across).toBeGreaterThan(50);
    expect(down).toBeGreaterThan(50);
  }, 120_000);

  it('Hard and Expert beat Normal clearly', () => {
    const wins = (level: BotLevel) => {
      let w = 0;
      for (let seed = 1; seed <= 16; seed++) {
        // each takes both seats in turn
        const first = seed % 2 === 0;
        const g = playOut(['X', 'Y'], first ? [level, 'normal'] : ['normal', level], seed + 700, { size: [6, 7, 8][seed % 3], pieces: seed % 4 < 2 ? 'corners' : 'dominoes' }, 15);
        if (g.winner === (first ? 'X' : 'Y')) w++;
      }
      return w;
    };
    expect(wins('hard')).toBeGreaterThanOrEqual(13);
    expect(wins('expert')).toBeGreaterThanOrEqual(14);
  }, 120_000);

  it('on an open 8 x 8 with corners: Hard is deterministic and quick; Expert keeps to about 150 ms', () => {
    const g = duel({ size: 8, pieces: 'corners' });
    let t = performance.now();
    const first = decide(g, 'A', 'hard', Math.random);
    expect(performance.now() - t).toBeLessThan(100);
    expect(decide(g, 'A', 'hard', Math.random)).toEqual(first);
    t = performance.now();
    decide(g, 'A', 'expert', Math.random);
    expect(performance.now() - t).toBeLessThan(250);
  });
});
