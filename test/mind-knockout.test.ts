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

/** plays the countdown: the movers in turn, the last of them makes the last move */
function countdown(k: MindKit, g: MindDuel, movers: string[]) {
  k.near(g, movers.length);
  let ev: ReturnType<typeof go> = [];
  for (const m of movers) {
    expect(g.turnId).toBe(m);
    ev = go(k, g);
  }
  return ev;
}

describe.each(KITS)('$label knockout', (k) => {
  const ko = (order: string[], seed = 1) => {
    const g = k.make(order, cfgOf(k), ints(seed));
    g.startWith('A');
    return g;
  };

  it('3 players: the last mover wins the round (misère: goes out), the position stays while the hold runs, then a fresh deal', () => {
    const g = ko(['A', 'B', 'C']);
    expect(viewOf(k, g)).toMatchObject({ format: 'knockout', teams: null, out: [], left: [], round: 1, winnerIds: [], turnId: 'A' });
    const ev = countdown(k, g, ['A', 'B']);
    // B moved last: normal play, B finishes 1st; misère, B is out in 3rd
    expect(ev.at(-1)).toEqual({ kind: k.kind, ev: { type: 'out', playerId: 'B', round: 1 } });
    expect(said(k, g, ev).at(-1)).toEqual(['round', k.outLine('B', 1)]);
    // the position stays, nobody's turn; B's place is set at once
    expect(viewOf(k, g)).toMatchObject({ out: ['B'], left: [], turnId: null, round: 1, winnerIds: [], winner: null });
    expect(viewOf(k, g).places).toEqual({ B: k.moverWins ? 1 : 3 });
    expect(viewOf(k, g).seats).toEqual(['A', 'B', 'C']);
    expect([g.over, k.canMove(g), k.mod.inPlay(g, 'B')]).toEqual([false, false, false]);
    expect(() => k.mod.move(g, 'C', k.step(g))).toThrow('Not your turn');
    // the player after B starts the next deal
    const deal = hold(k, g);
    expect(deal).toEqual([{ kind: k.kind, ev: { type: 'deal', round: 2, starterId: 'C', players: 2 } }]);
    expect(said(k, g, deal)).toEqual([['round', 'Round 2: a fresh deal for the last 2']]);
    expect(viewOf(k, g)).toMatchObject({ round: 2, turnId: 'C', out: ['B'], last: null });
    expect(k.canMove(g)).toBe(true);
    expect(k.mod.auto(g)).toBeNull();
    // the last round: C moves last
    const end = countdown(k, g, ['C']);
    if (k.moverWins) {
      expect(said(k, g, end).slice(-2)).toEqual([['round', k.outLine('C', 2)], ['over', 'Game over. A finishes last']]);
      expect(viewOf(k, g)).toMatchObject({ winnerIds: ['B'], winner: 'B', out: ['B', 'C'], left: [], round: 2, turnId: null, places: { B: 1, C: 2, A: 3 } });
      expect([g.winners(), g.losers().sort(), g.places]).toEqual([['B'], ['A', 'C'], ['B', 'C', 'A']]);
    } else {
      expect(said(k, g, end).slice(-2)).toEqual([['round', k.outLine('C', 2)], ['over', 'A is the last one in and wins 🎉']]);
      expect(viewOf(k, g)).toMatchObject({ winnerIds: ['A'], winner: 'A', out: ['B', 'C'], left: [], round: 2, turnId: null, places: { A: 1, C: 2, B: 3 } });
      expect([g.winners(), g.losers().sort(), g.places]).toEqual([['A'], ['B', 'C'], ['A', 'C', 'B']]);
    }
    expect(k.mod.auto(g)).toBeNull();
  });

  it('4 players: places, rounds and starters (the player after the one who left play)', () => {
    const g = ko(['A', 'B', 'C', 'D']);
    const plan = [
      { movers: ['A', 'B'], last: 'B', next: 'C' },
      { movers: ['C', 'D', 'A'], last: 'A', next: 'C' },
      { movers: ['C'], last: 'C', next: null },
    ];
    plan.forEach((p, i) => {
      expect(viewOf(k, g).round).toBe(i + 1);
      const ev = countdown(k, g, p.movers);
      expect(said(k, g, ev)).toContainEqual(['round', k.outLine(p.last, i + 1)]);
      expect(viewOf(k, g).out.at(-1)).toBe(p.last);
      // normal play: 1st, 2nd, 3rd; misère: 4th, 3rd, 2nd
      expect(viewOf(k, g).places[p.last]).toBe(k.moverWins ? i + 1 : 4 - i);
      if (!p.next) return;
      expect(g.turnId).toBeNull();
      const deal = hold(k, g);
      expect(said(k, g, deal)).toEqual([['round', `Round ${i + 2}: a fresh deal for the last ${3 - i}`]]);
      expect(g.turnId).toBe(p.next);
    });
    const v = viewOf(k, g);
    expect(g.over).toBe(true);
    expect(v).toMatchObject({ round: 3, winnerIds: [k.moverWins ? 'B' : 'D'], out: ['B', 'A', 'C'], left: [] });
    expect(v.places).toEqual(k.moverWins ? { B: 1, A: 2, C: 3, D: 4 } : { D: 1, C: 2, A: 3, B: 4 });
    expect(g.places).toEqual(k.moverWins ? ['B', 'A', 'C', 'D'] : ['D', 'C', 'A', 'B']);
    if (k.moverWins) expect(said(k, g, [{ kind: 'gameOver', loserId: null }])).toEqual([['over', 'Game over. D finishes last']]);
  });

  it('a leaver mid-round takes the worst place open; their turn passes on', () => {
    const g = ko(['A', 'B', 'C']);
    k.near(g, 5);
    go(k, g);
    expect(g.leave('B')).toEqual([]);
    expect(viewOf(k, g)).toMatchObject({ out: ['B'], left: ['B'], turnId: 'C', places: { B: 3 } });
    const movers: string[] = [];
    while (!g.over) {
      movers.push(g.turnId!);
      go(k, g);
    }
    expect(movers).toEqual(['C', 'A', 'C', 'A']);
    // A moved last
    expect(viewOf(k, g).places).toEqual(k.moverWins ? { A: 1, C: 2, B: 3 } : { C: 1, A: 2, B: 3 });
    expect(viewOf(k, g)).toMatchObject({ out: ['B', 'A'], left: ['B'] });
    expect(g.losers()).toContain('B');
  });

  it('4 players: a leaver after a round winner takes the worst place open, the rest play on', () => {
    const g = ko(['A', 'B', 'C', 'D']);
    countdown(k, g, ['A']);
    expect(g.leave('C')).toEqual([]);
    expect(viewOf(k, g).places).toEqual(k.moverWins ? { A: 1, C: 4 } : { A: 4, C: 3 });
    // the next deal skips the leaver
    hold(k, g);
    expect(g.turnId).toBe('B');
    countdown(k, g, ['B']);
    expect(g.over).toBe(true);
    expect(viewOf(k, g)).toMatchObject({ out: ['A', 'C', 'B'], left: ['C'] });
    expect(viewOf(k, g).places).toEqual(k.moverWins ? { A: 1, B: 2, D: 3, C: 4 } : { D: 1, B: 2, C: 3, A: 4 });
  });

  it('a leave during the hold that leaves one: they take the best place open and the game ends', () => {
    const g = ko(['A', 'B', 'C']);
    countdown(k, g, ['A']);
    expect(g.pending).toBe('A');
    const end = said(k, g, g.leave('B'));
    // normal play: A won round 1 and wins; misère: C is the last one in
    const win = k.moverWins ? 'A' : 'C';
    expect(end).toEqual([['over', `Game over. ${win} wins 🎉`]]);
    expect(viewOf(k, g)).toMatchObject({ winnerIds: [win], out: ['A', 'B'], left: ['B'], turnId: null });
    expect(viewOf(k, g).places).toEqual(k.moverWins ? { A: 1, C: 2, B: 3 } : { C: 1, B: 2, A: 3 });
    expect(k.mod.auto(g)).toBeNull();
  });

  it('kicks: one left before any round winner stops the game; after a round winner it ends with places', () => {
    const h = ko(['A', 'B', 'C']);
    h.removePlayer('C');
    expect(h.over).toBe(false);
    expect(viewOf(k, h).left).toEqual(['C']);
    expect(said(k, h, h.removePlayer('B'))).toEqual([['over', 'Game stopped, not enough players left. No coins moved']]);
    expect([h.winners(), h.losers(), viewOf(k, h).places]).toEqual([[], [], {}]);
    const g = ko(['A', 'B', 'C']);
    countdown(k, g, ['A']);
    g.removePlayer('B');
    expect(g.over).toBe(true);
    if (k.moverWins) {
      expect([g.aborted, g.winners(), viewOf(k, g).places]).toEqual([false, ['A'], { A: 1, C: 2 }]);
    } else expect(g.aborted).toBe(true);
  });

  it('closed with only bots left: a round winner keeps 1st, those still in share the next place; Play again: the last place starts', () => {
    const g = ko(['A', 'B', 'C', 'D']);
    g.leave('B');
    g.close();
    expect(viewOf(k, g).places).toEqual({ A: 1, C: 1, D: 1, B: 4 });
    expect(g.winners()).toEqual([]);
    const w = ko(['A', 'B', 'C', 'D']);
    countdown(k, w, ['A']);
    expect(said(k, w, w.close())).toEqual([['over', 'Game over. Only bots are left playing']]);
    if (k.moverWins) {
      expect([w.winners(), viewOf(k, w).places]).toEqual([['A'], { A: 1, B: 2, C: 2, D: 2 }]);
    } else expect([w.winners(), viewOf(k, w).places]).toEqual([[], { B: 1, C: 1, D: 1, A: 4 }]);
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

  it('same state, same views, then plays on to the end with every place set', () => {
    const r = playing('nim', 3, 0, { piles: 2, size: 'small' });
    const g = r.plugged as unknown as MindDuel;
    // the first round of three always ends with a round winner and a hold
    let guard = 0;
    while (g.pending === null && !g.over && guard++ < 500) run(r, 1);
    expect([g.pending !== null, g.over, g.turnId, g.top]).toEqual([true, false, null, [g.pending]]);
    // someone is 1st already: Stop is the stopper's own forfeit again
    expect(r.firstPlaced).toBe(true);
    const encode = (x: Room) => JSON.stringify(roomCodec.encode(x));
    const back = roomCodec.decode(JSON.parse(encode(r))) as Room;
    expect(encode(back)).toBe(encode(r));
    for (const m of r.members) expect(back.view(m.id)).toEqual(r.view(m.id));
    run(back, 2000);
    const h = back.plugged as unknown as MindDuel;
    expect(back.table!.over).toBe(true);
    expect(h.winnerIds).toEqual([g.pending]);
    expect(Object.values(h.placesView()).sort()).toEqual([1, 2, 3]);
  });

  it('a knockout saved before round winners plays on with none', () => {
    const r = playing('nim', 3, 0, { piles: 2, size: 'small' });
    const saved = roomCodec.encode(r) as unknown as Record<string, unknown>;
    // drop the field from the saved game, as an older server wrote it
    const text = JSON.stringify(saved).replace('"top":[],', '');
    expect(text).not.toContain('"top"');
    const back = roomCodec.decode(JSON.parse(text)) as Room;
    expect((back.plugged as unknown as MindDuel).top).toEqual([]);
    run(back, 2000);
    expect(back.table!.over).toBe(true);
  });
});

describe('knockout bots', () => {
  it('take an immediate last coin over a slower theory win (it wins the round now)', () => {
    const fib = KITS.find((k) => k.kind === 'fibnim')!;
    for (const level of ['expert', 'hard'] as const) {
      for (let seed = 1; seed <= 20; seed++) {
        const g = fib.make(['A', 'B', 'C'], cfgOf(fib), ints(seed));
        g.startWith('A');
        // 4 coins, up to 4 may be taken: the Zeckendorf take is 1, taking all 4 ends the round at once
        Object.assign(g, { coins: 4, lastTake: 2 });
        expect(fib.mod.botMove!(g, 'A', level, mulberry32(seed))).toMatchObject({ type: 'take', count: 4 });
      }
    }
  });
});
