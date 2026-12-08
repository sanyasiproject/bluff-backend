import { describe, expect, it } from 'vitest';
import { NavaGame } from '../src/games/nava/game.js';
import { navaModule, parseNavaMove } from '../src/games/nava/module.js';
import type { GameEvent } from '../src/tableTypes.js';
import { NAVA_ADJ, NAVA_MILLS, navaMoves, navaXY } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'nava', opts });
const name = (id: string | null) => id ?? '?';
/** A is seat 0 and places first */
const fresh = (opts: Record<string, string | number | boolean> = {}) => new NavaGame(['A', 'B'], cfg(opts), () => 0);
const over = (ev: GameEvent[]) => ev.some((e) => e.kind === 'gameOver');
const say = (g: NavaGame, ev: GameEvent[]) => ev.map((e) => navaModule.describe(g, e, name)).filter((x) => x !== null);
const mv = (g: NavaGame, id: string, m: object) => navaModule.move(g, id, m);

/** a position: A's and B's points, gotis still in hand, and who moves */
function setUp(a: number[], b: number[], hand: [number, number] = [0, 0], turn = 'A', opts: Record<string, string | number | boolean> = {}): NavaGame {
  const g = fresh(opts);
  for (const p of a) g.cells[p] = 0;
  for (const p of b) g.cells[p] = 1;
  g.inHand[0] = hand[0];
  g.inHand[1] = hand[1];
  g.turnId = turn;
  g.moves = 20;
  return g;
}

describe('Navakankari board', () => {
  it('24 points on a 7 × 7 grid, 16 lines, neighbours both ways', () => {
    const spots = new Set(Array.from({ length: 24 }, (_, p) => navaXY(p).join(',')));
    expect(spots.size).toBe(24);
    expect(navaXY(0)).toEqual([0, 0]);
    expect(navaXY(19)).toEqual([4, 3]);
    expect(NAVA_MILLS).toHaveLength(16);
    for (let p = 0; p < 24; p++) for (const q of NAVA_ADJ[p]) expect(NAVA_ADJ[q]).toContain(p);
    expect(NAVA_ADJ[9]).toEqual([1, 8, 10, 17]);
  });
});

