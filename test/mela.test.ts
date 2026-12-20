import { describe, expect, it } from 'vitest';
import { MelaGame } from '../src/games/mela/game.js';
import { melaMap } from '../src/games/mela/map.js';
import { melaModule } from '../src/games/mela/module.js';
import { mulberry32 } from '../src/rand.js';
import { MELA_COINS, type MelaRule, type MelaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (rule?: MelaRule) => parseConfig({ decks: 1, bluffRule: 'one', game: 'mela', ...(rule ? { opts: { rule } } : {}) });
const rnd = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const view = (g: MelaGame, id: string, seated = true): MelaView => (melaModule.view(g, id, seated) as { mela: MelaView }).mela;
const n = (id: string | null) => id ?? '';

function game(players = 2, rule?: MelaRule, seed = 1) {
  const ids = Array.from({ length: players }, (_, i) => `P${i}`);
  const g = new MelaGame(ids, cfg(rule), rnd(seed), []);
  g.startWith('P0');
  return { g, ids };
}

describe('Mela Maidan map', () => {
  it('16, 21, 28 and 35 plots; coins from the bag; paths only between neighbouring grid slots', () => {
    const want: Record<number, number> = { 2: 16, 3: 21, 4: 28, 5: 35 };
    for (const p of [2, 3, 4, 5]) {
      for (let seed = 1; seed <= 20; seed++) {
        const m = melaMap(p, rnd(seed));
        expect(m.plots).toHaveLength(want[p]);
        for (const pl of m.plots) {
          expect(MELA_COINS).toContain(pl.coin);
          expect(pl.owner).toBe(-1);
          expect(pl.x).toBeGreaterThan(0);
          expect(pl.x).toBeLessThan(1);
        }
        for (const [a, b] of m.edges) expect(Math.hypot(m.plots[a].x - m.plots[b].x, m.plots[a].y - m.plots[b].y)).toBeLessThan(0.6);
      }
    }
  });
});

describe('Mela Maidan rules', () => {
  it('snort: a plot next to a rival stall is refused, next to your own is fine', () => {
    const { g } = game(2, 'snort');
    const a = 0;
    const b = g.nb[a][0];
    melaModule.move(g, 'P0', { type: 'place', plot: a });
    expect(view(g, 'P1').legal).not.toContain(b);
    expect(() => melaModule.move(g, 'P1', { type: 'place', plot: b })).toThrow("A rival's stall is next to that plot");
    expect(() => melaModule.move(g, 'P1', { type: 'place', plot: a })).toThrow('That plot already has a stall');
    expect(() => melaModule.move(g, 'P0', { type: 'place', plot: 5 })).toThrow('Not your turn');
    const far = view(g, 'P1').legal.find((i) => !g.nb[a].includes(i) && !g.nb[i].some((j) => g.nb[a].includes(j)))!;
    melaModule.move(g, 'P1', { type: 'place', plot: far });
    expect(view(g, 'P0').legal).toContain(b);
  });

  it('col: your own stalls may not touch; ekrang: no stall may touch any', () => {
    const c = game(2, 'col').g;
    melaModule.move(c, 'P0', { type: 'place', plot: 0 });
    expect(view(c, 'P1').legal).toContain(c.nb[0][0]);
    melaModule.move(c, 'P1', { type: 'place', plot: c.nb[0][0] });
    expect(view(c, 'P0').legal.some((i) => c.nb[0].includes(i))).toBe(false);
    expect(() => melaModule.move(c, 'P0', { type: 'place', plot: c.nb[0].find((i) => c.plots[i].owner < 0)! })).toThrow('Your own stall is next to that plot');
    const e = game(2, 'ekrang').g;
    melaModule.move(e, 'P0', { type: 'place', plot: 0 });
    expect(view(e, 'P1').legal.some((i) => e.nb[0].includes(i))).toBe(false);
    expect(view(e, 'P1').rule).toBe('ekrang');
  });

  it('two players: the reply to the first stall may swap it; the first player then moves; only once', () => {
    const { g } = game(2);
    expect(view(g, 'P0').canSwap).toBe(false);
    melaModule.move(g, 'P0', { type: 'place', plot: 3 });
    expect(view(g, 'P1').canSwap).toBe(true);
    expect(view(g, 'P0').canSwap).toBe(false);
    const out = melaModule.move(g, 'P1', { type: 'swap' });
    expect(out[0]).toEqual({ kind: 'mela', ev: { type: 'swap', playerId: 'P1', plot: 3, auto: false } });
    expect(g.plots[3].owner).toBe(1);
    expect(g.turnId).toBe('P0');
    expect(view(g, 'P0').last).toEqual({ seq: 2, playerId: 'P1', auto: false, type: 'swap', plot: 3 });
    expect(() => melaModule.move(g, 'P0', { type: 'swap' })).toThrow('You can swap only on your first turn after the first stall');
    expect(g.scoreOf('P1')).toBe(g.plots[3].coin);
    expect(melaModule.describe(g, out[0], n)).toEqual(['play', 'P1 swaps and takes the first stall']);
  });

  it('three or more: later movers get 1 and 2 bonus coins, counted in the scores; no swap', () => {
    const { g } = game(4);
    expect(g.bonus).toEqual({ P0: 0, P1: 1, P2: 2, P3: 2 });
    expect(view(g, 'P0').scores).toEqual(g.bonus);
    melaModule.move(g, 'P0', { type: 'place', plot: 0 });
    expect(view(g, 'P1').canSwap).toBe(false);
  });

  it('a player with no plot is passed by the server through auto(); the game ends when nobody can place', () => {
    for (const rule of ['snort', 'col', 'ekrang'] as MelaRule[]) {
      const { g } = game(3, rule, 9);
      let passes = 0;
      while (!g.over) {
        const a = melaModule.auto(g);
        if (a) {
          const e = a.run();
          expect(e[0]).toMatchObject({ kind: 'mela', ev: { type: 'pass' } });
          expect(g.last).toMatchObject({ type: 'pass', plot: null, auto: true });
          passes++;
        } else melaModule.move(g, g.turnId!, { type: 'place', plot: view(g, g.turnId!).legal[0] });
      }
      expect(g.order.every((id) => g.legalFor(id).length === 0)).toBe(true);
      const sum = g.order.reduce((a, id) => a + g.scoreOf(id), 0);
      expect(sum).toBe(g.plots.reduce((a, p) => a + (p.owner >= 0 ? p.coin : 0), 0) + 3);
      expect(Object.values(view(g, 'P0').places)).toContain(1);
      expect(passes).toBeGreaterThanOrEqual(0);
    }
  });

  it('views: legal only on your turn and only for you; watchers see the board', () => {
    const { g } = game(3);
    expect(view(g, 'P0').legal.length).toBe(16 + 5);
    expect(view(g, 'P1').legal).toEqual([]);
    expect(view(g, 'x', false)).toMatchObject({ legal: [], canSwap: false, turnId: 'P0', starter: 'P0' });
  });

  it('leaving: stalls stay, the turn passes on, a walk-out wins for the last one in', () => {
    const { g } = game(3);
    melaModule.move(g, 'P0', { type: 'place', plot: 0 });
    g.leave('P1');
    expect(g.turnId).toBe('P2');
    expect(g.plots[0].owner).toBe(0);
    g.leave('P0');
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['P2']);
    expect(melaModule.describe(g, { kind: 'gameOver', loserId: null }, n)).toEqual(['over', 'Game over. P2 wins 🎉']);
  });

  it('announcer lines', () => {
    const { g } = game(2, 'col');
    expect(melaModule.describe(g, { kind: 'mela', ev: { type: 'start' } }, n)).toEqual(['round', 'Mela Maidan (Bikhre): place stalls; most coins wins']);
    expect(melaModule.describe(g, { kind: 'mela', ev: { type: 'place', playerId: 'P0', plot: 1, coin: 3, auto: false } }, n)).toEqual(['play', 'P0 opens a stall on a 3-coin plot']);
    expect(melaModule.describe(g, { kind: 'mela', ev: { type: 'pass', playerId: 'P1' } }, n)).toEqual(['play', 'P1 has no free plot and passes']);
    g.close();
    expect(melaModule.describe(g, { kind: 'gameOver', loserId: null }, n)).toEqual(['over', 'Game over. Only bots are left playing']);
    expect(() => melaModule.checkStart!(cfg(), 1)).toThrow('Mela Maidan needs 2 to 5 players');
  });
});

