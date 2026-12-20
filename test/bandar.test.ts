import { describe, expect, it } from 'vitest';
import { BandarGame } from '../src/games/bandar/game.js';
import { bandarModule } from '../src/games/bandar/module.js';
import { mulberry32 } from '../src/rand.js';
import { BANDAR_LOCK_MS, bandarYard, gridKing, type BandarView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'bandar', opts: {} });
const at = (r: number, c: number, size = 9) => r * size + c;
const STAY = 4;
const RIGHT = 5;
const LEFT = 3;
const UP = 1;

/** a game on a clock that only moves when told */
function game(n = 2, bots: string[] = []) {
  let t = 1_000_000;
  const r = mulberry32(42);
  const ids = Array.from({ length: n }, (_, i) => `P${i}`);
  const g = new BandarGame(ids, cfg(), (m) => Math.floor(r() * m), bots, r, () => t);
  return { g, ids, tick: (ms: number) => (t += ms) };
}

/** puts kids, monkeys (home: homes[j % 6] unless given) and mangoes exactly where a test wants them */
function place(g: BandarGame, s: { kids?: number[]; monkeys?: (number | [number, number])[]; mango?: number[]; mangoes?: number[] }) {
  if (s.kids) s.kids.forEach((c, i) => (g.kids[i].cell = c));
  if (s.mangoes) s.mangoes.forEach((m, i) => (g.kids[i].mangoes = m));
  if (s.monkeys) g.monkeys = s.monkeys.map((m, j) => (Array.isArray(m) ? { cell: m[0], home: m[1], pinned: 0 } : { cell: m, home: g.homes[j % 6], pinned: 0 }));
  if (s.mango) {
    g.mango.fill(false);
    for (const c of s.mango) g.mango[c] = true;
  }
}

/** nine mangoes in the bottom corners, far from the action, so the top-up adds none */
const FAR = [at(7, 0), at(7, 1), at(8, 0), at(8, 1), at(8, 2), at(7, 7), at(7, 8), at(8, 7), at(8, 8)];
const lockAll = (g: BandarGame, ids: string[], moves: number[], bananas: boolean[] = []) => ids.flatMap((id, i) => g.lock(id, moves[i], bananas[i] === true));
const view = (g: BandarGame, id: string, seated = true): BandarView => (bandarModule.view(g, id, seated) as { bandar: BandarView }).bandar;

describe('Bandar Aaya! setup', () => {
  it('starts kids at their gates, players + 1 monkeys at the homes and 2n + 5 mangoes on free cells', () => {
    for (const n of [2, 3, 4, 5]) {
      const { g } = game(n);
      const yard = bandarYard(n);
      expect(g.size).toBe(yard.size);
      expect(g.kids.map((k) => k.cell)).toEqual(yard.gates);
      expect(g.kids.every((k) => k.banana && k.mangoes === 0)).toBe(true);
      expect(g.monkeys.map((m) => m.cell)).toEqual(yard.homes.slice(0, n + 1));
      const cells = g.mango.flatMap((m, i) => (m ? [i] : []));
      expect(cells).toHaveLength(2 * n + 5);
      for (const c of cells) {
        expect(yard.trees[c]).toBe(false);
        expect(yard.gates.includes(c)).toBe(false);
        expect(g.monkeys.some((m) => m.cell === c)).toBe(false);
      }
    }
  });

  it('refuses moves off the yard or into a tree, and a second lock', () => {
    const { g, ids } = game();
    place(g, { kids: [at(8, 4), at(1, 2)] });
    expect(() => g.lock(ids[0], 7, false)).toThrow("You can't go there");
    expect(() => g.lock(ids[1], 7, false)).toThrow("You can't go there");
    expect(() => bandarModule.move(g, ids[0], { type: 'lock', move: 9 })).toThrow();
    expect(() => bandarModule.move(g, ids[0], { type: 'jump', move: 1 })).toThrow('Invalid move');
    g.lock(ids[0], STAY, false);
    expect(() => g.lock(ids[0], UP, false)).toThrow('Already locked');
  });
});