describe('Navakankari setup', () => {
  it('starts empty with 9 in hand each; the starter places first anywhere', () => {
    const v = fresh().view();
    expect(v.cells).toEqual(Array(24).fill(-1));
    expect(v.seats).toEqual(['A', 'B']);
    expect(v.starter).toBe('A');
    expect(v.turnId).toBe('A');
    expect(v.phase).toBe('place');
    expect(v.step).toBe('play');
    expect(v.inHand).toEqual({ A: 9, B: 9 });
    expect(v.onBoard).toEqual({ A: 0, B: 0 });
    expect(v.legal.place).toHaveLength(24);
    expect(v.legal.move).toEqual([]);
    expect(v.legal.remove).toEqual([]);
    expect(v.flying).toBe(true);
    expect([v.quiet, v.quietLimit, v.moves]).toEqual([0, 50, 0]);
    expect(v.places).toEqual({});
    expect(new NavaGame(['A', 'B'], cfg(), () => 1).view().starter).toBe('B');
    expect(fresh({ flying: false }).view().flying).toBe(false);
    expect(fresh({ doubleMill: 2 }).double).toBe(2);
    expect(() => new NavaGame(['A', 'B', 'C'], cfg(), () => 0)).toThrow('Navakankari needs 2 players');
  });

  it('Play again: the loser places first; a draw or no last game keeps the random pick', () => {
    const seats = (a?: number | null, b?: number | null) => [
      { id: 'A', userId: null, name: 'A', bot: false, host: true, lastPlace: a },
      { id: 'B', userId: null, name: 'B', bot: false, host: false, lastPlace: b },
    ];
    let g = fresh();
    navaModule.onStart!(g, seats(1, 2));
    expect([g.starter, g.turnId]).toEqual(['B', 'B']);
    g = new NavaGame(['A', 'B'], cfg(), () => 1);
    navaModule.onStart!(g, seats(2, 1));
    expect(g.starter).toBe('A');
    g = new NavaGame(['A', 'B'], cfg(), () => 1);
    navaModule.onStart!(g, seats(1, 1));
    expect(g.starter).toBe('B');
    g = fresh();
    navaModule.onStart!(g, seats(null, null));
    expect(g.starter).toBe('A');
  });

  it('parses moves and refuses bad payloads', () => {
    expect(parseNavaMove({ type: 'place', to: 3 })).toEqual({ type: 'place', to: 3, auto: false });
    expect(parseNavaMove({ type: 'move', from: 1, to: 2, auto: true })).toEqual({ type: 'move', from: 1, to: 2, auto: true });
    expect(parseNavaMove({ type: 'remove', at: 5 })).toEqual({ type: 'remove', at: 5, auto: false });
    expect(parseNavaMove({ type: 'resign' })).toEqual({ type: 'resign' });
    expect(() => parseNavaMove({ type: 'place', to: 'x' })).toThrow('Invalid move');
    expect(() => parseNavaMove({ type: 'move', from: 1 })).toThrow('Invalid move');
    expect(() => parseNavaMove({ type: 'jump' })).toThrow('Invalid move');
    expect(() => parseNavaMove(null)).toThrow('Invalid move');
  });

  it('turns and errors while placing', () => {
    const g = fresh();
    expect(() => mv(g, 'B', { type: 'place', to: 0 })).toThrow('Not your turn');
    expect(() => mv(g, 'X', { type: 'place', to: 0 })).toThrow("You're not playing this game");
    expect(() => mv(g, 'A', { type: 'place', to: 24 })).toThrow('Place on an empty point');
    expect(() => mv(g, 'A', { type: 'move', from: 0, to: 1 })).toThrow('Place all your gotis first');
    expect(() => mv(g, 'A', { type: 'remove', at: 0 })).toThrow('Invalid move');
    const ev = mv(g, 'A', { type: 'place', to: 0 });
    expect(ev).toEqual([{ kind: 'nava', ev: { type: 'place', playerId: 'A', to: 0, mills: 0, auto: false } }]);
    expect(say(g, ev)).toEqual([]);
    expect(() => mv(g, 'B', { type: 'place', to: 0 })).toThrow('Place on an empty point');
    const v = g.view();
    expect(v.turnId).toBe('B');
    expect(v.inHand).toEqual({ A: 8, B: 9 });
    expect(v.last).toEqual({ seq: 1, playerId: 'A', type: 'place', from: null, to: 0, mills: 0, auto: false });
    expect(v.legal.place).not.toContain(0);
  });

  it('a whole placing phase: 18 placements, then the starter slides first', () => {
    const g = fresh();
    let placed = 0;
    while (!g.over && (g.view().phase === 'place' || g.step === 'remove')) {
      const v = g.view();
      if (v.step === 'remove') mv(g, v.turnId!, { type: 'remove', at: v.legal.remove[0] });
      else {
        mv(g, v.turnId!, { type: 'place', to: v.legal.place[0] });
        placed++;
      }
    }
    expect(placed).toBe(18);
    const v = g.view();
    expect(v.phase).toBe('move');
    expect(v.turnId).toBe('A');
    expect(v.legal.place).toEqual([]);
    expect(v.legal.move).toEqual(navaMoves(v.cells, 0, false));
    expect(() => mv(g, 'A', { type: 'place', to: v.cells.indexOf(-1) })).toThrow('Placing is over');
  });
});

