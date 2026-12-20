import { describe, expect, it, vi } from 'vitest';
import { decide } from '../src/games/mirchi/brain.js';
import { MirchiGame, NO_CHILLI } from '../src/games/mirchi/game.js';
import { mirchiModule, parseMirchiMove } from '../src/games/mirchi/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import {
  gridNear8, mirchiField, MIRCHI_BURNT, MIRCHI_CLOSED, MIRCHI_GOLD, MIRCHI_LOCK_MS, MIRCHI_NEUTRAL, MIRCHI_PLANT, MIRCHI_ROUNDS, MIRCHI_SIZE,
  type MirchiOrder,
} from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'mirchi' });
const IDS = ['A', 'B', 'C', 'D', 'E'];

function fresh(n = 2, seed = 1): MirchiGame {
  const r = mulberry32(seed);
  return new MirchiGame(IDS.slice(0, n), cfg(), (m) => Math.floor(r() * m));
}

/** a game past the plant, its field set by hand: chillies by cell (planter seat, -1 neutral), gold cells; home row and centre open (no cascade) */
function field(n: number, chillies: Record<number, number>, gold: number[] = []): MirchiGame {
  const g = fresh(n);
  const r = mulberry32(9);
  for (const id of g.order) mirchiModule.move(g, id, decide(g, id, 'normal', r));
  expect(g.phase).toBe('play');
  g.hidden = g.hidden.map(() => NO_CHILLI);
  g.open = g.open.map(() => MIRCHI_CLOSED);
  g.gold = g.gold.map(() => false);
  for (const c of gold) g.gold[c] = true;
  for (const [c, p] of Object.entries(chillies)) g.hidden[Number(c)] = p;
  // no cascade here, so the tests pick what is open
  for (let c = 0; c < g.size; c++) g.open[g.homeRow * g.size + c] = g.countAround(g.homeRow * g.size + c);
  for (const c of g.centre) g.open[c] = g.countAround(c);
  return g;
}

const wait: MirchiOrder = { kind: 'wait' };
/** every seat locks: `orders` by seat (missing seats wait) */
function round(g: MirchiGame, orders: Record<string, MirchiOrder[]>): GameEvent[] {
  return g.alive().flatMap((id) => g.lock(id, orders[id] ?? g.diggersOf(id).map(() => wait)));
}

