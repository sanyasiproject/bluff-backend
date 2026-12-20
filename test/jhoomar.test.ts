import { describe, expect, it } from 'vitest';
import { fallsOf, jhoomarLayout, posOf } from '../src/games/jhoomar/core.js';
import { JhoomarGame } from '../src/games/jhoomar/game.js';
import { jhoomarModule, parseJhoomarMove } from '../src/games/jhoomar/module.js';
import { mulberry32 } from '../src/rand.js';
import { JHOOMAR_GOLD, JHOOMAR_GRID, JHOOMAR_SNIPS, jhoomarFalls, jhoomarHanging, jhoomarLegal, type JhoomarBead, type JhoomarThread } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'jhoomar', opts });
const seeded = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const IDS = ['A', 'B', 'C', 'D', 'E'];
const game = (n: number, seed = 1, opts: Record<string, string> = {}) => new JhoomarGame(IDS.slice(0, n), cfg(opts), seeded(seed));

/** a hand-made chandelier: ceiling - 0 (A) - 1 (B) - 2 (gold), and ceiling - 3 (B) - 4 (A) */
function tiny(g: JhoomarGame): void {
  const beads: JhoomarBead[] = [0, 1, -1, 1, 0].map((owner, cell) => ({ cell, owner, alive: true }));
  const threads: JhoomarThread[] = [
    { a: -1, b: 0, alive: true },
    { a: 0, b: 1, alive: true },
    { a: 1, b: 2, alive: true },
    { a: -1, b: 3, alive: true },
    { a: 3, b: 4, alive: true },
  ];
  g.beads = beads;
  g.threads = threads;
}

describe('Jhoomar layout', () => {
  it.each([2, 3, 4, 5])('%i players: the lattice, gold and an equal share each, every bead hanging', (n) => {
    for (let seed = 1; seed <= 20; seed++) {
      const lay = jhoomarLayout(n, seeded(seed));
      const [cols, rows] = JHOOMAR_GRID[n];
      expect([lay.cols, lay.rows]).toEqual([cols, rows]);
      expect(lay.beads.map((b) => b.cell)).toEqual(Array.from({ length: cols * rows }, (_, i) => i));
      expect(lay.beads.filter((b) => b.owner < 0).length).toBe(JHOOMAR_GOLD[n]);
      const each = (cols * rows - JHOOMAR_GOLD[n]) / n;
      for (let s = 0; s < n; s++) expect(lay.beads.filter((b) => b.owner === s).length).toBe(each);
      expect(jhoomarHanging(lay.beads, lay.threads).every(Boolean)).toBe(true);
      // threads join lattice neighbours, or the ceiling to the top row
      for (const t of lay.threads) {
        if (t.a < 0) expect(t.b).toBeLessThan(cols);
        else expect([1, cols]).toContain(t.b - t.a);
      }
    }
  });

  it('2 and 4 players: a mirror image swaps the seats of each pair', () => {
    for (const n of [2, 4]) {
      const lay = jhoomarLayout(n, seeded(n * 7));
      const mir = (c: number) => Math.floor(c / lay.cols) * lay.cols + (lay.cols - 1 - (c % lay.cols));
      for (const b of lay.beads) {
        const o = lay.beads[mir(b.cell)].owner;
        expect(o).toBe(b.owner < 0 ? -1 : b.owner ^ 1);
      }
    }
  });

  it('the fast falls match the shared helper', () => {
    const lay = jhoomarLayout(3, seeded(5));
    const p = posOf(lay.beads, lay.threads);
    lay.threads.forEach((_, k) => expect(fallsOf(p, k)).toEqual(jhoomarFalls(lay.beads, lay.threads, k)));
  });
});