describe('Navakankari lines of three', () => {
  it('a placed line takes one rival goti: not one in a line; same player, same turn', () => {
    // B's 12-13-14 is a line, 20 is free
    const g = setUp([0, 2], [12, 13, 14, 20], [5, 5]);
    const k0 = navaModule.turnKey(g);
    const ev = mv(g, 'A', { type: 'place', to: 1 });
    expect(say(g, ev)).toEqual([['play', 'A makes a line of three! ⭕']]);
    let v = g.view();
    expect([v.turnId, v.step, v.removeLeft]).toEqual(['A', 'remove', 1]);
    expect(v.legal).toEqual({ place: [], move: [], remove: [20] });
    expect(navaModule.turnKey(g)).not.toBe(k0);
    expect(() => mv(g, 'A', { type: 'place', to: 3 })).toThrow('Take one of their gotis first');
    expect(() => mv(g, 'A', { type: 'move', from: 0, to: 7 })).toThrow('Take one of their gotis first');
    expect(() => mv(g, 'B', { type: 'remove', at: 0 })).toThrow('Not your turn');
    expect(() => mv(g, 'A', { type: 'remove', at: 0 })).toThrow('Pick one of their gotis');
    expect(() => mv(g, 'A', { type: 'remove', at: 5 })).toThrow('Pick one of their gotis');
    expect(() => mv(g, 'A', { type: 'remove', at: 13 })).toThrow('That goti is in a line of three. Take another');
    const ev2 = mv(g, 'A', { type: 'remove', at: 20 });
    expect(ev2).toEqual([{ kind: 'nava', ev: { type: 'remove', playerId: 'A', at: 20, victim: 'B', auto: false } }]);
    v = g.view();
    expect([v.turnId, v.step, v.removeLeft]).toEqual(['B', 'play', 0]);
    expect(v.cells[20]).toBe(-1);
    expect(v.taken).toEqual({ A: 1, B: 0 });
    expect(v.last).toMatchObject({ type: 'remove', from: null, to: 20, playerId: 'A' });
    expect(navaModule.tallies(g, 'A')).toEqual({ mills: 1, taken: 1 });
    expect(navaModule.tallies(g, 'B')).toEqual({ mills: 0, taken: 0 });
  });

  it('when all their gotis are in lines, any may be taken', () => {
    const g = setUp([0, 2], [12, 13, 14], [5, 5]);
    mv(g, 'A', { type: 'place', to: 1 });
    expect(g.view().legal.remove).toEqual([12, 13, 14]);
    mv(g, 'A', { type: 'remove', at: 13 });
    expect(g.view().onBoard.B).toBe(2);
  });

  it('nothing to take (no rival goti on the board): the turn just passes', () => {
    const g = setUp([0, 2], [], [5, 5]);
    mv(g, 'A', { type: 'place', to: 1 });
    expect([g.turnId, g.step]).toEqual(['B', 'play']);
  });

  it('two lines at once take 1, or 2 one at a time with that option', () => {
    // placing 1 closes 0-1-2 and 1-9-17
    const one = setUp([0, 2, 9, 17], [4, 6, 20], [4, 6]);
    const ev = mv(one, 'A', { type: 'place', to: 1 });
    expect(say(one, ev)).toEqual([['play', 'A makes two lines at once! 🔥']]);
    expect(one.view().removeLeft).toBe(1);
    mv(one, 'A', { type: 'remove', at: 4 });
    expect(one.turnId).toBe('B');
    expect(navaModule.tallies(one, 'A')).toEqual({ mills: 2, taken: 1 });
    const two = setUp([0, 2, 9, 17], [4, 6, 20], [4, 6], 'A', { doubleMill: 2 });
    mv(two, 'A', { type: 'place', to: 1 });
    expect(two.view().removeLeft).toBe(2);
    mv(two, 'A', { type: 'remove', at: 4 });
    expect([two.turnId, two.step, two.view().removeLeft]).toEqual(['A', 'remove', 1]);
    mv(two, 'A', { type: 'remove', at: 6 });
    expect([two.turnId, two.step]).toEqual(['B', 'play']);
    expect(two.view().taken.A).toBe(2);
  });

  it('a slide into a line takes too, and resets the quiet count', () => {
    const g = setUp([0, 1, 3, 10], [12, 20, 22, 6]);
    mv(g, 'A', { type: 'move', from: 3, to: 2 });
    expect(g.quiet).toBe(1);
    mv(g, 'A', { type: 'remove', at: 12 });
    expect(g.quiet).toBe(0);
  });
});

