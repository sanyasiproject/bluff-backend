import { describe, expect, it } from 'vitest';
import { KHAZANA_ROUNDS, KhazanaGame } from '../src/games/khazana/game.js';
import { CELLS, around, colOf, dist, onEdge } from '../src/games/khazana/map.js';
import { parseKhazanaMove, khazanaModule } from '../src/games/khazana/module.js';
import { TIP_MAX, TIP_MIN, allTips, countMask, tipAllows, tipMask, andMask, FULL } from '../src/games/khazana/tips.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { KHAZANA_DRIVE, KHAZANA_REACH, KHAZANA_TERRAINS, type KhazanaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string | number | boolean> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'khazana', opts });
const seeded = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
/** a seeded game; A moves first unless the test says otherwise */
const fresh = (players = ['A', 'B'], opts: Record<string, string | number | boolean> = {}, seed = 7) => {
  const g = new KhazanaGame(players, cfg(opts), seeded(seed));
  g.turnId = players[0];
  return g;
};
const name = (id: string | null) => id ?? '?';
const said = (g: KhazanaGame, events: GameEvent[]) => events.map((e) => khazanaModule.describe(g, e, name)).filter((x) => x !== null);
const kz = (events: GameEvent[]) => events.flatMap((e) => (e.kind === 'khazana' ? [e.ev] : []));
const view = (g: KhazanaGame, id: string, seated = true): KhazanaView => (khazanaModule.view(g, id, seated) as { khazana: KhazanaView }).khazana;
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const allows = (g: KhazanaGame, id: string, cell: number) => tipAllows(g.map, g.tipOf[id], cell);
/** moves a jeep (the test sets up the board) */
const park = (g: KhazanaGame, id: string, cell: number) => (g.jeeps[id] = cell);
/** a cell where the rival's tip says yes / no and the rival has no mark yet; the player's jeep is parked on it */
const nearCell = (g: KhazanaGame, me: string, of: string, yes: boolean) => {
  const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => allows(g, of, x) === yes && !g.markOf(of, x) && x !== g.treasure);
  if (c !== undefined) park(g, me, c);
  return c;
};

describe('Khazana map', () => {
  it('10 x 8 hexes: a river and a lake, every terrain in sensible amounts, rail edge to edge with 2-3 halts, 3-4 forts off it', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const g = new KhazanaGame(['A', 'B', 'C'], cfg(), seeded(seed));
      const { terrain, rail, halts, forts } = g.map;
      expect(terrain).toHaveLength(CELLS);
      const n = (t: string) => terrain.filter((x) => x === t).length;
      for (const t of KHAZANA_TERRAINS) expect(n(t)).toBeGreaterThanOrEqual(7);
      expect(n('water')).toBeGreaterThanOrEqual(10);
      expect(n('grass')).toBeGreaterThanOrEqual(16);
      // the river touches the top and the bottom row
      expect(terrain.slice(0, 10)).toContain('water');
      expect(terrain.slice(70, 80)).toContain('water');
      expect(colOf(rail[0])).toBe(0);
      expect(colOf(rail[rail.length - 1])).toBe(9);
      for (let i = 1; i < rail.length; i++) expect(dist(rail[i - 1], rail[i])).toBe(1);
      expect(new Set(rail).size).toBe(rail.length);
      expect(halts.length === 2 || halts.length === 3).toBe(true);
      for (const h of halts) expect(rail).toContain(h);
      expect(forts.length === 3 || forts.length === 4).toBe(true);
      for (const f of forts) {
        expect(rail).not.toContain(f);
        expect(terrain[f]).not.toBe('water');
      }
    }
  });

  it('the same seed makes the same map; jeeps start on different edge cells, spread out', () => {
    expect(fresh(['A', 'B'], {}, 5).map).toEqual(fresh(['A', 'B'], {}, 5).map);
    for (let seed = 1; seed <= 40; seed++) {
      for (const players of [['A', 'B'], ['A', 'B', 'C'], ['A', 'B', 'C', 'D']]) {
        const g = new KhazanaGame(players, cfg(), seeded(seed));
        const jeeps = players.map((p) => g.jeeps[p]);
        expect(new Set(jeeps).size).toBe(players.length);
        for (const j of jeeps) expect(onEdge(j)).toBe(true);
        if (players.length === 2) expect(dist(jeeps[0], jeeps[1])).toBeGreaterThanOrEqual(6);
      }
    }
  });

  it('2 to 8 players', () => {
    expect(() => fresh(['A'])).toThrow('Khazana Khoj needs 2 to 8 players');
    expect(() => fresh(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'])).toThrow('Khazana Khoj needs 2 to 8 players');
  });
});

