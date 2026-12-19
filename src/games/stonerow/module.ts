import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, StoneRowMoveInput } from '../../types.js';
import { topLine } from '../coinrow/standing.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { StoneRowGame, type StoneRowTally } from './game.js';

/** a game:move payload's Row of Piles part: { type: 'take', count }; auto marks a stand-in move */
export function parseStoneRowMove(raw: unknown): StoneRowMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'take') throw new GameError('Invalid move');
  if (!Number.isInteger(p.count)) throw new GameError('Say how many piles to take');
  return { type: 'take', count: p.count as number, auto: p.auto === true };
}

function describe(g: StoneRowGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'stonerow') {
    // a take that raises M opens bigger takes for the next player
    const x = e.ev;
    if (!g.over && x.count >= 3 && g.mRaised === g.moves && g.last?.playerId === x.playerId) return ['play', `${n(x.playerId)} takes ${x.count} piles. Next can take up to ${g.maxTake()} 🪨`];
    return null;
  }
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  return ['over', topLine(g, n, 'coins')];
}

export const stonerowModule: GameModule<StoneRowGame> = {
  kind: 'stonerow',
  create: (order, config, rand, botIds) => new StoneRowGame(order, config, rand, botIds),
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
  view: (g) => ({ kind: 'stonerow', stonerow: g.view() }),
  move(g, playerId, raw) {
    const m = parseStoneRowMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return g.take(playerId, m.count, m.auto && !g.bots.has(playerId));
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as StoneRowTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