describe('Navakankari sliding and flying', () => {
  it('slides go to an empty neighbour only; legal lists them', () => {
    const g = setUp([0, 10, 12, 22], [20, 4, 6, 15]);
    const v = g.view();
    expect(v.phase).toBe('move');
    expect(v.legal.move).toEqual(navaMoves(v.cells, 0, false));
    expect(() => mv(g, 'A', { type: 'move', from: 0, to: 2 })).toThrow('Move one of your gotis to an empty point next to it');
    expect(() => mv(g, 'A', { type: 'move', from: 4, to: 5 })).toThrow('Move one of your gotis to an empty point next to it');
    expect(() => mv(g, 'A', { type: 'move', from: 0, to: 99 })).toThrow('Move one of your gotis to an empty point next to it');
    const ev = mv(g, 'A', { type: 'move', from: 0, to: 1 });
    expect(ev).toEqual([{ kind: 'nava', ev: { type: 'move', playerId: 'A', from: 0, to: 1, fly: false, mills: 0, auto: false } }]);
    expect(g.view().last).toMatchObject({ type: 'move', from: 0, to: 1 });
  });

  it('down to 3: that player flies to any empty point, told once', () => {
    const g = setUp([0, 1, 3, 9], [12, 20, 22, 6]);
    mv(g, 'A', { type: 'move', from: 3, to: 2 });
    const ev = mv(g, 'A', { type: 'remove', at: 6 });
    expect(say(g, ev)).toEqual([['room', 'B can fly now ✈️']]);
    const v = g.view();
    expect(v.legal.move).toHaveLength(3 * 17);
    expect(() => mv(g, 'B', { type: 'move', from: 12, to: 0 })).toThrow('Move one of your gotis to an empty point');
    const fly = mv(g, 'B', { type: 'move', from: 12, to: 23 });
    expect(fly[0]).toMatchObject({ ev: { type: 'move', fly: true } });
    expect(say(g, fly)).toEqual([]);
    expect(g.flown).toEqual(['B']);
  });

  it('flying off: 3 gotis still slide', () => {
    const g = setUp([0, 1, 3, 9], [12, 20, 22, 6], [0, 0], 'A', { flying: false });
    mv(g, 'A', { type: 'move', from: 3, to: 2 });
    const ev = mv(g, 'A', { type: 'remove', at: 6 });
    expect(say(g, ev)).toEqual([]);
    expect(g.view().legal.move).toEqual(navaMoves(g.cells, 1, false));
    expect(() => mv(g, 'B', { type: 'move', from: 12, to: 23 })).toThrow('Move one of your gotis to an empty point next to it');
  });
});

describe('Navakankari endings', () => {
  it('down to 2 gotis loses', () => {
    const g = setUp([0, 1, 3, 9], [12, 20, 22]);
    mv(g, 'A', { type: 'move', from: 3, to: 2 });
    const ev = mv(g, 'A', { type: 'remove', at: 20 });
    expect(over(ev)).toBe(true);
    expect(say(g, ev).at(-1)).toEqual(['over', 'B is down to 2 gotis. A wins 🎉']);
    const v = g.view();
    expect(v).toMatchObject({ phase: 'over', end: 'two', winner: 'A', draw: false, turnId: null, places: { A: 1, B: 2 } });
    expect(v.legal).toEqual({ place: [], move: [], remove: [] });
    expect(g.winners()).toEqual(['A']);
    expect(g.losers()).toEqual(['B']);
    expect(() => mv(g, 'B', { type: 'move', from: 12, to: 13 })).toThrow('The game is over');
    expect(() => mv(g, 'B', { type: 'resign' })).toThrow('The game is over');
  });

  it('no move at the start of your turn loses', () => {
    // B's corners are hemmed in by A's side middles
    const g = setUp([1, 3, 5, 7, 9], [0, 2, 4, 6]);
    const ev = mv(g, 'A', { type: 'move', from: 9, to: 10 });
    expect(say(g, ev).at(-1)).toEqual(['over', 'B has no moves left. A wins 🎉']);
    expect(g.view()).toMatchObject({ end: 'blocked', winner: 'A' });
  });

  it('50 moves with nothing taken is a draw', () => {
    const g = setUp([0, 10, 12, 22], [20, 4, 6, 15]);
    g.quiet = 49;
    const ev = mv(g, 'A', { type: 'move', from: 0, to: 1 });
    expect(say(g, ev).at(-1)).toEqual(['over', '50 moves with no goti taken. It’s a draw 🤝']);
    expect(g.view()).toMatchObject({ end: 'quiet', winner: null, draw: true, places: { A: 1, B: 1 } });
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    expect([g.placeOf('A'), g.placeOf('B')]).toEqual([1, 1]);
  });

  it('the same position three times is a draw', () => {
    const g = setUp([0, 10, 12, 22], [20, 4, 6, 15]);
    const shuffle: [string, number, number][] = [['A', 0, 1], ['B', 20, 21], ['A', 1, 0], ['B', 21, 20]];
    let ev: GameEvent[] = [];
    for (let i = 0; i < 9; i++) {
      const [id, from, to] = shuffle[i % 4];
      expect(g.over).toBe(false);
      ev = mv(g, id, { type: 'move', from, to });
    }
    expect(g.quiet).toBe(9);
    expect(say(g, ev).at(-1)).toEqual(['over', 'Same position three times. It’s a draw 🤝']);
    expect(g.view()).toMatchObject({ end: 'repetition', draw: true });
  });

  it('a take clears the positions seen', () => {
    const g = setUp([0, 1, 3, 9], [12, 20, 22, 6]);
    g.seen.set('x', 2);
    mv(g, 'A', { type: 'move', from: 3, to: 2 });
    mv(g, 'A', { type: 'remove', at: 6 });
    expect([...g.seen.keys()]).not.toContain('x');
  });

  it('resign any time, even on the other turn', () => {
    const g = fresh();
    const ev = mv(g, 'B', { type: 'resign' });
    expect(ev[0]).toEqual({ kind: 'nava', ev: { type: 'resign', playerId: 'B' } });
    expect(say(g, ev)).toEqual([['over', 'B resigns. A wins 🎉']]);
    expect(g.view()).toMatchObject({ end: 'resign', winner: 'A', places: { A: 1, B: 2 } });
  });

  it('walk-out, kick and close', () => {
    let g = fresh();
    mv(g, 'A', { type: 'place', to: 0 });
    let ev = g.leave('A');
    expect(say(g, ev)).toEqual([['over', 'Game over. B wins 🎉']]);
    expect(g.view()).toMatchObject({ end: 'left', winner: 'B' });
    expect(g.winners()).toEqual(['B']);
    expect(g.losers()).toEqual(['A']);
    expect(g.placeOf('A')).toBeNull();
    expect(g.leave('B')).toEqual([]);
    g = fresh();
    ev = g.removePlayer('B');
    expect(g.aborted).toBe(true);
    expect(say(g, ev)).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect(g.winners()).toEqual([]);
    expect(g.losers()).toEqual([]);
    g = fresh();
    ev = g.close();
    expect(say(g, ev)).toEqual([['over', 'Game over. Only bots are left playing']]);
    expect(g.winners()).toEqual([]);
    expect(g.close()).toEqual([]);
  });
});

