import { describe, expect, it } from 'vitest';
import { TapuGame } from '../src/games/tapu/game.js';
import { parseTapuMove, tapuModule } from '../src/games/tapu/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { tapuMoves, tapuSinkable, tapuStarts } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'tapu', opts });
const name = (id: string | null) => id ?? '?';
/** A starts (rand 0) */
const fresh = (players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}) => new TapuGame(players, cfg(opts), () => 0);
const said = (g: TapuGame, events: GameEvent[]) => events.map((e) => tapuModule.describe(g, e, name)).filter((x) => x !== null);
const tapuEvs = (events: GameEvent[]) => events.flatMap((e) => (e.kind === 'tapu' ? [e.ev] : []));
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
/** sinks cells straight on the board (setting up a position) */
const sinkAll = (g: TapuGame, cells: number[]) => cells.forEach((c) => (g.tiles[c] = false));
const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: false, lastPlace });

describe('Tapu setup', () => {
  it('7 × 7 by default, 8 × 8 as an option; every tile is there; pieces on their start cells', () => {
    const g = fresh();
    const v = g.view();
    expect(v.size).toBe(7);
    expect(v.tiles).toHaveLength(49);
    expect(v.tiles.every(Boolean)).toBe(true);
    expect(v.pieces).toEqual([3, 45]);
    expect(v.step).toBe('move');
    expect(v.steps.sort((a, b) => a - b)).toEqual([2, 4, 9, 10, 11]);
    expect(fresh(['A', 'B'], { size: 8 }).view().pieces).toEqual([3, 60]);
    expect(fresh(['A', 'B', 'C']).view().pieces).toEqual([0, 6, 45]);
    expect(fresh(['A', 'B', 'C', 'D']).view().pieces).toEqual([0, 6, 48, 42]);
    expect(fresh(['A', 'B', 'C', 'D']).view().pieces).toEqual(tapuStarts(7, 4));
    expect(() => fresh(['A'])).toThrow('Tapu needs 2 to 4 players');
  });

  it('a random seat starts; Play again: the worst last place starts (ties: the earliest seat)', () => {
    expect(new TapuGame(['A', 'B', 'C'], cfg(), (m) => m - 1).turnId).toBe('C');
    const g = fresh(['A', 'B', 'C']);
    tapuModule.onStart!(g, [seat('A', 1), seat('B', 3), seat('C', 3)]);
    expect([g.turnId, g.starter]).toEqual(['B', 'B']);
    const h = fresh(['A', 'B']);
    tapuModule.onStart!(h, [seat('A', 2), seat('B', 1)]);
    expect(h.turnId).toBe('A');
    const k = new TapuGame(['A', 'B'], cfg(), () => 1);
    tapuModule.onStart!(k, [seat('A', null), seat('B', null)]);
    expect(k.turnId).toBe('B');
  });
});