describe('Bandar Aaya! a round, step by step', () => {
  it('a monkey takes one straight step toward its nearest kid', () => {
    const { g, ids } = game();
    place(g, { kids: [at(0, 3), at(8, 8)], monkeys: [at(0, 0)], mango: FAR });
    lockAll(g, ids, [STAY, STAY]);
    expect(g.monkeys[0].cell).toBe(at(0, 1));
  });

  it('a kid stepping onto a monkey is caught and that monkey climbs home', () => {
    const { g, ids } = game();
    place(g, { kids: [at(1, 0), at(8, 8)], monkeys: [[at(1, 1), at(3, 4)]], mango: FAR, mangoes: [2, 0] });
    lockAll(g, ids, [RIGHT, STAY]);
    expect(g.monkeys[0].cell).toBe(at(3, 4));
    expect(g.kids[0].cell).toBe(g.gates[0]);
    expect(g.kids[0].mangoes).toBe(0);
    expect(g.last!.caught).toEqual({ P0: 2 });
  });

  it('a monkey landing on a kid snatches 3 mangoes, scatters them within 2 cells and the kid restarts at its gate', () => {
    const { g, ids } = game();
    place(g, { kids: [at(0, 0), at(8, 8)], monkeys: [[at(0, 1), at(3, 4)]], mango: FAR, mangoes: [5, 0] });
    lockAll(g, ids, [STAY, STAY]);
    expect(g.kids[0]).toMatchObject({ cell: g.gates[0], mangoes: 2 });
    expect(g.monkeys[0].cell).toBe(at(3, 4));
    const near = g.mango.flatMap((m, i) => (m && gridKing(9, i, at(0, 0)) <= 2 ? [i] : []));
    expect(near).toHaveLength(3);
    expect(near.includes(at(0, 0))).toBe(false);
    expect(view(g, ids[1]).scores).toEqual({ P0: 2, P1: 1 });
  });

  it('monkeys landing on one square squabble: all but the lowest index climb home', () => {
    const { g, ids } = game();
    place(g, { kids: [at(0, 4), at(8, 8)], monkeys: [[at(0, 2), at(3, 4)], [at(1, 3), at(5, 4)]], mango: FAR });
    lockAll(g, ids, [STAY, STAY]);
    expect(g.monkeys.map((m) => m.cell)).toEqual([at(0, 3), at(5, 4)]);
    expect(g.last!.squabbles).toBe(1);
  });

  it('a kid takes the mango it stands on; two kids on one mango: nobody', () => {
    const { g, ids } = game(3);
    place(g, { kids: [at(0, 0), at(0, 2), at(8, 8)], monkeys: [[at(4, 8), at(4, 8)]], mango: [at(0, 1), at(8, 7), ...FAR.slice(0, 9)] });
    lockAll(g, ids, [RIGHT, LEFT, LEFT]);
    expect(g.kids.map((k) => k.mangoes)).toEqual([0, 0, 1]);
    expect(g.mango[at(0, 1)]).toBe(true);
    expect(g.last!.picked).toEqual({ P2: 1 });
  });

  it('a banana pins monkeys within 4 cells for two monkey steps, once a game', () => {
    const { g, ids } = game();
    place(g, { kids: [at(0, 0), at(8, 8)], monkeys: [[at(0, 4), at(3, 4)], [at(6, 8), at(5, 4)]], mango: FAR });
    lockAll(g, ids, [STAY, STAY], [true, false]);
    expect(g.last!.bananas).toEqual(['P0']);
    expect(g.kids[0].banana).toBe(false);
    // the near one sat out this step; the far one (5 cells away) chased P1
    expect(g.monkeys[0]).toMatchObject({ cell: at(0, 4), pinned: 1 });
    expect(g.monkeys[1].cell).toBe(at(7, 8));
    expect(() => g.lock(ids[0], STAY, true)).toThrow('Your banana is already thrown');
    lockAll(g, ids, [STAY, LEFT]);
    expect(g.monkeys[0]).toMatchObject({ cell: at(0, 4), pinned: 0 });
    lockAll(g, ids, [STAY, STAY]);
    expect(g.monkeys[0].cell).toBe(at(0, 3));
  });

  it('a new monkey joins after rounds 4, 8, 12 and 16 while below 2 per player', () => {
    const { g, ids } = game(3);
    const counts: number[] = [];
    for (let r = 0; r < 20; r++) {
      lockAll(g, ids, ids.map((id) => (bandarModule.botMove(g, id, 'hard', Math.random) as { move: number }).move));
      counts.push(g.monkeys.length);
      expect(g.last!.newMonkey).toBe(r === 3 || r === 7);
    }
    expect(counts.slice(0, 4)).toEqual([4, 4, 4, 5]);
    expect(counts[7]).toBe(6);
    expect(counts[19]).toBe(6);
    expect(g.over).toBe(true);
  });

  it('tops the mangoes back up to 2n + 5 after every round', () => {
    const { g, ids } = game(2);
    place(g, { mango: [at(0, 0)] });
    lockAll(g, ids, [STAY, STAY]);
    expect(g.mango.filter(Boolean)).toHaveLength(9);
  });
});

