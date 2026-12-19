import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIND_DEAL_MS } from '../src/games/mindkit/kit.js';
import { roomCodec } from '../src/persist/classes.js';
import type { Room } from '../src/rooms.js';
import { mulberry32 } from '../src/rand.js';
import { cfgOf, go, KITS, said, viewOf, type MindKit } from './mind/kits.js';
import { playing, run } from './persist/movers.js';
import type { MindDuel } from '../src/games/mindkit/duel.js';

const ints = (seed: number) => {
  const r = mulberry32(seed);
  return (max: number) => Math.floor(r() * max);
};
const seats = (places: Record<string, number | null>) =>
  Object.entries(places).map(([id, lastPlace]) => ({ id, userId: null, name: id, bot: false, host: id === 'A', lastPlace }));

/** the hold: the fresh deal the room plays by itself */
function hold(k: MindKit, g: MindDuel) {
  const a = k.mod.auto(g);
  expect(a).not.toBeNull();
  expect(a!.delayMs).toBe(MIND_DEAL_MS);
  return a!.run();
}

describe.each(KITS)('$label knockout', (k) => {
  const ko = (order: string[], seed = 1) => {
    const g = k.make(order, cfgOf(k), ints(seed));
    g.startWith('A');
    return g;
  };

  it('3 players: whoever has no move goes out, the position stays while the hold runs, then a fresh deal', () => {
    const g = ko(['A', 'B', 'C']);
    expect(viewOf(k, g)).toMatchObject({ format: 'knockout', teams: null, out: [], round: 1, winnerIds: [], turnId: 'A' });
    k.near(g, 2);
    go(k, g);
    expect(g.turnId).toBe('B');
    const ev = go(k, g);
    // B moved last: normal play puts C out (no move left), misère puts B out (took the last coin)
    const [out, starter, other] = k.moverWins ? ['C', 'A', 'B'] : ['B', 'C', 'A'];
    expect(ev.at(-1)).toEqual({ kind: k.kind, ev: { type: 'out', playerId: out, round: 1 } });
    expect(said(k, g, ev).at(-1)).toEqual(['round', k.outLine(out)]);
    // the position stays, nobody's turn; the out player is placed at once
    expect(viewOf(k, g)).toMatchObject({ out: [out], turnId: null, round: 1, winnerIds: [], winner: null });
    expect(viewOf(k, g).places).toEqual({ [out]: 3 });
    expect(viewOf(k, g).seats).toEqual(['A', 'B', 'C']);
    expect([g.over, k.canMove(g), k.mod.inPlay(g, out)]).toEqual([false, false, false]);
    expect(() => k.mod.move(g, starter, k.step(g))).toThrow('Not your turn');
    const deal = hold(k, g);
    expect(deal).toEqual([{ kind: k.kind, ev: { type: 'deal', round: 2, starterId: starter, players: 2 } }]);
    expect(said(k, g, deal)).toEqual([['round', 'Round 2: a fresh deal for the last 2']]);
    expect(viewOf(k, g)).toMatchObject({ round: 2, turnId: starter, out: [out], last: null });
    expect(k.canMove(g)).toBe(true);
    expect(k.mod.auto(g)).toBeNull();
    // the last round: the other one goes out, the last one in wins
    k.near(g, 1);
    const end = go(k, g);
    const [win, second] = k.moverWins ? [starter, other] : [other, starter];
    expect(said(k, g, end).slice(-2)).toEqual([['round', k.outLine(second)], ['over', `${win} is the last one in and wins 🎉`]]);
    expect(viewOf(k, g)).toMatchObject({ winnerIds: [win], winner: win, out: [out, second], round: 2, turnId: null, places: { [win]: 1, [second]: 2, [out]: 3 } });
    expect([g.winners(), g.losers().sort(), g.places]).toEqual([[win], [second, out].sort(), [win, second, out]]);
    expect(k.mod.auto(g)).toBeNull();
  });

  it('4 players: out order, rounds, starters and places', () => {
    const g = ko(['A', 'B', 'C', 'D']);
    // normal play: the next one in goes out; misère: the mover does
    const plan = k.moverWins
      ? [{ mover: 'A', out: 'B', next: 'C' }, { mover: 'C', out: 'D', next: 'A' }, { mover: 'A', out: 'C', next: null }]
      : [{ mover: 'A', out: 'A', next: 'B' }, { mover: 'B', out: 'B', next: 'C' }, { mover: 'C', out: 'C', next: null }];
    plan.forEach((p, i) => {
      expect(viewOf(k, g).round).toBe(i + 1);
      expect(g.turnId).toBe(p.mover);
      k.near(g, 1);
      go(k, g);
      expect(viewOf(k, g).out.at(-1)).toBe(p.out);
      expect(viewOf(k, g).places[p.out]).toBe(4 - i);
      if (!p.next) return;
      const deal = hold(k, g);
      expect(said(k, g, deal)).toEqual([['round', `Round ${i + 2}: a fresh deal for the last ${3 - i}`]]);
      expect(g.turnId).toBe(p.next);
    });
    const v = viewOf(k, g);
    const winner = k.moverWins ? 'A' : 'D';
    expect(v).toMatchObject({ round: 3, winnerIds: [winner], out: plan.map((p) => p.out) });
    expect(v.places).toEqual(k.moverWins ? { A: 1, C: 2, D: 3, B: 4 } : { D: 1, C: 2, B: 3, A: 4 });
  });

  it('a leaver mid-round goes out below everyone still in; their turn passes on', () => {
    const g = ko(['A', 'B', 'C']);
    k.near(g, 5);
    go(k, g);
    expect(g.leave('B')).toEqual([]);
    expect(viewOf(k, g)).toMatchObject({ out: ['B'], turnId: 'C', places: { B: 3 } });
    const movers: string[] = [];
    while (!g.over) {
      movers.push(g.turnId!);
      go(k, g);
    }
    expect(movers).toEqual(['C', 'A', 'C', 'A']);
    expect(viewOf(k, g).places).toEqual(k.moverWins ? { A: 1, C: 2, B: 3 } : { C: 1, A: 2, B: 3 });
    expect(g.losers()).toContain('B');
  });

  it('a leave during the hold that leaves one: a walk-out win; a kick that leaves one stops the game', () => {
    const g = ko(['A', 'B', 'C']);
    k.near(g, 1);
    go(k, g);
    const still = g.still();
    expect(still).toHaveLength(2);
    expect(said(k, g, g.leave(still[0]))).toEqual([['over', `Game over. ${still[1]} wins 🎉`]]);
    expect(viewOf(k, g)).toMatchObject({ winnerIds: [still[1]], places: { [still[1]]: 1, [still[0]]: 2 } });
    expect(k.mod.auto(g)).toBeNull();
    const h = ko(['A', 'B', 'C']);
    h.removePlayer('C');
    expect(h.over).toBe(false);
    expect(said(k, h, h.removePlayer('B'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect([h.winners(), h.losers(), viewOf(k, h).places]).toEqual([[], [], {}]);
  });

  it('closed with only bots left: those still in share 1st, the out ones below; Play again: the first out starts', () => {
    const g = ko(['A', 'B', 'C', 'D']);
    g.leave('B');
    g.close();
    expect(viewOf(k, g).places).toEqual({ A: 1, C: 1, D: 1, B: 4 });
    expect(g.winners()).toEqual([]);
    const h = k.make(['A', 'B', 'C'], cfgOf(k), () => 0);
    k.mod.onStart!(h, seats({ A: 2, B: 3, C: 1 }));
    expect(h.turnId).toBe('B');
  });
});

describe('a knockout survives a save during the hold', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-19T10:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('same state, same views, then plays on to the end', () => {
    const r = playing('nim', 3, 0, { piles: 2, size: 'small' });
    const g = r.plugged as unknown as MindDuel;
    // the first round of three always ends with someone out and a hold
    let guard = 0;
    while (g.pending === null && !g.over && guard++ < 500) run(r, 1);
    expect([g.pending !== null, g.over, g.turnId]).toEqual([true, false, null]);
    const encode = (x: Room) => JSON.stringify(roomCodec.encode(x));
    const back = roomCodec.decode(JSON.parse(encode(r))) as Room;
    expect(encode(back)).toBe(encode(r));
    for (const m of r.members) expect(back.view(m.id)).toEqual(r.view(m.id));
    run(back, 2000);
    expect(back.table!.over).toBe(true);
    expect((back.plugged as unknown as MindDuel).winnerIds).toHaveLength(1);
  });
});