describe('Khazana tips', () => {
  it('the pool: plain words, 15% to 65% of the map each; hard adds the opposites', () => {
    const g = fresh();
    const v = view(g, 'A');
    expect(v.tipPool.length).toBe(g.pool.length);
    expect(v.tipPool.every((t) => allTips(false).includes(t.id))).toBe(true);
    for (const t of v.tipPool) {
      const n = countMask(tipMask(g.map, t.id));
      expect(n).toBeGreaterThanOrEqual(TIP_MIN);
      expect(n).toBeLessThanOrEqual(TIP_MAX);
      expect(t.text).toMatch(/^(On|Within|Not|More than|Off|In the) /);
    }
    expect(v.tipPool.map((t) => t.text)).toContain('Within 1 step of the rail line');
    // no two pool tips allow the same cells
    expect(new Set(g.pool.map((id) => tipMask(g.map, id).join(','))).size).toBe(g.pool.length);
    const h = fresh(['A', 'B'], { tips: 'hard' });
    expect(h.pool.some((id) => id.startsWith('not-'))).toBe(true);
    expect(g.pool.some((id) => id.startsWith('not-'))).toBe(false);
    expect(view(h, 'A').tipPool.map((t) => t.text).some((x) => /^(Not|More than) /.test(x))).toBe(true);
  });

  it('every deal: distinct tips, all true at the treasure, meeting only there, none of them spare (2, 3 and 4 players, both modes)', () => {
    for (const tips of ['normal', 'hard']) {
      for (const players of [['A', 'B'], ['A', 'B', 'C'], ['A', 'B', 'C', 'D']]) {
        for (let seed = 1; seed <= 50; seed++) {
          const g = new KhazanaGame(players, cfg({ tips }), seeded(seed * 13 + players.length));
          const ids = players.map((p) => g.tipOf[p]);
          expect(new Set(ids).size).toBe(players.length);
          for (const id of ids) {
            expect(g.pool).toContain(id);
            const n = countMask(tipMask(g.map, id));
            expect(n).toBeGreaterThanOrEqual(TIP_MIN);
            expect(n).toBeLessThanOrEqual(TIP_MAX);
          }
          const meet = ids.reduce((m, id) => andMask(m, tipMask(g.map, id)), FULL);
          expect(countMask(meet)).toBe(1);
          expect(players.every((p) => allows(g, p, g.treasure))).toBe(true);
          // without any one tip, more than one cell fits
          for (const skip of ids) expect(countMask(ids.filter((x) => x !== skip).reduce((m, id) => andMask(m, tipMask(g.map, id)), FULL))).toBeGreaterThan(1);
        }
      }
    }
  }, 30_000);
});

describe('Khazana deals lean broad', () => {
  it('tips lean towards the upper half of the range (3-4 players) and stay well inside it for 2', () => {
    for (const players of [['A', 'B'], ['A', 'B', 'C'], ['A', 'B', 'C', 'D']]) {
      const sizes: number[] = [];
      for (let seed = 1; seed <= 30; seed++) {
        const g = new KhazanaGame(players, cfg(), seeded(seed * 3 + players.length));
        for (const p of players) sizes.push(countMask(tipMask(g.map, g.tipOf[p])));
      }
      const mean = sizes.reduce((x, y) => x + y, 0) / sizes.length;
      expect(mean).toBeGreaterThanOrEqual(players.length === 2 ? 25 : 36);
    }
  });
});

