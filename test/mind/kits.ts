// One adapter per 2-sided pile game, so the format tests (teams, knockout) run the same checks on each.
import { FibNimGame } from '../../src/games/fibnim/game.js';
import { fibnimModule } from '../../src/games/fibnim/module.js';
import { GrundyGame } from '../../src/games/grundy/game.js';
import { grundyModule } from '../../src/games/grundy/module.js';
import type { MindDuel } from '../../src/games/mindkit/duel.js';
import type { GameModule } from '../../src/games/module.js';
import { NimGame } from '../../src/games/nim/game.js';
import { nimModule } from '../../src/games/nim/module.js';
import { StaircaseGame } from '../../src/games/staircase/game.js';
import { staircaseModule } from '../../src/games/staircase/module.js';
import { WythoffGame } from '../../src/games/wythoff/game.js';
import { wythoffModule } from '../../src/games/wythoff/module.js';
import type { RandomInt } from '../../src/rand.js';
import type { GameEvent } from '../../src/tableTypes.js';
import type { GameConfig, MindSides } from '../../src/types.js';
import { parseConfig } from '../../src/validate.js';

export type Opts = Record<string, string | number>;

export interface MindKit {
  label: string;
  kind: 'nim' | 'wythoff' | 'fibnim' | 'grundy' | 'staircase';
  opts: Opts;
  mod: GameModule<MindDuel>;
  make(order: string[], config: GameConfig, rand: RandomInt): MindDuel;
  /** a position that ends after exactly k more `step` moves */
  near(g: MindDuel, k: number): void;
  /** one move of that countdown */
  step(g: MindDuel): unknown;
  /** some move is possible (a fresh deal) */
  canMove(g: MindDuel): boolean;
  /** normal play: the last mover wins; misère: the last mover loses */
  moverWins: boolean;
  /** knockout: the last mover wins round r (misère: goes out) */
  outLine(n: string, r: number): string;
  /** teams end, both partners still in (l: who had no move or took the last coin) */
  pairLine(a: string, b: string, l: string): string;
  /** teams end with one partner left (the duel line) */
  soloLine(w: string, l: string): string;
}

const any = <G extends MindDuel>(m: GameModule<G>) => m as unknown as GameModule<MindDuel>;
const lastCoin = (n: string, r: number) => `${n} takes the last coin and wins round ${r} 🏆`;

export const KITS: MindKit[] = [
  {
    label: 'Nim', kind: 'nim', opts: { piles: 3, size: 'small' }, mod: any(nimModule), moverWins: true,
    make: (o, c, r) => new NimGame(o, c, r),
    near: (g, k) => (g as NimGame).piles.splice(0, 3, k, 0, 0),
    step: () => ({ type: 'take', pile: 0, count: 1 }),
    canMove: (g) => (g as NimGame).piles.some((n) => n > 0),
    outLine: lastCoin,
    pairLine: (a, b) => `${a} and ${b} take the last coin and win 🎉`,
    soloLine: (w) => `${w} takes the last coin and wins 🎉`,
  },
  {
    label: 'Nim misère', kind: 'nim', opts: { piles: 3, size: 'small', last: 'loses' }, mod: any(nimModule), moverWins: false,
    make: (o, c, r) => new NimGame(o, c, r),
    near: (g, k) => (g as NimGame).piles.splice(0, 3, k, 0, 0),
    step: () => ({ type: 'take', pile: 0, count: 1 }),
    canMove: (g) => (g as NimGame).piles.some((n) => n > 0),
    outLine: (n) => `${n} took the last coin and is out ❌`,
    pairLine: (a, b, l) => `${l} had to take the last coin. ${a} and ${b} win 🎉`,
    soloLine: (w, l) => `${l} had to take the last coin. ${w} wins 🎉`,
  },
  {
    label: 'Wythoff', kind: 'wythoff', opts: {}, mod: any(wythoffModule), moverWins: true,
    make: (o, c, r) => new WythoffGame(o, c, r),
    near: (g, k) => {
      (g as WythoffGame).piles[0] = k;
      (g as WythoffGame).piles[1] = 0;
    },
    step: () => ({ type: 'take', from: 'a', count: 1 }),
    canMove: (g) => (g as WythoffGame).piles.some((n) => n > 0),
    outLine: lastCoin,
    pairLine: (a, b) => `${a} and ${b} take the last coin and win 🎉`,
    soloLine: (w) => `${w} takes the last coin and wins 🎉`,
  },
  {
    label: 'Fibonacci Nim', kind: 'fibnim', opts: {}, mod: any(fibnimModule), moverWins: true,
    make: (o, c, r) => new FibNimGame(o, c, r),
    near: (g, k) => {
      (g as FibNimGame).coins = k;
      (g as FibNimGame).lastTake = 1;
    },
    step: () => ({ type: 'take', count: 1 }),
    canMove: (g) => (g as FibNimGame).coins > 0 && (g as FibNimGame).maxTake() > 0,
    outLine: lastCoin,
    pairLine: (a, b) => `${a} and ${b} take the last coin and win 🎉`,
    soloLine: (w) => `${w} takes the last coin and wins 🎉`,
  },
  {
    label: 'Grundy Split', kind: 'grundy', opts: {}, mod: any(grundyModule), moverWins: true,
    make: (o, c, r) => new GrundyGame(o, c, r),
    near: (g, k) => (g as GrundyGame).piles.splice(0, (g as GrundyGame).piles.length, ...Array<number>(k).fill(3)),
    step: (g) => ({ type: 'split', pile: (g as GrundyGame).piles.indexOf(3), take: 1 }),
    canMove: (g) => (g as GrundyGame).canSplit(),
    outLine: (n, r) => `${n} makes the last split and wins round ${r} 🏆`,
    pairLine: (a, b, l) => `${l} has no split left. ${a} and ${b} win 🎉`,
    soloLine: (w, l) => `${l} has no split left. ${w} wins 🎉`,
  },
  {
    label: 'Staircase Nim', kind: 'staircase', opts: { steps: 4 }, mod: any(staircaseModule), moverWins: true,
    make: (o, c, r) => new StaircaseGame(o, c, r),
    near: (g, k) => (g as StaircaseGame).steps.splice(0, 4, k, 0, 0, 0),
    step: () => ({ type: 'move', step: 1, count: 1 }),
    canMove: (g) => (g as StaircaseGame).steps.some((n) => n > 0),
    outLine: (n, r) => `${n} makes the last move and wins round ${r} 🏆`,
    pairLine: (a, b) => `Every coin is down. ${a} and ${b} made the last move and win 🎉`,
    soloLine: (w) => `Every coin is down. ${w} made the last move and wins 🎉`,
  },
];

/** the kit's config, with 2v2 on or off */
export const cfgOf = (k: MindKit, teams = false): GameConfig => parseConfig({ decks: 1, bluffRule: 'one', game: k.kind, teams, opts: k.opts });

/** the game's own view with the format fields */
export const viewOf = (k: MindKit, g: MindDuel) => (k.mod.view(g, g.order[0], true) as unknown as Record<string, MindSides & { seats: string[]; turnId: string | null; places: Record<string, number>; winner: string | null; round: number }>)[k.kind];

/** what the table hears for these events */
export const said = (k: MindKit, g: MindDuel, events: GameEvent[]) => events.map((e) => k.mod.describe(g, e, (id) => id ?? '?')).filter((x) => x !== null);

/** the current player plays the countdown move */
export const go = (k: MindKit, g: MindDuel) => k.mod.move(g, g.turnId!, k.step(g));
