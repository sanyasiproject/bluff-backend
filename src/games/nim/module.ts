import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, NimMoveInput } from '../../types.js';
import { autoOf, coins, formatLine, invalid, lastCoinWins, mindCheckStart, mindCommon, num, overLine, payload } from '../mindkit/kit.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { NimGame } from './game.js';

/** a game:move payload's Nim part: { type: 'take', pile (0-based), count } */
export function parseNimMove(raw: unknown): NimMoveInput {
  const p = payload(raw);
  if (p.type !== 'take') return invalid();
  return { type: 'take', pile: num(p.pile), count: num(p.count) };
}

function describe(g: NimGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    return overLine(
      g,
      n,
      (w, l) => (g.lastWins ? `${w} takes the last coin and wins 🎉` : `${l} had to take the last coin. ${w} wins 🎉`),
      (a, b, l) => (g.lastWins ? `${a} and ${b} take the last coin and win 🎉` : `${l} had to take the last coin. ${a} and ${b} win 🎉`),
    );
  }
  if (e.kind !== 'nim') return null;
  const x = e.ev;
  if (x.type !== 'take') return formatLine(x, n, g.lastWins ? lastCoinWins : (name) => `${name} took the last coin and is out ❌`);
  if (g.piles.length === 1) return ['play', `${n(x.playerId)} took ${coins(x.count)}`];
  return ['play', `${n(x.playerId)} took ${x.count} from pile ${x.pile + 1}`];
}

export const nimModule: GameModule<NimGame> = {
  kind: 'nim',
  create: (order, config, rand, botIds) => new NimGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'nim', nim: g.view() }),
  move(g, playerId, raw) {
    const m = parseNimMove(raw);
    return g.take(playerId, m.pile, m.count, autoOf(g, playerId, raw));
  },
  describe,
  checkStart: mindCheckStart('Nim'),
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  ...mindCommon<NimGame>(),
};
