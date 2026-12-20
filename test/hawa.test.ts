import { describe, expect, it } from 'vitest';
import { decide as decideHawa } from '../src/games/hawa/brain.js';
import { HawaGame } from '../src/games/hawa/game.js';
import { makeMap, makeSector } from '../src/games/hawa/map.js';
import { hawaModule, parseHawaMove } from '../src/games/hawa/module.js';
import { mulberry32 } from '../src/rand.js';
import { HAWA_BALLOONS, HAWA_COLS, HAWA_LOCK_MS, HAWA_ROWS, HAWA_SHIFT_ROUND, HAWA_VILLAGES, hawaHolders, hawaStep, hawaWind, type HawaBalloon, type HawaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'hawa' });
const seeded = (seed: number) => {
  const r = mulberry32(seed);
  return (m: number) => Math.floor(r() * m);
};
/** a game on a fake clock */
function make(n = 2, seed = 1, bots: string[] = []) {
  const ids = Array.from({ length: n }, (_, i) => `P${i}`);
  let t = 1_000_000;
  const g = new HawaGame(ids, cfg(), seeded(seed), bots, mulberry32(seed + 1), () => t);
  return { g, ids, tick: (ms: number) => (t += ms), at: () => t };
}
const view = (g: HawaGame, id: string, seated = true): HawaView => (hawaModule.view(g, id, seated) as { hawa: HawaView }).hawa;
const ball = (seat: number, row: number, col: number, k = 0): HawaBalloon => ({ seat, k, row, col, layer: 1, out: false, homeRow: row, homeCol: col });

describe('Hawa Ka Rukh map', () => {
  it('one sector copied per seat: same wind and villages in every sector, balloons at the same spots', () => {
    for (const n of [2, 3, 4, 5]) {
      const m = makeMap(n, seeded(n));
      expect(m.cols).toBe(HAWA_COLS[n]);
      expect(m.sector).toBe(HAWA_COLS[n] / n);
      expect(m.villages).toHaveLength(HAWA_VILLAGES * n);
      expect(m.balloons).toHaveLength(HAWA_BALLOONS[n] * n);
      for (let l = 0; l < 3; l++) for (let r = 0; r < HAWA_ROWS; r++) for (let c = 0; c < m.cols; c++) expect(m.wind[l][r * m.cols + c]).toEqual(m.wind[l][r * m.cols + (c % m.sector)]);
      const shifted = (seat: number) => m.villages.filter((v) => Math.floor((v.cell % m.cols) / m.sector) === seat).map((v) => ({ cell: v.cell - seat * m.sector, value: v.value }));
      for (let s = 1; s < n; s++) expect(shifted(s)).toEqual(shifted(0));
      for (const b of m.balloons) {
        expect(b.layer).toBe(1);
        expect(b.col - b.seat * m.sector).toBe(m.balloons[b.k].col);
        expect(b.row).toBe(m.balloons[b.k].row);
      }
    }
  });

  it('winds by layer: the high jet blows east 1-2, the middle crosses (dx ±1, dy ±1), the low eddies never leave the strip', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const w = [12, 8, 6][seed % 3];
      const s = makeSector(w, seeded(seed));
      for (let i = 0; i < HAWA_ROWS * w; i++) {
        const r = Math.floor(i / w);
        const [hx, hy] = s.wind[2][i];
        expect([1, 2]).toContain(hx);
        expect(hy).toBe(0);
        const [mx, my] = s.wind[1][i];
        expect(Math.abs(mx)).toBe(1);
        expect(Math.abs(my)).toBe(1);
        const [lx, ly] = s.wind[0][i];
        expect(Math.abs(lx)).toBeLessThanOrEqual(1);
        expect(Math.abs(ly)).toBeLessThanOrEqual(1);
        expect(r + ly).toBeGreaterThanOrEqual(0);
        expect(r + ly).toBeLessThan(HAWA_ROWS);
      }
      // a balloon on an eddy's ring stays near its village for good
      const e = s.eddies[0];
      let row = e.row - 1;
      let col = e.col;
      for (let t = 0; t < 16; t++) {
        const [dx, dy] = s.wind[0][row * w + col];
        row += dy;
        col = (((col + dx) % w) + w) % w;
        expect(Math.abs(row - e.row)).toBeLessThanOrEqual(1);
      }
      expect(s.villages).toHaveLength(HAWA_VILLAGES);
      for (const v of s.villages) {
        expect(v.value).toBeGreaterThanOrEqual(1);
        expect(v.value).toBeLessThanOrEqual(3);
      }
    }
  });

  it('hawaStep: change layer (kept to 0..2), then that layer’s wind; the strip wraps east-west; the high jet flips from round 7', () => {
    const cols = 4;
    const cell = (dx: number, dy: number) => Array.from({ length: HAWA_ROWS * cols }, () => [dx, dy] as [number, number]);
    const wind = [cell(0, 1), cell(-1, -1), cell(2, 0)];
    expect(hawaStep({ row: 3, col: 3, layer: 1 }, 1, wind, 1, cols)).toEqual({ row: 3, col: 1, layer: 2, lost: false });
    expect(hawaStep({ row: 3, col: 1, layer: 2 }, 1, wind, HAWA_SHIFT_ROUND, cols)).toEqual({ row: 3, col: 3, layer: 2, lost: false });
    expect(hawaWind(wind, 2, 0, HAWA_SHIFT_ROUND - 1)).toEqual([2, 0]);
    expect(hawaStep({ row: 0, col: 0, layer: 1 }, 0, wind, 1, cols)).toMatchObject({ row: -1, col: 3, lost: true });
    expect(hawaStep({ row: 7, col: 0, layer: 0 }, -1, wind, 1, cols)).toMatchObject({ row: 8, layer: 0, lost: true });
  });

  it('hawaHolders: nearest balloon within 2 holds, rivals tied jam (-2), a seat’s own tie still holds, out balloons never', () => {
    const cols = 24;
    const v = [{ cell: 3 * cols + 5 }];
    expect(hawaHolders(v, [ball(0, 3, 7), ball(1, 4, 6)], cols)).toEqual([1]);
    expect(hawaHolders(v, [ball(0, 3, 6), ball(1, 3, 4)], cols)).toEqual([-2]);
    expect(hawaHolders(v, [ball(0, 3, 6), ball(0, 3, 4, 1)], cols)).toEqual([0]);
    expect(hawaHolders(v, [ball(0, 3, 8)], cols)).toEqual([-1]);
    expect(hawaHolders(v, [{ ...ball(0, 3, 5), out: true }], cols)).toEqual([-1]);
    // wraps east-west
    expect(hawaHolders([{ cell: 2 * cols + 0 }], [ball(1, 2, 23)], cols)).toEqual([1]);
  });
});

