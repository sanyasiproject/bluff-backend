import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, WythoffMoveInput } from '../../types.js';
import { autoOf, formatLine, invalid, lastCoinWins, mindCheckStart, mindCommon, num, overLine, payload } from '../mindkit/kit.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { WythoffGame, type WythoffFrom } from './game.js';

/** a game:move payload's Wythoff part: { type: 'take', from: 'a' | 'b' | 'both', count } */
export function parseWythoffMove(raw: unknown): WythoffMoveInput {
  const p = payload(raw);
  if (p.type !== 'take') return invalid();
  return { type: 'take', from: p.from as WythoffFrom, count: num(p.count) };
}

const FROM: Record<WythoffFrom, string> = { a: 'pile A', b: 'pile B', both: 'both piles' };

function describe(g: WythoffGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') return overLine(g, n, (w) => `${w} takes the last coin and wins 🎉`, (a, b) => `${a} and ${b} take the last coin and win 🎉`);
  if (e.kind !== 'wythoff') return null;
  const x = e.ev;
  if (x.type !== 'take') return formatLine(x, n, lastCoinWins);
  return ['play', `${n(x.playerId)} took ${x.count} from ${FROM[x.from]}`];
}

export const wythoffModule: GameModule<WythoffGame> = {
  kind: 'wythoff',
  create: (order, config, rand, botIds) => new WythoffGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'wythoff', wythoff: g.view() }),
  move(g, playerId, raw) {
    const m = parseWythoffMove(raw);
    return g.take(playerId, m.from, m.count, autoOf(g, playerId, raw));
  },
  describe,
  checkStart: mindCheckStart('Wythoff'),
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  ...mindCommon<WythoffGame>(),
};