describe('Bandar Aaya! lock-in, views and the end', () => {
  it('shows only who locked, my own lock to me, nothing to watchers', () => {
    const { g, ids } = game(3);
    g.lock(ids[0], UP, false);
    expect(view(g, ids[0]).myLock).toEqual({ move: UP, banana: false });
    expect(view(g, ids[1]).myLock).toBeNull();
    expect(view(g, ids[1]).lock.locked).toEqual(['P0']);
    expect(view(g, 'watcher', false).myLock).toBeNull();
    expect(JSON.stringify(view(g, ids[1]))).not.toContain('"move":1');
  });

  it('resolves at the deadline with stand-ins for anyone still choosing', () => {
    const { g, ids, tick } = game(3);
    g.lock(ids[0], STAY, false);
    const step = bandarModule.auto(g)!;
    expect(step.delayMs).toBe(BANDAR_LOCK_MS);
    tick(BANDAR_LOCK_MS);
    const events = step.run();
    expect(events.filter((e) => e.kind === 'bandar' && e.ev.type === 'lock' && e.ev.auto).length).toBe(2);
    expect(g.round).toBe(2);
    expect(Object.keys(g.last!.moves)).toEqual(ids);
  });

  it('bots lock on their own a little after the round opens', () => {
    const { g, ids } = game(2, ['P1']);
    const step = bandarModule.auto(g)!;
    expect(step.delayMs).toBeLessThan(BANDAR_LOCK_MS);
    step.run();
    expect(view(g, ids[0]).lock.locked).toEqual(['P1']);
    g.lock(ids[0], STAY, false);
    expect(g.round).toBe(2);
  });

  it('a leaver goes out, its kid leaves the yard; the last one in wins a walk-out', () => {
    const { g, ids } = game(3);
    g.lock(ids[1], STAY, false);
    g.lock(ids[2], STAY, false);
    g.leave(ids[0]);
    // the two still in had locked: the round played without the leaver
    expect(g.round).toBe(2);
    expect(g.kids[0].cell).toBe(-1);
    expect(view(g, ids[1]).out).toEqual(['P0']);
    expect(() => g.lock(ids[0], STAY, false)).toThrow("You're not playing this game");
    g.leave(ids[1]);
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['P2']);
    expect(g.losers()).toEqual(['P0', 'P1']);
  });

  it('a kick down to one player stops the game with no winner', () => {
    const { g, ids } = game(2);
    g.removePlayer(ids[1]);
    expect(g.over && g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
  });

  it('most mangoes after 20 rounds wins; equal scores share a place', () => {
    const { g, ids } = game(3);
    for (let r = 0; r < 19; r++) lockAll(g, ids, [STAY, STAY, STAY]);
    place(g, { kids: [at(0, 0), at(0, 8), at(8, 8)], monkeys: [[at(4, 0), at(4, 0)]], mango: FAR.slice(0, 2), mangoes: [4, 4, 1] });
    lockAll(g, ids, [STAY, STAY, STAY]);
    expect(g.over).toBe(true);
    expect(g.moves).toBe(20);
    expect(g.winners()).toEqual(['P0', 'P1']);
    const v = view(g, ids[2]);
    expect(v.places).toEqual({ P0: 1, P1: 1, P2: 3 });
    expect(v.winnerIds).toEqual(['P0', 'P1']);
    expect(g.losers()).toEqual(['P2']);
    expect(bandarModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '')).toEqual(['over', 'Game over. P0 and P1 win 🎉']);
  });
});