describe('Jhoomar snips', () => {
  it('a snip drops what no longer hangs: rival +1, gold +2, own beads lost; dead threads go too', () => {
    const g = game(2);
    tiny(g);
    g.turnId = 'A';
    // A snips ceiling-0: 0 (A, lost), 1 (B, +1), 2 (gold, +2) fall
    const ev = g.snip('A', 0);
    expect(ev[0]).toMatchObject({ kind: 'jhoomar', ev: { type: 'snip', fell: [0, 1, 2], gained: 3, lost: 1 } });
    expect(g.basket.A).toBe(3);
    expect(g.threads.slice(0, 3).every((t) => !t.alive)).toBe(true);
    expect(g.snips.A).toBe(JHOOMAR_SNIPS[2] - 1);
    // score: basket + own beads still hanging (bead 4)
    expect(g.scoreOf('A')).toBe(4);
    expect(g.scoreOf('B')).toBe(1);
    expect(g.turnId).toBe('B');
  });

  it('refuses snips out of turn, on dead threads and away from your beads', () => {
    const g = game(2);
    tiny(g);
    g.turnId = 'A';
    expect(() => g.snip('B', 1)).toThrow('Not your turn');
    expect(() => g.snip('A', 3)).toThrow('touching one of your beads');
    expect(() => g.snip('A', 9)).toThrow('already cut');
    expect(jhoomarLegal(g.beads, g.threads, 0)).toEqual([0, 1, 4]);
    expect(g.view('A').legal).toEqual([0, 1, 4]);
    expect(g.view('B').legal).toEqual([]);
  });

  it('a player with no snips left is skipped; the game ends when nobody can snip', () => {
    const g = game(2);
    tiny(g);
    g.turnId = 'A';
    g.snips.B = 0;
    g.snip('A', 4);
    // B has no snips: A again
    expect(g.turnId).toBe('A');
    g.snips.A = 1;
    g.snip('A', 1);
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(g.scoreOf('A') >= g.scoreOf('B') ? ['A'] : ['B']);
  });

  it('a leaver on turn when nobody else can snip ends the game; equal scores share first', () => {
    const g = game(3);
    tiny(g);
    g.turnId = 'C';
    g.snips.A = 0;
    g.snips.B = 0;
    g.basket.A = 1;
    g.basket.B = 1;
    g.leave('C');
    expect(g.over).toBe(true);
    // A and B: one basket point and two hanging beads each
    expect(g.winners()).toEqual(['A', 'B']);
    expect(g.view('A').places).toEqual({ A: 1, B: 1, C: 3 });
  });

  it('places: ties share, leavers after the players still in', () => {
    const g = game(3, 2);
    g.leave('B');
    g.close();
    expect(g.over).toBe(true);
    const v = g.view('A');
    expect(v.places.B).toBe(3);
    const tie = game(2, 3);
    tie.basket.A = 0;
    tie.basket.B = 0;
    tie.close();
    // the mirrored layout gives the same beads each
    expect(tie.placeOf('A')).toBe(1);
    expect(tie.placeOf('B')).toBe(1);
  });

  it('a kick that leaves one player stops the game with no winner', () => {
    const g = game(2);
    g.removePlayer('B');
    expect(g.over && g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
  });

  it('a leaver on turn hands the turn on', () => {
    const g = game(3, 4);
    const on = g.turnId!;
    g.leave(on);
    expect(g.turnId).not.toBe(on);
    expect(g.view('A').out).toEqual([on]);
  });

  it('Play again: the worst last place starts', () => {
    const g = game(3, 5);
    jhoomarModule.onStart!(g, IDS.slice(0, 3).map((id, i) => ({ id, userId: null, name: id, bot: false, host: i === 0, lastPlace: i === 1 ? 3 : 1 })));
    expect(g.turnId).toBe('B');
  });
});

describe('Jhoomar Last cut', () => {
  it('only with two players: no snip limit, +1 a cut, no hanging points', () => {
    expect(game(3, 1, { duel: 'lastcut' }).duel).toBe('score');
    const g = game(2, 1, { duel: 'lastcut' });
    expect(g.duel).toBe('lastcut');
    tiny(g);
    g.turnId = 'A';
    g.snip('A', 0);
    expect(g.basket.A).toBe(1);
    expect(g.scoreOf('A')).toBe(1);
    expect(g.view('A').snipsLeft).toBeNull();
  });

  it('a player who cannot snip on their turn loses: the last cutter is first', () => {
    const g = game(2, 1, { duel: 'lastcut' });
    tiny(g);
    g.turnId = 'A';
    g.snip('A', 0);
    // B: only bead 3 left (thread 3); A: bead 4 (thread 4)
    g.snip('B', 3);
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['B']);
    expect(g.placeOf('A')).toBe(2);
  });
});

