import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decide } from '../src/games/ludo/brain.js';
import { LudoGame } from '../src/games/ludo/game.js';
import { ludoModule, parseLudoMove } from '../src/games/ludo/module.js';
import { localCodec } from '../src/local/save.js';
import type { GameEvent } from '../src/models.js';
import { EXTRA_NOTES, LUDO_BASE, LUDO_HOME, LUDO_MODES, type BotLevel, type LudoMode, type LudoMoveInput } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

type Opts = { mode?: LudoMode; joda?: boolean; teams?: boolean; two?: boolean };
const cfg = ({ mode = 'classic', joda = false, teams = false, two = true }: Opts = {}) =>
  parseConfig({ decks: 1, bluffRule: 'one', game: 'ludo', teams, opts: { mode, time: 5, joda, ...(two ? { twoDice: true } : {}) } });

/** a game whose dice show what the test says; the 1st seat starts */
function game(n: number, o: Opts = {}) {
  const next: number[] = [];
  const rand = (max: number) => {
    if (max !== 6) return 0;
    const v = next.shift();
    if (v === undefined) throw new Error('no roll queued');
    return v - 1;
  };
  const g = new LudoGame(['A', 'B', 'C', 'D'].slice(0, n), cfg(o), rand, 1_000_000);
  /** rolls these two numbers for whoever is on turn */
  const roll = (a: number, b: number) => {
    next.push(a, b);
    return ludoModule.move(g, g.turnId!, { type: 'roll' });
  };
  return { g, roll };
}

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

const X = LUDO_BASE;
const H = LUDO_HOME;
const names: Record<string, string> = { A: 'Asha', B: 'Ravi', C: 'Meena', D: 'Kabir' };
const said = (g: LudoGame, events: GameEvent[]) => events.map((e) => ludoModule.describe(g, e, (id) => names[id ?? ''] ?? '?')?.[1] ?? null);
const kinds = (events: GameEvent[]) => events.map((e) => (e.kind === 'ludo' ? e.ev.type : e.kind));
const yellowAt = (ring: number) => (ring - 26 + 52) % 52;

describe('Ludo with two dice: rolling and moving', () => {
  it('one tap rolls both; each die moves a goti, in either order, the same one or another', () => {
    for (const first of [0, 1] as const) {
      const { g, roll } = game(2);
      g.seatOf('A').tokens = [10, 20, X, X];
      const events = roll(2, 5);
      expect(events).toEqual([{ kind: 'ludo', ev: { type: 'roll', playerId: 'A', roll: 2, sixes: 0, dice: [2, 5] } }]);
      expect(said(g, events)).toEqual([null]);
      expect(g.rollSeq).toBe(1);
      expect(g.view().two).toEqual({ dice: [2, 5], used: [false, false], movable: [[0, 1], [0, 1]] });
      const ev = g.move('A', 0, first);
      expect(ev[0]).toMatchObject({ ev: { type: 'move', die: first, roll: [2, 5][first], bonus: false } });
      expect(g.turnId).toBe('A');
      expect(g.view().two!.used).toEqual([first === 0, first === 1]);
      expect(() => g.roll('A')).toThrow('Move a goti first');
      g.move('A', first === 0 ? 0 : 1, first === 0 ? 1 : 0);
      expect(g.seatOf('A').tokens).toEqual(first === 0 ? [17, 20, X, X] : [15, 22, X, X]);
      expect(g.turnId).toBe('B');
      expect(g.view().two).toEqual({ dice: null, used: [false, false], movable: [[], []] });
      expect(g.view().dice).toBeNull();
    }
  });

  it('a 6 on either die brings a goti out, and the other die may move it; a lone 6 gives no extra roll', () => {
    for (const [a, b] of [[6, 3], [3, 6]]) {
      const { g, roll } = game(2);
      roll(a, b);
      expect(g.view().two!.movable).toEqual(a === 6 ? [[0, 1, 2, 3], []] : [[], [0, 1, 2, 3]]);
      // the four in base are one choice, then only the fresh goti can move 3
      expect(g.autoDue).toBe(true);
      g.stepAuto();
      expect(g.seatOf('A').tokens).toEqual([0, X, X, X]);
      expect(g.turnId).toBe('A');
      expect(g.autoDue).toBe(true);
      g.stepAuto();
      expect(g.seatOf('A').tokens).toEqual([3, X, X, X]);
      expect(g.turnId).toBe('B');
      expect(g.sixes).toBe(0);
      expect(ludoModule.tallies(g, 'A')).toMatchObject({ sixes: 1 });
    }
  });

  it('a die that can move nothing after the other one is skipped by itself', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [50, 53, X, X];
    g.seatOf('A').home = 0;
    // 53 needs 3 or less; after 50 + 5 = 55 nothing can move 4
    roll(5, 4);
    expect(g.view().two!.movable).toEqual([[0], [0]]);
    expect(g.autoDue).toBe(false);
    expect(kinds(g.move('A', 0, 0))).toEqual(['move']);
    expect(g.seatOf('A').tokens).toEqual([55, 53, X, X]);
    expect(g.turnId).toBe('B');
  });

  it('a roll nobody can use passes after a pause, silently as with one die; a double still rolls again', () => {
    const { g, roll } = game(2);
    roll(2, 4);
    expect(g.movable()).toEqual([]);
    expect(ludoModule.auto(g)!.delayMs).toBe(900);
    const pass = g.stepAuto();
    expect(kinds(pass)).toEqual(['pass']);
    expect(said(g, pass)).toEqual([null]);
    expect(g.turnId).toBe('B');
    const double = roll(3, 3);
    expect(said(g, [...double, ...g.stepAuto()])).toEqual([null, null]);
    expect(g.turnId).toBe('B');
    expect(g.rolled).toBe(false);
    expect(g.sixes).toBe(1);
  });
});

