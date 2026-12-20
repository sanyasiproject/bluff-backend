import { describe, expect, it } from 'vitest';
import { BarsaatGame } from '../src/games/barsaat/game.js';
import { baandhHeights } from '../src/games/barsaat/map.js';
import { barsaatModule } from '../src/games/barsaat/module.js';
import { roomCodec } from '../src/persist/classes.js';
import { mulberry32 } from '../src/rand.js';
import {
  BARSAAT_BAANDH_FIELDS, BARSAAT_BAANDH_SIZE, BARSAAT_LOCK_MS, BARSAAT_NADI_ROUNDS, BARSAAT_NADI_SIZE, barsaatDrain, barsaatFieldWater,
  type BarsaatMode, type BarsaatView,
} from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (mode?: BarsaatMode) => parseConfig({ decks: 1, bluffRule: 'one', game: 'barsaat', ...(mode ? { opts: { mode } } : {}) });
const rnd = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
const view = (g: BarsaatGame, id: string, seated = true): BarsaatView => (barsaatModule.view(g, id, seated) as { barsaat: BarsaatView }).barsaat;
const n = (id: string | null) => id ?? '';

function game(players = 2, mode?: BarsaatMode, bots: string[] = [], seed = 1) {
  let t = 1_000_000;
  const ids = Array.from({ length: players }, (_, i) => `P${i}`);
  const g = new BarsaatGame(ids, cfg(mode), rnd(seed), bots, mulberry32(seed), () => t);
  return { g, ids, tick: (ms: number) => (t += ms) };
}
/** an inland square (not next to the sea) */
const inland = (g: BarsaatGame) => g.height.findIndex((h, i) => h >= 2 && !g.isRock(i) && [i - 1, i + 1, i - g.size, i + g.size].every((j) => g.height[j] >= 0));

