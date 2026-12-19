import { describe, expect, it } from 'vitest';
import { AAINA_LANTERNS, AAINA_MURAL_VALUES, aainaMoves, aainaSetup, fairStart, litValue, muralTable } from '../src/games/aaina/core.js';
import { AainaGame } from '../src/games/aaina/game.js';
import { aainaLine, aainaModule, parseAainaMove } from '../src/games/aaina/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { AAINA_SIZE, aainaPush, aainaTrace, type AainaMural, type AainaTile } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'aaina', opts });
const name = (id: string | null) => id ?? '?';
/** A starts (rand 0) */
const fresh = (players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}) => new AainaGame(players, cfg(opts), () => 0);
const seededGame = (players: string[], seed: number, opts: Record<string, string | number | boolean> = {}) => {
  const r = mulberry32(seed);
  return new AainaGame(players, cfg(opts), (m) => Math.floor(r() * m));
};
const said = (g: AainaGame, events: GameEvent[]) => events.map((e) => aainaModule.describe(g, e, name)).filter((x) => x !== null);
const aainaEvs = (events: GameEvent[]) => events.flatMap((e) => (e.kind === 'aaina' ? [e.ev] : []));
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const plain = () => new Array<number>(AAINA_SIZE * AAINA_SIZE).fill(0);
const at = (r: number, c: number) => r * AAINA_SIZE + c;
/** a known board straight on the game */
const board = (g: AainaGame, tiles: number[], spare: AainaTile, murals: AainaMural[]) => {
  g.tiles = tiles;
  g.spare = spare;
  g.murals = murals;
};
/** some open push for whoever is on turn */
const anyPush = (g: AainaGame) => aainaMoves(g.spare, g.blocked)[0];
const pushAny = (g: AainaGame) => {
  const m = anyPush(g);
  return g.push(g.turnId!, m.side, m.index, m.tile);
};
const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: false, lastPlace });

