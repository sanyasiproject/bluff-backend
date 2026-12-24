import { describe, expect, it } from 'vitest';
import { misereLost, nimRules, normalLost } from '../src/games/nim/brain.js';
import { NimGame } from '../src/games/nim/game.js';
import { nimModule, parseNimMove } from '../src/games/nim/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

type Opts = Record<string, string | number>;
const cfg = (opts: Opts = {}) => parseConfig({ decks: 1, bluffRule: 'one', game: 'nim', opts });
const name = (id: string | null) => id ?? '?';
const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
/** A is seat 0 and moves first; piles set by hand */
function fresh(piles: number[], opts: Opts = {}): NimGame {
  const g = new NimGame(['A', 'B'], cfg(opts), () => 0);
  g.piles.splice(0, g.piles.length, ...piles);
  return g;
}
const say = (g: NimGame, ev: GameEvent[]) => ev.map((e) => nimModule.describe(g, e, name)).filter((x) => x !== null);
const take = (pile: number, count: number) => ({ type: 'take', pile, count });

describe('Nim setup', () => {
  it('piles and sizes follow the options; take 0 means any; last coin wins by default', () => {
    const ranges: Record<string, [number, number]> = { small: [1, 7], medium: [1, 12], big: [5, 20] };
    for (const [size, [lo, hi]] of Object.entries(ranges)) {
      const seen = new Set<number>();
      for (let s = 0; s < 200; s++) {
        const g = new NimGame(['A', 'B'], cfg({ size, piles: 2 + (s % 5) }), ints(s));
        expect(g.piles).toHaveLength(2 + (s % 5));
        for (const n of g.piles) {
          expect(n).toBeGreaterThanOrEqual(lo);
          expect(n).toBeLessThanOrEqual(hi);
          seen.add(n);
        }
      }
      expect(seen.size).toBe(hi - lo + 1);
    }
    const v = new NimGame(['A', 'B'], cfg(), () => 0).view();
    expect(v).toMatchObject({ seats: ['A', 'B'], turnId: 'A', maxTake: null, lastWins: true, last: null, moves: 0, winner: null, places: {} });
    expect(v.piles).toHaveLength(3);
    expect(new NimGame(['A', 'B'], cfg({ take: 3, last: 'loses' }), () => 1).view()).toMatchObject({ turnId: 'B', maxTake: 3, lastWins: false });
    expect(() => new NimGame(['A'], cfg(), () => 0)).toThrow('Nim is for 2 to 4 players');
  });
});

describe('Nim with one pile', () => {
  it('bigger piles, and Any means up to 3', () => {
    const ranges: Record<string, [number, number]> = { small: [10, 15], medium: [15, 25], big: [25, 40] };
    for (const [size, [lo, hi]] of Object.entries(ranges)) {
      const seen = new Set<number>();
      for (let s = 0; s < 300; s++) {
        const g = new NimGame(['A', 'B'], cfg({ size, piles: 1 }), ints(s));
        expect(g.piles).toHaveLength(1);
        seen.add(g.piles[0]);
      }
      expect([Math.min(...seen), Math.max(...seen)]).toEqual([lo, hi]);
    }
    const g = new NimGame(['A', 'B'], cfg({ piles: 1 }), () => 0);
    expect(g.view()).toMatchObject({ piles: [15], maxTake: 3 });
    expect(() => nimModule.move(g, 'A', take(0, 4))).toThrow('Take 1 to 3 coins');
    expect(say(g, nimModule.move(g, 'A', take(0, 3)))).toEqual([['play', 'A took 3 coins']]);
    expect(say(g, nimModule.move(g, 'B', take(0, 1)))).toEqual([['play', 'B took 1 coin']]);
    expect(new NimGame(['A', 'B'], cfg({ piles: 1, take: 5 }), () => 0).maxTake).toBe(5);
    expect(new NimGame(['A', 'B'], cfg({ piles: 2 }), () => 0).maxTake).toBeNull();
  });
});

