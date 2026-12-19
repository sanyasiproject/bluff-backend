import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { gameOpt, type AnnounceKind, type CoinRowMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { coinMax, CoinRowGame, type CoinRowTally } from './game.js';
import { topLine } from './standing.js';

/** a game:move payload's Coins in a Row part: { type: 'take', end: 'left' | 'right', count: 1 | 2 }; auto marks a stand-in move */
export function parseCoinRowMove(raw: unknown): CoinRowMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'take') throw new GameError('Invalid move');
  if (p.end !== 'left' && p.end !== 'right') throw new GameError('Take from the left or the right end');
  const count = p.count === undefined ? 1 : p.count;
  if (count !== 1 && count !== 2) throw new GameError('Take 1 or 2 coins');
  return { type: 'take', end: p.end, count, auto: p.auto === true };
}

function describe(g: CoinRowGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'coinrow') {
    // a big grab is worth a word
    const sum = e.ev.values.reduce((a, b) => a + b, 0);
    const big = Math.ceil(0.8 * coinMax(gameOpt<string>(g.config, 'values')) * g.takeMax);
    return sum >= big ? ['play', `${n(e.ev.playerId)} grabs ${sum} 💰`] : null;
  }
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  return ['over', topLine(g, n, 'coins')];
}

export const coinrowModule: GameModule<CoinRowGame> = {
  kind: 'coinrow',
  create: (order, config, rand, botIds) => new CoinRowGame(order, config, rand, botIds),
  onStart(g, seats) {
    // Play again: the worst place last game starts (ties: the earliest seat)
    let pick: string | null = null;
    let worst = -Infinity;
    for (const id of g.order) {
      const p = seats.find((s) => s.id === id)?.lastPlace;
      if (typeof p === 'number' && p > worst) {
        worst = p;
        pick = id;
      }
    }
    if (pick) g.startWith(pick);
  },
  view: (g) => ({ kind: 'coinrow', coinrow: g.view() }),
  move(g, playerId, raw) {
    const m = parseCoinRowMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return g.take(playerId, m.end, m.count, m.auto && !g.bots.has(playerId));
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as CoinRowTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