describe('Jhoomar moves', () => {
  it('parses snips and refuses anything else', () => {
    expect(parseJhoomarMove({ type: 'snip', thread: 3 })).toEqual({ type: 'snip', thread: 3, auto: false });
    expect(() => parseJhoomarMove({ type: 'cut', thread: 3 })).toThrow('Invalid move');
    expect(() => parseJhoomarMove({ type: 'snip', thread: 'x' })).toThrow('Pick a thread');
  });

  it('a stand-in is marked auto for people, never for bots', () => {
    const g = new JhoomarGame(['A', 'B'], cfg(), seeded(9), ['B']);
    const a = g.turnId!;
    const m = jhoomarModule.botMove(g, a, 'hard', Math.random) as { auto: boolean };
    expect(m.auto).toBe(a === 'A');
  });

  it('announces snips and the result', () => {
    const g = game(2);
    tiny(g);
    g.turnId = 'A';
    const [e] = g.snip('A', 0);
    expect(jhoomarModule.describe(g, e, (id) => id ?? '?')).toEqual(['play', 'A snipped a thread: 3 beads fell, +3 for A, A lost 1 bead']);
    const [e2] = g.snip('B', 4);
    expect(jhoomarModule.describe(g, e2, (id) => id ?? '?')![1]).toBe('B snipped a thread: 1 bead fell, +1 for B');
  });
});