describe('Barsaat Nadi Chor', () => {
  it('is the default: island size, rounds, everyone has a dam, heights 0-9 on land and -1 at sea', () => {
    for (const p of [2, 3, 4, 5]) {
      const { g } = game(p);
      const v = view(g, 'P0');
      expect([v.mode, v.phase, v.size, v.rounds, v.round]).toEqual(['nadi', 'build', BARSAAT_NADI_SIZE[p], BARSAAT_NADI_ROUNDS[p], 1]);
      expect(v.damLeft).toEqual(g.order);
      expect(v.height.every((h, i) => (v.coast[i] >= 0 ? h === -1 : h >= 0 && h <= 9))).toBe(true);
      expect(v.draining).toEqual(barsaatDrain(v.height, v.coast, v.size, p).drained.map((x) => Math.round(x * 10) / 10));
      expect(v.lock.endsAt).toBe(1_000_000 + BARSAAT_LOCK_MS);
    }
  });

  it('a lock is final and hidden; refusals read well; all actions land together and the rain scores', () => {
    const { g } = game(2);
    const c = inland(g);
    const sea = g.coast.findIndex((x) => x >= 0);
    expect(() => barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: sea, act: 'dig' } })).toThrow('Pick a land square');
    expect(() => barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: c, act: 'blast' } })).toThrow('Dig, pile or dam');
    expect(() => barsaatModule.move(g, 'P0', { type: 'field', cell: c })).toThrow('The fields are already picked');
    barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: c, act: 'dam' } });
    expect(() => barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: c, act: 'dig' } })).toThrow('Already locked');
    expect(view(g, 'P0').myLock).toEqual({ action: { cell: c, act: 'dam' }, blocks: [] });
    expect(view(g, 'P1').myLock).toBeNull();
    expect(view(g, 'P1').lock.locked).toEqual(['P0']);
    expect(view(g, 'w', false).myLock).toBeNull();
    const h0 = g.height[c];
    const out = barsaatModule.move(g, 'P1', { type: 'lock', action: { cell: c, act: 'dig' } });
    expect(g.height[c]).toBe(Math.min(9, h0 + 3 - 1));
    expect(g.changes[c]).toBe(2);
    expect(g.damLeft).toEqual(['P1']);
    const drained = barsaatDrain(g.height, g.coast, g.size, 2).drained.map((x) => Math.round(x * 10) / 10);
    const v = view(g, 'P0');
    expect(v.scores).toEqual({ P0: drained[0], P1: drained[1] });
    expect(v.last).toEqual({ round: 1, actions: { P0: { cell: c, act: 'dam' }, P1: { cell: c, act: 'dig' } }, blocks: { P0: [], P1: [] }, gained: { P0: drained[0], P1: drained[1] }, monsoon: false });
    const reveal = out.find((e) => e.kind === 'barsaat' && e.ev.type === 'reveal')!;
    expect(barsaatModule.describe(g, reveal, n)).toEqual(['round', `Rain after round 1: P0 +${drained[0]}, P1 +${drained[1]}`]);
    expect(() => barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: c, act: 'dam' } })).toThrow('You have used your dam');
  });

  it('a square changed three times turns to rock', () => {
    const { g } = game(3);
    const c = inland(g);
    for (const id of g.order) barsaatModule.move(g, id, { type: 'lock', action: { cell: c, act: 'pile' } });
    expect(g.changes[c]).toBe(3);
    expect(g.isRock(c)).toBe(true);
    expect(() => barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: c, act: 'dig' } })).toThrow('That square has turned to rock');
  });

  it('the deadline plays the weakest bot for whoever has not locked (auto); bots lock earlier on their own plan', () => {
    const { g, tick } = game(2);
    barsaatModule.move(g, 'P0', { type: 'lock', action: { cell: inland(g), act: 'pile' } });
    const step = barsaatModule.auto(g)!;
    expect(step.delayMs).toBe(BARSAAT_LOCK_MS);
    tick(BARSAAT_LOCK_MS);
    expect(step.run()[0]).toEqual({ kind: 'barsaat', ev: { type: 'lock', playerId: 'P1', auto: true } });
    expect(g.round).toBe(2);
    const b = game(3, 'nadi', ['P1', 'P2']).g;
    const a = barsaatModule.auto(b)!;
    expect(a.delayMs).toBeLessThan(BARSAAT_LOCK_MS);
  });

  it('plays to the end; equal points share first; leaving keeps points and a walk-out wins', () => {
    const { g } = game(2);
    for (let r = 0; r < g.rounds; r++) for (const id of g.order) barsaatModule.move(g, id, { type: 'lock', action: { cell: inland(g), act: 'pile' } });
    expect(g.over).toBe(true);
    expect(view(g, 'P0').lock.endsAt).toBeNull();
    const line = barsaatModule.describe(g, { kind: 'gameOver', loserId: null }, n)![1];
    expect(line).toMatch(/^Game over\. (P\d wins with|P0 and P1 share first with) [\d.]+ points? 🎉$/);
    const w = game(3).g;
    w.leave('P1');
    expect(view(w, 'P0').out).toEqual(['P1']);
    w.leave('P2');
    expect(w.winners()).toEqual(['P0']);
  });
});

