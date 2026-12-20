import { describe, expect, it } from 'vitest';
import { HaddGame, haddValues } from '../src/games/hadd/game.js';
import { haddModule } from '../src/games/hadd/module.js';
import { mulberry32 } from '../src/rand.js';
import { HADD_LOCK_MS, HADD_SIZE, HADD_TURNS, haddStarts, type HaddView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'hadd' });
const rnd = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const view = (g: HaddGame, id: string, seated = true): HaddView => (haddModule.view(g, id, seated) as { hadd: HaddView }).hadd;

function game(n = 2, bots: string[] = [], seed = 1) {
  let t = 1_000_000;
  const ids = Array.from({ length: n }, (_, i) => `P${i}`);
  const g = new HaddGame(ids, cfg(), rnd(seed), bots, mulberry32(seed), () => t);
  return { g, ids, tick: (ms: number) => (t += ms) };
}

describe('Hadd setup', () => {
  it('sizes, turns and starts by players; starts owned at level 1 with the piece on them', () => {
    for (const n of [2, 3, 4, 5]) {
      const { g } = game(n);
      expect(g.size).toBe(HADD_SIZE[n]);
      expect(g.turns).toBe(HADD_TURNS[n]);
      expect(g.pos).toEqual(haddStarts(n));
      g.pos.forEach((c, s) => expect([g.owner[c], g.level[c]]).toEqual([s, 1]));
      expect(g.value.every((v) => v >= 1 && v <= 5)).toBe(true);
    }
  });

  it('values mirror on both axes; three players copy the field round the bottom start; five damp the centre', () => {
    const v2 = haddValues(2, rnd(4));
    const s = 8;
    for (let r = 0; r < s; r++) for (let c = 0; c < s; c++) expect(v2[r * s + c]).toBe(v2[(s - 1 - r) * s + (s - 1 - c)]);
    const v3 = haddValues(3, rnd(5));
    const near = (v: number[], cell: number, size: number, flip: boolean) => {
      const out: number[] = [];
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) out.push(v[cell + (flip ? -dr : dr) * size + dc]);
      return out;
    };
    const [a, b, c] = haddStarts(3);
    expect(near(v3, c, 8, true)).toEqual(near(v3, a, 8, false));
    expect(near(v3, b, 8, false).sort()).toEqual(near(v3, a, 8, false).sort());
    const v5 = haddValues(5, rnd(6));
    expect(near(v5, haddStarts(5)[4], 9, false)).toEqual(new Array(9).fill(1));
  });
});

describe('Hadd turns', () => {
  it('a lock is final and hidden; the turn resolves once all have locked', () => {
    const { g } = game();
    const v = view(g, 'P0');
    expect(v.reach).toContain(g.pos[0]);
    expect(() => haddModule.move(g, 'P0', { type: 'lock', cell: 63 })).toThrow('Pick a cell in your land or one step outside it');
    haddModule.move(g, 'P0', { type: 'lock', cell: 2 * 8 + 1 });
    expect(() => haddModule.move(g, 'P0', { type: 'lock', cell: 1 })).toThrow('Already locked');
    expect(view(g, 'P0').myLock).toBe(17);
    expect(view(g, 'P1').myLock).toBeNull();
    expect(view(g, 'P1').lock.locked).toEqual(['P0']);
    expect(view(g, 'watcher', false)).toMatchObject({ myLock: null, reach: [] });
    const out = haddModule.move(g, 'P1', { type: 'lock', cell: 6 * 8 + 6 });
    expect(out.some((e) => e.kind === 'hadd' && e.ev.type === 'reveal')).toBe(true);
    expect([g.owner[17], g.level[17], g.pos[0]]).toEqual([0, 1, 17]);
    expect([g.level[54], g.pos[1]]).toEqual([2, 54]);
    const w = view(g, 'P0');
    expect(w.turn).toBe(2);
    expect(w.last).toEqual({ turn: 1, picks: { P0: 17, P1: 54 }, results: { P0: 'claim', P1: 'fortify' } });
    expect(w.scores.P1).toBe(g.value[54] * 2);
    expect(w.cells).toEqual({ P0: 2, P1: 1 });
  });

  it('the deadline plays the weakest bot for whoever has not locked (auto), through auto()', () => {
    const { g, tick } = game();
    haddModule.move(g, 'P0', { type: 'lock', cell: 9 });
    const step = haddModule.auto(g)!;
    expect(step.delayMs).toBe(HADD_LOCK_MS);
    tick(HADD_LOCK_MS);
    const events = step.run();
    expect(events[0]).toEqual({ kind: 'hadd', ev: { type: 'lock', playerId: 'P1', auto: true } });
    expect(g.turn).toBe(2);
  });

  it('bots lock on their own plan before the deadline', () => {
    const { g } = game(3, ['P1', 'P2']);
    const a = haddModule.auto(g)!;
    expect(a.delayMs).toBeLessThan(HADD_LOCK_MS);
    a.run();
    expect(g.locks.size).toBe(1);
  });

  it('a leaver loses the piece but keeps the cells; a walk-out ends the game', () => {
    const { g } = game(3);
    haddModule.move(g, 'P0', { type: 'lock', cell: 9 });
    haddModule.move(g, 'P1', { type: 'lock', cell: 14 });
    g.leave('P2');
    // everyone left had locked: the turn played
    expect(g.turn).toBe(2);
    expect(g.pos[2]).toBe(-1);
    expect(g.owner[haddStarts(3)[2]]).toBe(2);
    expect(view(g, 'P0').out).toEqual(['P2']);
    g.leave('P1');
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['P0']);
    expect(haddModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '')).toEqual(['over', 'Game over. P0 wins 🎉']);
  });

  it('a whole game ends after the last turn with places by points, then cells', () => {
    const { g, ids } = game(2);
    for (let t = 0; t < g.turns; t++) for (const id of ids) g.lock(id, g.pos[ids.indexOf(id)]);
    // both only fortified their mirrored starts: equal points and cells share first
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['P0', 'P1']);
    expect(view(g, 'P0').places).toEqual({ P0: 1, P1: 1 });
    expect(haddModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '')![1]).toMatch(/^Game over\. P0 and P1 share first with \d+ points 🎉$/);
  });

  it('announces takeovers and the start', () => {
    const { g } = game();
    const n = (id: string | null) => id ?? '';
    expect(haddModule.describe(g, { kind: 'hadd', ev: { type: 'start' } }, n)).toEqual(['round', 'Hadd: 24 turns. Claim, fortify or chip one cell a turn']);
    expect(haddModule.describe(g, { kind: 'hadd', ev: { type: 'reveal', turn: 3, takes: [{ by: 'P0', from: 'P1', cell: 4 }, { by: 'P1', from: 'P0', cell: 5 }] } }, n)).toEqual(['play', 'P0 takes a cell from P1. P1 takes a cell from P0']);
    expect(haddModule.describe(g, { kind: 'hadd', ev: { type: 'reveal', turn: 3, takes: [] } }, n)).toBeNull();
    expect(() => haddModule.checkStart!(cfg(), 6)).toThrow('Hadd needs 2 to 5 players');
  });
});