describe('Hawa Ka Rukh moves', () => {
  it('parses set and lock payloads, refusing bad ones', () => {
    expect(parseHawaMove({ type: 'set', balloon: 1, d: -1 })).toEqual({ type: 'set', balloon: 1, d: -1 });
    expect(parseHawaMove({ type: 'lock' })).toEqual({ type: 'lock' });
    expect(parseHawaMove({ type: 'lock', d: [1, 0] })).toEqual({ type: 'lock', d: [1, 0] });
    expect(() => parseHawaMove({ type: 'set', balloon: 0, d: 2 })).toThrow('Pick up, hold or down');
    expect(() => parseHawaMove({ type: 'go' })).toThrow('Invalid move');
  });

  it('sets show only to their own seat; a lock is final; the round resolves once everyone locked', () => {
    const { g, ids } = make(3);
    const [a, b, c] = ids;
    hawaModule.move(g, a, { type: 'set', balloon: 1, d: 1 });
    expect(view(g, a).myDraft).toEqual([0, 1]);
    expect(view(g, b).myDraft).toEqual([0, 0]);
    expect(view(g, 'watcher', false).myDraft).toBeNull();
    expect(() => hawaModule.move(g, a, { type: 'set', balloon: 2, d: 1 })).toThrow('Pick one of your balloons');
    const ev = hawaModule.move(g, a, { type: 'lock' });
    expect(ev).toEqual([{ kind: 'hawa', ev: { type: 'lock', playerId: a, auto: false } }]);
    expect(view(g, a).myLock).toEqual([0, 1]);
    expect(view(g, b).myLock).toBeNull();
    expect(view(g, b).lock.locked).toEqual([a]);
    // what a locked rival chose never shows before the reveal
    expect(JSON.stringify(view(g, b))).not.toContain('"choices"');
    expect(() => hawaModule.move(g, a, { type: 'lock' })).toThrow('Already locked');
    expect(() => hawaModule.move(g, a, { type: 'set', balloon: 0, d: 1 })).toThrow('Already locked');
    expect(() => hawaModule.move(g, b, { type: 'lock', d: [1] })).toThrow('Pick a choice for each of your 2 balloons');
    hawaModule.move(g, b, { type: 'lock', d: [-1, 0] });
    const before = g.balloons.map((x) => ({ ...x }));
    const out = hawaModule.move(g, c, { type: 'lock', d: [0, 0] });
    expect(out.some((e) => e.kind === 'hawa' && e.ev.type === 'reveal')).toBe(true);
    expect(g.round).toBe(2);
    expect(g.last!.choices).toEqual({ [a]: [0, 1], [b]: [-1, 0], [c]: [0, 0] });
    // every balloon moved by hawaStep with its seat's choice
    for (const x of before) {
      const d = g.last!.choices[ids[x.seat]][x.k];
      const s = hawaStep(x, d, g.wind, 1, g.cols);
      expect(g.balloons.find((y) => y.seat === x.seat && y.k === x.k)).toMatchObject({ col: s.col, layer: s.layer, out: s.lost });
    }
    // scores follow the holders
    const sum = ids.map((id, seat) => g.holders.reduce((s, h, i) => s + (h === seat ? g.villages[i].value : 0), 0));
    expect(ids.map((id) => g.scores.get(id))).toEqual(sum);
    expect(view(g, a).myDraft).toEqual([0, 0]);
    expect(view(g, a).moves).toBe(1);
  });

  it('at the deadline: sets count for a seat that never locked, else a stand-in, both marked auto', () => {
    const { g, ids, tick } = make(2);
    hawaModule.move(g, ids[0], { type: 'set', balloon: 2, d: -1 });
    const step = hawaModule.auto(g)!;
    expect(step.delayMs).toBe(HAWA_LOCK_MS);
    tick(HAWA_LOCK_MS);
    const ev = step.run();
    expect(ev.filter((e) => e.kind === 'hawa' && e.ev.type === 'lock' && e.ev.auto)).toHaveLength(2);
    expect(g.last!.choices[ids[0]]).toEqual([0, 0, -1]);
    expect(g.last!.choices[ids[1]]).toHaveLength(3);
    // the next round's clock starts after the reveal pause
    expect(g.endsAt).toBeGreaterThan(g.now() + HAWA_LOCK_MS);
  });

  it('bots lock on their own a moment after the round opens', () => {
    const { g, ids, tick } = make(2, 4, ['P1']);
    const step = hawaModule.auto(g)!;
    expect(step.delayMs).toBeLessThan(HAWA_LOCK_MS);
    tick(step.delayMs);
    step.run();
    expect(g.locks.has(ids[1])).toBe(true);
    expect(g.locks.get(ids[1])!.auto).toBe(false);
    expect(hawaModule.auto(g)!.delayMs).toBe(g.endsAt - g.now());
  });

  it('a balloon blown off the edge scores nothing that round and relaunches at home on the middle layer, its choice ignored', () => {
    const { g, ids } = make(2);
    const cols = g.cols;
    // a wind that throws everything north on the middle layer
    for (let i = 0; i < HAWA_ROWS * cols; i++) g.wind[1][i] = [0, -1];
    g.balloons = g.balloons.map((x) => (x.seat === 0 && x.k === 0 ? { ...x, row: 0, layer: 1 } : x));
    hawaModule.move(g, ids[0], { type: 'lock', d: [0, 0, 0] });
    hawaModule.move(g, ids[1], { type: 'lock', d: [0, 0, 0] });
    const b = g.balloons.find((x) => x.seat === 0 && x.k === 0)!;
    expect(b.out).toBe(true);
    expect(g.last!.lost).toEqual([{ seat: 0, k: 0 }]);
    hawaModule.move(g, ids[0], { type: 'lock', d: [1, 0, 0] });
    hawaModule.move(g, ids[1], { type: 'lock', d: [0, 0, 0] });
    expect(g.balloons.find((x) => x.seat === 0 && x.k === 0)).toMatchObject({ row: b.homeRow, col: b.homeCol, layer: 1, out: false });
  });

  it('the high jet blows west from the shift round on', () => {
    const { g, ids } = make(2);
    g.balloons = g.balloons.map((x) => ({ ...x, row: 3, layer: 2 }));
    for (let r = 1; r < HAWA_SHIFT_ROUND; r++) for (const id of ids) hawaModule.move(g, id, { type: 'lock', d: [0, 0, 0] });
    expect(g.round).toBe(HAWA_SHIFT_ROUND);
    const b = { ...g.balloons[0] };
    const [dx] = g.wind[2][b.row * g.cols + b.col];
    for (const id of ids) hawaModule.move(g, id, { type: 'lock', d: [0, 0, 0] });
    expect(g.balloons[0].col).toBe((((b.col - dx) % g.cols) + g.cols) % g.cols);
  });
});

