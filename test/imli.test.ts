import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/imli/brain.js';
import { imliDeal, ImliGame } from '../src/games/imli/game.js';
import { imliModule, parseImliMove } from '../src/games/imli/module.js';
import { mulberry32 } from '../src/rand.js';
import { IMLI_DEAL_MAX, IMLI_DEAL_MIN, IMLI_SETUP, imliSow } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (opts: Record<string, string> = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'imli', opts });
const seeded = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const ids = (n: number) => ['A', 'B', 'C', 'D', 'E'].slice(0, n);
/** a game with a set ring, A to move */
function setGame(n: number, pits: number[], opts: Record<string, string> = {}): ImliGame {
  const g = new ImliGame(ids(n), cfg(opts), seeded(1));
  g.pits = [...pits];
  g.startWith('A');
  return g;
}

describe('Imli Daana deal', () => {
  it.each([2, 3, 4, 5])('%i players: every pit 2..4 seeds, the setup total exactly', (n) => {
    for (let s = 1; s <= 50; s++) {
      const pits = imliDeal(n, seeded(s));
      const [count, total] = IMLI_SETUP[n];
      expect(pits).toHaveLength(count);
      expect(pits.reduce((a, b) => a + b, 0)).toBe(total);
      expect(pits.every((v) => v >= IMLI_DEAL_MIN && v <= IMLI_DEAL_MAX)).toBe(true);
    }
  });

  it('match plays one game per player; single plays one', () => {
    expect(new ImliGame(ids(3), cfg(), seeded(2)).games).toBe(3);
    expect(new ImliGame(ids(4), cfg({ games: 'single' }), seeded(2)).games).toBe(1);
    expect(() => new ImliGame(['A'], cfg(), seeded(2))).toThrow('2 to 5');
  });
});

describe('Imli Daana sowing', () => {
  it('sows clockwise; full pits pay a toll; the last seed captures a pit holding 1..4', () => {
    const g = setGame(3, [3, 5, 0, 2, 2, 2, 2, 2, 2]);
    g.kitty = 2;
    // 3 seeds from pit 0: pit 1 is full (toll), pit 2 gets one, the last lands on pit 3 (2 seeds): captures 3 + the kitty
    imliModule.move(g, 'A', { type: 'sow', pit: 0 });
    expect(g.pits).toEqual([0, 5, 1, 0, 2, 2, 2, 2, 2]);
    expect(g.banks.A).toBe(1 + 3 + 2);
    expect(g.kitty).toBe(0);
    expect(g.last).toMatchObject({ from: 0, land: 3, toll: 1, capture: 3, stray: false, kittyWon: 2 });
    expect(g.turnId).toBe('B');
  });

  it('a stray last seed goes to the rival with two players, into the kitty with more', () => {
    const two = setGame(2, [1, 0, 3, 3, 3, 3, 3]);
    imliModule.move(two, 'A', { type: 'sow', pit: 0 });
    expect([two.banks.A, two.banks.B, two.kitty]).toEqual([0, 1, 0]);
    const three = setGame(3, [1, 5, 3, 3, 3, 3, 3, 3, 3]);
    imliModule.move(three, 'A', { type: 'sow', pit: 0 });
    expect([three.banks.A, three.kitty, three.pits[1]]).toEqual([0, 1, 5]);
    expect(three.last).toMatchObject({ stray: true, capture: 0 });
  });

  it('matches imliSow on random play, and every sow removes a seed', () => {
    for (let s = 1; s <= 30; s++) {
      const r = mulberry32(s);
      const g = new ImliGame(ids(2 + (s % 4)), cfg({ games: 'single' }), seeded(s));
      while (!g.over) {
        const legal = g.pits.flatMap((v, i) => (v > 0 ? [i] : []));
        const pit = legal[Math.floor(r() * legal.length)];
        const before = g.pits.reduce((a, b) => a + b, 0);
        const want = imliSow(g.pits, pit, g.order.length, g.kitty);
        imliModule.move(g, g.turnId!, { type: 'sow', pit });
        if (!g.over) expect(g.pits).toEqual(want.pits);
        expect(want.pits.reduce((a, b) => a + b, 0)).toBeLessThan(before);
      }
      expect(g.view().pits.every((v) => v === 0)).toBe(true);
    }
  });

  it('refuses empty pits, other turns and bad payloads', () => {
    const g = setGame(2, [0, 3, 3, 3, 3, 4, 4]);
    expect(() => imliModule.move(g, 'A', { type: 'sow', pit: 0 })).toThrow('That pit is empty');
    expect(() => imliModule.move(g, 'B', { type: 'sow', pit: 1 })).toThrow('Not your turn');
    expect(() => imliModule.move(g, 'A', { type: 'sow', pit: 9 })).toThrow('Pick a pit on the ring');
    expect(() => parseImliMove({ type: 'grab', pit: 1 })).toThrow('Invalid move');
    expect(() => parseImliMove({ type: 'sow', pit: 'x' })).toThrow('Pick a pit on the ring');
  });
});