describe('Navakankari module', () => {
  it('turnKey moves on with every step, the remove step too', () => {
    const g = setUp([0, 2], [12, 20], [5, 5]);
    const keys = new Set([navaModule.turnKey(g)]);
    mv(g, 'A', { type: 'place', to: 1 });
    keys.add(navaModule.turnKey(g));
    mv(g, 'A', { type: 'remove', at: 12 });
    keys.add(navaModule.turnKey(g));
    mv(g, 'B', { type: 'place', to: 5 });
    keys.add(navaModule.turnKey(g));
    expect(keys.size).toBe(4);
  });

  it('watchers see the same board (nothing is hidden) with the legal choices', () => {
    const g = fresh();
    mv(g, 'A', { type: 'place', to: 0 });
    const seat = navaModule.view(g, 'A', true);
    expect(navaModule.view(g, 'W', false)).toEqual(seat);
    expect(seat.kind === 'nava' && seat.nava.legal.place).toHaveLength(23);
    expect(navaModule.auto(g)).toBeNull();
    expect(navaModule.clock(g)).toBeNull();
    expect(navaModule.inPlay(g, 'A')).toBe(true);
    expect(navaModule.inPlay(g, 'W')).toBe(false);
    expect(navaModule.missionCounts({}, true)).toEqual({});
  });

  it('the turn timer plays a person’s step (the take too) marked automatic', () => {
    const g = setUp([0, 2], [12, 20], [5, 5]);
    const m = navaModule.botMove(g, 'A', 'hard', Math.random) as { type: string; auto?: boolean };
    expect(m).toMatchObject({ type: 'place', auto: true });
    const h = setUp([0, 2], [12, 20], [5, 5]);
    expect(mv(h, 'A', m)[0]).toMatchObject({ ev: { auto: true } });
    mv(g, 'A', { type: 'place', to: 1 });
    const r = navaModule.botMove(g, 'A', 'hard', Math.random) as { type: string; at: number };
    expect(r.type).toBe('remove');
    expect([12, 20]).toContain(r.at);
    mv(g, 'A', r);
    expect(g.view().last).toMatchObject({ type: 'remove', auto: true });
  });
});