describe('Ludo with two dice: the extra roll', () => {
  it('a double, a kill or a goti home gives one more roll, and only after both dice', () => {
    const double = game(2);
    double.g.seatOf('A').tokens = [10, 20, X, X];
    double.roll(4, 4);
    double.g.move('A', 0);
    expect(double.g.rolled).toBe(true);
    double.g.move('A', 1);
    expect([double.g.turnId, double.g.rolled]).toEqual(['A', false]);

    const kill = game(2);
    kill.g.seatOf('A').tokens = [3, 20, X, X];
    kill.g.seatOf('B').tokens = [yellowAt(5), X, X, X];
    kill.roll(2, 3);
    const ev = kill.g.move('A', 0, 0);
    expect(said(kill.g, ev)).toEqual(["Asha knocked Ravi's goti home! 💥"]);
    expect(ev[0]).toMatchObject({ ev: { bonus: true } });
    expect(kill.g.rolled).toBe(true);
    kill.g.move('A', 1, 1);
    expect([kill.g.turnId, kill.g.rolled]).toEqual(['A', false]);
    expect(ludoModule.tallies(kill.g, 'A')).toMatchObject({ kills: 1 });
    expect(ludoModule.tallies(kill.g, 'B')).toMatchObject({ killed: 1 });

    const home = game(2);
    home.g.seatOf('A').tokens = [54, 20, X, X];
    home.roll(3, 2);
    home.g.move('A', 0, 1);
    expect(home.g.seatOf('A').home).toBe(1);
    home.g.move('A', 1);
    expect([home.g.turnId, home.g.rolled]).toEqual(['A', false]);
  });

  it('a double with a kill and a goti home is still one roll, and the next plain roll ends the turn', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [3, 54, 20, X];
    g.seatOf('B').tokens = [yellowAt(5), X, X, X];
    roll(2, 2);
    g.move('A', 0, 1);
    g.move('A', 1);
    expect(g.seatOf('A').home).toBe(1);
    expect(g.kills).toHaveLength(1);
    expect([g.turnId, g.rolled]).toEqual(['A', false]);
    roll(1, 2);
    expect(g.sixes).toBe(0);
    g.move('A', 2, 0);
    g.move('A', 2);
    expect(g.turnId).toBe('B');
  });

  it('three doubles in a row lose the turn and move nothing', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [10, 20, X, X];
    for (const n of [1, 6]) {
      roll(n, n);
      g.move('A', 0);
      g.move('A', 0);
      expect([g.turnId, g.rolled]).toEqual(['A', false]);
    }
    const before = [...g.seatOf('A').tokens];
    const third = roll(2, 2);
    expect(said(g, third)).toEqual([null]);
    expect(g.view()).toMatchObject({ sixes: 3, movable: [], two: { dice: [2, 2], movable: [[], []] } });
    expect(() => g.move('A', 0, 0)).toThrow("That goti can't move 2");
    expect(ludoModule.auto(g)!.delayMs).toBe(1100);
    const ev = g.stepAuto();
    expect(ev).toEqual([{ kind: 'ludo', ev: { type: 'pass', playerId: 'A', roll: 2, threeSixes: true } }]);
    expect(said(g, ev)).toEqual([EXTRA_NOTES.twoLost('Asha')]);
    expect(g.seatOf('A').tokens).toEqual(before);
    expect([g.turnId, g.sixes]).toEqual(['B', 0]);
    // a double six is two sixes
    expect(ludoModule.tallies(g, 'A')).toMatchObject({ sixes: 2 });
  });
});

