import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/ludo/brain.js';
import { LudoGame } from '../src/games/ludo/game.js';
import { ludoModule } from '../src/games/ludo/module.js';
import { createLocalGame, restoreLocalGame, type LocalSeat } from '../src/local/runner.js';
import type { GameEvent } from '../src/models.js';
import { LUDO_BASE, LUDO_MODES, ludoJodaAt, ludoRingOf, type BotLevel, type LudoMode } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

/** dice that roll what the test says; the first player is always the 1st seat */
function dice() {
  const next: number[] = [];
  const rand = (max: number) => {
    if (max !== 6) return 0;
    const v = next.shift();
    if (v === undefined) throw new Error('no roll queued');
    return v - 1;
  };
  return { next, rand };
}

/** a Ludo config; joda null stands for an older app that doesn't send it */
const cfg = (mode: LudoMode, joda: boolean | null, teams = false) =>
  parseConfig({ decks: 1, bluffRule: 'one', game: 'ludo', teams, opts: { mode, time: 5, ...(joda === null ? {} : { joda }) } });

function game(n: number, joda: boolean | null = true, mode: LudoMode = 'classic', teams = false) {
  const d = dice();
  const g = new LudoGame(['A', 'B', 'C', 'D'].slice(0, n), cfg(mode, joda, teams), d.rand, 1_000_000);
  return { g, d };
}

/** rolls this number for whoever is on turn */
function roll(g: LudoGame, d: ReturnType<typeof dice>, n: number): void {
  d.next.push(n);
  g.roll(g.turnId!);
}

/** the goti move among a move's events */
function moveOf(events: GameEvent[]) {
  const e = events[0];
  if (e?.kind !== 'ludo' || e.ev.type !== 'move') throw new Error('no goti move');
  return e.ev;
}

const B3 = [LUDO_BASE, LUDO_BASE, LUDO_BASE];
const B2 = [LUDO_BASE, LUDO_BASE];