describe('Mirchi setup and the plant', () => {
  it.each([2, 3, 4, 5])('%i players: field size, gold cells away from the home row and centre, diggers on the home row', (n) => {
    const g = fresh(n, n);
    const f = mirchiField(n);
    expect(g.size).toBe(MIRCHI_SIZE[n]);
    expect(g.gold.filter(Boolean).length).toBe(MIRCHI_GOLD[n]);
    g.gold.forEach((gold, c) => {
      if (!gold) return;
      expect(g.rowOf(c)).toBeLessThan(g.homeRow - 1);
      expect(f.centre).not.toContain(c);
    });
    expect(g.diggers.map((d) => d.cell)).toEqual(f.starts.flat());
    expect(g.diggers.every((d) => g.rowOf(d.cell) === g.homeRow)).toBe(true);
    const v = g.view('A');
    expect(v.phase).toBe('plant');
    expect(v.open.every((o) => o === MIRCHI_CLOSED)).toBe(true);
    expect(v.lock.endsAt).toBeGreaterThan(Date.now());
  });

  it('refuses a wrong plant and locks once', () => {
    const g = fresh(3);
    const ok = g.open.map((_, i) => i).filter((i) => g.plantable(i));
    const need = MIRCHI_PLANT[3];
    expect(() => g.plant('A', ok.slice(0, need - 1))).toThrow(/exactly/);
    expect(() => g.plant('A', [ok[0], ...ok.slice(0, need - 1)])).toThrow(/different/);
    expect(() => g.plant('A', [...ok.slice(0, need - 1), g.homeRow * g.size])).toThrow(/can't go/);
    expect(() => g.plant('A', [...ok.slice(0, need - 1), g.centre[4]])).toThrow(/can't go/);
    const gold = g.gold.indexOf(true);
    expect(() => g.plant('A', [...ok.slice(0, need - 1), gold])).toThrow(/can't go/);
    expect(() => g.lock('A')).toThrow(/Plant your chillies first/);
    g.plant('A', ok.slice(0, need));
    expect(() => g.plant('A', ok.slice(need, 2 * need))).toThrow('Already locked');
    expect(g.view('A').myChillies).toEqual(ok.slice(0, need));
    expect(g.view('B').myChillies).toEqual([]);
    expect(g.view('B').lock.locked).toEqual(['A']);
  });

  it('reveals at once: clashes move elsewhere, neutrals join, home row and centre open with numbers', () => {
    const g = fresh(2, 5);
    const ok = g.open.map((_, i) => i).filter((i) => g.plantable(i));
    const a = ok.slice(0, 5);
    const b = [a[0], ...ok.slice(10, 14)];
    g.plant('A', a);
    const events = g.plant('B', b);
    expect(events.map((e) => (e.kind === 'mirchi' ? e.ev.type : e.kind))).toEqual(['lock', 'planted']);
    expect(g.phase).toBe('play');
    expect(g.round).toBe(1);
    expect(g.hidden.filter((h) => h !== NO_CHILLI).length).toBe(2 * MIRCHI_PLANT[2] + MIRCHI_NEUTRAL[2]);
    expect(g.hidden.filter((h) => h === 0).length).toBe(5);
    expect(g.hidden.filter((h) => h === 1).length).toBe(5);
    // the clashed cell holds nobody's chilli
    expect(g.hidden[a[0]]).toBe(NO_CHILLI);
    for (let c = 0; c < g.size; c++) expect(g.open[g.homeRow * g.size + c]).toBe(g.countAround(g.homeRow * g.size + c));
    for (const c of g.centre) expect(g.open[c]).toBeGreaterThanOrEqual(0);
    g.hidden.forEach((h, c) => h !== NO_CHILLI && expect(g.plantable(c)).toBe(true));
    expect(g.view('A').myChillies.sort()).toEqual(g.hidden.flatMap((h, c) => (h === 0 ? [c] : [])).sort());
  });
});

// two players on 8 x 8: A's diggers start at 56, 59, 62 and B's at 58, 60, 63 (home row 7)
describe('Mirchi rounds', () => {
  it('a safe dig opens the number and yields a basket; gold yields 3; a digger carries 3 at most; the home row banks at once', () => {
    const g = field(2, { 40: -1, 24: 1, 42: -1 }, [50, 26]);
    expect(g.diggers.filter((d) => d.seat === 0).map((d) => d.cell)).toEqual([56, 59, 62]);
    round(g, { A: [{ kind: 'dig', cell: 48 }, { kind: 'dig', cell: 50 }, wait] });
    expect(g.open[48]).toBe(1);
    expect(g.open[50]).toBe(g.countAround(50));
    // dug from the home row: banked the same round
    expect(g.scores.A).toBe(4);
    const a0 = g.diggers[0];
    a0.cell = 33;
    g.open[33] = g.countAround(33);
    round(g, { A: [{ kind: 'dig', cell: 25 }, wait, wait] });
    expect([g.open[25], a0.carry]).toEqual([g.countAround(25), 1]);
    a0.carry = 2;
    round(g, { A: [{ kind: 'dig', cell: 26 }, wait, wait] });
    expect(a0.carry).toBe(3);
  });

  it('a 0 opens its closed neighbours too, never gold, and only the dug cell yields', () => {
    const g = field(2, { 0: -1 }, [17]);
    const b0 = g.diggers[3];
    b0.cell = 41;
    g.open[41] = g.countAround(41);
    round(g, { B: [{ kind: 'dig', cell: 33 }, wait, wait] });
    expect(g.open[33]).toBe(0);
    expect(g.open[24]).toBeGreaterThanOrEqual(0);
    expect(g.open[17]).toBe(MIRCHI_CLOSED);
    expect(b0.carry).toBe(1);
  });

  it("a chilli burns the digger: baskets dropped where it stood, the cell burnt, home again, the rival planter +2", () => {
    const g = field(2, { 41: 1, 51: 0, 46: -1 });
    const a0 = g.diggers[0];
    a0.cell = 48;
    g.open[48] = g.countAround(48);
    a0.carry = 2;
    const events = round(g, { A: [{ kind: 'dig', cell: 41 }, wait, wait], B: [wait, { kind: 'dig', cell: 51 }, wait] });
    expect(a0.cell).toBe(56);
    expect(a0.carry).toBe(0);
    expect(g.dropped).toEqual([{ cell: 48, baskets: 2 }]);
    expect(g.open[41]).toBe(MIRCHI_BURNT);
    expect(g.open[51]).toBe(MIRCHI_BURNT);
    expect(g.hidden[41]).toBe(NO_CHILLI);
    expect(g.burnt).toEqual([{ cell: 41, planter: 1 }, { cell: 51, planter: 0 }]);
    expect(g.scores).toEqual({ A: 2, B: 2 });
    const reveal = events.find((e) => e.kind === 'mirchi' && e.ev.type === 'reveal');
    expect(reveal && reveal.kind === 'mirchi' && reveal.ev.type === 'reveal' && reveal.ev.burns.map((b) => [b.seat, b.cell, b.planter])).toEqual([[0, 41, 1], [1, 51, 0]]);
    // own and neutral chillies pay nobody
    g.diggers[1].cell = 54;
    g.open[54] = 1;
    round(g, { A: [wait, { kind: 'dig', cell: 46 }, wait] });
    expect(g.scores).toEqual({ A: 2, B: 2 });
    // the dropped baskets go to whoever walks onto them
    g.open[49] = g.countAround(49);
    round(g, { B: [{ kind: 'walk', to: 49 }, wait, wait] });
    expect(g.diggers[3].cell).toBe(49);
    round(g, { B: [{ kind: 'walk', to: 48 }, wait, wait] });
    expect(g.diggers[3].carry).toBe(2);
    expect(g.dropped).toEqual([]);
  });

  it('several diggers on one cell all count: all get the crop, or all burn', () => {
    const g = field(2, { 41: -1 });
    round(g, { A: [{ kind: 'dig', cell: 49 }, wait, wait], B: [{ kind: 'dig', cell: 49 }, wait, wait] });
    expect(g.scores).toEqual({ A: 1, B: 1 });
    const h = field(2, { 49: 1 });
    round(h, { A: [{ kind: 'dig', cell: 49 }, wait, wait], B: [{ kind: 'dig', cell: 49 }, wait, wait] });
    expect(h.last!.burns.map((b) => b.seat)).toEqual([0, 1]);
    expect(h.scores).toEqual({ A: 0, B: 2 });
  });

  it('walks go over open cells up to 2 steps; a digger ending on the home row banks everything', () => {
    const g = field(2, {});
    for (const c of [48, 40, 32]) g.open[c] = 0;
    expect(() => g.lock('A', [{ kind: 'walk', to: 32 }, wait, wait])).toThrow(/can't walk/);
    expect(() => g.lock('A', [{ kind: 'walk', to: 24 }, wait, wait])).toThrow(/can't walk/);
    round(g, { A: [{ kind: 'walk', to: 40 }, wait, wait] });
    expect(g.diggers[0].cell).toBe(40);
    g.diggers[0].carry = 3;
    const events = round(g, { A: [{ kind: 'walk', to: 56 }, wait, wait] });
    expect(g.scores.A).toBe(3);
    expect(g.diggers[0].carry).toBe(0);
    expect(g.last!.banked).toEqual({ A: 3 });
    expect(mirchiModule.describe(g, events.at(-1)!, (id) => id ?? '')).toEqual(['play', 'Round 2: A banked 3 baskets']);
  });

  it('sniff: once a game, the owner alone learns the closed cells around', () => {
    const g = field(2, { 49: 1, 50: -1 });
    round(g, { A: [{ kind: 'sniff' }, wait, wait] });
    const mine = g.view('A').mySniffed;
    expect(mine.find((s) => s.cell === 49)).toEqual({ cell: 49, chilli: true });
    expect(mine.find((s) => s.cell === 48)).toEqual({ cell: 48, chilli: false });
    expect(g.view('B').mySniffed).toEqual([]);
    expect(g.view('B').sniffLeft).toEqual(['B']);
    expect(g.last!.orders.A[0]).toEqual({ kind: 'sniff' });
    expect(() => g.lock('A', [{ kind: 'sniff' }, wait, wait])).toThrow(/used up/);
  });

  it('a spare chilli: picked up on the home row, planted beside the digger, both shown as a wait', () => {
    const g = field(2, {});
    expect(() => g.lock('A', [{ kind: 'plant', cell: 48 }, wait, wait])).toThrow(/holds no chilli/);
    round(g, { A: [{ kind: 'pickup' }, { kind: 'pickup' }, wait] });
    expect(g.last!.orders.A).toEqual([wait, wait, wait]);
    const v = g.view('A');
    expect([v.myHolding, v.mySpares]).toEqual([[true, true, false], 0]);
    expect(g.view('B').myHolding).toEqual([false, false, false]);
    expect(() => g.lock('A', [wait, wait, { kind: 'pickup' }])).toThrow(/No spare/);
    expect(() => g.lock('A', [{ kind: 'plant', cell: 57 }, wait, wait])).toThrow(/can't go/);
    // B digs 51 the same round, so the second chilli stays in hand
    round(g, { A: [{ kind: 'plant', cell: 48 }, { kind: 'plant', cell: 51 }, wait], B: [wait, { kind: 'dig', cell: 51 }, wait] });
    expect(g.hidden[48]).toBe(0);
    expect(g.hidden[51]).toBe(NO_CHILLI);
    expect(g.view('A').myHolding).toEqual([false, true, false]);
    expect(g.view('A').myChillies).toContain(48);
    expect(g.last!.orders.A).toEqual([wait, wait, wait]);
  });
});

describe('Mirchi locks, timers, leaving and the end', () => {
  it('set drafts one digger for my seat only; lock takes the drafts (unset diggers wait); a lock is final', () => {
    const g = field(2, {});
    g.set('A', 1, { kind: 'dig', cell: 51 });
    expect(g.view('A').myDraft).toEqual([wait, { kind: 'dig', cell: 51 }, wait]);
    expect(g.view('B').myDraft).toEqual([wait, wait, wait]);
    expect(g.view('X', false).myDraft).toBeNull();
    expect(() => g.set('A', 0, { kind: 'dig', cell: 20 })).toThrow(/closed cell next/);
    expect(() => g.set('A', 3, wait)).toThrow('Invalid move');
    const seq = g.stepSeq;
    g.lock('A');
    expect(g.stepSeq).toBeGreaterThan(seq);
    expect(g.view('A').myLock).toEqual([wait, { kind: 'dig', cell: 51 }, wait]);
    expect(g.view('B').myLock).toBeNull();
    expect(g.view('B').lock.locked).toEqual(['A']);
    expect(() => g.lock('A')).toThrow('Already locked');
    expect(() => g.set('A', 0, wait)).toThrow('Already locked');
    g.lock('B', [wait, wait, wait]);
    expect(g.round).toBe(2);
    expect(g.scores.A).toBe(1);
  });

  it('auto: bots lock after a pause, then the deadline gives people a stand-in marked auto', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-20T10:00:00Z') });
    try {
      const r = mulberry32(3);
      const g = new MirchiGame(['P', 'BOT'], cfg(), (m) => Math.floor(r() * m), ['BOT']);
      const a1 = mirchiModule.auto(g)!;
      expect(a1.delayMs).toBeGreaterThan(500);
      a1.run();
      expect(g.view('P').lock.locked).toEqual(['BOT']);
      const a2 = mirchiModule.auto(g)!;
      expect(a2.delayMs).toBe(g.endsAt! - Date.now());
      const events = a2.run();
      expect(events.some((e) => e.kind === 'mirchi' && e.ev.type === 'lock' && e.ev.playerId === 'P' && e.ev.auto)).toBe(true);
      expect(g.phase).toBe('play');
      expect(g.endsAt).toBe(Date.now() + MIRCHI_LOCK_MS);
      expect(mirchiModule.turnKey(g)).not.toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a player who leaves takes no more steps; the round resolves once the rest have locked', () => {
    const g = field(3, {});
    g.lock('A', g.diggersOf('A').map(() => wait));
    g.leave('C');
    expect(g.round).toBe(1);
    g.lock('B', g.diggersOf('B').map(() => wait));
    expect(g.round).toBe(2);
    expect(g.out).toEqual(['C']);
    expect(() => g.lock('C', g.diggersOf('C').map(() => wait))).toThrow(/not playing/);
    g.lock('A', g.diggersOf('A').map(() => wait));
    g.removePlayer('B');
    // a kick that leaves one player ends the game with no fair winner
    expect(g.over).toBe(true);
    expect(g.aborted).toBe(true);
  });

  it(`ends after ${MIRCHI_ROUNDS} rounds; equal scores share first`, () => {
    const g = field(2, {});
    let events: GameEvent[] = [];
    while (!g.over) events = round(g, {});
    expect(g.round).toBe(MIRCHI_ROUNDS);
    expect(events.at(-1)).toEqual({ kind: 'gameOver', loserId: null });
    expect(g.winners()).toEqual(['A', 'B']);
    expect(g.view('A').places).toEqual({ A: 1, B: 1 });
    expect(mirchiModule.describe(g, events.at(-1)!, (id) => id ?? '')).toEqual(['over', 'Game over. A and B share first with 0 points 🎉']);
    expect(mirchiModule.auto(g)).toBeNull();
  });

  it('parses payloads and refuses junk', () => {
    expect(parseMirchiMove({ type: 'lock' })).toEqual({ type: 'lock', auto: false });
    expect(parseMirchiMove({ type: 'set', digger: 1, order: { kind: 'walk', to: 3 } })).toEqual({ type: 'set', digger: 1, order: { kind: 'walk', to: 3 }, auto: false });
    expect(() => parseMirchiMove({ type: 'lock', orders: [{ kind: 'fly' }] })).toThrow('Invalid move');
    expect(() => parseMirchiMove({ type: 'boom' })).toThrow('Invalid move');
    const g = field(2, {});
    expect(() => mirchiModule.move(g, 'A', { type: 'lock', orders: [{ kind: 'dig', cell: 'x' }, wait, wait] })).toThrow(/closed cell next/);
  });

  it('views never carry another seat’s chillies, spares, sniffs or orders; watchers get none', () => {
    const g = field(2, { 49: 0, 52: 1 });
    expect(g.view('A').myChillies).toEqual([49]);
    expect(g.view('B').myChillies).toEqual([52]);
    const w = mirchiModule.watchView!(g);
    expect(w.kind === 'mirchi' && [w.mirchi.myChillies, w.mirchi.myDraft, w.mirchi.myLock, w.mirchi.mySpares, w.mirchi.myHolding]).toEqual([[], null, null, 0, []]);
    expect(JSON.stringify(g.view('B'))).not.toContain('hidden');
    for (const c of gridNear8(g.size, 49)) expect(g.view('B').open[c]).toBe(g.open[c]);
  });
});

describe('Mirchi 2v2 (partners see both plantings; one basket)', () => {
  const teamCfg = (teams = true) => parseConfig({ decks: 1, bluffRule: 'one', game: 'mirchi', teams });
  const ids = IDS.slice(0, 4);
  const said = (g: MirchiGame) => mirchiModule.describe(g, { kind: 'gameOver', loserId: null }, (id) => id ?? '');
  /** 4 players (A & C against B & D) past the plant, the field set by hand as in field() */
  function duo(chillies: Record<number, number>, teams = true): MirchiGame {
    const r = mulberry32(9);
    const g = new MirchiGame(ids, teamCfg(teams), (m) => Math.floor(r() * m));
    for (const id of g.order) mirchiModule.move(g, id, decide(g, id, 'normal', r));
    g.hidden = g.hidden.map(() => NO_CHILLI);
    g.open = g.open.map(() => MIRCHI_CLOSED);
    g.gold = g.gold.map(() => false);
    for (const [c, p] of Object.entries(chillies)) g.hidden[Number(c)] = p;
    for (let c = 0; c < g.size; c++) g.open[g.homeRow * g.size + c] = g.countAround(g.homeRow * g.size + c);
    for (const c of g.centre) g.open[c] = g.countAround(c);
    return g;
  }
  /** diggers on the 10 x 10 home row: A at 90 and 95, B 91 and 96, C 93 and 98, D 94 and 99 */
  const dig = (cell: number): MirchiOrder => ({ kind: 'dig', cell });

  it('only partners see each other’s chillies, from the end of the plant on (later plants too); never rivals or watchers', () => {
    const r = mulberry32(3);
    const g = new MirchiGame(ids, teamCfg(), (m) => Math.floor(r() * m));
    expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    const ok = g.open.map((_, i) => i).filter((i) => g.plantable(i));
    const picks = ids.map((_, s) => ok.slice(s * 4, s * 4 + 4));
    g.plant('A', picks[0]);
    expect(g.view('C').partnerChillies).toBeNull();
    picks.slice(1).forEach((cells, s) => g.plant(ids[s + 1], cells));
    expect(g.phase).toBe('play');
    expect(g.view('A').partnerChillies).toEqual(picks[2]);
    expect(g.view('C').partnerChillies).toEqual(picks[0]);
    expect(g.view('B').partnerChillies).toEqual(picks[3]);
    for (const id of ['B', 'D']) {
      const v = g.view(id);
      for (const c of [...picks[0], ...picks[2]]) expect([...v.myChillies, ...(v.partnerChillies ?? [])]).not.toContain(c);
    }
    expect(g.view('W', false).partnerChillies).toBeNull();
    const w = mirchiModule.watchView!(g);
    expect(w.kind === 'mirchi' && w.mirchi.partnerChillies).toBeNull();
    // a spare planted later shows to the partner too
    const h = duo({});
    round(h, { C: [{ kind: 'pickup' }, wait] });
    round(h, { C: [{ kind: 'plant', cell: 83 }, wait] });
    expect(h.view('A').partnerChillies).toEqual([83]);
    expect(h.view('B').partnerChillies).toEqual([]);
    expect(h.view('D').partnerChillies).toEqual([]);
  });

  it("any chilli burns, the partner's too, but burn pay goes only to the other team; one basket pools the team's score", () => {
    const g = duo({ 80: 2, 85: 1 });
    round(g, { A: [dig(80), dig(85)], C: [dig(83), wait] });
    expect(g.last!.burns.map((b) => [b.seat, b.planter])).toEqual([[0, 2], [0, 1]]);
    expect(g.scores).toEqual({ A: 0, B: 2, C: 1, D: 0 });
    const v = g.view('B');
    expect(v.teamScores).toEqual([1, 2]);
    expect(v.ownScores).toEqual({ A: 0, B: 2, C: 1, D: 0 });
    expect(v.scores).toEqual({ A: 1, B: 2, C: 1, D: 2 });
    let events: GameEvent[] = [];
    while (!g.over) events = round(g, {});
    expect(g.winners()).toEqual(['B', 'D']);
    expect(g.view('A').places).toEqual({ B: 1, D: 1, A: 2, C: 2 });
    expect(g.places).toEqual(['B', 'D', 'C', 'A']);
    expect(mirchiModule.describe(g, events.at(-1)!, (id) => id ?? '')).toEqual(['over', 'Game over. B and D win with 2 points 🎉']);
  });

  it('equal team scores tie: everyone still in is 1st', () => {
    const g = duo({});
    while (!g.over) round(g, {});
    expect(g.winners()).toEqual(['A', 'C', 'B', 'D']);
    expect(g.view('A').places).toEqual({ A: 1, B: 1, C: 1, D: 1 });
    expect(said(g)).toEqual(['over', 'Game over. Both teams tie with 0 points 🤝']);
  });

  it("a leaver's partner plays on; a whole team gone is a walk-out; a kick that empties a team stops the game", () => {
    const g = duo({});
    g.lock('A', g.diggersOf('A').map(() => wait));
    g.leave('B');
    expect(g.over).toBe(false);
    g.lock('C', g.diggersOf('C').map(() => wait));
    g.lock('D', g.diggersOf('D').map(() => wait));
    expect(g.round).toBe(2);
    g.leave('D');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['A', 'C']);
    expect(g.view('A').places).toEqual({ A: 1, C: 1, B: 2, D: 2 });
    expect(said(g)).toEqual(['over', 'Game over. A and C win 🎉']);
    const k = duo({});
    k.leave('A');
    k.removePlayer('C');
    expect(k.over && k.aborted).toBe(true);
    expect(said(k)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('teams off with 4 players plays solo as before: a burn on seat 2’s chilli pays seat 2', () => {
    const g = duo({ 80: 2 }, false);
    round(g, { A: [dig(80), wait] });
    expect(g.scores).toEqual({ A: 0, B: 0, C: 2, D: 0 });
    const v = g.view('C');
    expect([v.teams, v.teamScores, v.ownScores, v.partnerChillies]).toEqual([null, null, null, null]);
    expect(v.scores).toEqual({ A: 0, B: 0, C: 2, D: 0 });
  });
});