describe('Ludo with two dice: finishing, partners and modes', () => {
  it('the first die can win the game, or finish a player while the rest play on', () => {
    const quick = game(3, { mode: 'quick' });
    quick.g.seatOf('A').tokens = [H, 53, 0, 0];
    quick.g.seatOf('A').home = 1;
    quick.roll(3, 5);
    expect(kinds(quick.g.move('A', 1, 0))).toEqual(['move', 'finish', 'gameOver']);
    expect(quick.g.winners()).toEqual(['A']);
    expect(quick.g.view().two!.movable).toEqual([[], []]);

    const classic = game(3);
    classic.g.seatOf('A').tokens = [H, H, H, 53];
    classic.g.seatOf('A').home = 3;
    // even a double gives nothing more to someone who is done
    classic.roll(3, 3);
    expect(kinds(classic.g.move('A', 3))).toEqual(['move', 'finish']);
    expect(classic.g.over).toBe(false);
    expect(classic.g.turnId).toBe('B');
  });

  it('a double that brings the last goti home gives no more roll; one that leaves a goti out does', () => {
    const { g, roll } = game(3);
    g.seatOf('A').tokens = [H, H, H, 50];
    g.seatOf('A').home = 3;
    roll(3, 3);
    g.move('A', 3);
    expect(kinds(g.move('A', 3))).toEqual(['move', 'finish']);
    expect(g.turnId).toBe('B');
    g.seatOf('B').tokens = [H, H, 50, 49];
    g.seatOf('B').home = 2;
    roll(3, 3);
    g.move('B', 2);
    g.move('B', 2);
    expect([g.turnId, g.rolled]).toEqual(['B', false]);
  });

  it("2v2: after the first die finishes a player, the second moves the partner's gotis, and may win for the team", () => {
    const { g, roll } = game(4, { teams: true });
    g.seatOf('A').tokens = [H, H, H, 55];
    g.seatOf('A').home = 3;
    g.seatOf('C').tokens = [H, H, 50, 40];
    g.seatOf('C').home = 2;
    roll(1, 6);
    expect(kinds(g.move('A', 3, 0))).toEqual(['move', 'finish']);
    expect([g.turnId, g.movesFor]).toEqual(['A', 'C']);
    expect(g.view().two).toEqual({ dice: [1, 6], used: [true, false], movable: [[], [2, 3]] });
    expect(g.move('A', 2)[0]).toMatchObject({ ev: { playerId: 'A', owner: 'C', die: 1, home: true } });
    expect([g.turnId, g.rolled]).toEqual(['A', false]);
    g.seatOf('C').tokens[3] = 52;
    roll(4, 2);
    expect(kinds(g.move('A', 3, 0))).toEqual(['move', 'finish', 'gameOver']);
    expect(g.winners().sort()).toEqual(['A', 'C']);
  });

  it('joda: one goti at a time still cannot cut a pair', () => {
    const { g, roll } = game(2, { joda: true });
    g.seatOf('A').tokens = [27, 26, X, X];
    g.seatOf('B').tokens = [4, 4, X, X];
    roll(3, 4);
    expect(g.move('A', 0, 0)[0]).toMatchObject({ ev: { captured: [], bonus: false } });
    expect(g.move('A', 1)[0]).toMatchObject({ ev: { captured: [], bonus: false } });
    expect(g.seatOf('B').tokens).toEqual([4, 4, X, X]);
    expect(g.turnId).toBe('B');
  });

  it('Timed: both dice score, and time can run out between them', () => {
    const { g, roll } = game(2, { mode: 'timed' });
    g.seatOf('A').tokens = [3, 20, X, X];
    g.seatOf('B').tokens = [yellowAt(5), X, X, X];
    g.seatOf('B').score = yellowAt(5);
    roll(2, 4);
    g.move('A', 0, 0);
    expect(g.seatOf('A').score).toBe(22);
    expect(g.seatOf('B').score).toBe(0);
    expect(kinds(g.timeUp())).toEqual(['gameOver']);
    expect(g.winners()).toEqual(['A']);
    expect(g.view().two!.movable).toEqual([[], []]);
  });

  it('Master: a kill by the first die opens the lane for the second; stuck gates open in the end', () => {
    const { g, roll } = game(2, { mode: 'master' });
    g.seatOf('A').tokens = [3, 49, X, X];
    g.seatOf('B').tokens = [yellowAt(5), X, X, X];
    roll(2, 4);
    expect(g.view().two!.movable).toEqual([[0], [0]]);
    g.move('A', 0, 0);
    expect(g.view().two!.movable).toEqual([[], [0, 1]]);
    g.move('A', 1);
    expect(g.seatOf('A').tokens).toEqual([5, 53, X, X]);

    const stuck = game(2, { mode: 'master' });
    for (const s of stuck.g.seats) s.tokens = [50, 50, 50, 50];
    const events: GameEvent[] = [];
    for (let i = 0; i < 6; i++) {
      stuck.roll(3, 2);
      events.push(...stuck.g.stepAuto());
    }
    expect(kinds(events)).toContain('unlock');
  });

  it('a player who walks out between the dice hands the turn on', () => {
    const { g, roll } = game(3);
    g.seatOf('A').tokens = [10, 20, X, X];
    roll(2, 5);
    g.move('A', 0, 0);
    g.leave('A');
    expect([g.turnId, g.rolled]).toEqual(['B', false]);
    expect(g.view().two!.dice).toBeNull();
  });
});