describe('Mela Maidan 2v2', () => {
  const ids = ['P0', 'P1', 'P2', 'P3'];
  const duo = (rule?: MelaRule, teams = true, seed = 1, bots: string[] = []) => {
    const g = new MelaGame(ids, parseConfig({ decks: 1, bluffRule: 'one', game: 'mela', teams, ...(rule ? { opts: { rule } } : {}) }), rnd(seed), bots);
    g.startWith('P0');
    return g;
  };
  /** a free plot that touches no stall and none of the given plots */
  const far = (g: MelaGame, id: string, avoid: number[]) =>
    view(g, id).legal.find((i) => !avoid.includes(i) && !avoid.some((a) => g.nb[a].includes(i)) && !g.nb[i].some((j) => g.plots[j].owner >= 0))!;

  it('partners sit opposite, take turns in seat order, no swap; scores are pooled with the bonuses', () => {
    const g = duo();
    expect(g.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    expect(g.bonus).toEqual({ P0: 0, P1: 1, P2: 2, P3: 2 });
    const v = view(g, 'P0');
    expect([v.teams, v.teamScores, v.ownScores]).toEqual([[['P0', 'P2'], ['P1', 'P3']], [2, 3], g.bonus]);
    expect(v.scores).toEqual({ P0: 2, P1: 3, P2: 2, P3: 3 });
    melaModule.move(g, 'P0', { type: 'place', plot: 0 });
    expect(view(g, 'P1').canSwap).toBe(false);
    expect(g.turnId).toBe('P1');
    const w = view(g, 'P1');
    expect(w.ownScores!.P0).toBe(g.plots[0].coin);
    expect(w.scores.P2).toBe(g.plots[0].coin + 2);
  });

  it("partners' stalls may touch (Mela and Ek Rang); rivals' still may not", () => {
    for (const rule of ['snort', 'ekrang'] as MelaRule[]) {
      const g = duo(rule);
      const b = g.nb[0][0];
      melaModule.move(g, 'P0', { type: 'place', plot: 0 });
      melaModule.move(g, 'P1', { type: 'place', plot: far(g, 'P1', [0, b]) });
      expect(view(g, 'P2').legal).toContain(b);
      expect(g.legalFor('P3')).not.toContain(b);
      melaModule.move(g, 'P2', { type: 'place', plot: b });
      expect(g.plots[b].owner).toBe(2);
    }
    // teams off: the same seats are rivals
    const s = duo('snort', false);
    expect(s.teams).toBeNull();
    expect([view(s, 'P0').teamScores, view(s, 'P0').ownScores]).toEqual([null, null]);
    const b = s.nb[0][0];
    melaModule.move(s, 'P0', { type: 'place', plot: 0 });
    melaModule.move(s, 'P1', { type: 'place', plot: far(s, 'P1', [0, b]) });
    expect(view(s, 'P2').legal).not.toContain(b);
    expect(() => melaModule.move(s, 'P2', { type: 'place', plot: b })).toThrow("A rival's stall is next to that plot");
  });

  it('a team wins together; equal teams tie and everyone is 1st', () => {
    const g = duo('snort', true, 3);
    while (!g.over) {
      const a = melaModule.auto(g);
      if (a) a.run();
      else melaModule.move(g, g.turnId!, { type: 'place', plot: view(g, g.turnId!).legal[0] });
    }
    const t = g.teamScores()!;
    expect(t[0]).not.toBe(t[1]);
    const win = t[0] > t[1] ? g.teams![0] : g.teams![1];
    expect(g.winners()).toEqual(win);
    const v = view(g, 'P0');
    for (const id of ids) expect(v.places[id]).toBe(win.includes(id) ? 1 : 2);
    expect(melaModule.describe(g, { kind: 'gameOver', loserId: null }, n)).toEqual(['over', `Game over. ${win[0]} and ${win[1]} win with ${Math.max(...t)} coins 🎉`]);
    // every plot 0 coins but the first stall's 1: 0 + 1 + 2 against 1 + 2
    const e = duo('snort', true, 3);
    e.plots.forEach((p, i) => (p.coin = i === 0 ? 1 : 0));
    while (!e.over) {
      const a = melaModule.auto(e);
      if (a) a.run();
      else melaModule.move(e, e.turnId!, { type: 'place', plot: view(e, e.turnId!).legal[0] });
    }
    expect(e.teamScores()).toEqual([3, 3]);
    expect(e.winners()).toEqual(['P0', 'P2', 'P1', 'P3']);
    expect(view(e, 'P1').places).toEqual({ P0: 1, P1: 1, P2: 1, P3: 1 });
    expect(melaModule.describe(e, { kind: 'gameOver', loserId: null }, n)).toEqual(['over', 'Game over. Both teams tie with 3 coins 🤝']);
  });

  it("a leaver's partner plays on; a team fully gone is a walk-out; removing the last one stops it", () => {
    const g = duo();
    melaModule.move(g, 'P0', { type: 'place', plot: 0 });
    g.leave('P2');
    expect(g.over).toBe(false);
    melaModule.move(g, 'P1', { type: 'place', plot: far(g, 'P1', [0]) });
    // P2's turn is skipped
    expect(g.turnId).toBe('P3');
    melaModule.move(g, 'P3', { type: 'place', plot: view(g, 'P3').legal[0] });
    expect(g.turnId).toBe('P0');
    expect(view(g, 'P0').legal.length).toBeGreaterThan(0);
    expect(view(g, 'P1').scores.P0).toBe(g.plots[0].coin + 2);
    g.leave('P0');
    expect([g.over, g.walkout, g.winners()]).toEqual([true, true, ['P1', 'P3']]);
    expect(view(g, 'P1').places).toEqual({ P1: 1, P3: 1, P0: 2, P2: 2 });
    expect(g.places).toEqual(['P1', 'P3', 'P0', 'P2']);
    expect(melaModule.describe(g, { kind: 'gameOver', loserId: null }, n)).toEqual(['over', 'Game over. P1 and P3 win 🎉']);
    const k = duo();
    k.leave('P3');
    k.removePlayer('P1');
    expect([k.over, k.aborted, k.winners()]).toEqual([true, true, []]);
    expect(melaModule.describe(k, { kind: 'gameOver', loserId: null }, n)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('bots play a whole 2v2 game with team-aware legal plots', () => {
    for (const level of ['normal', 'hard', 'expert'] as const) {
      const r = mulberry32(17);
      const g = duo('snort', true, 5, ids);
      while (!g.over) {
        const a = melaModule.auto(g);
        if (a) a.run();
        else melaModule.move(g, g.turnId!, melaModule.botMove(g, g.turnId!, level, r));
      }
      expect(Object.keys(view(g, 'P0').places)).toHaveLength(4);
    }
  });
});