describe('Imli Daana match', () => {
  it('the ring empties, the kitty left is lost, the next game deals after a pause, first mover rotating', () => {
    const g = setGame(3, [0, 0, 0, 0, 0, 0, 0, 0, 1]);
    g.kitty = 3;
    const ev = imliModule.move(g, 'A', { type: 'sow', pit: 8 });
    expect(ev).toContainEqual({ kind: 'imli', ev: { type: 'gameEnd', game: 1, banks: { A: 0, B: 0, C: 0 }, lost: 4 } });
    expect([g.dealing, g.view().turnId, g.kitty]).toEqual([true, null, 0]);
    const step = imliModule.auto(g)!;
    expect(step.delayMs).toBeGreaterThan(0);
    step.run();
    expect([g.game, g.firstId, g.view().turnId, g.dealing]).toEqual([2, 'B', 'B', false]);
    expect(g.pits.reduce((a, b) => a + b, 0)).toBe(27);
  });

  it('scores add up across games; the last game ends the match with places and winners', () => {
    const g = setGame(2, [0, 0, 0, 0, 0, 1, 1]);
    imliModule.move(g, 'A', { type: 'sow', pit: 5 }); // captures 2
    expect(g.over).toBe(false);
    expect(g.dealing).toBe(true);
    imliModule.auto(g)!.run();
    expect(g.view().scores).toEqual({ A: 2, B: 0 });
    g.pits = [0, 0, 0, 0, 0, 0, 1];
    imliModule.move(g, 'B', { type: 'sow', pit: 6 }); // strays to A
    const v = g.view();
    expect([v.over, v.scores.A, v.scores.B, v.winnerIds, v.places]).toEqual([true, 3, 0, ['A'], { A: 1, B: 2 }]);
  });

  it('a leaver keeps their seeds, places last, and play skips them; one left wins', () => {
    const g = setGame(3, [3, 3, 3, 3, 3, 3, 3, 3, 3]);
    g.banks.B = 9;
    g.leave('B');
    expect(g.turnId).toBe('A');
    imliModule.move(g, 'A', { type: 'sow', pit: 0 });
    expect(g.turnId).toBe('C');
    g.leave('C');
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['A']);
    const v = g.view();
    expect(v.places).toEqual({ A: 1, C: 2, B: 3 });
    expect(v.scores.B).toBe(9);
    expect(v.out).toEqual(['B', 'C']);
  });

  it('Play again: the worst last place starts', () => {
    const g = new ImliGame(ids(3), cfg(), seeded(4));
    imliModule.onStart!(g, [{ id: 'A', userId: null, name: 'A', bot: false, host: true, lastPlace: 1 }, { id: 'B', userId: null, name: 'B', bot: false, host: false, lastPlace: 3 }, { id: 'C', userId: null, name: 'C', bot: false, host: false, lastPlace: 2 }]);
    expect([g.turnId, g.firstId]).toEqual(['B', 'B']);
  });
});