describe('Hawa Ka Rukh endings', () => {
  it('12 rounds, then equal scores share a place and every 1st is a winner', () => {
    const { g, ids } = make(3);
    // nobody can ever hold anything: everyone ties on 0
    g.villages.length = 0;
    for (let r = 0; r < 12; r++) for (const id of ids) hawaModule.move(g, id, { type: 'lock' });
    expect(g.over).toBe(true);
    expect(g.winners().sort()).toEqual([...ids].sort());
    expect(view(g, ids[0]).places).toEqual({ P0: 1, P1: 1, P2: 1 });
    expect(view(g, ids[0]).lock.endsAt).toBeNull();
    expect(g.losers()).toEqual([]);
  });

  it('places rank by score; a leaver keeps the score but places last; their balloons leave the sky', () => {
    const { g, ids } = make(3);
    hawaModule.move(g, ids[0], { type: 'lock' });
    hawaModule.move(g, ids[1], { type: 'lock' });
    g.leave(ids[2]);
    // the rest had all locked: the round resolved without them
    expect(g.round).toBe(2);
    expect(g.balloons.some((b) => b.seat === 2)).toBe(false);
    expect(view(g, ids[0]).out).toEqual([ids[2]]);
    expect(() => hawaModule.move(g, ids[2], { type: 'lock' })).toThrow("You're not playing this game");
    g.scores.set(ids[2], 999);
    g.scores.set(ids[0], 5);
    while (!g.over) for (const id of ids.slice(0, 2)) if (g.inPlay(id)) hawaModule.move(g, id, { type: 'lock' });
    expect(g.placeOf(ids[2])).toBe(3);
    expect(g.losers()).toContain(ids[2]);
    expect(g.places[2]).toBe(ids[2]);
  });

  it('two players: a walk-out hands the game to the other; a kick stops it with no winner', () => {
    const a = make(2);
    a.g.leave('P1');
    expect(a.g.over).toBe(true);
    expect(a.g.winners()).toEqual(['P0']);
    expect(a.g.losers()).toEqual(['P1']);
    const b = make(2);
    b.g.removePlayer('P1');
    expect(b.g.aborted).toBe(true);
    expect(b.g.winners()).toEqual([]);
    expect(b.g.placeOf('P0')).toBeNull();
  });

  it('closing with only bots left: no winner', () => {
    const { g } = make(3);
    g.close();
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual([]);
  });

  it('refuses fewer than 2 or more than 5 players', () => {
    expect(() => hawaModule.checkStart!(cfg(), 1)).toThrow();
    expect(() => hawaModule.checkStart!(cfg(), 6)).toThrow();
    expect(() => hawaModule.checkStart!(cfg(), 5)).not.toThrow();
  });
});

