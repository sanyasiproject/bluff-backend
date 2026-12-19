import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, GrundyMoveInput } from '../../types.js';
import { autoOf, formatLine, invalid, mindCheckStart, mindCommon, num, overLine, payload } from '../mindkit/kit.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { GrundyGame } from './game.js';

/** a game:move payload's Grundy Split part: { type: 'split', pile (0-based), take } */
export function parseGrundyMove(raw: unknown): GrundyMoveInput {
  const p = payload(raw);
  if (p.type !== 'split') return invalid();
  return { type: 'split', pile: num(p.pile), take: num(p.take) };
}

function describe(g: GrundyGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') return overLine(g, n, (w, l) => `${l} has no split left. ${w} wins 🎉`, (a, b, l) => `${l} has no split left. ${a} and ${b} win 🎉`);
  if (e.kind !== 'grundy') return null;
  const x = e.ev;
  if (x.type !== 'split') return formatLine(x, n, (name, round) => `${name} makes the last split and wins round ${round} 🏆`);
  return ['play', `${n(x.playerId)} split ${x.a + x.b} into ${x.a} and ${x.b}`];
}

export const grundyModule: GameModule<GrundyGame> = {
  kind: 'grundy',
  create: (order, config, rand, botIds) => new GrundyGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'grundy', grundy: g.view() }),
  move(g, playerId, raw) {
    const m = parseGrundyMove(raw);
    return g.split(playerId, m.pile, m.take, autoOf(g, playerId, raw));
  },
  describe,
  checkStart: mindCheckStart('Grundy Split'),
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  ...mindCommon<GrundyGame>(),
};