// ring square 30 is a plain square: red 27 + a roll of 3 lands there; yellow 4, green 17 and blue 43 stand on it
describe('Ludo joda rule', () => {
  it('ring 30 is where the test gotis stand', () => {
    expect([ludoRingOf('red', 30), ludoRingOf('yellow', 4), ludoRingOf('green', 17), ludoRingOf('blue', 43)]).toEqual([30, 30, 30, 30]);
  });

  it("a single goti can't cut a joda: it shares the square, with no kill and no bonus roll", () => {
    const { g, d } = game(2);
    expect(g.joda).toBe(true);
    g.seatOf('A').tokens = [27, ...B3];
    g.seatOf('B').tokens = [4, 4, ...B2];
    roll(g, d, 3);
    const events = g.move('A', 0);
    const ev = moveOf(events);
    expect(g.seatOf('B').tokens).toEqual([4, 4, ...B2]);
    expect(g.seatOf('A').tokens[0]).toBe(30);
    expect(ev.captured).toEqual([]);
    expect(ev.bonus).toBe(false);
    expect(g.last).toMatchObject({ to: 30, captured: [], bonus: false });
    expect(g.seatOf('A').kills).toBe(0);
    expect(g.kills).toEqual([]);
    expect(ludoModule.tallies(g, 'A')).toMatchObject({ kills: 0 });
    expect(ludoModule.tallies(g, 'B')).toMatchObject({ killed: 0 });
    expect(g.turnId).toBe('B');
    expect(ludoModule.describe(g, events[0], (id) => id ?? '')).toBeNull();
  });

  it('a joda is not a wall: gotis still move past it', () => {
    const { g, d } = game(2);
    g.seatOf('A').tokens = [27, ...B3];
    g.seatOf('B').tokens = [4, 4, ...B2];
    roll(g, d, 5);
    g.move('A', 0);
    expect(g.seatOf('A').tokens[0]).toBe(32);
    expect(g.seatOf('B').tokens).toEqual([4, 4, ...B2]);
  });

  it('a lone rival goti on the same square is still cut; only the joda is protected', () => {
    const { g, d } = game(3);
    g.seatOf('A').tokens = [27, ...B3];
    g.seatOf('B').tokens = [17, 17, ...B2];
    g.seatOf('C').tokens = [4, ...B3];
    roll(g, d, 3);
    const ev = moveOf(g.move('A', 0));
    expect(ev.captured).toEqual([{ playerId: 'C', token: 0, from: 4 }]);
    expect(g.seatOf('B').tokens).toEqual([17, 17, ...B2]);
    expect(g.seatOf('C').tokens[0]).toBe(LUDO_BASE);
    expect(g.seatOf('A').kills).toBe(1);
    expect(ev.bonus).toBe(true);
    expect(g.turnId).toBe('A');
  });

  it("2v2: a goti and its partner's goti are not a joda; two of one colour are", () => {
    const mixed = game(4, true, 'classic', true);
    expect(mixed.g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    mixed.g.seatOf('A').tokens = [27, ...B3];
    mixed.g.seatOf('B').tokens = [17, ...B3];
    mixed.g.seatOf('D').tokens = [43, ...B3];
    roll(mixed.g, mixed.d, 3);
    expect(moveOf(mixed.g.move('A', 0)).captured).toEqual([
      { playerId: 'B', token: 0, from: 17 },
      { playerId: 'D', token: 0, from: 43 },
    ]);
    const pair = game(4, true, 'classic', true);
    pair.g.seatOf('A').tokens = [27, ...B3];
    pair.g.seatOf('B').tokens = [17, 17, ...B2];
    roll(pair.g, pair.d, 3);
    expect(moveOf(pair.g.move('A', 0)).captured).toEqual([]);
    expect(pair.g.seatOf('B').tokens).toEqual([17, 17, ...B2]);
  });

  it('the joda ends as soon as one of its gotis moves away', () => {
    const { g, d } = game(2);
    g.seatOf('A').tokens = [27, 20, ...B2];
    g.seatOf('B').tokens = [4, 4, ...B2];
    g.turnId = 'B';
    roll(g, d, 2);
    g.move('B', 1);
    expect(g.seatOf('B').tokens).toEqual([4, 6, ...B2]);
    expect(g.turnId).toBe('A');
    roll(g, d, 3);
    expect(moveOf(g.move('A', 0)).captured).toEqual([{ playerId: 'B', token: 0, from: 4 }]);
  });

  it("Timed and Master give nothing for landing on a joda: no kill points, the lane stays shut", () => {
    const t = game(2, true, 'timed');
    t.g.seatOf('A').tokens = [27, ...B3];
    t.g.seatOf('B').tokens = [4, 4, ...B2];
    t.g.seatOf('B').score = 40;
    roll(t.g, t.d, 3);
    t.g.move('A', 0);
    expect(t.g.seatOf('A').score).toBe(3);
    expect(t.g.seatOf('B').score).toBe(40);
    expect(t.g.turnId).toBe('B');
    const m = game(2, true, 'master');
    m.g.seatOf('A').tokens = [27, ...B3];
    m.g.seatOf('B').tokens = [4, 4, ...B2];
    roll(m.g, m.d, 3);
    m.g.move('A', 0);
    expect(m.g.seatOf('A').unlocked).toBe(false);
  });

  it('with the option off, or not sent by an older app, Ludo plays as before', () => {
    for (const joda of [false, null]) {
      const { g, d } = game(2, joda);
      expect(g.joda).toBe(false);
      g.seatOf('A').tokens = [27, ...B3];
      g.seatOf('B').tokens = [4, 4, ...B2];
      roll(g, d, 3);
      const ev = moveOf(g.move('A', 0));
      expect(ev.captured).toEqual([
        { playerId: 'B', token: 0, from: 4 },
        { playerId: 'B', token: 1, from: 4 },
      ]);
      expect(g.seatOf('B').tokens).toEqual([LUDO_BASE, LUDO_BASE, ...B2]);
      expect(g.seatOf('A').kills).toBe(2);
      expect(ev.bonus).toBe(true);
      expect(g.turnId).toBe('A');
      const t = game(2, joda, 'timed');
      t.g.seatOf('A').tokens = [27, ...B3];
      t.g.seatOf('B').tokens = [4, 4, ...B2];
      t.g.seatOf('B').score = 40;
      roll(t.g, t.d, 3);
      t.g.move('A', 0);
      expect(t.g.seatOf('A').score).toBe(3 + 2 * 20);
      expect(t.g.seatOf('B').score).toBe(40 - 8);
      const m = game(2, joda, 'master');
      m.g.seatOf('A').tokens = [27, ...B3];
      m.g.seatOf('B').tokens = [4, 4, ...B2];
      roll(m.g, m.d, 3);
      m.g.move('A', 0);
      expect(m.g.seatOf('A').unlocked).toBe(true);
    }
  });

  it('ludoJodaAt, the lobby option and the view flag', () => {
    expect(ludoJodaAt({ color: 'yellow', tokens: [4, 4, ...B2] }, 30)).toBe(true);
    expect(ludoJodaAt({ color: 'yellow', tokens: [4, ...B3] }, 30)).toBe(false);
    // ring 34 is a safe star: safe squares stay as they are
    expect(ludoJodaAt({ color: 'yellow', tokens: [8, 8, ...B2] }, 34)).toBe(false);
    const opts = (o: unknown) => parseConfig({ decks: 1, bluffRule: 'one', game: 'ludo', opts: o }).opts;
    expect(opts({ mode: 'classic', joda: true })).toEqual({ mode: 'classic', joda: true });
    expect(opts({ joda: false })).toEqual({ joda: false });
    expect(opts({ joda: 'yes' })).toEqual({});
    expect(new LudoGame(['A', 'B'], parseConfig({ decks: 1, bluffRule: 'one', game: 'ludo' }), () => 0).joda).toBe(false);
    for (const joda of [true, false]) {
      const v = ludoModule.view(game(2, joda).g, 'A', true);
      if (v.kind !== 'ludo') throw new Error('not a Ludo view');
      expect(v.ludo.joda).toBe(joda);
    }
  });

  it('a game saved before the rule (no joda field) plays with it off', () => {
    const { g, d } = game(2, true);
    delete (g as unknown as { joda?: boolean }).joda;
    g.seatOf('A').tokens = [27, ...B3];
    g.seatOf('B').tokens = [4, 4, ...B2];
    roll(g, d, 3);
    expect(moveOf(g.move('A', 0)).captured).toHaveLength(2);
    expect(g.view().joda).toBeUndefined();
  });

  it('offline: the runner takes the option, shows it and keeps it in a save', () => {
    const seats: LocalSeat[] = [
      { id: 'p1', name: 'Asha' },
      { id: 'b1', name: 'Bot', bot: 'expert' },
    ];
    const r = createLocalGame('ludo', { mode: 'classic', joda: true }, seats);
    expect((r.game as LudoGame).joda).toBe(true);
    const v = r.view('p1');
    if (v.kind !== 'ludo') throw new Error('not a Ludo view');
    expect(v.ludo.joda).toBe(true);
    expect((restoreLocalGame(r.save()).game as LudoGame).joda).toBe(true);
    expect((createLocalGame('ludo', { mode: 'classic' }, seats).game as LudoGame).joda).toBe(false);
  });
});

/** a seeded random number in [0, 1) */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** plays one bot game the way the room does; check sees every goti move with each seat's tokens from before it */
function play(levels: BotLevel[], mode: LudoMode, teams: boolean, seed: number, check?: (g: LudoGame, before: Map<string, number[]>) => void) {
  const r = seeded(seed);
  const ids = levels.map((_, i) => `p${i}`);
  const g = new LudoGame(ids, cfg(mode, true, teams), (max) => Math.floor(r() * max), 0);
  let steps = 0;
  while (!g.over) {
    if (++steps > 20_000) throw new Error(`stuck: ${mode} ${levels.length}${teams ? ' 2v2' : ''} seed ${seed}`);
    const before = new Map(g.seats.map((s) => [s.playerId, [...s.tokens]]));
    const seq = g.seq;
    const auto = ludoModule.auto(g);
    if (auto) auto.run();
    else if (mode === 'timed' && steps > 600) {
      // Timed: call time after a long while
      g.timeUp();
      break;
    } else {
      const id = g.turnId!;
      ludoModule.move(g, id, decide(g, id, levels[ids.indexOf(id)], r));
    }
    if (check && g.seq !== seq) check(g, before);
  }
  return { g, ids };
}

describe('Ludo joda bots', () => {
  /** A (red) on turn with this roll, against B (yellow) */
  function spot(joda: boolean, a: number[], b: number[], n: number): LudoGame {
    const { g, d } = game(2, joda);
    g.seatOf('A').tokens = a;
    g.seatOf('B').tokens = b;
    roll(g, d, n);
    return g;
  }
  const levels: [BotLevel, () => number][] = [
    ['normal', () => 0],
    ['hard', () => 0.5],
    ['expert', () => 0.5],
  ];

  it('never count a joda as a kill', () => {
    // token 0 walks into the lane, token 1 lands on yellow's pair
    for (const [level, rand] of levels) {
      const on = spot(true, [48, 27, ...B2], [4, 4, ...B2], 3);
      expect(on.movable()).toEqual([0, 1]);
      expect(decide(on, 'A', level, rand)).toEqual({ type: 'move', token: 0 });
      const off = spot(false, [48, 27, ...B2], [4, 4, ...B2], 3);
      expect(decide(off, 'A', level, rand)).toEqual({ type: 'move', token: 1 });
    }
  });

  it('Hard and Expert pair up when that keeps a threatened goti safe', () => {
    // yellow on rings 17 and 22; red's token 0 on ring 20 is 3 ahead of one, token 1 can join it
    for (const [level, rand] of levels.slice(1)) {
      const on = spot(true, [20, 16, ...B2], [43, 48, ...B2], 4);
      expect(decide(on, 'A', level, rand)).toEqual({ type: 'move', token: 1 });
      const off = spot(false, [20, 16, ...B2], [43, 48, ...B2], 4);
      expect(decide(off, 'A', level, rand)).toEqual({ type: 'move', token: 0 });
    }
  });

  it('finish games in every mode with joda on, and no joda is ever cut', () => {
    let games = 0;
    let cut = 0;
    let landed = 0;
    const check = (g: LudoGame, before: Map<string, number[]>) => {
      const last = g.last!;
      for (const c of last.captured) if (ludoJodaAt({ color: c.color, tokens: before.get(c.playerId)! }, ludoRingOf(c.color, c.from)!)) cut++;
      const ring = ludoRingOf(last.color, last.to);
      const owner = g.seats.find((s) => s.color === last.color)!.playerId;
      const rivals = g.seats.filter((s) => s.playerId !== owner && g.partnerOf(owner) !== s.playerId);
      if (ring !== null && rivals.some((s) => ludoJodaAt({ color: s.color, tokens: before.get(s.playerId)! }, ring))) landed++;
    };
    for (const mode of LUDO_MODES) {
      for (const n of [2, 3, 4]) {
        for (let i = 0; i < 30; i++) {
          const lv = Array.from({ length: n }, (_, k) => (['normal', 'hard', 'expert'] as const)[(i + k) % 3]);
          const { g } = play(lv, mode, false, 3000 * n + i + mode.length * 7919, check);
          expect(g.over).toBe(true);
          expect(g.winners().length).toBeGreaterThan(0);
          games++;
        }
      }
      for (let i = 0; i < 30; i++) {
        const { g } = play(['expert', 'normal', 'hard', 'normal'], mode, true, 70_000 + i, check);
        expect(g.over).toBe(true);
        expect(g.teams).not.toBeNull();
        if (!g.timedOut) expect(g.winners()).toHaveLength(2);
        games++;
      }
    }
    expect(games).toBe(480);
    expect(cut).toBe(0);
    // the rule was really exercised: gotis landed on a rival's joda and shared it
    expect(landed).toBeGreaterThan(0);
    console.log(`[ludo joda] ${games} bot games, ${landed} landings on a rival's joda`);
  }, 60_000);

  it('Expert still beats Normal clearly with joda on', () => {
    let wins = 0;
    const n = 500;
    for (let i = 0; i < n; i++) {
      // swap seats every game so the first roll isn't a factor
      const lv: BotLevel[] = i % 2 === 0 ? ['expert', 'normal'] : ['normal', 'expert'];
      const { g, ids } = play(lv, 'classic', false, 17_000 + i);
      if (g.winners()[0] === ids[lv.indexOf('expert')]) wins++;
    }
    console.log(`[ludo joda] Classic 1v1 with joda on: expert vs normal ${((wins / n) * 100).toFixed(1)}%`);
    expect(wins / n).toBeGreaterThan(0.6);
  }, 60_000);
});
