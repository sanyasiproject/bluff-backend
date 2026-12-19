import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, FibNimMoveInput } from '../../types.js';
import { autoOf, coins, formatLine, invalid, lastCoinWins, mindCheckStart, mindCommon, num, overLine, payload } from '../mindkit/kit.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { FibNimGame } from './game.js';

/** a game:move payload's Fibonacci Nim part: { type: 'take', count } */
export function parseFibNimMove(raw: unknown): FibNimMoveInput {
  const p = payload(raw);
  if (p.type !== 'take') return invalid();
  return { type: 'take', count: num(p.count) };
}

function describe(g: FibNimGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') return overLine(g, n, (w) => `${w} takes the last coin and wins 🎉`, (a, b) => `${a} and ${b} take the last coin and win 🎉`);
  if (e.kind !== 'fibnim') return null;
  const x = e.ev;
  if (x.type !== 'take') return formatLine(x, n, lastCoinWins);
  if (x.left === 0) return ['play', `${n(x.playerId)} took ${coins(x.count)}`];
  return ['play', `${n(x.playerId)} took ${coins(x.count)}, ${x.left} left`];
}

export const fibnimModule: GameModule<FibNimGame> = {
  kind: 'fibnim',
  create: (order, config, rand, botIds) => new FibNimGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'fibnim', fibnim: g.view() }),
  move(g, playerId, raw) {
    const m = parseFibNimMove(raw);
    return g.take(playerId, m.count, autoOf(g, playerId, raw));
  },
  describe,
  checkStart: mindCheckStart('Fibonacci Nim'),
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  ...mindCommon<FibNimGame>(),
};