describe('Khazana asks and leaks', () => {
  it('a yes: the rival places a yes mark and the turn passes; last mirrors it', () => {
    const g = fresh();
    const c = nearCell(g, 'A', 'B', true)!;
    const events = g.ask('A', c, 'B');
    expect(kz(events)).toEqual([{ type: 'ask', playerId: 'A', of: 'B', cell: c, answer: 'yes', auto: false }]);
    expect(g.marks).toEqual([{ cell: c, playerId: 'B', kind: 'yes' }]);
    expect([g.turnId, g.step, g.moves]).toEqual(['B', 'act', 1]);
    expect(g.last).toEqual({ seq: 1, playerId: 'A', auto: false, type: 'ask', cell: c, of: 'B', answer: 'yes' });
    expect(said(g, events)[0]?.[1]).toMatch(/^A asked B about (a|the) .+: yes$/);
  });

  it('a no: the rival places a no mark, then the asker leaks a no cube where their own tip rules it out', () => {
    const g = fresh();
    const c = nearCell(g, 'A', 'B', false)!;
    const key = khazanaModule.turnKey(g);
    expect(kz(g.ask('A', c, 'B'))[0]).toMatchObject({ answer: 'no' });
    expect(g.marks).toEqual([{ cell: c, playerId: 'B', kind: 'no' }]);
    expect([g.turnId, g.step]).toEqual(['A', 'leak']);
    // the leak gets its own turn time
    expect(khazanaModule.turnKey(g)).not.toBe(key);
    const other = nearCell(g, 'A', 'B', true) ?? c;
    expect(err(() => g.ask('A', other, 'B'))).toBe('Place your no cube first');
    expect(err(() => g.dig('A', g.treasure))).toBe('Place your no cube first');
    expect(err(() => g.leak('B', 0))).toBe('Not your turn');
    const yesCell = Array.from({ length: CELLS }, (_, x) => x).find((x) => allows(g, 'A', x))!;
    expect(err(() => g.leak('A', yesCell))).toBe('Your tip allows the treasure there. Pick a cell it rules out');
    expect(err(() => g.leak('A', 80))).toBe('Pick a cell on the map');
    const noCell = Array.from({ length: CELLS }, (_, x) => x).find((x) => !allows(g, 'A', x))!;
    const events = g.leak('A', noCell);
    expect(kz(events)).toEqual([{ type: 'leak', playerId: 'A', cell: noCell, auto: false }]);
    expect(g.markOf('A', noCell)).toEqual({ cell: noCell, playerId: 'A', kind: 'no' });
    expect([g.turnId, g.step, g.moves]).toEqual(['B', 'act', 2]);
    // a second leak on a cell already marked is refused
    const d = nearCell(g, 'B', 'A', false);
    if (d !== undefined) {
      g.ask('B', d, 'A');
      expect(g.step).toBe('leak');
      g.turnId = 'A';
      g.step = 'leak';
      expect(err(() => g.leak('A', noCell))).toBe('You already have a mark there');
    }
    expect(err(() => g.leak('B', noCell))).toBe('Not your turn');
  });

  it('only a leak after a "no"', () => {
    const g = fresh();
    const noCell = Array.from({ length: CELLS }, (_, x) => x).find((x) => !allows(g, 'A', x))!;
    expect(err(() => g.leak('A', noCell))).toBe('You place a no cube only after a "no"');
  });

  it('reach and drive limits; a refused move changes nothing', () => {
    const g = fresh();
    park(g, 'A', 44);
    const far = around(44, 3).find((c) => dist(44, c) === 3)!;
    expect(err(() => g.ask('A', far, 'B'))).toBe(`Pick a cell within ${KHAZANA_REACH} steps of your jeep`);
    const tooFar = around(44, 3).find((c) => dist(44, c) === KHAZANA_DRIVE + 1)!;
    expect(err(() => g.ask('A', tooFar, 'B', tooFar))).toBe(`Your jeep drives at most ${KHAZANA_DRIVE} steps a turn`);
    expect(err(() => g.ask('A', 44, 'B', 80))).toBe('Drive to a cell on the map');
    expect(err(() => g.ask('A', -1, 'B'))).toBe('Pick a cell on the map');
    expect([g.jeeps.A, g.marks.length, g.moves]).toEqual([44, 0, 0]);
    // drive 2, then ask a cell 2 from the new spot (4 from the start)
    const to = around(44, 2).find((c) => dist(44, c) === 2)!;
    const cell = around(to, 2).find((c) => dist(44, c) === 4)!;
    g.ask('A', cell, 'B', to);
    expect(g.jeeps.A).toBe(to);
    expect(g.marks[0]).toMatchObject({ cell, playerId: 'B' });
  });

  it('ask a rival still in the game, and only about a cell they have not marked', () => {
    const g = fresh(['A', 'B', 'C']);
    const c = nearCell(g, 'A', 'B', true)!;
    expect(err(() => g.ask('A', c, 'A'))).toBe('Ask one of your rivals');
    expect(err(() => g.ask('A', c, 'Z'))).toBe('Ask one of your rivals');
    expect(err(() => g.ask('B', c, 'A'))).toBe('Not your turn');
    expect(err(() => g.ask('Z', c, 'A'))).toBe("You're not playing this game");
    g.ask('A', c, 'B');
    g.turnId = 'C';
    park(g, 'C', g.jeeps.A);
    expect(err(() => g.ask('C', c, 'B'))).toBe('They already have a mark there');
    g.leave('A');
    expect(err(() => g.ask('C', c, 'A'))).toBe("They're out of the game");
  });
});