describe('Barsaat Baandh', () => {
  it('a symmetric hillside of heights 0-3; snake-order field draft from the starter', () => {
    for (const p of [2, 3, 4, 5]) {
      const { size, height } = baandhHeights(p, rnd(p));
      expect(size).toBe(BARSAAT_BAANDH_SIZE[p]);
      for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) expect(height[c * size + size - 1 - r]).toBe(height[r * size + c]);
      expect(height.every((h) => h >= 0 && h <= 3)).toBe(true);
    }
    const { g } = game(3, 'baandh');
    g.startWith('P1');
    const v = view(g, 'P0');
    expect([v.phase, v.turnId, v.lock.endsAt, v.rounds]).toEqual(['draft', 'P1', null, 8]);
    const picks: string[] = [];
    let cell = 0;
    while (g.phase === 'draft') {
      picks.push(g.turnId!);
      if (cell === 1) expect(() => barsaatModule.move(g, g.turnId!, { type: 'field', cell: 0 })).toThrow('That square is a field already');
      expect(() => barsaatModule.move(g, g.order.find((id) => id !== g.turnId)!, { type: 'field', cell: 40 })).toThrow('Not your turn');
      const out = barsaatModule.move(g, g.turnId!, { type: 'field', cell: cell++ });
      expect(barsaatModule.describe(g, out[0], n)).toEqual(['play', `${picks[picks.length - 1]} takes a field`]);
    }
    expect(picks).toEqual(['P1', 'P2', 'P0', 'P0', 'P2', 'P1', 'P1', 'P2', 'P0']);
    expect(g.fields.filter((f) => f >= 0)).toHaveLength(3 * BARSAAT_BAANDH_FIELDS[3]);
    expect([g.phase, g.turnId]).toEqual(['build', null]);
  });

  it('blocks: as many as you have (repeats stack); the last place gets a third; monsoons after 3, 6 and 8 score field water x1, x2, x3', () => {
    const { g } = game(2, 'baandh');
    while (g.phase === 'draft') barsaatModule.move(g, g.turnId!, { type: 'field', cell: g.fields.findIndex((f) => f < 0) });
    expect(view(g, 'P0').blocks).toEqual({ P0: 2, P1: 2 });
    expect(() => barsaatModule.move(g, 'P0', { type: 'lock', blocks: [7] })).toThrow('Drop 2 mud blocks');
    const mults: number[] = [];
    for (let r = 1; r <= 8; r++) {
      const v = view(g, 'P0');
      const b = v.blocks;
      if (r > 1 && v.scores.P0 !== v.scores.P1) expect(Object.values(b).sort()).toEqual([2, 3]);
      const before = g.height.slice();
      barsaatModule.move(g, 'P0', { type: 'lock', blocks: new Array(b.P0).fill(14) });
      const out = barsaatModule.move(g, 'P1', { type: 'lock', blocks: new Array(b.P1).fill(21) });
      if (r < 8) expect(g.height[14]).toBe(Math.min(9, before[14] + b.P0));
      const rev = out.find((e) => e.kind === 'barsaat' && e.ev.type === 'reveal')!;
      if (rev.kind === 'barsaat' && rev.ev.type === 'reveal') {
        mults.push(rev.ev.monsoon);
        const line = barsaatModule.describe(g, rev, n);
        if (rev.ev.monsoon > 0) {
          expect(line![1]).toMatch(new RegExp(`^Monsoon ×${rev.ev.monsoon} after round ${r}: P0 \\+[\\d.]+, P1 \\+[\\d.]+$`));
          const water = barsaatFieldWater(g.height, g.fields, g.size, 2);
          expect(rev.ev.gained).toEqual({ P0: water[0] * rev.ev.monsoon, P1: water[1] * rev.ev.monsoon });
        } else expect(line).toBeNull();
      }
    }
    expect(mults).toEqual([0, 0, 1, 0, 0, 2, 0, 3]);
    expect(g.over).toBe(true);
  });

  it('a saved Baandh game comes back the same and plays on', () => {
    const { g } = game(3, 'baandh');
    while (g.phase === 'draft') barsaatModule.move(g, g.turnId!, { type: 'field', cell: g.fields.findIndex((f) => f < 0) });
    barsaatModule.move(g, 'P0', { type: 'lock', blocks: [1, 2] });
    const back = roomCodec.decode(JSON.parse(JSON.stringify(roomCodec.encode(g)))) as BarsaatGame;
    // the clock comes back as the real one
    const plain = (v: BarsaatView) => ({ ...v, lock: { ...v.lock, now: 0 } });
    expect(plain(view(back, 'P0'))).toEqual(plain(view(g, 'P0')));
    barsaatModule.move(back, 'P1', { type: 'lock', blocks: [3, 3] });
    barsaatModule.move(back, 'P2', { type: 'lock', blocks: [4, 4] });
    expect(back.round).toBe(2);
  });

  it('the start lines', () => {
    expect(barsaatModule.describe(game(5, 'baandh').g, { kind: 'barsaat', ev: { type: 'start' } }, n)).toEqual(['round', 'Baandh: pick 2 fields each, then 8 rounds of mud blocks']);
    expect(barsaatModule.describe(game(4).g, { kind: 'barsaat', ev: { type: 'start' } }, n)).toEqual(['round', 'Nadi Chor: 8 rounds. Dig, pile or dam one square a round']);
    expect(() => barsaatModule.checkStart!(cfg(), 6)).toThrow('Barsaat needs 2 to 5 players');
  });
});

