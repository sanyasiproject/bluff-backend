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