describe('Khazana digs', () => {
  it('a dig needs my own tip to allow the cell and no no-cube on it', () => {
    const g = fresh(['A', 'B', 'C']);
    const ruledOut = Array.from({ length: CELLS }, (_, x) => x).find((x) => !allows(g, 'A', x))!;
    park(g, 'A', ruledOut);
    expect(err(() => g.dig('A', ruledOut))).toBe('Your own tip rules that out');
    // a cell A allows where B already said no
    const c = nearCell(g, 'A', 'B', false)!;
    g.marks.push({ cell: c, playerId: 'B', kind: 'no' });
    if (allows(g, 'A', c)) expect(err(() => g.dig('A', c))).toBe('A no cube already rules that cell out');
    expect(g.moves).toBe(0);
  });

  it('a failed dig: my yes mark, the first rival after me whose tip rules it out places a no, then I leak', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const g = fresh(['A', 'B', 'C', 'D'], {}, seed);
      // a cell A allows that only some rivals rule out
      const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => x !== g.treasure && allows(g, 'A', x))!;
      park(g, 'A', c);
      const first = ['B', 'C', 'D'].find((p) => !allows(g, p, c))!;
      const events = g.dig('A', c);
      expect(kz(events)).toEqual([{ type: 'dig', playerId: 'A', cell: c, found: false, stoppedBy: first, auto: false }]);
      expect(g.markOf('A', c)).toEqual({ cell: c, playerId: 'A', kind: 'yes' });
      expect(g.markOf(first, c)).toEqual({ cell: c, playerId: first, kind: 'no' });
      expect(g.marks).toHaveLength(2);
      expect([g.turnId, g.step, g.over, g.stuck]).toEqual(['A', 'leak', false, ['A']]);
      expect(view(g, 'B').stuck).toEqual(['A']);
      expect(g.last).toMatchObject({ type: 'dig', found: false, stoppedBy: first });
      expect(said(g, events)[0]?.[1]).toMatch(new RegExp(`^A dug at .+, but ${first}'s tip says no. A's jeep is stuck in the sand and misses a turn$`));
    }
  });

  it('a stuck jeep misses its next turn: the turn passes over it once', () => {
    const g = fresh(['A', 'B', 'C']);
    const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => x !== g.treasure && allows(g, 'A', x))!;
    park(g, 'A', c);
    g.dig('A', c);
    if (g.step === 'leak') g.leak('A', g.leakCells('A')[0]);
    expect([g.turnId, g.stuck]).toEqual(['B', ['A']]);
    const yesB = nearCell(g, 'B', 'C', true)!;
    g.ask('B', yesB, 'C');
    const yesC = nearCell(g, 'C', 'B', true)!;
    g.ask('C', yesC, 'B');
    // A's turn goes by; B moves again
    expect([g.turnId, g.stuck, g.turns.A]).toEqual(['B', [], 2]);
    expect(view(g, 'A').stuck).toEqual([]);
  });

  it('two stuck jeeps at once: each misses one turn, then play goes on', () => {
    const g = fresh();
    const failFor = (me: string) => Array.from({ length: CELLS }, (_, x) => x).find((x) => x !== g.treasure && allows(g, me, x) && !g.markOf(me, x) && !g.marks.some((m) => m.cell === x && m.kind === 'no'))!;
    const a = failFor('A');
    park(g, 'A', a);
    g.dig('A', a);
    if (g.step === 'leak') g.leak('A', g.leakCells('A')[0]);
    expect(g.turnId).toBe('B');
    const b = failFor('B');
    park(g, 'B', b);
    g.dig('B', b);
    if (g.step === 'leak') g.leak('B', g.leakCells('B')[0]);
    expect([g.turnId, g.stuck, g.turns.A, g.turns.B, g.over]).toEqual(['A', [], 2, 2, false]);
  });

  it('a stuck player who leaves is no longer listed', () => {
    const g = fresh(['A', 'B', 'C']);
    const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => x !== g.treasure && allows(g, 'A', x))!;
    park(g, 'A', c);
    g.dig('A', c);
    g.leave('A');
    expect([g.stuck, view(g, 'B').stuck, g.turnId]).toEqual([[], [], 'B']);
  });

  it('the objectors are checked in seat order after the digger', () => {
    const g = fresh(['A', 'B', 'C']);
    const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => allows(g, 'C', x) && !allows(g, 'A', x) && !allows(g, 'B', x));
    if (c === undefined) return;
    g.turnId = 'C';
    park(g, 'C', c);
    g.dig('C', c);
    // after C comes A, then B
    expect(g.last).toMatchObject({ type: 'dig', stoppedBy: 'A' });
  });

  it('digging the treasure finds it: the finder 1st, everyone else shares 2nd; the board and every tip shown', () => {
    const g = fresh(['A', 'B', 'C']);
    park(g, 'A', g.treasure);
    const events = g.dig('A', g.treasure);
    expect(kz(events)).toEqual([{ type: 'dig', playerId: 'A', cell: g.treasure, found: true, stoppedBy: null, auto: false }]);
    expect(events.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect([g.over, g.found, g.winners(), g.losers()]).toEqual([true, true, ['A'], ['B', 'C']]);
    expect([g.placeOf('A'), g.placeOf('B'), g.placeOf('C')]).toEqual([1, 2, 2]);
    expect(said(g, events)).toEqual([['over', 'A dug and found the khazana! 💰']]);
    const v = view(g, 'B');
    expect(v.treasure).toBe(g.treasure);
    expect(Object.keys(v.tips!).sort()).toEqual(['A', 'B', 'C']);
    expect([v.over, v.winner, v.turnId, v.places]).toEqual([true, 'A', null, { A: 1, B: 2, C: 2 }]);
    expect(khazanaModule.tallies(g, 'A')).toEqual({ asks: 0, digs: 1, found: 1 });
    expect(err(() => g.dig('B', g.treasure))).toBe('The game is over');
    expect(khazanaModule.inPlay(g, 'A')).toBe(false);
  });
});