describe('Aaina setup', () => {
  it('7 x 7 tiles of 0 / 1 / 2, a spare, 10 murals of 1s, 2s and a few 3s off the lantern slots', () => {
    for (const n of [2, 3, 4]) {
      for (let seed = 1; seed <= 30; seed++) {
        const g = seededGame(['A', 'B', 'C', 'D'].slice(0, n), seed);
        const v = g.view();
        expect(v.tiles).toHaveLength(49);
        expect(v.tiles.every((t) => t === 0 || t === 1 || t === 2)).toBe(true);
        expect([0, 1, 2]).toContain(v.spare);
        expect(v.murals.map((m) => m.value).sort()).toEqual([...AAINA_MURAL_VALUES].sort());
        const keys = new Set(v.murals.map((m) => `${m.side}${m.index}`));
        expect(keys.size).toBe(10);
        for (const l of Object.values(v.lanterns)) {
          expect(l.index % 2).toBe(0);
          expect(keys.has(`${l.side}${l.index}`)).toBe(false);
        }
        // nobody starts lit, and the start passes the fairness check
        expect(fairStart({ tiles: v.tiles as AainaTile[], spare: v.spare, murals: v.murals }, AAINA_LANTERNS[n])).toBe(true);
        expect(Object.values(v.beams).every((b) => !keys.has(`${b.exit.side}${b.exit.index}`))).toBe(true);
      }
    }
  });

  it('lanterns spread around the board in seat order; even slots only', () => {
    expect(fresh().view().lanterns).toEqual({ A: { side: 'L', index: 2 }, B: { side: 'R', index: 4 } });
    expect(fresh(['A', 'B', 'C']).view().lanterns).toEqual({ A: { side: 'L', index: 2 }, B: { side: 'T', index: 4 }, C: { side: 'R', index: 4 } });
    expect(Object.values(fresh(['A', 'B', 'C', 'D']).view().lanterns)).toEqual([
      { side: 'L', index: 2 }, { side: 'T', index: 4 }, { side: 'R', index: 4 }, { side: 'B', index: 2 },
    ]);
    expect(() => fresh(['A'])).toThrow('Aaina Mahal needs 2 to 4 players');
    expect(() => fresh(['A', 'B', 'C', 'D', 'E'])).toThrow('Aaina Mahal needs 2 to 4 players');
  });

  it('the same seed deals the same board; mirrors follow the option', () => {
    expect(seededGame(['A', 'B'], 7).view()).toEqual(seededGame(['A', 'B'], 7).view());
    const share = (mirrors: string) => {
      let m = 0;
      for (let seed = 1; seed <= 40; seed++) m += seededGame(['A', 'B'], seed, { mirrors }).tiles.filter((t) => t > 0).length;
      return m / (40 * 49);
    };
    const few = share('few');
    const normal = share('normal');
    const many = share('many');
    expect(few).toBeGreaterThan(0.18);
    expect(few).toBeLessThan(0.32);
    expect(normal).toBeGreaterThan(0.33);
    expect(normal).toBeLessThan(0.47);
    expect(many).toBeGreaterThan(0.48);
    expect(many).toBeLessThan(0.62);
    // a fair setup comes quickly for every size and option
    for (const n of [2, 3, 4]) for (const mirrors of ['few', 'normal', 'many'] as const) {
      const r = mulberry32(n * 10);
      expect(fairStart(aainaSetup(n, mirrors, (k) => Math.floor(r() * k)), AAINA_LANTERNS[n])).toBe(true);
    }
  });

  it('rounds: 8 by default, 6 or 10 as options; a random seat starts; Play again: the worst last place starts', () => {
    expect(fresh().view()).toMatchObject({ round: 1, rounds: 8, moves: 0, blocked: null, last: null, over: false, places: {}, turnId: 'A' });
    expect(fresh(['A', 'B'], { rounds: 6 }).rounds).toBe(6);
    expect(fresh(['A', 'B'], { rounds: 10 }).rounds).toBe(10);
    expect(fresh(['A', 'B'], { rounds: 7 }).rounds).toBe(8);
    expect(new AainaGame(['A', 'B', 'C'], cfg(), (m) => m - 1).turnId).toBe('C');
    const g = fresh(['A', 'B', 'C']);
    aainaModule.onStart!(g, [seat('A', 1), seat('B', 3), seat('C', 3)]);
    expect([g.turnId, g.starter]).toEqual(['B', 'B']);
    const k = fresh(['A', 'B']);
    aainaModule.onStart!(k, [seat('A', null), seat('B', null)]);
    expect(k.turnId).toBe('A');
  });
});