describe('Imli Daana 2v2', () => {
  const four = ['A', 'B', 'C', 'D'];
  const name = (id: string | null) => id ?? '?';
  /** a 2v2 table with a set ring, A to move */
  function teamGame(pits: number[] | null, games = 'single', teams = true): ImliGame {
    const g = new ImliGame(four, { ...cfg({ games }), teams }, seeded(1));
    if (pits) g.pits = [...pits];
    g.startWith('A');
    return g;
  }
  const ring = (k: Record<number, number>) => Array.from({ length: 10 }, (_, i) => k[i] ?? 0);

  it('partners sit opposite: turns alternate teams; banks pool by team; a stray seed goes to the kitty', () => {
    const g = teamGame(ring({ 0: 1, 2: 3, 5: 1, 7: 3 }));
    expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    const seen: string[] = [];
    // A strays into the kitty (pit 1 is empty)
    seen.push(g.turnId!);
    imliModule.move(g, 'A', { type: 'sow', pit: 0 });
    expect([g.kitty, g.banks.A]).toEqual([1, 0]);
    seen.push(g.turnId!);
    imliModule.move(g, 'B', { type: 'sow', pit: 2 }); // 3 seeds: pits 3, 4, the last on 5 (1 seed) captures 2 + the kitty
    seen.push(g.turnId!);
    expect(g.banks.B).toBe(3);
    g.banks.C = 4;
    const v = g.view();
    expect(seen).toEqual(['A', 'B', 'C']);
    expect(v).toMatchObject({ teams: [['A', 'C'], ['B', 'D']], teamScores: [4, 3], ownScores: { A: 0, B: 3, C: 4, D: 0 } });
    expect(v.scores).toEqual({ A: 4, C: 4, B: 3, D: 3 });
    expect(v.banks).toEqual({ A: 0, B: 3, C: 4, D: 0 });
  });

  it('a match plays 4 games, the first mover rotating; the team with more pooled seeds wins together', () => {
    const g = teamGame(ring({ 0: 1, 1: 1 }), 'match');
    expect(g.games).toBe(4);
    imliModule.move(g, 'A', { type: 'sow', pit: 0 }); // captures 2
    imliModule.auto(g)!.run();
    expect([g.game, g.firstId]).toEqual([2, 'B']);
    for (const [first, next] of [['B', 'C'], ['C', 'D']]) {
      g.pits = ring({ 9: 1 });
      imliModule.move(g, first, { type: 'sow', pit: 9 }); // strays
      imliModule.auto(g)!.run();
      expect(g.firstId).toBe(next);
    }
    g.pits = ring({ 9: 1 });
    imliModule.move(g, 'D', { type: 'sow', pit: 9 });
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['A', 'C']);
    const v = g.view();
    expect(v.places).toEqual({ A: 1, C: 1, B: 2, D: 2 });
    expect(g.places).toEqual(['A', 'C', 'B', 'D']);
    expect(imliModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. A and C win with 2 seeds 🎉']);
    expect(imliModule.describe(g, { kind: 'imli', ev: { type: 'gameEnd', game: 1, banks: { A: 2, B: 0, C: 1, D: 0 }, lost: 0 } }, name)).toEqual(['round', 'Game 1 done. A and C banked the most: 3 seeds']);
  });

  it('level teams tie: everyone is 1st', () => {
    const g = teamGame(ring({ 0: 1, 1: 1, 2: 1, 3: 1 }));
    imliModule.move(g, 'A', { type: 'sow', pit: 0 });
    imliModule.move(g, 'B', { type: 'sow', pit: 2 });
    expect(g.over).toBe(true);
    expect(g.view().teamScores).toEqual([2, 2]);
    expect(g.winners()).toEqual(['A', 'C', 'B', 'D']);
    expect(g.view().places).toEqual({ A: 1, B: 1, C: 1, D: 1 });
    expect(imliModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. Both teams tie with 2 seeds 🤝']);
  });

  it("a leaver's seeds stay in the pool and the partner sows on; a team fully gone is a walk-out; a kick aborts", () => {
    const g = teamGame(ring({ 0: 3, 3: 3, 6: 3 }));
    g.banks.C = 5;
    g.leave('C');
    expect(g.over).toBe(false);
    expect(g.view().teamScores).toEqual([5, 0]);
    imliModule.move(g, 'A', { type: 'sow', pit: 0 });
    expect(g.turnId).toBe('B');
    imliModule.move(g, 'B', { type: 'sow', pit: 6 });
    expect(g.turnId).toBe('D');
    g.leave('B');
    expect(g.over).toBe(false);
    g.leave('D');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['A']);
    expect(g.view().places).toEqual({ A: 1, B: 2, C: 2, D: 2 });
    expect(imliModule.describe(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. A wins 🎉']);
    const k = teamGame(null);
    k.leave('B');
    k.removePlayer('D');
    expect(k.over && k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(imliModule.describe(k, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('a Hard bot leaves a capture for its partner, never for a rival', () => {
    // sowing pit 1 strays and leaves a seed in pit 2, which pit 0 then captures with the kitty; sowing pit 0 leaves nothing
    const pits = ring({ 0: 2, 1: 2 });
    const rivalNext = teamGame(pits);
    const partnerNext = teamGame(pits);
    partnerNext.leave('B');
    for (let s = 1; s <= 10; s++) {
      expect(decide(rivalNext.view(), 'A', 'hard', mulberry32(s)).pit).toBe(0);
      expect(decide(partnerNext.view(), 'A', 'hard', mulberry32(s)).pit).toBe(1);
    }
  });

  it('bots play whole 2v2 matches at every level; partners share the result', () => {
    for (const level of ['normal', 'hard', 'expert'] as const) {
      const r = mulberry32(level.length);
      const g = new ImliGame(four, { ...cfg(), teams: true }, (m) => Math.floor(r() * m), four);
      let guard = 0;
      while (!g.over) {
        const a = imliModule.auto(g);
        if (a) a.run();
        else imliModule.move(g, g.turnId!, imliModule.botMove(g, g.turnId!, level, r));
        if (++guard > 2000) throw new Error('no end');
      }
      const v = g.view();
      expect(v.places.A).toBe(v.places.C);
      expect(v.places.B).toBe(v.places.D);
      expect(v.teamScores![0]).toBe(v.ownScores!.A + v.ownScores!.C);
    }
  });

  it('the same 4-player game with teams off is unchanged', () => {
    const g = teamGame(ring({ 0: 1, 1: 1 }), 'single', false);
    imliModule.move(g, 'A', { type: 'sow', pit: 0 });
    expect(g.over).toBe(true);
    const v = g.view();
    expect(v).toMatchObject({ teams: null, teamScores: null, ownScores: null });
    expect(v.scores).toEqual({ A: 2, B: 0, C: 0, D: 0 });
    expect(v.winnerIds).toEqual(['A']);
    expect(v.places).toEqual({ A: 1, B: 2, C: 2, D: 2 });
  });
});