describe('Khazana endings and leaving', () => {
  it('2 players: a leaver loses and the other wins; the leaver places 2nd', () => {
    const g = fresh();
    const events = g.leave('B');
    expect([g.over, g.walkout, g.winners(), g.losers()]).toEqual([true, true, ['A'], ['B']]);
    expect([g.placeOf('A'), g.placeOf('B')]).toEqual([1, 2]);
    expect(said(g, events)).toEqual([['over', 'Game over. A wins 🎉']]);
  });

  it('3 players: the leaver is out of turns and their tip goes public for the other players; one left wins', () => {
    const g = fresh(['A', 'B', 'C']);
    const before = khazanaModule.turnKey(g);
    expect(g.leave('A')).toEqual([]);
    expect(khazanaModule.turnKey(g)).not.toBe(before);
    expect(g.turnId).toBe('B');
    const v = view(g, 'C');
    expect(v.tips).toEqual({ A: { id: g.tipOf.A, text: expect.any(String) } });
    expect(v.myTip?.id).toBe(g.tipOf.C);
    expect(Object.keys(v.jeeps).sort()).toEqual(['B', 'C']);
    expect(khazanaModule.inPlay(g, 'A')).toBe(false);
    expect(err(() => g.ask('A', 0, 'B'))).toBe("You're not playing this game");
    // a leaver's tip still counts at a dig
    const c = Array.from({ length: CELLS }, (_, x) => x).find((x) => allows(g, 'B', x) && allows(g, 'C', x) && !allows(g, 'A', x));
    if (c !== undefined) {
      park(g, 'B', c);
      g.dig('B', c);
      expect(g.last).toMatchObject({ found: false, stoppedBy: 'A' });
      expect(g.markOf('A', c)?.kind).toBe('no');
      g.step = 'act';
    }
    g.leave('C');
    expect([g.over, g.winners(), g.losers().sort()]).toEqual([true, ['B'], ['A', 'C']]);
    expect([g.placeOf('B'), g.placeOf('A'), g.placeOf('C')]).toEqual([1, 2, 2]);
  });

  it('a leaver after the others stayed places below them; a leave mid-leak hands the turn on', () => {
    const g = fresh(['A', 'B', 'C']);
    const c = nearCell(g, 'A', 'B', false)!;
    g.ask('A', c, 'B');
    expect(g.step).toBe('leak');
    g.leave('A');
    expect([g.turnId, g.step]).toEqual(['B', 'act']);
    park(g, 'B', g.treasure);
    g.dig('B', g.treasure);
    expect([g.placeOf('B'), g.placeOf('C'), g.placeOf('A')]).toEqual([1, 2, 3]);
  });

  it('a kick leaving one player stops the game with no winner', () => {
    const g = fresh();
    g.removePlayer('B');
    expect([g.over, g.aborted, g.winners(), g.losers(), g.placeOf('A')]).toEqual([true, true, [], [], null]);
    expect(said(g, [{ kind: 'gameOver', loserId: null }])).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
  });

  it(`after ${KHAZANA_ROUNDS} rounds with no find the game ends with no winner: everyone still in shares 1st`, () => {
    const g = fresh(['A', 'B', 'C']);
    g.leave('C');
    g.turns.A = KHAZANA_ROUNDS - 1;
    g.turns.B = KHAZANA_ROUNDS;
    const c = nearCell(g, 'A', 'B', true)!;
    const events = g.ask('A', c, 'B');
    expect([g.over, g.capped, g.winners(), g.losers()]).toEqual([true, true, [], ['C']]);
    expect([g.placeOf('A'), g.placeOf('B'), g.placeOf('C')]).toEqual([1, 1, 2]);
    expect(said(g, events).at(-1)).toEqual(['over', `Game over. Nobody found the khazana in ${KHAZANA_ROUNDS} rounds`]);
  });

  it('closed with only bots left: those still in share 1st, nobody wins', () => {
    const g = fresh(['A', 'B', 'C']);
    g.leave('A');
    g.close();
    expect([g.over, g.closed, g.winners(), g.placeOf('B'), g.placeOf('A')]).toEqual([true, true, [], 1, null]);
    expect(said(g, [{ kind: 'gameOver', loserId: null }])).toEqual([['over', 'Game over. Only bots are left playing']]);
  });

  it('Play again: the worst last place starts', () => {
    const seat = (id: string, lastPlace: number | null) => ({ id, userId: null, name: id, bot: false, host: false, lastPlace });
    const g = fresh(['A', 'B', 'C']);
    khazanaModule.onStart!(g, [seat('A', 1), seat('B', 2), seat('C', null)]);
    expect([g.turnId, g.starter]).toEqual(['B', 'B']);
  });
});