describe('Aaina pushes', () => {
  it('a push shifts the line one place and pops the far tile, which becomes the next spare', () => {
    const g = fresh();
    const tiles = plain();
    tiles[at(1, 0)] = 1;
    tiles[at(1, 6)] = 2;
    board(g, tiles, 1, []);
    const before = [...g.tiles];
    // the '/' spare turned to '\' goes in at the left of row 1
    expect(aainaEvs(g.push('A', 'L', 1, 2))).toEqual([{ type: 'push', playerId: 'A', side: 'L', index: 1, tile: 2, gained: { A: 0, B: 0 }, auto: false }]);
    expect(g.tiles.slice(at(1, 0), at(1, 7))).toEqual([2, 1, 0, 0, 0, 0, 0]);
    expect(g.tiles).toEqual(aainaPush(before, { side: 'L', index: 1 }, 2).tiles);
    expect(g.spare).toBe(2);
    expect(g.view()).toMatchObject({ spare: 2, blocked: { side: 'R', index: 1 }, turnId: 'B', moves: 1, round: 1 });
    // column 3 from the top: everything slides down, the bottom tile pops out
    g.tiles[at(6, 3)] = 1;
    g.tiles[at(0, 3)] = 2;
    g.push('B', 'T', 3, 2);
    expect([0, 1, 2, 3, 4, 5, 6].map((r) => g.tiles[at(r, 3)])).toEqual([2, 2, 0, 0, 0, 0, 0]);
    expect([g.spare, g.view().blocked]).toEqual([1, { side: 'B', index: 3 }]);
    // row 5 from the right pops its leftmost tile; column 5 from the bottom pops its top tile
    g.tiles[at(5, 0)] = 2;
    g.push('A', 'R', 5, 1);
    expect([g.tiles[at(5, 6)], g.tiles[at(5, 0)], g.spare]).toEqual([1, 0, 2]);
    g.tiles[at(0, 5)] = 0;
    g.push('B', 'B', 5, 2);
    expect([g.tiles[at(6, 5)], g.spare]).toEqual([2, 0]);
  });

  it("the far end of the last push is blocked; the same end and other lines stay open", () => {
    const g = fresh();
    board(g, plain(), 0, []);
    g.push('A', 'L', 1, 0);
    expect(err(() => g.push('B', 'R', 1, 0))).toBe("You can't push back the line just pushed");
    expect(aainaMoves(g.spare, g.blocked)).toHaveLength(11);
    expect(aainaMoves(g.spare, g.blocked).some((m) => m.side === 'R' && m.index === 1)).toBe(false);
    g.push('B', 'L', 1, 0);
    expect(g.view().blocked).toEqual({ side: 'R', index: 1 });
    g.push('A', 'T', 5, 0);
    // the block moves on with every push
    g.push('B', 'R', 1, 0);
    expect(g.view().blocked).toEqual({ side: 'L', index: 1 });
  });

  it('only odd rows and columns push; the spare may be turned, a plain one not', () => {
    const g = fresh();
    board(g, plain(), 0, []);
    for (const index of [0, 2, 4, 6, 7, -1, 1.5]) expect(err(() => g.push('A', 'T', index, 0))).toBe("That row can't be pushed");
    expect(err(() => g.push('A', 'X' as never, 1, 0))).toBe("That row can't be pushed");
    expect(err(() => g.push('A', 'T', 1, 1))).toBe("Turn the mirror or keep it: plain tiles can't turn");
    expect(err(() => g.push('B', 'T', 1, 0))).toBe('Not your turn');
    expect(err(() => g.push('Z', 'T', 1, 0))).toBe("You're not playing this game");
    g.spare = 2;
    expect(err(() => g.push('A', 'T', 1, 0))).toBe("Turn the mirror or keep it: plain tiles can't turn");
    expect(err(() => g.push('A', 'T', 1, 3 as AainaTile))).toBe("Turn the mirror or keep it: plain tiles can't turn");
    // nothing changed on a refused push
    expect([g.moves, g.turnId, g.tiles.every((t) => t === 0)]).toEqual([0, 'A', true]);
    g.push('A', 'T', 1, 1);
    expect(g.tiles[at(0, 1)]).toBe(1);
    expect(aainaMoves(2, null)).toHaveLength(24);
    expect(aainaMoves(0, null)).toHaveLength(12);
  });

  it('parses game:move payloads; the line names read like the board', () => {
    expect(parseAainaMove({ type: 'push', side: 'T', index: 3, tile: 1 })).toEqual({ type: 'push', side: 'T', index: 3, tile: 1, auto: false });
    expect(parseAainaMove({ type: 'push', side: 'L', index: 5, tile: 0, auto: true }).auto).toBe(true);
    expect(err(() => parseAainaMove(null))).toBe('Invalid move');
    expect(err(() => parseAainaMove({ type: 'flip' }))).toBe('Invalid move');
    expect(err(() => parseAainaMove({ type: 'push', side: 'Q', index: 1, tile: 0 }))).toBe("That row can't be pushed");
    expect(err(() => parseAainaMove({ type: 'push', side: 'T', index: '1', tile: 0 }))).toBe("That row can't be pushed");
    expect(err(() => parseAainaMove({ type: 'push', side: 'T', index: 1, tile: 'x' }))).toBe("Turn the mirror or keep it: plain tiles can't turn");
    expect([aainaLine('T', 3), aainaLine('B', 1), aainaLine('L', 1), aainaLine('R', 5)]).toEqual(['column 4 down', 'column 2 up', 'row 2 right', 'row 6 left']);
  });
});

