import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, HaddMoveInput } from '../../types.js';
import { contestOver } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { HaddGame, type HaddTally } from './game.js';

/** a game:move payload's Hadd part: { type: 'lock', cell } */
export function parseHaddMove(raw: unknown): HaddMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'lock') throw new GameError('Invalid move');
  if (!Number.isInteger(p.cell)) throw new GameError('Pick a cell in your land or one step outside it');
  return { type: 'lock', cell: p.cell as number };
}

function describe(g: HaddGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    const { score } = g.tally();
    // 2v2: the winners' team points
    return contestOver(g, (id) => (g.teams ? g.pointsOf(id) : score[id]), n, 'point', g.byCells ? ' (more cells)' : '');
  }
  if (e.kind !== 'hadd') return null;
  if (e.ev.type === 'start') return ['round', `Hadd: ${g.turns} turns. Claim, fortify or chip one cell a turn`];
  if (e.ev.type !== 'reveal' || e.ev.takes.length === 0) return null;
  return ['play', e.ev.takes.map((t) => `${n(t.by)} takes a cell from ${n(t.from)}`).join('. ')];
}

export const haddModule: GameModule<HaddGame> = {
  kind: 'hadd',
  create: (order, config, rand, botIds) => new HaddGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'hadd', hadd: g.view(meId, seated) }),
  move: (g, playerId, raw) => g.lock(playerId, parseHaddMove(raw).cell),
  describe,
  // bots' locks and the turn's deadline, on the server's clock
  auto(g) {
    const step = g.nextStep();
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run, quiet: true } : null;
  },
  clock: () => null,
  // nobody has a turn: bots lock through auto(); this answers from the bot's own view
  botMove: (g, botId, level, rand) => decide(g.view(botId, true), botId, level, rand),
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Hadd needs 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as HaddTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
