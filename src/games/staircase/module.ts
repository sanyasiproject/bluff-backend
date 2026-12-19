import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, StaircaseMoveInput } from '../../types.js';
import { autoOf, coins, formatLine, invalid, mindCheckStart, mindCommon, num, overLine, payload } from '../mindkit/kit.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { StaircaseGame } from './game.js';

/** a game:move payload's Staircase Nim part: { type: 'move', step (1-based), count } */
export function parseStaircaseMove(raw: unknown): StaircaseMoveInput {
  const p = payload(raw);
  if (p.type !== 'move') return invalid();
  return { type: 'move', step: num(p.step), count: num(p.count) };
}

function describe(g: StaircaseGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    return overLine(g, n, (w) => `Every coin is down. ${w} made the last move and wins 🎉`, (a, b) => `Every coin is down. ${a} and ${b} made the last move and win 🎉`);
  }
  if (e.kind !== 'staircase') return null;
  const x = e.ev;
  if (x.type !== 'move') return formatLine(x, n, (name, round) => `${name} makes the last move and wins round ${round} 🏆`);
  const to = x.step === 1 ? 'off the stairs' : `from step ${x.step} to ${x.step - 1}`;
  return ['play', `${n(x.playerId)} moved ${coins(x.count)} ${to}`];
}

export const staircaseModule: GameModule<StaircaseGame> = {
  kind: 'staircase',
  create: (order, config, rand, botIds) => new StaircaseGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'staircase', staircase: g.view() }),
  move(g, playerId, raw) {
    const m = parseStaircaseMove(raw);
    return g.move(playerId, m.step, m.count, autoOf(g, playerId, raw));
  },
  describe,
  checkStart: mindCheckStart('Staircase Nim'),
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  ...mindCommon<StaircaseGame>(),
};