/** a plain board: A's beam (L2) leaves at R2, B's (R4) at L4; with 3 players B (T4) leaves at B4 and C (R4) at L4 */
const lit = (g: AainaGame, murals: AainaMural[]) => board(g, plain(), 0, murals);

describe('Aaina scoring', () => {
  it('after a push every beam that ends on a mural scores it for its owner; last and the announcer show the gains', () => {
    const g = fresh();
    lit(g, [{ side: 'R', index: 2, value: 3 }, { side: 'L', index: 4, value: 1 }]);
    const evs = g.push('A', 'T', 1, 0);
    expect(aainaEvs(evs)[0].gained).toEqual({ A: 3, B: 1 });
    expect(said(g, evs)).toEqual([['play', 'A pushed column 2 down: +3 for A, +1 for B']]);
    expect(g.view()).toMatchObject({ scores: { A: 3, B: 1 }, last: { seq: 1, playerId: 'A', auto: false, at: { side: 'T', index: 1 }, tile: 0, gained: { A: 3, B: 1 } } });
    expect(aainaModule.tallies(g, 'A')).toEqual({ lit: 1, points: 3, bestScore: 0 });
    // the pusher's own gain is read out first
    expect(said(g, g.push('B', 'T', 1, 0))).toEqual([['play', 'B pushed column 2 down: +1 for B, +3 for A']]);
    expect(g.view().scores).toEqual({ A: 6, B: 2 });
    // nothing lit: just the push
    g.murals = [];
    expect(said(g, g.push('A', 'L', 5, 0))).toEqual([['play', 'A pushed row 6 right']]);
  });

  it('mirrors bend the beams; a push that moves a mirror sends a beam somewhere else', () => {
    const g = fresh();
    const tiles = plain();
    tiles[at(2, 3)] = 1;
    tiles[at(3, 3)] = 1;
    board(g, tiles, 0, [{ side: 'T', index: 3, value: 2 }, { side: 'B', index: 3, value: 3 }, { side: 'R', index: 2, value: 1 }]);
    // A's beam turns up at (2, 3) and leaves at the top of column 3
    expect(g.view().beams.A).toEqual({ points: [[-0.5, 2.5], [3.5, 2.5], [3.5, -0.5]], exit: { side: 'T', index: 3 } });
    expect(g.view().beams.B.exit).toEqual({ side: 'L', index: 4 });
    // column 3 slides down: row 2 is clear for A, and B's beam now turns down at (4, 3) onto the bottom mural
    const evs = g.push('A', 'T', 3, 0);
    expect(aainaEvs(evs)[0].gained).toEqual({ A: 1, B: 3 });
    const v = g.view();
    expect(v.beams.A.exit).toEqual({ side: 'R', index: 2 });
    expect(v.beams.B).toEqual({ points: [[7.5, 4.5], [3.5, 4.5], [3.5, 7.5]], exit: { side: 'B', index: 3 } });
    for (const id of v.seats) expect(v.beams[id]).toEqual(aainaTrace(v.tiles, v.lanterns[id]));
  });

  it('two beams never share an exit (paths run both ways), so each mural lights for at most one beam at a time', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const g = seededGame(['A', 'B', 'C', 'D'], seed, { mirrors: 'many' });
      while (!g.over) {
        const exits = Object.values(g.view().beams).map((b) => `${b.exit.side}${b.exit.index}`);
        expect(new Set(exits).size).toBe(4);
        pushAny(g);
      }
    }
    // the table counts every lit beam on its own
    const t = muralTable([{ side: 'R', index: 2, value: 3 }]);
    expect(litValue(plain(), { side: 'L', index: 2 }, t)).toBe(3);
  });
});

