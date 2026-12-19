import { describe, expect, it } from 'vitest';
import { HissaGame, hissaStrip } from '../src/games/hissa/game.js';
import { hissaModule, parseHissaMove, pieceWords } from '../src/games/hissa/module.js';
import { mulberry32 } from '../src/rand.js';
import { HISSA_ROUNDS, HISSA_TILES, hissaPieces, hissaScores, type HissaTile } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (split = 'strip') => parseConfig({ decks: 1, bluffRule: 'one', game: 'hissa', opts: { split } });
const seeded = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const game = (n: number, split = 'strip', seed = 1) => {
  const ids = Array.from({ length: n }, (_, i) => `P${i}`);
  let t = 1_000_000;
  return new HissaGame(ids, cfg(split), seeded(seed), [], () => t++);
};
/** the choosers' turns from the cutter's left */
const left = (g: HissaGame, k: number) => g.order[(g.order.indexOf(g.cutter) + k) % g.order.length];

describe('Hissa rules', () => {
  it('deals the strip and rounds per player count; the cutter moves first', () => {
    for (const n of [2, 3, 4, 5]) {
      const g = game(n);
      const v = g.view();
      expect(v.tiles).toHaveLength(HISSA_TILES[n]);
      expect([v.round, v.rounds, v.phase, v.turnId, v.split]).toEqual([1, HISSA_ROUNDS[n], 'cut', v.cutter, 'strip']);
      expect(v.pieces).toBeNull();
      for (const t of v.tiles) {
        if (t.good < 0) expect(t.baskets).toBe(0);
        else expect(t.baskets).toBeGreaterThanOrEqual(1), expect(t.baskets).toBeLessThanOrEqual(3);
      }
    }
  });

  it('strips spoil about 13% of tiles, never more than a third', () => {
    const r = seeded(9);
    let bad = 0;
    let all = 0;
    for (let i = 0; i < 2000; i++) {
      const s = hissaStrip(12, r);
      const k = s.filter((t) => t.good < 0).length;
      expect(k * 3).toBeLessThanOrEqual(12);
      bad += k;
      all += 12;
    }
    expect(bad / all).toBeGreaterThan(0.09);
    expect(bad / all).toBeLessThan(0.15);
  });

  it('refuses bad cuts and moves out of turn', () => {
    const g = game(3);
    const c = g.cutter;
    const other = left(g, 1);
    expect(() => g.cut(other, [2, 5])).toThrow('Not your turn');
    expect(() => g.cut(c, [2])).toThrow('Drop exactly 2 knives');
    expect(() => g.cut(c, [2, 2])).toThrow('One knife per gap');
    expect(() => g.cut(c, [2, 8])).toThrow('Put each knife in a gap');
    expect(() => g.take(c, 0)).toThrow('Wait for the cut');
    expect(() => g.splitInto(c, [[0], [1], [2, 3, 4, 5, 6, 7, 8]])).toThrow('Cut with knives');
    expect(() => parseHissaMove({ type: 'dance' })).toThrow('Invalid move');
  });

  it('a cut makes the pieces, the others take from the cutter left, the cutter keeps the last', () => {
    const g = game(3);
    const c = g.cutter;
    const ev = g.cut(c, [2, 5]);
    expect(ev[0]).toMatchObject({ kind: 'hissa', ev: { type: 'cut', playerId: c, pieces: hissaPieces(9, [2, 5]) } });
    expect(g.view().pieces).toEqual([[0, 1, 2], [3, 4, 5], [6, 7, 8]]);
    expect(g.turnId).toBe(left(g, 1));
    expect(() => g.take(c, 0)).toThrow('Not your turn');
    const a = left(g, 1);
    const b = left(g, 2);
    g.take(a, 1);
    expect(() => g.take(b, 1)).toThrow('That piece is taken');
    const out = g.take(b, 2);
    // the cutter's piece comes by itself
    expect(out.map((e) => (e.kind === 'hissa' ? e.ev.type : e.kind))).toEqual(['take', 'take']);
    expect(out[1]).toMatchObject({ ev: { type: 'take', playerId: c, piece: 0, kept: true } });
    const v = g.view();
    expect(v.taken).toEqual([c, a, b]);
    expect(v.turnId).toBeNull();
    expect(g.roundDone()).toBe(true);
    // what each holds is what their piece had
    const tiles = (ix: number[]) => ix.map((i) => g.tiles[i]);
    const sum = (ts: HissaTile[]) => ts.reduce((s, t) => s + (t.good >= 0 ? t.baskets : 0), 0);
    expect(v.have[a].slice(0, 5).reduce((x, y) => x + y, 0)).toBe(sum(tiles([3, 4, 5])));
    // the deal pause, then the next cutter in seat order
    const auto = hissaModule.auto(g)!;
    expect(auto.delayMs).toBe(2500);
    const next = auto.run();
    expect(next[0]).toMatchObject({ ev: { type: 'round', round: 2, cutter: left(g, 0) } });
    expect(g.cutter).toBe(a);
    expect(g.view().phase).toBe('cut');
  });

  it('free split: exactly one non-empty pile per player, every tile once', () => {
    const g = game(2, 'free');
    const c = g.cutter;
    expect(() => g.cut(c, [3])).toThrow('Sort the tiles into piles');
    expect(() => g.splitInto(c, [[0, 1, 2, 3, 4, 5, 6]])).toThrow('Make exactly 2 piles');
    expect(() => g.splitInto(c, [[0, 1, 2, 3, 4, 5, 6], []])).toThrow('at least one tile');
    expect(() => g.splitInto(c, [[0, 1, 2], [2, 3, 4, 5, 6]])).toThrow('exactly one pile');
    expect(() => g.splitInto(c, [[0, 1, 2], [3, 4, 5]])).toThrow('exactly one pile');
    g.splitInto(c, [[6, 1, 3], [5, 0, 2, 4]]);
    expect(g.view().pieces).toEqual([[0, 2, 4, 5], [1, 3, 6]]);
    g.take(left(g, 1), 1);
    expect(g.view().taken).toEqual([c, left(g, 1)]);
  });

  it('scores majorities live: most of a good 6, the next value 3, spoiled -2', () => {
    expect(hissaScores([[3, 0, 0, 0, 0, 0], [2, 0, 0, 0, 0, 1], [2, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0]]).map((x) => x + 0)).toEqual([6, 1, 3, 0]);
    expect(hissaScores([[2, 1, 0, 0, 0, 0], [2, 0, 0, 0, 0, 0]])).toEqual([12, 6]);
    expect(pieceWords([{ good: 0, baskets: 2 }, { good: 1, baskets: 1 }, { good: 0, baskets: 1 }, { good: -1, baskets: 0 }])).toBe('3 mango, 1 chilli and a spoiled tile');
  });

  it('a whole game ends after its rounds with places by score (ties share)', () => {
    for (const n of [2, 3, 4, 5]) {
      const g = game(n, n % 2 ? 'free' : 'strip', n);
      const r = mulberry32(n);
      let guard = 0;
      while (!g.over) {
        const a = hissaModule.auto(g);
        if (a && g.roundDone()) a.run();
        else hissaModule.move(g, g.turnId!, hissaModule.botMove(g, g.turnId!, 'hard', r));
        if (++guard > 500) throw new Error('no end');
      }
      const v = g.view();
      expect(v.round).toBe(HISSA_ROUNDS[n]);
      expect(v.phase).toBe('over');
      const best = Math.max(...Object.values(v.scores));
      expect(v.winnerIds).toEqual(g.order.filter((id) => v.scores[id] === best));
      for (const id of g.order) expect(v.places[id]).toBe(1 + g.order.filter((x) => v.scores[x] > v.scores[id]).length);
      // every player cut the same number of times
      const cuts = g.order.map((id) => (g.stats.get(id)!.tallies as { cuts: number }).cuts);
      expect(new Set(cuts).size).toBe(1);
    }
  });

  it('a person cutter gets a timed stand-in cut; a bot cutter waits for the driver', () => {
    const g = game(3);
    const a = hissaModule.auto(g)!;
    expect(a.delayMs).toBeGreaterThan(40_000);
    const ev = a.run();
    expect(ev[0]).toMatchObject({ ev: { type: 'cut', auto: true } });
    expect(g.view().last).toMatchObject({ type: 'cut', auto: true });
    expect(hissaModule.auto(g)).toBeNull();
    const b = new HissaGame(['A', 'B'], cfg(), seeded(3), ['A', 'B']);
    expect(hissaModule.auto(b)).toBeNull();
  });

  it('a cutter who leaves passes the knife on; a chooser who leaves is skipped and the cutter picks from what is left', () => {
    const g = game(4);
    const c0 = g.cutter;
    g.leave(c0);
    expect(g.cutter).toBe(left(g, 0));
    expect(g.cutter).not.toBe(c0);
    const c = g.cutter;
    g.cut(c, [3, 7]);
    expect(g.view().pieces).toHaveLength(3);
    const a = g.turnId!;
    const b = g.order[(g.order.indexOf(a) + 1) % 4] === c0 ? g.order[(g.order.indexOf(a) + 2) % 4] : g.order[(g.order.indexOf(a) + 1) % 4];
    g.take(a, 0);
    expect(g.turnId).toBe(b);
    g.removePlayer(b);
    // two pieces left: the cutter takes one, the other goes to nobody
    expect(g.turnId).toBe(c);
    g.take(c, 2);
    expect(g.view().taken).toEqual([a, null, c]);
    expect(g.roundDone()).toBe(true);
    hissaModule.auto(g)!.run();
    expect(g.cutter).toBe(a);
    // the last other player walks out: the one left wins, leavers placed by who stayed longer
    g.leave(a);
    expect(g.over).toBe(true);
    expect(g.walkout).toBe(true);
    expect(g.winners()).toEqual([c]);
    expect([g.placeOf(c), g.placeOf(a), g.placeOf(c0), g.placeOf(b)]).toEqual([1, 2, 3, null]);
  });

  it('every view is the same for seats and watchers', () => {
    const g = game(3);
    expect(hissaModule.view(g, 'P0', true)).toEqual(hissaModule.view(g, 'x', false));
  });
});