describe('Ludo with two dice: what the apps send and see', () => {
  it('the die may be left out only when there is no doubt', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [10, 20, X, X];
    roll(2, 5);
    const move = (m: unknown) => ludoModule.move(g, 'A', m);
    expect(() => move({ type: 'move', token: 0 })).toThrow('Pick a die');
    for (const die of [2, -1, '0', null, 0.5, true, [0], {}]) expect(() => move({ type: 'move', token: 0, die })).toThrow('Pick a die');
    expect(() => move({ type: 'move', token: 2, die: 0 })).toThrow("That goti can't move 2");
    expect(g.seatOf('A').tokens).toEqual([10, 20, X, X]);
    move({ type: 'move', token: 0, die: 1 });
    expect(() => move({ type: 'move', token: 0, die: 1 })).toThrow('Pick a die');
    move({ type: 'move', token: 1 });
    expect(g.seatOf('A').tokens).toEqual([15, 22, X, X]);
    expect(g.turnId).toBe('B');
    g.seatOf('B').tokens = [10, 20, X, X];
    roll(4, 4);
    ludoModule.move(g, 'B', { type: 'move', token: 1 });
    ludoModule.move(g, 'B', { type: 'move', token: 1 });
    expect(g.seatOf('B').tokens).toEqual([10, 28, X, X]);
  });

  it('the fields older apps read stay sensible', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [54, 20, X, X];
    roll(5, 2);
    expect(g.view()).toMatchObject({ dice: 5, rolled: true, movable: [0, 1], sixes: 0, two: { movable: [[1], [0, 1]] } });
    g.move('A', 1, 1);
    expect(g.view()).toMatchObject({ dice: 2, rolled: true, movable: [1], last: { roll: 2, seq: 1 } });
  });

  it('plays the only choice by itself; equal numbers and gotis on one square count once', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [10, 10, X, X];
    roll(3, 3);
    expect(ludoModule.auto(g)!.delayMs).toBe(700);
    ludoModule.auto(g)!.run();
    expect(g.seatOf('A').tokens).toEqual([13, 10, X, X]);
    expect(ludoModule.auto(g)).toBeNull();
    g.move('A', 0);
    // one goti, two different numbers: the order is the player's to choose
    g.seatOf('A').tokens = [10, X, X, X];
    roll(1, 2);
    expect(ludoModule.auto(g)).toBeNull();
    const key = ludoModule.turnKey(g);
    g.move('A', 0, 1);
    expect(ludoModule.turnKey(g)).not.toBe(key);
    expect(ludoModule.auto(g)).not.toBeNull();
  });

  it('one-die tables ignore a die and show nothing new', () => {
    expect(parseLudoMove({ type: 'move', token: 1, die: 7 })).toEqual({ type: 'move', token: 1 });
    expect('two' in game(2, { two: false }).g.view()).toBe(false);
  });

  it('a game saved between the dice goes on; one from an older server plays on with one die', () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [10, 20, X, X];
    roll(2, 2);
    g.move('A', 0);
    const back = localCodec.decode(JSON.parse(JSON.stringify(localCodec.encode(g)))) as LudoGame;
    expect(back.view()).toEqual(g.view());
    back.move('A', 1);
    expect([back.turnId, back.rolled]).toEqual(['A', false]);

    const old = game(2, { two: false }).g;
    for (const k of ['twoDice', 'pair', 'used', 'again']) delete (old as unknown as Record<string, unknown>)[k];
    old.seatOf('A').tokens = [10, 20, X, X];
    (old as unknown as { rand: () => number }).rand = () => 2;
    ludoModule.move(old, 'A', { type: 'roll' });
    ludoModule.move(old, 'A', { type: 'move', token: 0 });
    expect(old.seatOf('A').tokens).toEqual([13, 20, X, X]);
    expect(old.turnId).toBe('B');
    expect('two' in old.view()).toBe(false);
  });
});