describe('Jhoomar 2v2', () => {
  const tcfg = (teams: boolean) => parseConfig({ decks: 1, bluffRule: 'one', game: 'jhoomar', teams });
  const game4 = (teams = true, seed = 1) => new JhoomarGame(IDS.slice(0, 4), tcfg(teams), seeded(seed));
  const over = (g: JhoomarGame) => jhoomarModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '?');
  /** beads and threads by hand: owners are team colours in 2v2 */
  function hang(g: JhoomarGame, owners: number[], threads: [number, number][]): void {
    g.beads = owners.map((owner, cell) => ({ cell, owner, alive: true }));
    g.threads = threads.map(([a, b]) => ({ a, b, alive: true }));
  }

  it('teams are [[o0, o2], [o1, o3]]; the 4-player lattice is recoloured one colour per team', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const g = game4(true, seed);
      expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
      const [cols, rows] = JHOOMAR_GRID[4];
      expect(g.beads).toHaveLength(cols * rows);
      expect(g.beads.filter((b) => b.owner < 0)).toHaveLength(JHOOMAR_GOLD[4]);
      expect(g.beads.filter((b) => b.owner === 0)).toHaveLength(18);
      expect(g.beads.filter((b) => b.owner === 1)).toHaveLength(18);
      expect(g.beads.every((b) => b.owner <= 1)).toBe(true);
      // the same lattice as solo, recoloured
      const solo = game4(false, seed);
      expect(g.beads.map((b) => (b.owner < 0 ? -1 : b.owner))).toEqual(solo.beads.map((b) => (b.owner < 0 ? -1 : b.owner % 2)));
      expect(g.threads).toEqual(solo.threads);
      expect(g.snips).toEqual({ A: JHOOMAR_SNIPS[4], B: JHOOMAR_SNIPS[4], C: JHOOMAR_SNIPS[4], D: JHOOMAR_SNIPS[4] });
    }
  });

  it('either partner snips by any team bead; the partner’s beads fall as your own (lost), rivals +1, gold +2', () => {
    const g = game4();
    tiny(g);
    // tiny's owners read as team colours: 0 and 4 team 0, 1 and 3 team 1, 2 gold
    g.turnId = 'C';
    expect(g.legalFor('C')).toEqual([0, 1, 4]);
    expect(g.legalFor('A')).toEqual([0, 1, 4]);
    expect(g.legalFor('B')).toEqual([1, 2, 3, 4]);
    g.snip('C', 0);
    expect(g.basket.C).toBe(3);
    expect(g.stats.get('C')!.tallies!.lost).toBe(1);
    expect(g.turnId).toBe('D');
  });

  it('scores are pooled: both baskets plus the team’s beads still hanging; ownScores is the basket', () => {
    const g = game4();
    tiny(g);
    g.basket.A = 2;
    g.basket.C = 1;
    g.basket.B = 4;
    const v = g.view('A');
    // team 0: 2 + 1 + beads 0 and 4 hanging; team 1: 4 + beads 1 and 3
    expect(v.teamScores).toEqual([5, 6]);
    expect(v.scores).toEqual({ A: 5, B: 6, C: 5, D: 6 });
    expect(v.ownScores).toEqual({ A: 2, B: 4, C: 1, D: 0 });
    expect(v.hanging).toEqual({ A: 2, B: 2, C: 2, D: 2 });
    expect(v.teams).toEqual([['A', 'C'], ['B', 'D']]);
  });

  it('the end: both partners win, places 1 and 2; the line names both', () => {
    const g = game4();
    // A team bead up top, a B team bead under it
    hang(g, [0, 1], [[-1, 0], [0, 1]]);
    Object.assign(g.snips, { A: 1, B: 1, C: 0, D: 0 });
    g.turnId = 'A';
    g.snip('A', 1);
    expect(g.over).toBe(true);
    expect(g.view('A').teamScores).toEqual([2, 0]);
    expect(g.winners()).toEqual(['A', 'C']);
    expect(g.view('B').places).toEqual({ A: 1, B: 2, C: 1, D: 2 });
    expect(g.places.slice(0, 2)).toEqual(['A', 'C']);
    expect(g.losers()).toEqual(['B', 'D']);
    expect(over(g)).toEqual(['over', 'Game over. A and C win with 2 points 🎉']);
  });

  it('a tie makes everyone 1st', () => {
    const g = game4();
    hang(g, [0, 1], [[-1, 0], [-1, 1]]);
    Object.assign(g.snips, { A: 1, B: 1, C: 0, D: 0 });
    g.turnId = 'A';
    g.snip('A', 0);
    g.snip('B', 1);
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['A', 'C', 'B', 'D']);
    expect(g.view('A').places).toEqual({ A: 1, B: 1, C: 1, D: 1 });
    expect(over(g)).toEqual(['over', 'Game over. Both teams tie with 0 points 🤝']);
  });

  it('a leaver’s partner plays on (their basket stays in the pool); a team fully gone is a walk-out', () => {
    const g = game4(true, 3);
    g.basket.C = 4;
    g.turnId = 'C';
    g.leave('C');
    expect(g.over).toBe(false);
    expect(g.turnId).toBe('D');
    expect(g.view('B').teamScores![0]).toBe(4 + g.hangingOf('A'));
    g.leave('A');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['B', 'D']);
    expect(g.view('B').places).toEqual({ A: 2, B: 1, C: 2, D: 1 });
    expect(g.places).toEqual(['B', 'D', 'A', 'C']);
    expect(over(g)).toEqual(['over', 'Game over. B and D win 🎉']);
  });

  it('a kick that empties a team stops the game with no winner', () => {
    const g = game4();
    g.removePlayer('B');
    expect(g.over).toBe(false);
    g.removePlayer('D');
    expect(g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
    expect(g.placeOf('A')).toBeNull();
  });

  it('teams off with 4 players: seat colours and solo scores as before', () => {
    const g = game4(false);
    expect(g.teams).toBeNull();
    expect(new Set(g.beads.filter((b) => b.owner >= 0).map((b) => b.owner))).toEqual(new Set([0, 1, 2, 3]));
    tiny(g);
    g.turnId = 'C';
    // C (seat 2) has no bead in tiny
    expect(g.legalFor('C')).toEqual([]);
    const v = g.view('A');
    expect(v.teams).toBeNull();
    expect(v.teamScores).toBeNull();
    expect(v.ownScores).toBeNull();
    expect(v.scores).toEqual({ A: 2, B: 2, C: 0, D: 0 });
  });
});