describe('Khazana secrecy and the helper', () => {
  /** plays a few seeded bot moves so there are marks on the board */
  const played = (players: string[], seed: number, opts: Record<string, string | number | boolean> = {}) => {
    const g = fresh(players, opts, seed);
    const r = mulberry32(seed);
    for (let i = 0; i < 6 && !g.over; i++) {
      const id = g.turnId!;
      khazanaModule.move(g, id, khazanaModule.botMove(g, id, 'normal', r));
    }
    return g;
  };

  it('a seated player sees only their own tip; nothing in their view depends on anyone else\'s tip or the treasure', () => {
    let checked = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const g = played(['A', 'B', 'C'], seed);
      if (g.over) continue;
      const v = view(g, 'A');
      expect(v.myTip?.id).toBe(g.tipOf.A);
      expect([v.tips, v.treasure]).toEqual([null, null]);
      // swap B's tip for another pool tip that fits all of B's marks: A's view stays the same
      const marksB = g.marks.filter((m) => m.playerId === 'B');
      const other = g.pool.find((id) => ![g.tipOf.A, g.tipOf.B, g.tipOf.C].includes(id) && marksB.every((m) => tipAllows(g.map, id, m.cell) === (m.kind === 'yes')));
      if (!other) continue;
      const real = { tip: g.tipOf.B, treasure: g.treasure };
      g.tipOf.B = other;
      (g as { treasure: number }).treasure = (real.treasure + 1) % CELLS;
      expect(view(g, 'A')).toEqual(v);
      g.tipOf.B = real.tip;
      (g as { treasure: number }).treasure = real.treasure;
      checked++;
    }
    expect(checked).toBeGreaterThan(3);
  });

  it('watchers: no tip of their own; casual watchers see a leaver\'s public tip, staked watchers (watchView) none until the end', () => {
    const g = fresh(['A', 'B', 'C']);
    const w = view(g, 'X', false);
    expect([w.myTip, w.tips, w.possible, w.treasure]).toEqual([null, null, null, null]);
    expect(view(g, 'A', false).myTip).toBeNull();
    g.leave('C');
    expect(Object.keys(view(g, 'X', false).tips!)).toEqual(['C']);
    const s = (khazanaModule.watchView!(g) as { khazana: KhazanaView }).khazana;
    expect([s.myTip, s.tips, s.possible, s.treasure]).toEqual([null, null, null, null]);
    park(g, 'A', g.treasure);
    g.dig('A', g.treasure);
    const end = (khazanaModule.watchView!(g) as { khazana: KhazanaView }).khazana;
    expect(Object.keys(end.tips!).sort()).toEqual(['A', 'B', 'C']);
    expect(end.treasure).toBe(g.treasure);
  });

  it('the helper: cells my tip allows, with no no-cube, where every rival still has a fitting tip; always holds the treasure', () => {
    for (let seed = 1; seed <= 15; seed++) {
      const g = played(['A', 'B', 'C', 'D'], seed);
      if (g.over) continue;
      for (const me of g.active()) {
        const p = view(g, me).possible!;
        expect(p).toContain(g.treasure);
        for (const c of p) {
          expect(allows(g, me, c)).toBe(true);
          expect(g.marks.some((m) => m.cell === c && m.kind === 'no')).toBe(false);
        }
      }
    }
    expect(view(fresh(['A', 'B'], { helper: false }), 'A').possible).toBeNull();
    expect(view(fresh(), 'X', false).possible).toBeNull();
  });
});

