import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { ANK_MAX_STEPS, type AnkMoveInput, type AnkOp, type AnkStep, type AnnounceKind } from '../../types.js';
import type { GameModule } from '../module.js';
import { botAnswer } from './brain.js';
import { AnkGame, type AnkTally } from './game.js';

const OPS: readonly AnkOp[] = ['+', '-', '*', '/'];

/** a game:move payload's Ank Nishana part: { type: 'submit', round, steps: [{ a, op, b }], answer } */
export function parseAnkMove(raw: unknown): AnkMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'submit' || !Number.isInteger(p.round) || !Array.isArray(p.steps)) throw new GameError('Invalid move');
  if (p.steps.length > ANK_MAX_STEPS) throw new GameError('Too many steps');
  const steps: AnkStep[] = p.steps.map((s: unknown) => {
    const x = s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
    if (!Number.isInteger(x.a) || !Number.isInteger(x.b) || !OPS.includes(x.op as AnkOp)) throw new GameError('Invalid move');
    return { a: x.a as number, op: x.op as AnkOp, b: x.b as number };
  });
  if (!Number.isInteger(p.answer)) throw new GameError('Pick the number you want to give');
  return { type: 'submit', round: p.round as number, steps, answer: p.answer as number };
}

function describe(g: AnkGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed && won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (won.length === 0) return ['over', 'Game over'];
    if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
    return ['over', `${n(won[0])} wins with ${g.scores.get(won[0]) ?? 0} points 🎉`];
  }
  if (e.kind !== 'ank') return null;
  const x = e.ev;
  if (x.type === 'round') return ['round', `Round ${x.round} of ${g.rounds}. Target ${g.target}! 🎯`];
  if (x.type === 'reveal' && x.firstExact) return ['round', `${n(x.firstExact)} hits it first! 🎯`];
  return null;
}

export const ankModule: GameModule<AnkGame> = {
  kind: 'ank',
  create: (order, config, rand, botIds) => new AnkGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'ank', ank: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseAnkMove(raw);
    return g.submit(playerId, m.round, m.steps, m.answer);
  },
  describe,
  // the countdown, bots' answers, the round's end and the next round, on the server's clock
  auto(g) {
    const step = g.nextStep();
    // the step after a reveal opens the next countdown: everyone needs that view
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run, quiet: g.phase !== 'reveal' } : null;
  },
  clock: () => null,
  // nobody has a turn: bots lock through auto(); this answers from the bot's own view
  botMove(g, botId, level, rand) {
    const v = g.view(botId, true);
    if (v.phase !== 'play') return { type: 'submit', round: v.round, steps: [], answer: 0 };
    const a = botAnswer(v.nums, v.target, level, rand);
    return { type: 'submit', round: v.round, steps: a.steps, answer: a.answer };
  },
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  moveRate: 20,
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as AnkTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
