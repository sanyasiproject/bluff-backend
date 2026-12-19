import { describe, expect, it, vi } from 'vitest';
import { RastaGame } from '../src/games/rasta/game.js';
import { parseRastaMove, rastaModule } from '../src/games/rasta/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { roomCodec } from '../src/persist/classes.js';
import type { Room } from '../src/rooms.js';
import { RASTA_OPEN_SIDE, RASTA_TURN_LIMIT, rastaSideOf, rastaStart, rastaWallsOf, type RastaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import { playing, run } from './persist/movers.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'rasta' });
const name = (id: string | null) => id ?? '?';
const IDS = ['A', 'B', 'C', 'D'];
const cell = (r: number, c: number) => r * 9 + c;
const say = (g: RastaGame, e: GameEvent) => rastaModule.describe(g, e, name);
const over = { kind: 'gameOver', loserId: null } as const;

/** a game with pawns placed by hand and `turn` to move */
function setUp(players: number, pawns: number[], turn = 'A', botIds: string[] = []): RastaGame {
  const g = new RastaGame(IDS.slice(0, players), cfg(), () => 0, botIds);
  pawns.forEach((p, i) => (g.pawns[i] = p));
  g.turnId = turn;
  return g;
}

describe('Rasta Rok set-up', () => {
  it('2 to 4 players; sides, start cells, walls each and a random starter', () => {
    for (const n of [1, 5]) expect(() => rastaModule.checkStart!(cfg(), n)).toThrow('Rasta Rok is for 2 to 4 players');
    for (const n of [2, 3, 4]) expect(() => rastaModule.checkStart!(cfg(), n)).not.toThrow();
    expect(() => new RastaGame(['A'], cfg(), () => 0)).toThrow('Rasta Rok is for 2 to 4 players');
    expect(() => new RastaGame([...IDS, 'E'], cfg(), () => 0)).toThrow('Rasta Rok is for 2 to 4 players');
    const two = new RastaGame(['A', 'B'], cfg(), () => 1);
    expect(two.turnId).toBe('B');
    expect(two.starter).toBe('B');
    expect(two.view()).toMatchObject({ sides: [0, 2], pawns: [cell(8, 4), cell(0, 4)], wallsLeft: { A: 10, B: 10 }, dist: { A: 8, B: 8 }, moves: 0, walls: [] });
    const four = new RastaGame(IDS, cfg(), () => 2);
    expect(four.turnId).toBe('C');
    expect(four.view()).toMatchObject({ sides: [0, 1, 2, 3], pawns: [cell(8, 4), cell(4, 0), cell(0, 4), cell(4, 8)], wallsLeft: { A: 5, B: 5, C: 5, D: 5 } });
    expect([rastaWallsOf(2), rastaWallsOf(4)]).toEqual([10, 5]);
    expect([0, 1, 2, 3].map((s) => rastaSideOf(s, 4))).toEqual([0, 1, 2, 3]);
    expect(rastaStart(1)).toBe(cell(4, 0));
  });

  it('turns go round the seats from the starter; steps and errors', () => {
    const g = new RastaGame(IDS, cfg(), () => 3);
    expect(g.turnId).toBe('D');
    expect(() => g.step('A', cell(7, 4))).toThrow('Not your turn');
    expect(() => g.step('Z', cell(7, 4))).toThrow("You're not playing this game");
    expect(() => g.step('D', cell(3, 7))).toThrow("You can't step there");
    expect(() => rastaModule.move(g, 'D', { type: 'step', to: 'x' })).toThrow("You can't step there");
    expect(() => rastaModule.move(g, 'D', { type: 'hop' })).toThrow('Invalid move');
    expect(() => rastaModule.move(g, 'D', null)).toThrow('Invalid move');
    expect(rastaModule.move(g, 'D', { type: 'step', to: cell(4, 7) })).toEqual([{ kind: 'rasta', ev: { type: 'step', playerId: 'D', from: cell(4, 8), to: cell(4, 7), jump: false, auto: false } }]);
    expect(g.turnId).toBe('A');
    g.step('A', cell(7, 4));
    expect(g.turnId).toBe('B');
    expect(g.view().last).toEqual({ seq: 2, playerId: 'A', type: 'step', from: cell(8, 4), to: cell(7, 4), wall: null, jump: false, auto: false });
    expect(g.view().steps).toEqual([cell(3, 0), cell(4, 1), cell(5, 0)]);
  });

  it('parses moves', () => {
    expect(parseRastaMove({ type: 'step', to: 3 })).toEqual({ type: 'step', to: 3, auto: false });
    expect(parseRastaMove({ type: 'wall', r: 1, c: 2, o: 'v', auto: true })).toEqual({ type: 'wall', r: 1, c: 2, o: 'v', auto: true });
    expect(() => parseRastaMove({ type: 'wall', r: 1, c: 2, o: 'x' })).toThrow("That wall doesn't fit there");
    expect(() => parseRastaMove({ type: 'wall', r: 1.5, c: 2, o: 'h' })).toThrow("That wall doesn't fit there");
  });
});

describe('Rasta Rok walls', () => {
  it('a wall blocks two squares; walls may not overlap, cross or leave the board', () => {
    const g = setUp(2, [cell(8, 4), cell(0, 4)]);
    expect(rastaModule.move(g, 'A', { type: 'wall', r: 6, c: 4, o: 'h' })).toEqual([{ kind: 'rasta', ev: { type: 'wall', playerId: 'A', wall: { r: 6, c: 4, o: 'h' }, auto: false } }]);
    expect(g.view().walls).toEqual([{ r: 6, c: 4, o: 'h', by: 'A' }]);
    expect(g.view().wallsLeft.A).toBe(9);
    expect(g.view().last).toMatchObject({ type: 'wall', wall: { r: 6, c: 4, o: 'h' }, from: null, to: null });
    // the wall sits between rows 6 and 7 over cols 4 and 5
    g.turnId = 'A';
    g.step('A', cell(7, 4));
    expect(g.distOf('A')).toBe(8);
    g.turnId = 'B';
    for (const w of [{ r: 6, c: 4, o: 'h' }, { r: 6, c: 4, o: 'v' }, { r: 6, c: 3, o: 'h' }, { r: 6, c: 5, o: 'h' }, { r: 8, c: 0, o: 'h' }, { r: 0, c: -1, o: 'v' }] as const) {
      expect(() => g.wall('B', w)).toThrow("That wall doesn't fit there");
    }
    // side by side in the same groove is fine, and so is a T against it
    g.wall('B', { r: 6, c: 2, o: 'h' });
    g.turnId = 'B';
    g.wall('B', { r: 5, c: 4, o: 'v' });
    expect(g.walls).toHaveLength(3);
  });

  it('No walls left once the hand is used up; the last one is announced', () => {
    const g = setUp(4, [cell(8, 4), cell(4, 0), cell(0, 4), cell(4, 8)]);
    const ws = [{ r: 0, c: 0, o: 'h' }, { r: 0, c: 2, o: 'h' }, { r: 2, c: 2, o: 'v' }, { r: 5, c: 5, o: 'v' }, { r: 6, c: 1, o: 'h' }] as const;
    for (let k = 0; k < 5; k++) {
      g.turnId = 'A';
      const e = g.wall('A', ws[k]);
      expect(say(g, e[0])).toEqual(k === 4 ? ['room', 'A has no walls left'] : null);
    }
    g.turnId = 'A';
    expect(() => g.wall('A', { r: 3, c: 3, o: 'h' })).toThrow('No walls left');
    expect((g.stats.get('A')!.tallies as { walls: number }).walls).toBe(5);
  });

  it('never seals a pawn in: not the mover, not a rival; a pawn that left no longer counts', () => {
    // A in the bottom-left corner: a wall to its right, then a lid above would close it in
    const g = setUp(4, [cell(8, 0), cell(4, 2), cell(0, 0), cell(4, 8)]);
    g.wall('A', { r: 7, c: 0, o: 'v' });
    g.turnId = 'A';
    expect(() => g.wall('A', { r: 6, c: 0, o: 'h' })).toThrow('That wall would shut someone in');
    // C in the top-left corner: B may not close it in either
    g.turnId = 'B';
    g.wall('B', { r: 0, c: 0, o: 'v' });
    g.turnId = 'B';
    expect(() => g.wall('B', { r: 1, c: 0, o: 'h' })).toThrow('That wall would shut someone in');
    // a whole row of walls with no gap is refused once it would cut the board in two
    const h = setUp(2, [cell(8, 4), cell(0, 4)]);
    for (const c of [0, 2, 4, 6]) {
      h.turnId = 'A';
      h.wall('A', { r: 3, c, o: 'h' });
    }
    h.turnId = 'A';
    h.wall('A', { r: 2, c: 7, o: 'v' });
    h.turnId = 'B';
    expect(() => h.wall('B', { r: 2, c: 7, o: 'h' })).toThrow("That wall doesn't fit there");
    // closing the last gap would leave A no way up
    expect(() => h.wall('B', { r: 1, c: 7, o: 'h' })).toThrow('That wall would shut someone in');
    expect(h.distOf('A')).toBe(12);
    // once C has left, its corner may be closed
    g.leave('C');
    g.turnId = 'B';
    expect(() => g.wall('B', { r: 1, c: 0, o: 'h' })).not.toThrow();
    expect(g.walls.map((w) => w.by)).toEqual(['A', 'B', 'B']);
  });
});

describe('Rasta Rok jumps', () => {
  it('jumps straight over a pawn; a wall, the edge or a pawn behind it means a step beside it', () => {
    const g = setUp(2, [cell(4, 4), cell(3, 4)]);
    expect(g.stepsOf('A')).toEqual([cell(2, 4), cell(4, 3), cell(4, 5), cell(5, 4)]);
    // a wall behind B
    g.walls.push({ r: 2, c: 4, o: 'h', by: 'B' });
    expect(g.stepsOf('A')).toEqual([cell(3, 3), cell(3, 5), cell(4, 3), cell(4, 5), cell(5, 4)]);
    // and a wall on one side of B too
    g.walls.push({ r: 2, c: 3, o: 'v', by: 'B' });
    expect(g.stepsOf('A')).toEqual([cell(3, 5), cell(4, 3), cell(4, 5), cell(5, 4)]);
    // the edge behind
    const e = setUp(2, [cell(1, 4), cell(0, 4)]);
    expect(e.stepsOf('A')).toEqual([cell(0, 3), cell(0, 5), cell(1, 3), cell(1, 5), cell(2, 4)]);
    // a pawn behind (4 players)
    const p = setUp(4, [cell(4, 4), cell(8, 8), cell(3, 4), cell(2, 4)]);
    expect(p.stepsOf('A')).toEqual([cell(3, 3), cell(3, 5), cell(4, 3), cell(4, 5), cell(5, 4)]);
  });

  it('a jump or a step beside a pawn counts in the jumps tally and is marked in the event', () => {
    const g = setUp(2, [cell(4, 4), cell(3, 4)]);
    expect(g.step('A', cell(2, 4))).toEqual([{ kind: 'rasta', ev: { type: 'step', playerId: 'A', from: cell(4, 4), to: cell(2, 4), jump: true, auto: false } }]);
    g.turnId = 'B';
    g.step('B', cell(4, 4));
    g.walls.push({ r: 0, c: 4, o: 'h', by: 'B' });
    g.turnId = 'A';
    g.pawns[1] = cell(1, 4);
    g.step('A', cell(1, 3));
    expect(rastaModule.tallies(g, 'A')).toEqual({ walls: 0, jumps: 2 });
    expect(rastaModule.tallies(g, 'B')).toEqual({ walls: 0, jumps: 0 });
    expect(g.view().last?.jump).toBe(true);
  });
});

describe('Rasta Rok endings', () => {
  it('the first to the far side wins at once; 4 players rank by path left, ties by seat order after the winner', () => {
    // B 3 away, C and D 1 away each
    const g = setUp(4, [cell(1, 4), cell(4, 5), cell(7, 4), cell(4, 1)]);
    const e = g.step('A', cell(0, 4));
    expect(e.at(-1)).toEqual(over);
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B', 'C', 'D']);
    expect(g.view()).toMatchObject({ winner: 'A', end: 'goal', turnId: null, steps: [], places: { A: 1, C: 2, D: 3, B: 4 } });
    expect(say(g, e.at(-1)!)).toEqual(['over', 'A reaches the far side and wins 🎉']);
    expect(() => g.step('B', cell(4, 6))).toThrow('The game is over');
  });

  it('one step from the goal is announced', () => {
    const g = setUp(2, [cell(2, 4), cell(6, 0)]);
    const e = g.step('A', cell(1, 4));
    expect(say(g, e[0])).toEqual(['play', 'A is one step away! 🏁']);
    const f = g.step('B', cell(6, 1));
    expect(say(g, f[0])).toBeNull();
  });

  it('the turn limit ends it: shortest path wins, ties by seat order after the starter', () => {
    const g = new RastaGame(['A', 'B'], cfg(), () => 1);
    expect(g.starter).toBe('B');
    g.moves = RASTA_TURN_LIMIT - 1;
    // a sideways step keeps both 8 away: the tie goes to the starter
    const e = g.step('B', cell(0, 3));
    expect(g.over).toBe(true);
    expect(g.view()).toMatchObject({ end: 'limit', winner: 'B', places: { B: 1, A: 2 } });
    expect(say(g, e.at(-1)!)).toEqual(['over', 'Turn limit reached. B is closest and wins 🎉']);
    const h = new RastaGame(['A', 'B'], cfg(), () => 1);
    h.moves = RASTA_TURN_LIMIT - 2;
    h.step('B', cell(0, 3));
    h.step('A', cell(7, 4));
    expect(h.view()).toMatchObject({ end: 'limit', winner: 'A', places: { A: 1, B: 2 } });
  });

  it('2 players: a walk-out hands the game over; a kick stops it', () => {
    const g = setUp(2, [cell(8, 4), cell(0, 4)]);
    const e = g.leave('A');
    expect(g.view()).toMatchObject({ end: 'left', winner: 'B', pawns: [-1, cell(0, 4)], places: { B: 1, A: 2 } });
    expect(g.losers()).toEqual(['A']);
    expect(say(g, e.at(-1)!)).toEqual(['over', 'Game over. B wins 🎉']);
    const k = setUp(2, [cell(8, 4), cell(0, 4)]);
    k.removePlayer('B');
    expect(k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(k.losers()).toEqual([]);
    expect(k.placeOf('A')).toBeNull();
    expect(say(k, over)).toEqual(['over', 'Game stopped, not enough players left. No coins moved']);
  });

  it('4 players: a leaver is skipped, their walls stay; the last one left wins; leavers rank last (later higher)', () => {
    const g = setUp(4, [cell(8, 4), cell(4, 0), cell(0, 4), cell(4, 8)]);
    g.turnId = 'B';
    g.wall('B', { r: 3, c: 3, o: 'h' });
    expect(g.turnId).toBe('C');
    expect(g.leave('C')).toEqual([]);
    expect(g.turnId).toBe('D');
    expect(g.view().pawns[2]).toBe(-1);
    expect(g.view().dist.C).toBe(-1);
    g.leave('B');
    expect(g.walls).toHaveLength(1);
    g.step('D', cell(4, 7));
    expect(g.turnId).toBe('A');
    g.step('A', cell(7, 4));
    expect(g.turnId).toBe('D');
    expect(g.inPlay('B')).toBe(false);
    expect(() => g.step('B', cell(4, 1))).toThrow("You're not playing this game");
    g.leave('D');
    expect(g.view()).toMatchObject({ end: 'left', winner: 'A', places: { A: 1, D: 2, B: 3, C: 4 } });
    expect(g.losers()).toEqual(['B', 'C', 'D']);
  });

  it('4 players: kicks go on while 2 are left, then stop the game', () => {
    const g = setUp(4, [cell(8, 4), cell(4, 0), cell(0, 4), cell(4, 8)]);
    g.removePlayer('A');
    expect(g.turnId).toBe('B');
    g.removePlayer('C');
    expect(g.over).toBe(false);
    g.removePlayer('D');
    expect(g.aborted).toBe(true);
    expect(g.view().places).toEqual({});
    expect(g.view().winner).toBeNull();
  });

  it('closing a table with only bots left', () => {
    const g = setUp(2, [cell(8, 4), cell(0, 4)]);
    const e = g.close();
    expect(g.winners()).toEqual([]);
    expect(say(g, e[0])).toEqual(['over', 'Game over. Only bots are left playing']);
    expect(g.close()).toEqual([]);
  });

  it('a boxed-in pawn with no walls left loses its turn', () => {
    // A in the corner under B and C, a wall on its right, no walls in hand
    const g = setUp(4, [cell(8, 0), cell(7, 0), cell(6, 0), cell(4, 8)], 'D');
    g.walls.push({ r: 7, c: 0, o: 'v', by: 'D' });
    g.wallsLeft[0] = 0;
    expect(g.stepsOf('A')).toEqual([]);
    g.step('D', cell(4, 7));
    expect(g.turnId).toBe('B');
    // with a wall in hand it may still play one
    g.wallsLeft[0] = 1;
    g.turnId = 'D';
    g.step('D', cell(4, 6));
    expect(g.turnId).toBe('A');
  });
});

describe('Rasta Rok module', () => {
  const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace });

  it('Play again: the worst last place starts (ties: the earliest seat); a shared place keeps the random starter', () => {
    const g = new RastaGame(IDS, cfg(), () => 0);
    rastaModule.onStart!(g, [seat('A', 1), seat('B', 4), seat('C', 2), seat('D', 3)]);
    expect([g.turnId, g.starter]).toEqual(['B', 'B']);
    const t = new RastaGame(IDS, cfg(), () => 0);
    rastaModule.onStart!(t, [seat('A', 1), seat('B', 3), seat('C', 2), seat('D', 3)]);
    expect(t.turnId).toBe('B');
    const two = new RastaGame(['A', 'B'], cfg(), () => 0);
    rastaModule.onStart!(two, [seat('A', 2), seat('B', 1)]);
    expect(two.turnId).toBe('A');
    const loser = new RastaGame(['A', 'B'], cfg(), () => 0);
    rastaModule.onStart!(loser, [seat('A', 1), seat('B', 2)]);
    expect(loser.turnId).toBe('B');
    const shared = new RastaGame(['A', 'B'], cfg(), () => 1);
    rastaModule.onStart!(shared, [seat('A', 1), seat('B', 1)]);
    expect(shared.turnId).toBe('B');
    const fresh = new RastaGame(['A', 'B'], cfg(), () => 1);
    rastaModule.onStart!(fresh, [seat('A', null), seat('B', null)]);
    expect(fresh.turnId).toBe('B');
  });

  it('views hide nothing: players and watchers see the same table, with steps for the player to move', () => {
    const g = new RastaGame(['A', 'B'], cfg(), () => 0);
    g.wall('A', { r: 4, c: 4, o: 'v' });
    const v = (rastaModule.view(g, 'A', true) as { kind: 'rasta'; rasta: RastaView }).rasta;
    expect(rastaModule.view(g, 'Z', false)).toEqual(rastaModule.view(g, 'A', true));
    expect(rastaModule.view(g, 'B', true)).toEqual(rastaModule.view(g, 'A', true));
    expect(rastaModule.watchView).toBeUndefined();
    expect(v).toMatchObject({ seats: ['A', 'B'], turnId: 'B', starter: 'A', moves: 1, walls: [{ r: 4, c: 4, o: 'v', by: 'A' }], wallsLeft: { A: 9, B: 10 }, dist: { A: 8, B: 8 }, winner: null, end: null, places: {} });
    expect(v.steps).toEqual([cell(0, 3), cell(0, 5), cell(1, 4)]);
  });

  it('turnKey moves on with every turn; auto() and clock() stay off; inPlay follows the game', () => {
    const g = new RastaGame(['A', 'B'], cfg(), () => 0);
    const k0 = rastaModule.turnKey(g);
    g.step('A', cell(7, 4));
    const k1 = rastaModule.turnKey(g);
    expect(k1).not.toBe(k0);
    expect(k1.endsWith('|B')).toBe(true);
    expect(rastaModule.auto(g)).toBeNull();
    expect(rastaModule.clock(g)).toBeNull();
    expect(rastaModule.inPlay(g, 'A')).toBe(true);
    g.leave('B');
    expect(rastaModule.inPlay(g, 'A')).toBe(false);
    expect(rastaModule.missionCounts({ walls: 1 }, true)).toEqual({});
  });

  it("a person's timed-out turn is a stand-in marked auto; a bot's own move is not", () => {
    const g = new RastaGame(['A', 'B'], cfg(), () => 0, ['B']);
    const m = rastaModule.botMove(g, 'A', 'hard', () => 0.5) as { auto: boolean };
    expect(m.auto).toBe(true);
    const e = rastaModule.move(g, 'A', m);
    expect((e[0] as { ev: { auto: boolean } }).ev.auto).toBe(true);
    expect(g.view().last?.auto).toBe(true);
    const b = rastaModule.botMove(g, 'B', 'hard', () => 0.5) as { auto: boolean };
    expect(b.auto).toBe(false);
    // a bot sending auto: true is still not a stand-in
    const f = rastaModule.move(g, 'B', { ...b, auto: true });
    expect((f[0] as { ev: { auto: boolean } }).ev.auto).toBe(false);
  });
});