describe('Hawa Ka Rukh 2v2', () => {
  const tcfg = (teams: boolean) => parseConfig({ decks: 1, bluffRule: 'one', game: 'hawa', teams });
  /** a 4-seat game (2v2 unless teams is false) on a fake clock */
  function make4(teams = true, seed = 1, bots: string[] = []) {
    const ids = ['P0', 'P1', 'P2', 'P3'];
    let t = 1_000_000;
    const g = new HawaGame(ids, tcfg(teams), seeded(seed), bots, mulberry32(seed + 1), () => t);
    return { g, ids, tick: (ms: number) => (t += ms) };
  }
  /** still air on every layer, one village and the balloons given */
  function still(g: HawaGame, village: { cell: number; value: number }, balloons: HawaBalloon[]) {
    for (const l of g.wind) for (let i = 0; i < l.length; i++) l[i] = [0, 0];
    g.villages.length = 0;
    g.villages.push(village);
    g.balloons = balloons;
  }
  const lockAll = (g: HawaGame) => {
    for (const id of g.still()) if (!g.locks.has(id)) hawaModule.move(g, id, { type: 'lock', d: [0, 0] });
  };
  const name = (id: string | null) => id ?? '?';

  it('teams are [[o0, o2], [o1, o3]]; solo 4 players has none', () => {
    const { g } = make4();
    expect(g.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    const v = view(g, 'P0');
    expect(v.teams).toEqual([['P0', 'P2'], ['P1', 'P3']]);
    expect(v.teamScores).toEqual([0, 0]);
    const s = make4(false).g;
    expect(s.teams).toBeNull();
    expect(view(s, 'P0').teams).toBeNull();
    expect(view(s, 'P0').teamScores).toBeNull();
    expect(view(s, 'P0').ownScores).toBeNull();
  });

  it('scores are pooled: a village goes to the team; teamScores and ownScores add up', () => {
    const { g } = make4();
    const cols = g.cols;
    still(g, { cell: 3 * cols + 5, value: 3 }, [ball(0, 3, 6), ball(0, 7, 15, 1), ball(1, 0, 20), ball(1, 7, 20, 1), ball(2, 0, 12), ball(2, 7, 12, 1), ball(3, 0, 23), ball(3, 7, 23, 1)]);
    lockAll(g);
    const v = view(g, 'P1');
    expect(v.ownScores).toEqual({ P0: 3, P1: 0, P2: 0, P3: 0 });
    expect(v.teamScores).toEqual([3, 0]);
    expect(v.scores).toEqual({ P0: 3, P1: 0, P2: 3, P3: 0 });
    expect(v.last!.gained).toEqual({ P0: 3, P1: 0, P2: 0, P3: 0 });
  });

  it('partners never jam each other: a tie between partners goes to the lower seat; a tie with a rival still jams', () => {
    const cols = 24;
    const vil = [{ cell: 3 * cols + 5 }];
    const team = [0, 1, 0, 1];
    expect(hawaHolders(vil, [ball(0, 3, 6), ball(2, 3, 4)], cols, team)).toEqual([0]);
    expect(hawaHolders(vil, [ball(2, 3, 6), ball(0, 3, 4)], cols, team)).toEqual([0]);
    expect(hawaHolders(vil, [ball(0, 3, 6), ball(1, 3, 4)], cols, team)).toEqual([-2]);
    expect(hawaHolders(vil, [ball(0, 3, 6), ball(2, 3, 4), ball(3, 4, 5)], cols, team)).toEqual([-2]);
    // in the game: the team scores it, the lower seat gets the own credit
    const { g } = make4();
    still(g, { cell: 3 * g.cols + 5, value: 2 }, [ball(0, 3, 6), ball(0, 7, 15, 1), ball(2, 3, 4), ball(2, 7, 12, 1), ball(1, 0, 20), ball(1, 7, 20, 1), ball(3, 0, 23), ball(3, 7, 23, 1)]);
    lockAll(g);
    expect(g.holders).toEqual([0]);
    expect(view(g, 'P0').ownScores).toEqual({ P0: 2, P1: 0, P2: 0, P3: 0 });
    expect(view(g, 'P0').teamScores).toEqual([2, 0]);
  });

  it('the same tie with teams off and 4 players jams as before', () => {
    const { g } = make4(false);
    still(g, { cell: 3 * g.cols + 5, value: 2 }, [ball(0, 3, 6), ball(0, 7, 15, 1), ball(2, 3, 4), ball(2, 7, 12, 1), ball(1, 0, 20), ball(1, 7, 20, 1), ball(3, 0, 23), ball(3, 7, 23, 1)]);
    lockAll(g);
    expect(g.holders).toEqual([-2]);
    expect(view(g, 'P0').scores).toEqual({ P0: 0, P1: 0, P2: 0, P3: 0 });
  });

  it('choices stay secret from the partner', () => {
    const { g } = make4();
    hawaModule.move(g, 'P0', { type: 'set', balloon: 1, d: 1 });
    expect(view(g, 'P0').myDraft).toEqual([0, 1]);
    expect(view(g, 'P2').myDraft).toEqual([0, 0]);
    hawaModule.move(g, 'P0', { type: 'lock' });
    expect(view(g, 'P2').myLock).toBeNull();
  });

  it('the end: both partners win, places 1 and 2; the line names both winners', () => {
    const { g } = make4();
    still(g, { cell: 3 * g.cols + 5, value: 1 }, [ball(1, 3, 6), ball(1, 7, 15, 1), ball(0, 0, 20), ball(0, 7, 20, 1), ball(2, 0, 12), ball(2, 7, 12, 1), ball(3, 0, 23), ball(3, 7, 23, 1)]);
    for (let r = 0; r < 12; r++) lockAll(g);
    expect(g.over).toBe(true);
    expect(view(g, 'P0').teamScores).toEqual([0, 12]);
    expect(g.winners()).toEqual(['P1', 'P3']);
    expect(view(g, 'P0').places).toEqual({ P0: 2, P1: 1, P2: 2, P3: 1 });
    expect(g.places.slice(0, 2)).toEqual(['P1', 'P3']);
    expect(g.losers().sort()).toEqual(['P0', 'P2']);
    expect(hawaModule.describe!(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. P1 and P3 win with 12 points 🎉']);
  });

  it('a tie makes everyone 1st', () => {
    const { g } = make4();
    g.villages.length = 0;
    for (let r = 0; r < 12; r++) lockAll(g);
    expect(g.winners().sort()).toEqual(['P0', 'P1', 'P2', 'P3']);
    expect(view(g, 'P0').places).toEqual({ P0: 1, P1: 1, P2: 1, P3: 1 });
    expect(hawaModule.describe!(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. Both teams tie with 0 points 🤝']);
  });

  it('a leaver’s partner plays on; their points stay in the pool; a team fully gone is a walk-out', () => {
    const { g } = make4();
    g.scores.set('P2', 5);
    g.leave('P2');
    expect(g.over).toBe(false);
    expect(g.balloons.some((b) => b.seat === 2)).toBe(false);
    expect(view(g, 'P1').teamScores![0]).toBe(5);
    lockAll(g);
    expect(g.round).toBe(2);
    g.leave('P0');
    expect(g.over).toBe(true);
    expect(g.walkout).toBe(true);
    expect(g.winners()).toEqual(['P1', 'P3']);
    expect(view(g, 'P1').places).toEqual({ P0: 2, P1: 1, P2: 2, P3: 1 });
    expect(hawaModule.describe!(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game over. P1 and P3 win 🎉']);
  });

  it('a kick that empties a team stops the game with no winner', () => {
    const { g } = make4();
    g.removePlayer('P1');
    expect(g.over).toBe(false);
    g.removePlayer('P3');
    expect(g.aborted).toBe(true);
    expect(g.winners()).toEqual([]);
    expect(hawaModule.describe!(g, { kind: 'gameOver', loserId: null }, name)).toEqual(['over', 'Game stopped, a team lost its players. No coins moved']);
  });

  it('bots never fly in to jam their partner’s village', () => {
    const { g } = make4();
    const cols = g.cols;
    // low blows west, mid holds, high blows east
    g.wind[0].fill([-1, 0]);
    g.wind[1].fill([0, 0]);
    g.wind[2].fill([1, 0]);
    g.villages.length = 0;
    g.villages.push({ cell: 3 * cols + 9, value: 3 }, { cell: 3 * cols + 13, value: 1 });
    g.balloons = [ball(0, 3, 10), ball(0, 7, 2, 1), ball(2, 3, 9), ball(2, 0, 2, 1), ball(1, 7, 18), ball(1, 0, 18, 1), ball(3, 7, 21), ball(3, 0, 21, 1)];
    const v = view(g, 'P0');
    const team = decideHawa(v, 'P0', 'expert', () => 0);
    // the partner holds the 3: the team bot heads for the free 1, never onto the partner's village
    expect((team as { d: number[] }).d[0]).toBe(1);
    // as a rival, the same balloon would go and jam it
    const solo = decideHawa({ ...v, teams: null }, 'P0', 'expert', () => 0);
    expect((solo as { d: number[] }).d[0]).toBe(-1);
  });

  it('four bots play a whole 2v2 game; the winning team wins together', () => {
    const { g, tick } = make4(true, 3, ['P0', 'P1', 'P2', 'P3']);
    for (let i = 0; i < 200 && !g.over; i++) {
      const step = hawaModule.auto(g)!;
      tick(step.delayMs);
      step.run();
    }
    expect(g.over).toBe(true);
    const [a, b] = view(g, 'P0').teamScores!;
    const won = g.winners();
    if (a === b) expect(won.sort()).toEqual(['P0', 'P1', 'P2', 'P3']);
    else expect(won).toEqual(a > b ? ['P0', 'P2'] : ['P1', 'P3']);
  });
});