describe('Tapu turns', () => {
  it('step, then sink; the turn timer key moves only when the turn ends; last mirrors the turn', () => {
    const g = fresh();
    const key0 = tapuModule.turnKey(g);
    const seq0 = g.stepSeq;
    expect(tapuEvs(g.move('A', 10))).toEqual([{ type: 'move', playerId: 'A', from: 3, to: 10, auto: false }]);
    expect(g.stepSeq).toBeGreaterThan(seq0);
    expect(tapuModule.turnKey(g)).toBe(key0);
    let v = g.view();
    expect([v.step, v.steps, v.turnId]).toEqual(['sink', [], 'A']);
    expect(v.last).toEqual({ seq: 1, playerId: 'A', from: 3, to: 10, sunk: null, auto: false });
    // the tile just left may be sunk
    expect(tapuEvs(g.sink('A', 3))).toEqual([{ type: 'sink', playerId: 'A', at: 3, auto: false }]);
    expect(tapuModule.turnKey(g)).not.toBe(key0);
    v = g.view();
    expect([v.step, v.turnId, v.moves, v.tiles[3]]).toEqual(['move', 'B', 1, false]);
    expect(v.last).toEqual({ seq: 1, playerId: 'A', from: 3, to: 10, sunk: 3, auto: false });
    expect(tapuModule.tallies(g, 'A')).toEqual({ tiles: 1, trapped: 0 });
    // both steps at once
    const evs = tapuEvs(g.turn('B', 38, 46));
    expect(evs.map((e) => e.type)).toEqual(['move', 'sink']);
    expect(g.turnId).toBe('A');
    expect(g.view().last).toEqual({ seq: 2, playerId: 'B', from: 45, to: 38, sunk: 46, auto: false });
  });

  it('error texts', () => {
    const g = fresh();
    expect(err(() => g.sink('A', 20))).toBe('Step first');
    expect(err(() => g.move('B', 38))).toBe('Not your turn');
    expect(err(() => g.move('Z', 2))).toBe("You're not playing this game");
    expect(err(() => g.move('A', 17))).toBe("You can't step there");
    expect(err(() => g.move('A', 3))).toBe("You can't step there");
    expect(err(() => g.move('A', 1.5))).toBe("You can't step there");
    sinkAll(g, [2]);
    expect(err(() => g.move('A', 2))).toBe("You can't step there");
    g.move('A', 10);
    expect(err(() => g.move('A', 11))).toBe('Sink a tile first');
    expect(err(() => g.turn('A', 11, 20))).toBe('Sink a tile first');
    expect(err(() => g.sink('A', 10))).toBe('Sink an empty tile');
    expect(err(() => g.sink('A', 45))).toBe('Sink an empty tile');
    expect(err(() => g.sink('A', 2))).toBe('Sink an empty tile');
    expect(err(() => g.sink('A', 49))).toBe('Sink an empty tile');
    g.sink('A', 20);
    // a turn checks the step, then the sink, and changes nothing when either is wrong
    const before = JSON.stringify(g.view());
    expect(err(() => g.turn('B', 30, 40))).toBe("You can't step there");
    expect(err(() => g.turn('B', 38, 38))).toBe('Sink an empty tile');
    expect(err(() => g.turn('B', 38, 10))).toBe('Sink an empty tile');
    expect(JSON.stringify(g.view())).toBe(before);
    // stepping onto a piece is refused
    g.pieces[1] = 18;
    g.turn('B', 11, 45);
    expect(err(() => g.move('A', 11))).toBe("You can't step there");
    g.close();
    expect(err(() => g.move('A', 9))).toBe('The game is over');
  });

  it('game:move payloads are checked', () => {
    expect(err(() => parseTapuMove(null))).toBe('Invalid move');
    expect(err(() => parseTapuMove({ type: 'jump', to: 1 }))).toBe('Invalid move');
    expect(err(() => parseTapuMove({ type: 'move', to: 'x' }))).toBe("You can't step there");
    expect(err(() => parseTapuMove({ type: 'sink' }))).toBe('Sink an empty tile');
    expect(err(() => parseTapuMove({ type: 'turn', to: 1 }))).toBe('Sink an empty tile');
    expect(parseTapuMove({ type: 'turn', to: 1, sink: 2, auto: true })).toEqual({ type: 'turn', to: 1, sink: 2, auto: true });
    const g = fresh(['A', 'B']);
    expect(err(() => tapuModule.move(g, 'A', { type: 'sink', at: 4 }))).toBe('Step first');
    tapuModule.move(g, 'A', { type: 'move', to: 4, auto: true });
    expect(g.view().last!.auto).toBe(true);
  });
});