/** plays one game of bots the way the room does, checking every step */
function play(levels: BotLevel[], o: Opts, seed: number) {
  const r = seeded(seed);
  const ids = levels.map((_, i) => `p${i}`);
  const g = new LudoGame(ids, cfg(o), (max) => Math.floor(r() * max), 0);
  let steps = 0;
  let thinkMs = 0;
  let thinks = 0;
  let sixes = 0;
  while (!g.over) {
    if (++steps > 20_000) throw new Error(`stuck: ${JSON.stringify(o)} seed ${seed}`);
    const auto = ludoModule.auto(g);
    let events: GameEvent[];
    if (auto) events = auto.run();
    // Timed: play past the clock for a while, then call time
    else if (o.mode === 'timed' && steps > 600) events = g.timeUp();
    else {
      const id = g.turnId!;
      const before = JSON.stringify(g.seats);
      const t = performance.now();
      const m = decide(g, id, levels[ids.indexOf(id)], r);
      thinkMs += performance.now() - t;
      thinks++;
      // thinking never touches the table, and a goti move always says its die
      if (JSON.stringify(g.seats) !== before) throw new Error('the bot changed the table');
      if (m.type === 'move' && m.die === undefined) throw new Error('no die');
      events = ludoModule.move(g, id, m);
    }
    if (events.length === 0) throw new Error('a step with no events');
    for (const e of events) if (e.kind === 'ludo' && e.ev.type === 'roll') sixes += e.ev.dice!.filter((n) => n === 6).length;
  }
  for (const s of g.seats) expect(s.home).toBe(s.tokens.filter((p) => p === H).length);
  expect(ids.reduce((n, id) => n + ludoModule.tallies(g, id).sixes, 0)).toBe(sixes);
  expect(ids.reduce((n, id) => n + ludoModule.tallies(g, id).kills, 0)).toBe(g.kills.length);
  return { g, ids, thinkMs, thinks };
}