describe('Aaina rounds and the end', () => {
  it('a round is one push each; after the last round the most points wins', () => {
    const g = fresh(['A', 'B'], { rounds: 6 });
    lit(g, [{ side: 'R', index: 2, value: 3 }, { side: 'L', index: 4, value: 1 }]);
    expect(g.pushesLeft()).toBe(12);
    const key0 = aainaModule.turnKey(g);
    pushAny(g);
    expect([g.view().round, g.turnId, g.pushesLeft()]).toEqual([1, 'B', 11]);
    expect(aainaModule.turnKey(g)).not.toBe(key0);
    pushAny(g);
    expect([g.view().round, g.turnId]).toEqual([2, 'A']);
    let evs: GameEvent[] = [];
    for (let k = 0; k < 10; k++) evs = pushAny(g);
    expect(evs.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect(said(g, evs).at(-1)).toEqual(['over', 'Game over. A wins with 36 points 🎉']);
    const v = g.view();
    expect(v).toMatchObject({ round: 6, rounds: 6, moves: 12, over: true, turnId: null, scores: { A: 36, B: 12 }, places: { A: 1, B: 2 } });
    expect([g.winners(), g.losers(), g.pushesLeft(), aainaModule.inPlay(g, 'A')]).toEqual([['A'], ['B'], 0, false]);
    expect(aainaModule.tallies(g, 'A')).toEqual({ lit: 12, points: 36, bestScore: 36 });
    expect(err(() => pushAny(g))).toBe('The game is over');
  });

  it('equal points share a place', () => {
    const g = fresh(['A', 'B'], { rounds: 6 });
    lit(g, [{ side: 'R', index: 2, value: 2 }, { side: 'L', index: 4, value: 2 }]);
    let evs: GameEvent[] = [];
    while (!g.over) evs = pushAny(g);
    expect(said(g, evs).at(-1)).toEqual(['over', 'Game over. A and B share first with 24 points 🎉']);
    expect([g.winners(), g.losers(), g.view().places]).toEqual([['A', 'B'], [], { A: 1, B: 1 }]);
    const h = fresh(['A', 'B', 'C'], { rounds: 6 });
    lit(h, [{ side: 'R', index: 2, value: 2 }, { side: 'B', index: 4, value: 1 }, { side: 'L', index: 4, value: 2 }]);
    while (!h.over) pushAny(h);
    expect(h.view().scores).toEqual({ A: 36, B: 18, C: 36 });
    expect([h.winners(), h.losers(), h.view().places]).toEqual([['A', 'C'], ['B'], { A: 1, B: 3, C: 1 }]);
  });
});

describe('Aaina leaving, kicks and closing', () => {
  it('a walk-out with 2 hands the game over', () => {
    const g = fresh();
    const evs = g.leave('A');
    expect(evs).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(said(g, evs)).toEqual([['over', 'Game over. B wins 🎉']]);
    expect([g.winners(), g.losers(), g.placeOf('A'), g.placeOf('B'), g.view().places]).toEqual([['B'], ['A'], 2, 1, { A: 2, B: 1 }]);
    expect(g.leave('A')).toEqual([]);
  });

  it('a leaver on turn: the turn passes, they score no more and place below everyone still in', () => {
    const g = fresh(['A', 'B', 'C'], { rounds: 6 });
    // C's beam lights nothing all game; B leaves with more points than C
    lit(g, [{ side: 'R', index: 2, value: 1 }, { side: 'B', index: 4, value: 3 }]);
    pushAny(g);
    expect(g.view().scores).toEqual({ A: 1, B: 3, C: 0 });
    const key = aainaModule.turnKey(g);
    expect(g.leave('B')).toEqual([]);
    expect([g.turnId, aainaModule.inPlay(g, 'B'), g.view().round]).toEqual(['C', false, 1]);
    expect(aainaModule.turnKey(g)).not.toBe(key);
    expect(aainaEvs(pushAny(g))[0].gained).toEqual({ A: 1, C: 0 });
    // A and C have both pushed: round 2 starts with A
    expect([g.view().round, g.turnId, g.pushesLeft()]).toEqual([2, 'A', 10]);
    while (!g.over) pushAny(g);
    expect(g.view().scores).toEqual({ A: 12, B: 3, C: 0 });
    expect(g.view().places).toEqual({ A: 1, C: 2, B: 3 });
    expect([g.winners(), g.losers()]).toEqual([['A'], ['B', 'C']]);
  });

  it('a leaver off turn: the round ends once everyone still in has pushed; later leavers place better', () => {
    const g = fresh(['A', 'B', 'C', 'D'], { rounds: 6 });
    lit(g, []);
    pushAny(g);
    pushAny(g);
    expect(g.leave('A')).toEqual([]);
    expect(g.turnId).toBe('C');
    pushAny(g);
    expect(g.leave('C')).toEqual([]);
    expect([g.turnId, g.view().round]).toEqual(['D', 1]);
    pushAny(g);
    // B and D have pushed: round 2 goes on from the seat after D
    expect([g.view().round, g.turnId]).toEqual([2, 'B']);
    g.leave('D');
    expect(g.over).toBe(true);
    expect(g.view().places).toEqual({ B: 1, D: 2, C: 3, A: 4 });
  });

  it('a kick that leaves one player stops the game; with more left it goes on and the kicked get no place', () => {
    const k = fresh();
    const evs = k.removePlayer('B');
    expect([k.over, k.aborted, k.winners(), k.losers(), k.placeOf('A')]).toEqual([true, true, [], [], null]);
    expect(said(k, evs)).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    const g = fresh(['A', 'B', 'C']);
    g.removePlayer('A');
    expect([g.turnId, g.kicked.has('A')]).toEqual(['B', true]);
    g.leave('C');
    expect(g.view().places).toEqual({ B: 1, C: 2 });
    expect(g.placeOf('A')).toBeNull();
    // a forfeited player who is then kicked stays forfeited
    const f = fresh(['A', 'B', 'C']);
    f.leave('B');
    expect(f.removePlayer('B')).toEqual([]);
    expect([f.forfeited.has('B'), f.kicked.has('B'), f.out]).toEqual([true, false, ['B']]);
  });

  it('closed with only bots left: nobody wins', () => {
    const g = fresh(['A', 'B', 'C']);
    g.leave('C');
    const evs = g.close();
    expect(said(g, evs)).toEqual([['over', 'Game over. Only bots are left playing']]);
    expect([g.winners(), g.placeOf('A'), g.placeOf('C'), g.losers()]).toEqual([[], 1, 3, ['C']]);
    expect(g.close()).toEqual([]);
  });
});

describe('Aaina views and stand-ins', () => {
  it('everyone (watchers too) sees the same board; nothing is hidden', () => {
    const g = fresh(['A', 'B']);
    expect(aainaModule.view(g, 'X', false)).toEqual(aainaModule.view(g, 'A', true));
    expect(aainaModule.view(g, 'B', true)).toEqual(aainaModule.view(g, 'A', true));
    expect(aainaModule.watchView).toBeUndefined();
    expect(aainaModule.auto(g)).toBeNull();
    expect(aainaModule.clock(g)).toBeNull();
    expect(aainaModule.missionCounts({ lit: 3 }, true)).toEqual({});
    // the view is a copy
    const v = g.view();
    v.tiles[0] = 9;
    v.lanterns.A.index = 9;
    expect([g.tiles[0], g.lanterns.A.index]).not.toContain(9);
  });

  it("a person's timeout plays a legal push marked auto; a bot's own push never is", () => {
    const g = new AainaGame(['A', 'B'], cfg(), () => 0, ['B']);
    const m = aainaModule.botMove(g, 'A', 'hard', () => 0.5) as { type: string; auto: boolean };
    expect(m).toMatchObject({ type: 'push', auto: true });
    aainaModule.move(g, 'A', m);
    expect(g.view().last!.auto).toBe(true);
    const b = aainaModule.botMove(g, 'B', 'hard', () => 0.5) as { auto: boolean };
    expect(b.auto).toBe(false);
    aainaModule.move(g, 'B', { ...b, auto: true });
    expect(g.view().last!.auto).toBe(false);
    expect(g.turnId).toBe('A');
  });
});