describe('Rasta Rok with 3 players', () => {
  const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace });

  it('bottom, top and left; walls 7 / 7 / 6; the open-run seat never starts', () => {
    expect([0, 1, 2].map((s) => rastaSideOf(s, 3))).toEqual([0, 2, 1]);
    expect([rastaWallsOf(3, 0), rastaWallsOf(3, 2), rastaWallsOf(3, RASTA_OPEN_SIDE)]).toEqual([7, 7, 6]);
    const asked: number[] = [];
    const g = new RastaGame(['A', 'B', 'C'], cfg(), (m) => (asked.push(m), m - 1));
    // the starter is drawn from the two seats that may start
    expect(asked).toEqual([2]);
    expect(g.turnId).toBe('B');
    expect(g.view()).toMatchObject({ sides: [0, 2, 1], pawns: [cell(8, 4), cell(0, 4), cell(4, 0)], wallsLeft: { A: 7, B: 7, C: 6 }, dist: { A: 8, B: 8, C: 8 }, starter: 'B' });
    expect(new RastaGame(['A', 'B', 'C'], cfg(), () => 0).turnId).toBe('A');
    expect([0, 1, 2].map((s) => g.openRun(s))).toEqual([false, false, true]);
    expect(new RastaGame(IDS, cfg(), () => 0).openRun(1)).toBe(false);
    // turns go round the seats: bottom, top, left
    g.step('B', cell(1, 4));
    expect(g.turnId).toBe('C');
    g.step('C', cell(4, 1));
    expect(g.turnId).toBe('A');
    expect(g.view().steps).toEqual([cell(7, 4), cell(8, 3), cell(8, 5)]);
  });

  it('Play again: the worst last place starts, but the open-run seat hands it to the next seat', () => {
    const order = ['A', 'B', 'C'];
    const start = (places: (number | null)[], r = 0) => {
      const g = new RastaGame(order, cfg(), () => r);
      rastaModule.onStart!(g, order.map((id, i) => seat(id, places[i])));
      return [g.turnId, g.starter];
    };
    expect(start([1, 2, 3])).toEqual(['A', 'A']);
    expect(start([2, 3, 1])).toEqual(['B', 'B']);
    expect(start([3, 1, 2])).toEqual(['A', 'A']);
    expect(start([1, 3, 3])).toEqual(['B', 'B']);
    // a shared place keeps the random starter, never C
    expect(start([1, 1, 1], 1)).toEqual(['B', 'B']);
    expect(start([null, null, null], 1)).toEqual(['B', 'B']);
    // startWith itself never hands C the first turn
    const g = new RastaGame(order, cfg(), () => 1);
    g.startWith('C');
    expect(g.turnId).toBe('A');
  });

  it('walls never cut anyone off: a wall that would close the left runner away from the right edge is refused', () => {
    const g = setUp(3, [cell(8, 4), cell(0, 4), cell(4, 0)]);
    // a fence between cols 3 and 4 with a gap at the bottom row
    for (const r of [0, 2, 4, 6]) {
      g.turnId = 'A';
      g.wall('A', { r, c: 3, o: 'v' });
    }
    g.turnId = 'B';
    g.wall('B', { r: 7, c: 2, o: 'h' });
    expect(g.distOf('C')).toBeGreaterThan(8);
    g.turnId = 'B';
    expect(() => g.wall('B', { r: 7, c: 1, o: 'v' })).toThrow('That wall would shut someone in');
    // the top and bottom runners keep their ways
    expect([g.distOf('A'), g.distOf('B')]).toEqual([8, 8]);
    // once C has left, the gap may be closed
    g.leave('C');
    g.turnId = 'B';
    expect(() => g.wall('B', { r: 7, c: 1, o: 'v' })).not.toThrow();
    expect(g.wallsLeft).toEqual([3, 5, 6]);
  });

  it('the first across wins; the rest by path left, ties by seat order after the winner', () => {
    const g = setUp(3, [cell(4, 4), cell(7, 0), cell(4, 7)], 'B');
    g.step('B', cell(8, 0));
    expect(g.view()).toMatchObject({ winner: 'B', end: 'goal', places: { B: 1, C: 2, A: 3 } });
    expect(g.losers()).toEqual(['A', 'C']);
    // A and C both 1 away: C is first after the winner B
    const t = setUp(3, [cell(1, 4), cell(7, 4), cell(4, 7)], 'B');
    t.step('B', cell(8, 4));
    expect(t.view().places).toEqual({ B: 1, C: 2, A: 3 });
    // the turn limit with everyone 8 away: seat order after the starter B
    const l = new RastaGame(['A', 'B', 'C'], cfg(), () => 1);
    l.moves = RASTA_TURN_LIMIT - 1;
    l.step('B', cell(0, 3));
    expect(l.view()).toMatchObject({ end: 'limit', winner: 'B', places: { B: 1, C: 2, A: 3 } });
  });

  it('a leaver is skipped and ranks last, their walls stay; the last one left wins', () => {
    const g = setUp(3, [cell(8, 4), cell(0, 4), cell(4, 0)], 'C');
    g.wall('C', { r: 3, c: 3, o: 'h' });
    expect(g.turnId).toBe('A');
    g.step('A', cell(7, 4));
    expect(g.leave('C')).toEqual([]);
    expect(g.turnId).toBe('B');
    expect(g.view()).toMatchObject({ pawns: [cell(7, 4), cell(0, 4), -1], dist: { C: -1 } });
    expect(g.walls).toHaveLength(1);
    g.step('B', cell(1, 4));
    expect(g.turnId).toBe('A');
    g.step('A', cell(6, 4));
    expect(g.turnId).toBe('B');
    const e = g.leave('B');
    expect(say(g, e.at(-1)!)).toEqual(['over', 'Game over. A wins 🎉']);
    expect(g.view()).toMatchObject({ end: 'left', winner: 'A', places: { A: 1, B: 2, C: 3 } });
    expect(g.losers()).toEqual(['B', 'C']);
    // a leaver on someone else's turn, then a race to the end: the leaver is last
    const h = setUp(3, [cell(1, 4), cell(7, 0), cell(4, 2)]);
    h.leave('B');
    expect(h.turnId).toBe('A');
    h.step('A', cell(0, 4));
    expect(h.view()).toMatchObject({ winner: 'A', end: 'goal', places: { A: 1, C: 2, B: 3 } });
  });

  it('kicks go on while 2 are left, then stop the game', () => {
    const g = setUp(3, [cell(8, 4), cell(0, 4), cell(4, 0)]);
    g.removePlayer('A');
    expect(g.over).toBe(false);
    expect(g.turnId).toBe('B');
    g.step('B', cell(1, 4));
    expect(g.turnId).toBe('C');
    g.removePlayer('C');
    expect(g.aborted).toBe(true);
    expect(g.view().places).toEqual({});
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
  });

  it('survives a save and restore, then plays on to the end', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-19T10:00:00Z') });
    try {
      const r = playing('rasta', 3);
      run(r, 8);
      expect(r.table!.over).toBe(false);
      const back = roomCodec.decode(JSON.parse(JSON.stringify(roomCodec.encode(r)))) as Room;
      expect(JSON.stringify(roomCodec.encode(back))).toBe(JSON.stringify(roomCodec.encode(r)));
      for (const m of r.members) expect(back.view(m.id)).toEqual(r.view(m.id));
      const v = (back.plugged as unknown as RastaGame).view();
      expect(v.sides).toEqual([0, 2, 1]);
      expect((back.plugged as unknown as RastaGame).openRun(2)).toBe(true);
      run(back, 6000);
      expect(back.table!.over).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
