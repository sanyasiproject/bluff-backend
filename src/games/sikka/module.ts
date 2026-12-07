import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, SikkaMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { SikkaGame, type SikkaTally } from './game.js';

/** a game:move payload's Sikka Line part: { type: 'drop', col }; auto marks a stand-in drop */
export function parseSikkaMove(raw: unknown): SikkaMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'drop') throw new GameError('Invalid move');
  if (!Number.isInteger(p.col)) throw new GameError('Pick a column on the board');
  return { type: 'drop', col: p.col as number, auto: p.auto === true };
}

function describe(g: SikkaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  if (g.draw) return ['over', 'The board is full. It’s a draw 🤝'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.win) {
    const len = g.win.length;
    if (g.teams) {
      const [a, b] = g.teams[g.teamOf(g.last?.playerId ?? won[0])];
      return ['over', `${n(a)} and ${n(b)} line up ${len} and win 🎉`];
    }
    return ['over', `${n(won[0])} lines up ${len} and wins 🎉`];
  }
  if (g.full) return ['over', `The board is full. ${n(won[0])} wins with the longest line 🎉`];
  if (won.length === 2) return ['over', `Game over. ${n(won[0])} and ${n(won[1])} win 🎉`];
  return ['over', `Game over. ${n(won[0])} wins 🎉`];
}

export const sikkaModule: GameModule<SikkaGame> = {
  kind: 'sikka',
  create: (order, config, rand, botIds) => new SikkaGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'sikka', sikka: g.view() }),
  move(g, playerId, raw) {
    const m = parseSikkaMove(raw);
    // only people's drops can be stand-ins; a bot's own drop never is
    return g.drop(playerId, m.col, m.auto && !g.bots.has(playerId));
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // a person's botMove is the turn timer's stand-in drop
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  onStart(g, seats) {
    // Play again: the worst place last game starts (ties: the earliest seat)
    let pick: string | null = null;
    let worst = -Infinity;
    for (const s of seats) {
      if (typeof s.lastPlace === 'number' && s.lastPlace > worst) {
        worst = s.lastPlace;
        pick = s.id;
      }
    }
    if (pick) g.startWith(pick);
  },
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as SikkaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