describe('Ludo with two dice: bots', () => {
  it('take the winning goti, a kill in either order, and leave no die unsaid', () => {
    const win = game(2, { mode: 'quick' });
    win.g.seatOf('A').tokens = [H, 52, 3, 0];
    win.g.seatOf('A').home = 1;
    win.g.seatOf('B').tokens = [yellowAt(5), 0, 0, 0];
    win.roll(2, 4);
    // the kill and the win both fit in this roll: whichever comes first, the win must follow
    while (win.g.turnId === 'A' && win.g.rolled && !win.g.over) ludoModule.move(win.g, 'A', decide(win.g, 'A', 'expert', seeded(1)));
    expect(win.g.winners()).toEqual(['A']);

    // only both dice on the same goti reach the one on square 9
    const kill = game(2);
    kill.g.seatOf('A').tokens = [2, 30, X, X];
    kill.g.seatOf('B').tokens = [yellowAt(9), X, X, X];
    kill.roll(4, 3);
    for (let i = 0; i < 2; i++) ludoModule.move(kill.g, 'A', decide(kill.g, 'A', 'expert', seeded(1)));
    expect(kill.g.kills).toHaveLength(1);
  });

  it('every level plays 200 full games in every mode with no illegal move and no endless game', () => {
    let ms = 0;
    let decisions = 0;
    for (const mode of LUDO_MODES) {
      for (let i = 0; i < 200; i++) {
        const teams = i % 4 === 3;
        const n = teams ? 4 : 2 + (i % 4);
        const levels = Array.from({ length: n }, (_, k) => (['normal', 'hard', 'expert'] as const)[(i + k) % 3]);
        const { g, thinkMs, thinks } = play(levels, { mode, teams, joda: i % 2 === 0 }, 1000 * i + mode.length);
        expect(g.winners().length).toBeGreaterThan(0);
        ms += thinkMs;
        decisions += thinks;
      }
    }
    console.log(`[ludo two dice] a bot decision takes ${(ms / decisions).toFixed(3)} ms on average`);
    expect(ms / decisions).toBeLessThan(5);
  }, 60_000);

  it('Expert beats Hard, and Hard beats Normal', () => {
    const rate = (a: BotLevel, b: BotLevel) => {
      let wins = 0;
      for (let i = 0; i < 300; i++) {
        const levels: BotLevel[] = i % 2 === 0 ? [a, b] : [b, a];
        const { g, ids } = play(levels, {}, 7_000 + i);
        if (g.winners()[0] === ids[levels.indexOf(a)]) wins++;
      }
      return wins / 300;
    };
    expect(rate('hard', 'normal')).toBeGreaterThan(0.65);
    expect(rate('expert', 'hard')).toBeGreaterThan(0.58);
  }, 60_000);

  it("finish whatever is left of a person's turn", () => {
    const { g, roll } = game(2);
    g.seatOf('A').tokens = [10, 20, X, X];
    roll(2, 5);
    g.move('A', 0, 0);
    while (g.turnId === 'A') ludoModule.move(g, 'A', ludoModule.auto(g) ? { type: 'move', token: g.movable()[0] } : (ludoModule.botMove(g, 'A', 'hard', seeded(3)) as LudoMoveInput));
    expect(g.seatOf('A').tokens.reduce((n, p) => n + Math.max(0, p), 0)).toBe(37);
  });
});

describe('Ludo with one die', () => {
  it('plays move for move as before two dice existed', () => {
    const h = createHash('sha256');
    const strip = (k: string, v: unknown) => (k === 'at' ? undefined : v);
    for (const mode of LUDO_MODES) {
      for (const joda of [false, true]) {
        for (const [n, teams] of [[2, false], [3, false], [4, false], [4, true]] as const) {
          for (let i = 0; i < 5; i++) {
            const r = seeded(i * 101 + n * 7 + mode.length * 1009 + (joda ? 5 : 0) + (teams ? 3 : 0));
            const ids = ['A', 'B', 'C', 'D'].slice(0, n);
            const config = parseConfig({ decks: 1, bluffRule: 'one', game: 'ludo', teams, opts: { mode, joda } });
            const g = new LudoGame(ids, config, (max) => Math.floor(r() * max), 0);
            for (let k = 1; !g.over; k++) {
              const auto = ludoModule.auto(g);
              const events = auto
                ? auto.run()
                : mode === 'timed' && k > 600
                  ? g.timeUp()
                  : ludoModule.move(g, g.turnId!, decide(g, g.turnId!, (['normal', 'hard', 'expert'] as const)[(ids.indexOf(g.turnId!) + i) % 3], r));
              const heard = events.map((e) => ludoModule.describe(g, e, (id) => id ?? '?'));
              h.update(JSON.stringify([auto?.delayMs ?? null, events, heard, ludoModule.turnKey(g), g.view(), g.winners(), ids.map((id) => [g.placeOf(id), ludoModule.tallies(g, id)])], strip));
            }
          }
        }
      }
    }
    // the same run on the game as it was before two dice (160 games, 92,281 steps)
    expect(h.digest('hex')).toBe('073d99b55da3017e79cd24ff9fd5588bcbd95c18608e7976cae2988caf683a1c');
  }, 60_000);
});