describe('Khazana moves and lines', () => {
  it('parses game:move payloads', () => {
    expect(parseKhazanaMove({ type: 'ask', cell: 3, of: 'B' })).toEqual({ type: 'ask', cell: 3, of: 'B', auto: false });
    expect(parseKhazanaMove({ type: 'ask', cell: 3, of: 'B', jeep: 4, auto: true })).toEqual({ type: 'ask', cell: 3, of: 'B', jeep: 4, auto: true });
    expect(parseKhazanaMove({ type: 'dig', cell: 3, jeep: null })).toEqual({ type: 'dig', cell: 3, auto: false });
    expect(parseKhazanaMove({ type: 'leak', cell: 0 })).toEqual({ type: 'leak', cell: 0, auto: false });
    expect(err(() => parseKhazanaMove({ type: 'ask', cell: 1.5, of: 'B' }))).toBe('Pick a cell on the map');
    expect(err(() => parseKhazanaMove({ type: 'ask', cell: 1 }))).toBe('Ask one of your rivals');
    expect(err(() => parseKhazanaMove({ type: 'dig', cell: 1, jeep: 'x' }))).toBe('Drive to a cell on the map');
    expect(err(() => parseKhazanaMove({ type: 'fly' }))).toBe('Invalid move');
    expect(err(() => parseKhazanaMove(null))).toBe('Invalid move');
  });

  it('a person\'s stand-in move is marked auto; a bot\'s own move never is', () => {
    const g = new KhazanaGame(['A', 'B'], cfg(), seeded(3), ['B']);
    g.turnId = 'A';
    const m = khazanaModule.botMove(g, 'A', 'hard', mulberry32(1)) as { auto: boolean };
    expect(m.auto).toBe(true);
    khazanaModule.move(g, 'A', m);
    expect(g.last?.auto).toBe(true);
    if (g.turnId === 'B' && !g.over) {
      khazanaModule.move(g, 'B', { ...(khazanaModule.botMove(g, 'B', 'hard', mulberry32(2)) as object), auto: true });
      expect(g.last?.auto).toBe(false);
    }
  });

  it('cells are named by landmark or terrain', () => {
    const g = fresh();
    const c = g.map.forts[0];
    park(g, 'A', c);
    if (g.tipOf.B && !g.markOf('B', c)) expect(said(g, g.ask('A', c, 'B'))[0]?.[1]).toMatch(/^A asked B about a fort: (yes|no)$/);
  });
});