describe('Bandar Aaya! 2v2 (pooled mangoes; a partner can play decoy)', () => {
  const teamCfg = (teams = true) => parseConfig({ decks: 1, bluffRule: 'one', game: 'bandar', teams, opts: {} });
  const a = (r: number, c: number) => at(r, c, 11);
  /** 4 players on the 11 x 11 yard: P0 & P2 against P1 & P3 */
  function duo(teams = true) {
    const r = mulberry32(42);
    const ids = ['P0', 'P1', 'P2', 'P3'];
    const g = new BandarGame(ids, teamCfg(teams), (m) => Math.floor(r() * m), [], r, () => 1_000_000);
    return { g, ids };
  }
  const corners = () => [a(0, 0), a(0, 10), a(10, 0), a(10, 10)];
  const said = (g: BandarGame) => bandarModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '');

  it('teams are seats 0 & 2 against 1 & 3; scores pool by team, own mangoes stay apart', () => {
    const { g, ids } = duo();
    expect(g.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    place(g, { kids: corners(), monkeys: [[a(4, 4), a(4, 4)]], mango: [a(1, 4)], mangoes: [2, 1, 3, 0] });
    lockAll(g, ids, [STAY, STAY, STAY, STAY]);
    const v = view(g, 'P1');
    expect(v.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    expect(v.teamScores).toEqual([5, 1]);
    expect(v.ownScores).toEqual({ P0: 2, P1: 1, P2: 3, P3: 0 });
    expect(v.scores).toEqual({ P0: 5, P1: 1, P2: 5, P3: 1 });
  });

  it('no rule changes: partners on one mango take nothing; a monkey chases the nearest kid, so a partner can lure it away', () => {
    const { g, ids } = duo();
    place(g, { kids: [a(0, 0), a(10, 10), a(0, 2), a(10, 6)], monkeys: [[a(6, 7), a(6, 7)]], mango: [a(0, 1)] });
    lockAll(g, ids, [RIGHT, STAY, LEFT, STAY]);
    expect(g.kids.map((k) => k.mangoes)).toEqual([0, 0, 0, 0]);
    expect(g.mango[a(0, 1)]).toBe(true);
    // P0 carries more, so at equal distance the monkey wants P0; P2 steps closer and draws it off
    place(g, { kids: [a(0, 0), a(10, 10), a(0, 6), a(10, 6)], monkeys: [[a(0, 3), a(0, 3)]], mango: [a(1, 9)], mangoes: [5, 0, 0, 0] });
    lockAll(g, ids, [STAY, STAY, LEFT, STAY]);
    expect(g.monkeys[0].cell).toBe(a(0, 4));
  });

  it('after 20 rounds the team with more mangoes wins together; equal teams tie', () => {
    for (const [own, line, places] of [
      [[4, 1, 0, 2], 'P0 and P2 win with 4 mangoes 🥭', { P0: 1, P2: 1, P1: 2, P3: 2 }],
      [[2, 1, 1, 2], 'Game over. Both teams tie with 3 mangoes 🤝', { P0: 1, P1: 1, P2: 1, P3: 1 }],
    ] as const) {
      const { g, ids } = duo();
      for (let r = 0; r < 19; r++) lockAll(g, ids, [STAY, STAY, STAY, STAY]);
      place(g, { kids: corners(), monkeys: [[a(4, 4), a(4, 4)]], mango: [a(1, 4)], mangoes: [...own] });
      lockAll(g, ids, [STAY, STAY, STAY, STAY]);
      expect(g.over).toBe(true);
      const v = view(g, 'P1');
      expect(v.places).toEqual(places);
      expect(said(g)).toEqual(['over', line]);
      if (own[0] === 4) {
        expect(v.winnerIds).toEqual(['P0', 'P2']);
        expect(g.losers()).toEqual(['P1', 'P3']);
        expect(g.places).toEqual(['P0', 'P2', 'P3', 'P1']);
      } else expect(g.winners()).toEqual(['P0', 'P2', 'P1', 'P3']);
    }
  });

  it("a leaver's partner plays on; a whole team gone is a walk-out; a kick that empties a team stops the game", () => {
    const { g, ids } = duo();
    g.leave('P1');
    expect(g.over).toBe(false);
    expect(g.kids[1].cell).toBe(-1);
    lockAll(g, ['P0', 'P2', 'P3'], [STAY, STAY, STAY]);
    expect(g.round).toBe(2);
    g.leave('P3');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['P0', 'P2']);
    expect(view(g, ids[0]).places).toEqual({ P0: 1, P2: 1, P1: 2, P3: 2 });
    expect(said(g)).toEqual(['over', 'Game over. P0 and P2 win 🎉']);
    const k = duo().g;
    k.leave('P0');
    k.removePlayer('P2');
    expect(k.over && k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(said(k)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('teams off with 4 players plays solo as before', () => {
    const { g, ids } = duo(false);
    expect(g.teams).toBeNull();
    place(g, { kids: corners(), monkeys: [[a(4, 4), a(4, 4)]], mango: [a(1, 4)], mangoes: [2, 1, 3, 0] });
    lockAll(g, ids, [STAY, STAY, STAY, STAY]);
    const v = view(g, 'P1');
    expect([v.teams, v.teamScores, v.ownScores]).toEqual([null, null, null]);
    expect(v.scores).toEqual({ P0: 2, P1: 1, P2: 3, P3: 0 });
    g.leave('P1');
    g.leave('P3');
    expect(g.over).toBe(false);
  });
});
