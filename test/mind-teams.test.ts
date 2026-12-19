import { describe, expect, it } from 'vitest';
import { cfgOf, go, KITS, said, viewOf } from './mind/kits.js';

const seats = (places: Record<string, number | null>) =>
  Object.entries(places).map(([id, lastPlace]) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace }));

describe.each(KITS)('$label in 2 vs 2', (k) => {
  const team = (rand = () => 0) => k.make(['A', 'B', 'C', 'D'], cfgOf(k, true), rand);

  it('4 with 2v2 on plays in teams, partners opposite; 4 without is a knockout, 2 a duel', () => {
    const g = team();
    expect(viewOf(k, g)).toMatchObject({ format: 'teams', teams: [['A', 'C'], ['B', 'D']], out: [], left: [], round: 1, winnerIds: [], turnId: 'A' });
    expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    expect(viewOf(k, team(() => 3)).turnId).toBe('D');
    expect(viewOf(k, k.make(['A', 'B', 'C', 'D'], cfgOf(k), () => 0))).toMatchObject({ format: 'knockout', teams: null });
    expect(viewOf(k, k.make(['A', 'B'], cfgOf(k, true), () => 0))).toMatchObject({ format: 'duel', teams: null, out: [], left: [], round: 1, winnerIds: [] });
    expect(() => k.mod.checkStart!(cfgOf(k, true), 3)).toThrow('Teams need exactly 4 players');
    expect(() => k.mod.checkStart!(cfgOf(k), 5)).toThrow('is for 2 to 4 players');
    expect(() => k.mod.checkStart!(cfgOf(k, true), 4)).not.toThrow();
    expect(() => k.mod.checkStart!(cfgOf(k), 3)).not.toThrow();
  });

  it('turns go seat by seat, so the teams alternate; the team that cannot move (misère: took the last coin) loses', () => {
    const g = team();
    k.near(g, 6);
    const movers: string[] = [];
    let events = [] as ReturnType<typeof go>;
    while (!g.over) {
      movers.push(g.turnId!);
      events = go(k, g);
    }
    expect(movers).toEqual(['A', 'B', 'C', 'D', 'A', 'B']);
    // B moved last; C is next
    const [won, lost, l] = k.moverWins ? [['B', 'D'], ['A', 'C'], 'C'] : [['A', 'C'], ['B', 'D'], 'B'];
    const v = viewOf(k, g);
    expect(v.winnerIds).toEqual(won);
    expect(v.winner).toBe(won[0]);
    expect(v.places).toEqual(Object.fromEntries([...won.map((id) => [id, 1]), ...lost.map((id) => [id, 2])]));
    expect([g.winners(), g.losers()]).toEqual([won, lost]);
    expect(g.places.slice(0, 2).sort()).toEqual(won);
    expect(said(k, g, events).at(-1)).toEqual(['over', k.pairLine(won[0], won[1], l)]);
    expect(k.mod.auto(g)).toBeNull();
  });

  it('a partner who leaves: the other plays on for the team, their seat taken by the partner', () => {
    const g = team();
    k.near(g, 6);
    go(k, g);
    const ev = g.leave('C');
    expect(said(k, g, ev)).toEqual([['play', 'C left. A plays on for the team']]);
    expect(viewOf(k, g)).toMatchObject({ out: ['C'], left: ['C'], turnId: 'B' });
    // a leaver is placed 2nd at once
    expect(viewOf(k, g).places).toEqual({ C: 2 });
    expect(k.mod.inPlay(g, 'C')).toBe(false);
    const movers: string[] = [];
    let events = [] as ReturnType<typeof go>;
    while (!g.over) {
      movers.push(g.turnId!);
      events = go(k, g);
    }
    // seat 2 (C) is played by A
    expect(movers).toEqual(['B', 'A', 'D', 'A', 'B']);
    const v = viewOf(k, g);
    if (k.moverWins) {
      // B moved last; seat 2 is next, played by A
      expect(v.winnerIds).toEqual(['B', 'D']);
      expect(v.places).toEqual({ A: 2, B: 1, C: 2, D: 1 });
      expect(said(k, g, events).at(-1)).toEqual(['over', k.pairLine('B', 'D', 'A')]);
    } else {
      // A wins alone: the leaver is not a winner
      expect(v.winnerIds).toEqual(['A']);
      expect(v.places).toEqual({ A: 1, B: 2, C: 2, D: 2 });
      expect(g.losers()).toEqual(['B', 'C', 'D']);
      expect(said(k, g, events).at(-1)).toEqual(['over', k.soloLine('A', 'B')]);
    }
  });

  it('leaving on your turn hands it to your partner', () => {
    const g = team();
    k.near(g, 6);
    g.leave('A');
    expect(g.turnId).toBe('C');
    go(k, g);
    expect(g.turnId).toBe('B');
  });

  it('both partners gone: the other team wins; a kick that empties a team stops the game', () => {
    const g = team();
    k.near(g, 6);
    g.leave('B');
    const ev = g.leave('D');
    expect(said(k, g, ev)).toEqual([['over', 'Game over. A and C win 🎉']]);
    expect(viewOf(k, g)).toMatchObject({ winnerIds: ['A', 'C'], out: ['B', 'D'], left: ['B', 'D'], places: { A: 1, C: 1, B: 2, D: 2 }, turnId: null });
    expect([g.winners(), g.losers()]).toEqual([['A', 'C'], ['B', 'D']]);
    const h = team();
    h.leave('B');
    const kick = h.removePlayer('D');
    expect(said(k, h, kick)).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect([h.winners(), h.losers(), viewOf(k, h).places]).toEqual([[], [], {}]);
  });

  it('Play again: one of the losing pair starts', () => {
    const g = team();
    k.mod.onStart!(g, seats({ A: 1, B: 2, C: 1, D: 2 }));
    expect(g.turnId).toBe('B');
    const h = team(() => 1);
    k.mod.onStart!(h, seats({ A: 2, B: 1, C: 2, D: 1 }));
    expect(h.turnId).toBe('C');
    k.near(h, 2);
    go(k, h);
    expect(h.turnId).toBe('D');
  });
});