describe('Barsaat 2v2', () => {
  const ids = ['P0', 'P1', 'P2', 'P3'];
  const duo = (mode?: BarsaatMode, teams = true, seed = 1, bots: string[] = []) => {
    const t = 1_000_000;
    const c = parseConfig({ decks: 1, bluffRule: 'one', game: 'barsaat', teams, ...(mode ? { opts: { mode } } : {}) });
    return new BarsaatGame(ids, c, rnd(seed), bots, mulberry32(seed), () => t);
  };
  const tenth = (x: number) => Math.round(x * 10) / 10;
  const over = (g: BarsaatGame) => barsaatModule.describe(g, { kind: 'gameOver', loserId: null }, n)!;
  /** every seat still in piles the same inland square */
  const round = (g: BarsaatGame) => {
    const c = inland(g);
    for (const id of g.still()) barsaatModule.move(g, id, { type: 'lock', action: { cell: c, act: c >= 0 ? 'pile' : 'dig' } });
  };
  /** Baandh's draft on edge squares only: the edge drains, so these fields never hold water */
  const edgeDraft = (g: BarsaatGame) => {
    const edge = g.fields.map((_, i) => i).filter((i) => [Math.floor(i / g.size), i % g.size].some((x) => x === 0 || x === g.size - 1));
    while (g.phase === 'draft') barsaatModule.move(g, g.turnId!, { type: 'field', cell: edge.find((i) => g.fields[i] < 0)! });
  };

  it('Nadi Chor: partners hold opposite coasts; the team scores both coasts; draining stays by seat', () => {
    const g = duo();
    expect(g.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    const s = g.size;
    g.coast.forEach((k, i) => {
      if (k >= 0) expect(g.coast[(s - 1 - Math.floor(i / s)) * s + (s - 1 - (i % s))]).toBe((k + 2) % 4);
    });
    round(g);
    const v = view(g, 'P1');
    expect(v.draining).toEqual(barsaatDrain(g.height, g.coast, s, 4).drained.map(tenth));
    expect(v.ownScores).toEqual(v.last!.gained);
    expect(v.teamScores).toEqual([tenth(v.last!.gained.P0 + v.last!.gained.P2), tenth(v.last!.gained.P1 + v.last!.gained.P3)]);
    expect(v.scores).toEqual({ P0: v.teamScores![0], P1: v.teamScores![1], P2: v.teamScores![0], P3: v.teamScores![1] });
    // teams off: own points, no team fields
    const solo = duo('nadi', false);
    round(solo);
    const w = view(solo, 'P0');
    expect([solo.teams, w.teams, w.teamScores, w.ownScores]).toEqual([null, null, null, null]);
    expect(w.scores).toEqual(w.last!.gained);
  });

  it("Baandh: snake draft A1 B1 A2 B2 B2 A2 B1 A1; the extra block goes to both partners of the trailing team", () => {
    const g = duo('baandh');
    g.startWith('P0');
    expect(g.draftQueue).toEqual(['P0', 'P1', 'P2', 'P3', 'P3', 'P2', 'P1', 'P0', 'P0', 'P1', 'P2', 'P3']);
    edgeDraft(g);
    expect(view(g, 'P0').blocks).toEqual({ P0: 2, P1: 2, P2: 2, P3: 2 });
    // P2 is the lowest alone, but team 1 trails: 1 against 0.5
    Object.assign(g.scores, { P0: 1, P1: 0, P2: 0, P3: 0.5 });
    for (const id of ids) barsaatModule.move(g, id, { type: 'lock', blocks: [9, 9] });
    expect(view(g, 'P0').blocks).toEqual({ P0: 2, P1: 3, P2: 2, P3: 3 });
    expect(view(g, 'P0').teamScores).toEqual([1, 0.5]);
    // teams level: nobody gets the extra block
    Object.assign(g.scores, { P0: 1, P1: 0, P2: 0, P3: 1 });
    for (const id of ids) barsaatModule.move(g, id, { type: 'lock', blocks: new Array(g.blocks[id]).fill(9) });
    expect(view(g, 'P0').blocks).toEqual({ P0: 2, P1: 2, P2: 2, P3: 2 });
    // teams off: the lowest players do
    const s = duo('baandh', false);
    s.startWith('P0');
    edgeDraft(s);
    Object.assign(s.scores, { P0: 1, P1: 0, P2: 0, P3: 0.5 });
    for (const id of ids) barsaatModule.move(s, id, { type: 'lock', blocks: [9, 9] });
    expect(view(s, 'P0').blocks).toEqual({ P0: 2, P1: 3, P2: 3, P3: 2 });
  });

  it('a team wins together; equal teams tie and everyone is 1st', () => {
    const t = duo('baandh');
    edgeDraft(t);
    while (!t.over) for (const id of ids) barsaatModule.move(t, id, { type: 'lock', blocks: new Array(t.blocks[id]).fill(9) });
    expect(t.teamScores()).toEqual([0, 0]);
    expect(t.winners()).toEqual(['P0', 'P2', 'P1', 'P3']);
    expect(view(t, 'P0').places).toEqual({ P0: 1, P1: 1, P2: 1, P3: 1 });
    expect(over(t)).toEqual(['over', 'Game over. Both teams tie with 0 points 🤝']);
    const g = duo('baandh');
    edgeDraft(g);
    g.scores.P3 = 4;
    while (!g.over) for (const id of ids) barsaatModule.move(g, id, { type: 'lock', blocks: new Array(g.blocks[id]).fill(9) });
    expect(g.winners()).toEqual(['P1', 'P3']);
    expect(view(g, 'P0').places).toEqual({ P1: 1, P3: 1, P0: 2, P2: 2 });
    expect(g.places).toEqual(['P1', 'P3', 'P0', 'P2']);
    expect(over(g)).toEqual(['over', 'Game over. P1 and P3 win with 4 points 🎉']);
  });

  it("a leaver's points stay in the pool and the partner plays on; a team fully gone is a walk-out", () => {
    const g = duo();
    round(g);
    const was = g.scores.P2;
    g.leave('P2');
    expect(g.over).toBe(false);
    const c = inland(g);
    for (const id of ['P0', 'P1']) barsaatModule.move(g, id, { type: 'lock', action: { cell: c, act: 'pile' } });
    expect(g.round).toBe(2);
    barsaatModule.move(g, 'P3', { type: 'lock', action: { cell: c, act: 'pile' } });
    expect(g.round).toBe(3);
    expect(g.scores.P2).toBe(was);
    expect(g.last!.gained.P2).toBeUndefined();
    expect(view(g, 'P1').scores.P0).toBe(tenth(g.scores.P0 + was));
    g.leave('P0');
    expect([g.over, g.walkout, g.winners()]).toEqual([true, true, ['P1', 'P3']]);
    expect(view(g, 'P1').places).toEqual({ P1: 1, P3: 1, P0: 2, P2: 2 });
    expect(over(g)).toEqual(['over', 'Game over. P1 and P3 win 🎉']);
    const k = duo();
    k.leave('P0');
    k.removePlayer('P2');
    expect([k.over, k.aborted, k.winners()]).toEqual([true, true, []]);
    expect(over(k)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('bots play whole 2v2 games in both modes', () => {
    for (const mode of ['nadi', 'baandh'] as BarsaatMode[]) {
      const r = mulberry32(23);
      const g = duo(mode, true, 4, ids);
      while (!g.over) {
        if (g.phase === 'draft') barsaatModule.move(g, g.turnId!, barsaatModule.botMove(g, g.turnId!, 'hard', r));
        else for (const id of ids) if (!g.locks.has(id)) barsaatModule.move(g, id, barsaatModule.botMove(g, id, 'hard', r));
      }
      expect(Object.keys(view(g, 'P0').places)).toHaveLength(4);
    }
  });
});