describe('Tapu going out', () => {
  it('players who cannot step at the start of their turn go out in turn order; the later out ranks better', () => {
    const g = fresh(['A', 'B', 'C', 'D']);
    // B (cell 6) and C (cell 48) are boxed in by the sea
    sinkAll(g, [5, 12, 13, 40, 41, 47]);
    const evs = g.turn('A', 1, 0);
    expect(tapuEvs(evs)).toEqual([
      { type: 'move', playerId: 'A', from: 0, to: 1, auto: false },
      { type: 'sink', playerId: 'A', at: 0, auto: false },
      { type: 'out', playerId: 'B', place: 4 },
      { type: 'out', playerId: 'C', place: 3 },
    ]);
    expect(said(g, evs)).toEqual([['play', 'B is stuck and out 🌊'], ['play', 'C is stuck and out 🌊']]);
    let v = g.view();
    expect([v.turnId, v.out, v.pieces]).toEqual(['D', ['B', 'C'], [1, -1, -1, 42]]);
    // an out piece leaves the board, its tile stays
    expect([v.tiles[6], v.tiles[48]]).toEqual([true, true]);
    expect(tapuSinkable(v.tiles, v.pieces)).toContain(48);
    expect(g.inPlay('B')).toBe(false);
    expect(err(() => g.move('B', 5))).toBe("You're not playing this game");
    g.turn('D', 43, 42);
    // D keeps one step (37); A sinks it
    sinkAll(g, [35, 36, 44]);
    expect(tapuMoves(g.tiles, g.pieces, 7, 43)).toEqual([37]);
    const end = g.turn('A', 2, 37);
    expect(tapuEvs(end).at(-1)).toEqual({ type: 'out', playerId: 'D', place: 2 });
    expect(end.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect(said(g, end).at(-1)).toEqual(['over', 'A is the last one who can move and wins 🎉']);
    v = g.view();
    expect([v.winner, v.turnId, v.out]).toEqual(['A', null, ['B', 'C', 'D']]);
    expect(v.places).toEqual({ A: 1, D: 2, C: 3, B: 4 });
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B', 'C', 'D']);
    expect(tapuModule.tallies(g, 'A')).toEqual({ tiles: 2, trapped: 3 });
    expect(tapuModule.tallies(g, 'D')).toEqual({ tiles: 1, trapped: 0 });
    expect(tapuModule.inPlay(g, 'A')).toBe(false);
  });

  it('trapped credits the player whose turn ended just before the out', () => {
    const g = fresh(['A', 'B', 'C']);
    // C (cell 45) is boxed in, but B plays first
    sinkAll(g, [37, 38, 39, 44, 46]);
    expect(tapuEvs(g.turn('A', 1, 0)).map((e) => e.type)).toEqual(['move', 'sink']);
    expect(g.turnId).toBe('B');
    const evs = tapuEvs(g.turn('B', 5, 6));
    expect(evs.at(-1)).toEqual({ type: 'out', playerId: 'C', place: 3 });
    expect(g.turnId).toBe('A');
    expect(tapuModule.tallies(g, 'B')).toEqual({ tiles: 1, trapped: 1 });
    expect(tapuModule.tallies(g, 'A').trapped).toBe(0);
  });
});

describe('Tapu leaving, kicks and closing', () => {
  it('a walk-out with 2 hands the game over', () => {
    const g = fresh();
    const evs = g.leave('A');
    expect(evs).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(said(g, evs)).toEqual([['over', 'Game over. B wins 🎉']]);
    expect([g.winners(), g.losers(), g.placeOf('A'), g.placeOf('B')]).toEqual([['B'], ['A'], 2, 1]);
    expect(g.leave('A')).toEqual([]);
  });

  it('a leaver mid-turn: piece off the board, the turn passes and the timer key moves; places count them out then', () => {
    const g = fresh(['A', 'B', 'C']);
    g.move('A', 1);
    const key = tapuModule.turnKey(g);
    expect(g.leave('A')).toEqual([]);
    const v = g.view();
    expect([v.turnId, v.step, v.pieces[0], v.out]).toEqual(['B', 'move', -1, ['A']]);
    expect(tapuModule.turnKey(g)).not.toBe(key);
    expect(g.tiles[1]).toBe(true);
    // a leaver who is not on turn changes nothing else
    g.turn('B', 5, 6);
    expect(g.turnId).toBe('C');
    g.leave('B');
    expect(g.over).toBe(true);
    expect(g.view().places).toEqual({ C: 1, B: 2, A: 3 });
  });

  it('a leave that leaves the next player stuck: they go out at once, no one is credited', () => {
    const g = fresh(['A', 'B', 'C']);
    sinkAll(g, [5, 12, 13]);
    const evs = g.leave('A');
    expect(tapuEvs(evs)).toEqual([{ type: 'out', playerId: 'B', place: 2 }]);
    expect(said(g, evs).at(-1)).toEqual(['over', 'C is the last one who can move and wins 🎉']);
    expect(g.view().places).toEqual({ C: 1, B: 2, A: 3 });
    expect(['A', 'B', 'C'].map((id) => tapuModule.tallies(g, id).trapped)).toEqual([0, 0, 0]);
  });

  it('a kick that leaves one player stops the game; with more left it goes on and the kicked get no place', () => {
    const k = fresh();
    const evs = k.removePlayer('B');
    expect([k.over, k.aborted, k.winners(), k.losers(), k.placeOf('A')]).toEqual([true, true, [], [], null]);
    expect(said(k, evs)).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    const g = fresh(['A', 'B', 'C']);
    g.removePlayer('A');
    expect([g.turnId, g.pieces[0], g.kicked.has('A')]).toEqual(['B', -1, true]);
    g.leave('C');
    expect(g.view().places).toEqual({ B: 1, C: 2 });
    expect(g.placeOf('A')).toBeNull();
    // a forfeited player who is then kicked stays forfeited and is listed once
    const f = fresh(['A', 'B', 'C']);
    f.leave('B');
    expect(f.removePlayer('B')).toEqual([]);
    expect([f.forfeited.has('B'), f.kicked.has('B'), f.view().out]).toEqual([true, false, ['B']]);
  });

  it('closed with only bots left', () => {
    const g = fresh(['A', 'B', 'C']);
    g.leave('C');
    const evs = g.close();
    expect(said(g, evs)).toEqual([['over', 'Game over. Only bots are left playing']]);
    expect([g.winners(), g.placeOf('A'), g.placeOf('C')]).toEqual([[], 1, null]);
    expect(g.close()).toEqual([]);
  });
});

describe('Tapu views and stand-ins', () => {
  it('everyone (watchers too) sees the same board; steps only for the move step', () => {
    const g = fresh(['A', 'B']);
    expect(tapuModule.view(g, 'X', false)).toEqual(tapuModule.view(g, 'A', true));
    expect(tapuModule.view(g, 'B', true)).toEqual(tapuModule.view(g, 'A', true));
    expect(tapuModule.watchView).toBeUndefined();
    expect(tapuModule.auto(g)).toBeNull();
    expect(tapuModule.clock(g)).toBeNull();
  });

  it('a timeout after the step only sinks (auto); before it plays both; a bot is never auto', () => {
    const g = new TapuGame(['A', 'B'], cfg(), () => 0, ['B']);
    tapuModule.move(g, 'A', { type: 'move', to: 10 });
    const m = tapuModule.botMove(g, 'A', 'hard', () => 0.5) as { type: string; at: number; auto: boolean };
    expect(m.type).toBe('sink');
    expect(m.auto).toBe(true);
    tapuModule.move(g, 'A', m);
    expect(g.view().last).toMatchObject({ playerId: 'A', sunk: m.at, auto: true });
    const b = tapuModule.botMove(g, 'B', 'hard', () => 0.5) as { type: string; auto: boolean };
    expect(b).toMatchObject({ type: 'turn', auto: false });
    tapuModule.move(g, 'B', b);
    expect(g.view().last!.auto).toBe(false);
    expect(g.turnId).toBe('A');
    const t = tapuModule.botMove(g, 'A', 'hard', () => 0.5);
    expect(t).toMatchObject({ type: 'turn', auto: true });
  });
});
