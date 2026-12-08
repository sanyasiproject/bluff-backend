import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, TapuMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { TapuGame, type TapuTally } from './game.js';

/** a game:move payload's Tapu part: { type: 'move', to } | { type: 'sink', at } | { type: 'turn', to, sink }; auto marks a stand-in move */
export function parseTapuMove(raw: unknown): TapuMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  const cell = (v: unknown, error: string): number => {
    if (!Number.isInteger(v)) throw new GameError(error);
    return v as number;
  };
  if (p.type === 'move') return { type: 'move', to: cell(p.to, "You can't step there"), auto };
  if (p.type === 'sink') return { type: 'sink', at: cell(p.at, 'Sink an empty tile'), auto };
  if (p.type === 'turn') {
    // a turn with no tile left to sink may send sink -1
    return { type: 'turn', to: cell(p.to, "You can't step there"), sink: cell(p.sink, 'Sink an empty tile'), auto };
  }
  throw new GameError('Invalid move');
}

function describe(g: TapuGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'tapu' && e.ev.type === 'out') return ['play', `${n(e.ev.playerId)} is stuck and out 🌊`];
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const w = g.winners()[0];
  if (!w) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(w)} wins 🎉`];
  return ['over', `${n(w)} is the last one who can move and wins 🎉`];
}

export const tapuModule: GameModule<TapuGame> = {
  kind: 'tapu',
  create: (order, config, rand, botIds) => new TapuGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'tapu', tapu: g.view() }),
  move(g, playerId, raw) {
    const m = parseTapuMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    const auto = m.auto && !g.bots.has(playerId);
    if (m.type === 'move') return g.move(playerId, m.to, auto);
    if (m.type === 'sink') return g.sink(playerId, m.at, auto);
    return g.turn(playerId, m.to, m.sink, auto);
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // a person's botMove is the turn timer's stand-in (the sink alone once they have stepped)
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
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as TapuTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