describe('Nim moves', () => {
  it('parses moves and refuses bad payloads', () => {
    expect(parseNimMove({ type: 'take', pile: 1, count: 2 })).toEqual({ type: 'take', pile: 1, count: 2 });
    expect(() => parseNimMove({ type: 'grab' })).toThrow('Invalid move');
    expect(() => parseNimMove(null)).toThrow('Invalid move');
    const g = fresh([3, 0, 5]);
    expect(() => nimModule.move(g, 'A', { type: 'take', pile: 'x', count: 1 })).toThrow('Pick a pile with coins');
    expect(() => nimModule.move(g, 'A', { type: 'take', pile: 0 })).toThrow('Take 1 to 3 coins');
  });

  it('turns, empty piles, counts and the take limit', () => {
    const g = fresh([3, 0, 5], { take: 2 });
    expect(() => nimModule.move(g, 'B', take(0, 1))).toThrow('Not your turn');
    expect(() => nimModule.move(g, 'C', take(0, 1))).toThrow("You're not playing this game");
    expect(() => nimModule.move(g, 'A', take(1, 1))).toThrow('Pick a pile with coins');
    expect(() => nimModule.move(g, 'A', take(3, 1))).toThrow('Pick a pile with coins');
    expect(() => nimModule.move(g, 'A', take(-1, 1))).toThrow('Pick a pile with coins');
    expect(() => nimModule.move(g, 'A', take(2, 3))).toThrow('Take 1 to 2 coins');
    expect(() => nimModule.move(g, 'A', take(2, 0))).toThrow('Take 1 to 2 coins');
    expect(() => nimModule.move(g, 'A', take(2, 1.5))).toThrow('Take 1 to 2 coins');
    const ev = nimModule.move(g, 'A', take(2, 2));
    expect(ev).toEqual([{ kind: 'nim', ev: { type: 'take', playerId: 'A', pile: 2, count: 2, left: 3, auto: false } }]);
    expect(say(g, ev)).toEqual([['play', 'A took 2 from pile 3']]);
    expect(g.view()).toMatchObject({ piles: [3, 0, 3], turnId: 'B', moves: 1, last: { seq: 1, playerId: 'A', pile: 2, count: 2, auto: false } });
    const h = fresh([1, 9]);
    expect(() => nimModule.move(h, 'A', take(0, 2))).toThrow('Take 1 coin');
    nimModule.move(h, 'A', take(1, 9));
    expect(h.piles).toEqual([1, 0]);
  });

  it('last coin wins: the taker is 1st', () => {
    const g = fresh([1, 2]);
    nimModule.move(g, 'A', take(1, 1));
    nimModule.move(g, 'B', take(0, 1));
    const ev = nimModule.move(g, 'A', take(1, 1));
    expect(ev.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect(say(g, ev)).toEqual([['play', 'A took 1 from pile 2'], ['over', 'A takes the last coin and wins 🎉']]);
    expect(g.view()).toMatchObject({ winner: 'A', turnId: null, places: { A: 1, B: 2 }, moves: 3 });
    expect([g.winners(), g.losers(), g.places]).toEqual([['A'], ['B'], ['A', 'B']]);
    expect(() => nimModule.move(g, 'B', take(0, 1))).toThrow('The game is over');
    expect(nimModule.inPlay(g, 'A')).toBe(false);
  });

  it('last coin loses: the taker is 2nd', () => {
    const g = fresh([2], { last: 'loses' });
    nimModule.move(g, 'A', take(0, 1));
    const ev = nimModule.move(g, 'B', take(0, 1));
    expect(say(g, ev).at(-1)).toEqual(['over', 'B had to take the last coin. A wins 🎉']);
    expect(g.view()).toMatchObject({ winner: 'A', places: { A: 1, B: 2 } });
  });

  it('walk-out, kick and close', () => {
    let g = fresh([4, 4]);
    let ev = g.leave('A');
    expect(say(g, ev)).toEqual([['over', 'Game over. B wins 🎉']]);
    expect([g.winners(), g.losers(), g.placeOf('A'), g.placeOf('B')]).toEqual([['B'], ['A'], null, 1]);
    expect(g.view().winner).toBe('B');
    expect(g.leave('B')).toEqual([]);
    g = fresh([4, 4]);
    ev = g.removePlayer('B');
    expect(say(g, ev)).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect([g.winners(), g.losers()]).toEqual([[], []]);
    g = fresh([4, 4]);
    ev = g.close();
    expect(say(g, ev)).toEqual([['over', 'Game over. Only bots are left playing']]);
    expect([g.winners(), g.close()]).toEqual([[], []]);
  });
});

describe('Nim module', () => {
  it('turnKey moves on with every step; the timer plays a person’s move marked automatic', () => {
    const g = fresh([3, 4, 5]);
    const k0 = nimModule.turnKey(g);
    const m = nimModule.botMove(g, 'A', 'hard', mulberry32(1)) as { auto: boolean };
    expect(m.auto).toBe(true);
    const ev = nimModule.move(g, 'A', m);
    expect(ev[0]).toMatchObject({ kind: 'nim', ev: { auto: true } });
    expect(g.view().last?.auto).toBe(true);
    expect(nimModule.turnKey(g)).not.toBe(k0);
    const b = new NimGame(['A', 'B'], cfg(), () => 0, ['B']);
    nimModule.move(b, 'A', take(0, 1));
    expect(nimModule.botMove(b, 'B', 'expert', mulberry32(2))).toMatchObject({ auto: false });
    // a bot can't pass its move off as a stand-in
    const ev2 = nimModule.move(b, 'B', { ...(nimModule.botMove(b, 'B', 'normal', mulberry32(3)) as object), auto: true });
    expect(ev2[0]).toMatchObject({ ev: { auto: false } });
    expect([nimModule.auto(b), nimModule.clock(b), nimModule.tallies(b, 'A'), nimModule.missionCounts({}, true)]).toEqual([null, null, {}, {}]);
  });

  it('Play again: the loser moves first; a tie or no last game keeps the random pick', () => {
    const seats = (a: number | null, b: number | null) => [
      { id: 'A', userId: null, name: 'A', bot: false, host: true, lastPlace: a },
      { id: 'B', userId: null, name: 'B', bot: false, host: false, lastPlace: b },
    ];
    let g = new NimGame(['A', 'B'], cfg(), () => 0);
    nimModule.onStart!(g, seats(1, 2));
    expect([g.starter, g.turnId]).toEqual(['B', 'B']);
    g = new NimGame(['A', 'B'], cfg(), () => 0);
    nimModule.onStart!(g, seats(null, null));
    expect(g.turnId).toBe('A');
  });
});

/** brute force: the player to move loses */
function bruteLost(piles: number[], k: number | null, lastWins: boolean, memo = new Map<string, boolean>()): boolean {
  if (piles.every((n) => n === 0)) return lastWins;
  const key = [...piles].sort((a, b) => a - b).join(',');
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  let lost = true;
  piles.forEach((n, i) => {
    for (let c = 1; c <= Math.min(n, k ?? n) && lost; c++) {
      const q = piles.slice();
      q[i] -= c;
      if (bruteLost(q, k, lastWins, memo)) lost = false;
    }
  });
  memo.set(key, lost);
  return lost;
}

describe('Nim theory', () => {
  it('normal play (XOR, mod k + 1) and misère (Bouton, capped search) match a brute force', () => {
    const rand = mulberry32(11);
    for (const k of [null, 2, 3, 5]) {
      const wins = new Map<string, boolean>();
      const loses = new Map<string, boolean>();
      const r = nimRules(k, false);
      for (let t = 0; t < 150; t++) {
        const piles = Array.from({ length: 2 + Math.floor(rand() * 3) }, () => Math.floor(rand() * 8));
        expect(normalLost(piles, k)).toBe(bruteLost(piles, k, true, wins));
        expect(r.lost(piles)).toBe(bruteLost(piles, k, false, loses));
        if (k === null) expect(misereLost(piles)).toBe(bruteLost(piles, null, false, loses));
      }
    }
  });

  it('a misère search past its budget says unknown, and the bot still finds a legal move', () => {
    const r = nimRules(3, false, { left: 5 });
    expect(r.lost([20, 19, 18, 17, 16, 15])).toBeNull();
    for (const lv of ['normal', 'hard', 'expert'] as const) {
      const g = fresh([20, 19, 18, 17, 16, 15], { take: 3, last: 'loses' });
      const t = performance.now();
      const m = nimModule.botMove(g, 'A', lv, mulberry32(4));
      expect(performance.now() - t).toBeLessThan(1500);
      expect(() => nimModule.move(g, 'A', m)).not.toThrow();
    }
  });
});