describe('Hadd 2v2', () => {
  const tcfg = (teams = true) => parseConfig({ decks: 1, bluffRule: 'one', game: 'hadd', teams });
  const ids = ['P0', 'P1', 'P2', 'P3'];
  const duo = (teams = true, seed = 1) => new HaddGame(ids, tcfg(teams), rnd(seed), [], mulberry32(seed), () => 1_000_000);
  /** seat 2 owns column 1 from row 2 to row 6: the left starts (seats 0 and 2) join up */
  const chain = (g: HaddGame) => {
    for (let r = 2; r <= 6; r++) [g.owner[r * 9 + 1], g.level[r * 9 + 1]] = [2, 1];
  };
  const over = (g: HaddGame) => haddModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '')!;

  it('partners sit opposite; scores are pooled and own scores add up', () => {
    const g = duo();
    expect(g.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    chain(g);
    const v = view(g, 'P1');
    expect(v.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    const own = v.ownScores!;
    expect(v.teamScores).toEqual([own.P0 + own.P2, own.P1 + own.P3]);
    expect([v.scores.P0, v.scores.P2, v.scores.P1, v.scores.P3]).toEqual([v.teamScores![0], v.teamScores![0], v.teamScores![1], v.teamScores![1]]);
    expect(v.teamScores![0]).toBeGreaterThan(v.teamScores![1]);
  });

  it("one land network: a partner's cells are in reach and fortify, never chip or capture", () => {
    const g = duo();
    chain(g);
    // P0 reaches past the partner's column; P2 reaches P0's start
    expect(g.reachOf('P0')).toEqual(expect.arrayContaining([19, 28, 55, 64, 73]));
    expect(g.reachOf('P2')).toContain(10);
    g.lock('P0', 19);
    g.lock('P2', 10);
    g.lock('P1', g.pos[1]);
    g.lock('P3', g.pos[3]);
    expect(g.last!.results).toEqual({ P0: 'fortify', P1: 'fortify', P2: 'fortify', P3: 'fortify' });
    expect([g.owner[19], g.level[19], g.pos[0]]).toEqual([2, 2, 19]);
    expect([g.owner[10], g.level[10], g.pos[2]]).toEqual([0, 2, 10]);
    // a rival still chips a partner's cell
    const s = duo();
    chain(s);
    s.level[19] = 2;
    s.owner[18] = 1;
    s.pos[1] = 18;
    s.lock('P1', 19);
    s.lock('P0', 10);
    s.lock('P2', 64);
    s.lock('P3', 70);
    expect(s.last!.results.P1).toBe('chip');
    expect([s.owner[19], s.level[19]]).toEqual([2, 1]);
  });

  it('the same game with teams off is unchanged', () => {
    const g = duo(false);
    expect(g.teams).toBeNull();
    chain(g);
    const v = view(g, 'P0');
    expect([v.teams, v.teamScores, v.ownScores]).toEqual([null, null, null]);
    expect(v.scores).toEqual(g.tally().score);
    expect(g.reachOf('P0')).toContain(19);
    expect(g.reachOf('P0')).not.toContain(28);
    g.lock('P0', 19);
    g.lock('P1', g.pos[1]);
    g.lock('P2', g.pos[2]);
    g.lock('P3', g.pos[3]);
    expect(g.last!.results.P0).toBe('capture');
  });

  it('a team wins together; equal teams tie and everyone is 1st', () => {
    const g = duo();
    // P0 claims one more cell, then everyone fortifies their own piece's cell
    g.lock('P0', 11);
    for (const id of ['P1', 'P2', 'P3']) g.lock(id, g.pos[ids.indexOf(id)]);
    while (!g.over) for (const id of ids) g.lock(id, g.pos[ids.indexOf(id)]);
    expect(g.winners()).toEqual(['P0', 'P2']);
    expect(view(g, 'P1').places).toEqual({ P0: 1, P2: 1, P1: 2, P3: 2 });
    expect(g.places).toEqual(['P0', 'P2', 'P1', 'P3']);
    expect(over(g)[1]).toBe(`Game over. P0 and P2 win with ${g.pointsOf('P0')} points 🎉`);
    const t = duo();
    while (!t.over) for (const id of ids) t.lock(id, t.pos[ids.indexOf(id)]);
    expect(t.winners()).toEqual(['P0', 'P2', 'P1', 'P3']);
    expect(view(t, 'P0').places).toEqual({ P0: 1, P1: 1, P2: 1, P3: 1 });
    expect(over(t)[1]).toBe(`Game over. Both teams tie with ${t.pointsOf('P0')} points 🤝`);
  });

  it('equal team points: more team cells win', () => {
    const g = duo();
    // three cells with value[a] + value[b] = value[c]: team 0 holds a and b, team 1 holds c, all at the cap
    let pick: number[] | null = null;
    for (let a = 0; a < 81 && !pick; a++) for (let b = a + 1; b < 81 && !pick; b++) {
      const c = g.value.findIndex((x, i) => i !== a && i !== b && x === g.value[a] + g.value[b]);
      if (c >= 0) pick = [a, b, c];
    }
    const [a, b, c] = pick!;
    g.owner.fill(-1);
    g.level.fill(0);
    for (const [cell, seat] of [[a, 0], [b, 2], [c, 1]]) [g.owner[cell], g.level[cell]] = [seat, 3];
    g.pos = [a, c, b, c];
    g.turn = g.turns;
    for (const id of ids) g.lock(id, g.pos[ids.indexOf(id)]);
    expect(g.over).toBe(true);
    expect(g.teamTally().score[0]).toBe(g.teamTally().score[1]);
    expect(g.winners()).toEqual(['P0', 'P2']);
    expect(over(g)[1]).toBe(`Game over. P0 and P2 win with ${g.pointsOf('P0')} points (more cells) 🎉`);
  });

  it("a leaver's partner plays on with the shared land; a team fully gone is a walk-out", () => {
    const g = duo();
    chain(g);
    g.leave('P2');
    expect(g.over).toBe(false);
    expect(g.pos[2]).toBe(-1);
    expect(g.reachOf('P0')).toContain(73);
    g.lock('P0', 64);
    g.lock('P1', g.pos[1]);
    expect(g.turn).toBe(1);
    g.lock('P3', g.pos[3]);
    expect(g.turn).toBe(2);
    expect([g.owner[64], g.level[64], g.pos[0]]).toEqual([2, 2, 64]);
    expect(view(g, 'P1').scores.P0).toBe(g.teamTally().score[0]);
    g.leave('P0');
    expect(g.over).toBe(true);
    expect(g.walkout).toBe(true);
    expect(g.winners()).toEqual(['P1', 'P3']);
    expect(view(g, 'P1').places).toEqual({ P1: 1, P3: 1, P0: 2, P2: 2 });
    expect(over(g)).toEqual(['over', 'Game over. P1 and P3 win 🎉']);
    // the last of a team removed: stopped, nobody wins
    const k = duo();
    k.leave('P1');
    k.removePlayer('P3');
    expect([k.over, k.aborted, k.winners()]).toEqual([true, true, []]);
    expect(over(k)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('bots play a whole 2v2 game for their team', () => {
    for (const level of ['normal', 'hard', 'expert'] as const) {
      const r = mulberry32(31);
      const g = new HaddGame(ids, tcfg(), (m) => Math.floor(r() * m), [], r, () => 0);
      while (!g.over) for (const id of ids) if (g.inPlay(id)) haddModule.move(g, id, haddModule.botMove(g, id, level, r));
      const w = g.winners();
      expect(w.length === 4 || (w.length === 2 && w[0] === g.teams![ids.indexOf(w[0]) % 2][0])).toBe(true);
    }
  });
});
