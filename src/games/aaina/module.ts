import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AainaMoveInput, AainaSide, AainaTile, AnnounceKind } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { AAINA_SIDES } from './core.js';
import { AainaGame, type AainaTally } from './game.js';

/** a game:move payload's Aaina part: { type: 'push', side, index, tile }; auto marks a stand-in move */
export function parseAainaMove(raw: unknown): AainaMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'push') throw new GameError('Invalid move');
  if (!AAINA_SIDES.includes(p.side as AainaSide) || !Number.isInteger(p.index)) throw new GameError("That row can't be pushed");
  if (!Number.isInteger(p.tile)) throw new GameError("Turn the mirror or keep it: plain tiles can't turn");
  return { type: 'push', side: p.side as AainaSide, index: p.index as number, tile: p.tile as AainaTile, auto: p.auto === true };
}

/** "column 4 down", "row 2 left": the line and the way it slides */
export function aainaLine(side: AainaSide, index: number): string {
  const k = index + 1;
  return side === 'T' ? `column ${k} down` : side === 'B' ? `column ${k} up` : side === 'L' ? `row ${k} right` : `row ${k} left`;
}

const points = (k: number) => `${k} point${k === 1 ? '' : 's'}`;

function describe(g: AainaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'aaina' && e.ev.type === 'push') {
    const { playerId, gained } = e.ev;
    // the pusher's own gain first, then the others in seat order
    const ids = [playerId, ...Object.keys(gained).filter((id) => id !== playerId)];
    const gains = ids.filter((id) => (gained[id] ?? 0) > 0).map((id) => `+${gained[id]} for ${n(id)}`);
    const line = `${n(playerId)} pushed ${aainaLine(e.ev.side, e.ev.index)}`;
    return ['play', gains.length ? `${line}: ${gains.join(', ')}` : line];
  }
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  const k = g.scores[won[0]];
  return ['over', won.length > 1 ? `Game over. ${won.map(n).join(' and ')} share first with ${points(k)} 🎉` : `Game over. ${n(won[0])} wins with ${points(k)} 🎉`];
}

export const aainaModule: GameModule<AainaGame> = {
  kind: 'aaina',
  create: (order, config, rand, botIds) => new AainaGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'aaina', aaina: g.view() }),
  move(g, playerId, raw) {
    const m = parseAainaMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return g.push(playerId, m.side, m.index, m.tile, m.auto && !g.bots.has(playerId));
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // a person's botMove is the turn timer's stand-in
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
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
  turnKey: (g) => `${g.turnSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as AainaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
