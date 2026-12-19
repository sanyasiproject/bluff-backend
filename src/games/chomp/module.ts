import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, ChompMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { ChompGame, onlyPoison, type ChompTally } from './game.js';

/** the pause before the forced poison bite */
export const POISON_MS = 900;

/** a game:move payload's Chomp part: { type: 'eat', row, col }; auto marks a stand-in move */
export function parseChompMove(raw: unknown): ChompMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'eat') throw new GameError('Invalid move');
  if (!Number.isInteger(p.row) || !Number.isInteger(p.col)) throw new GameError('Pick a square that is still there');
  return { type: 'eat', row: p.row as number, col: p.col as number, auto: p.auto === true };
}

/** "A", "A and B", "A, B and C" */
const listOf = (names: string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

function describe(g: ChompGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'chomp') {
    // the bite that leaves only the poison for the next player
    const x = e.ev;
    if (x.type === 'eat' && !g.over && g.last?.seq === g.moves && onlyPoison(g.widths)) return ['play', `${n(x.playerId)} leaves only the poison for ${n(g.turnId)} 😈`];
    return null;
  }
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  const names = listOf(won.map((id) => n(id)));
  if (g.walkout) return ['over', `Game over. ${names} wins 🎉`];
  return ['over', `${n(g.loser)} eats the poison ☠️ ${names} ${won.length === 1 ? 'wins' : 'win'} 🎉`];
}

export const chompModule: GameModule<ChompGame> = {
  kind: 'chomp',
  create: (order, config, rand, botIds) => new ChompGame(order, config, rand, botIds),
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
  view: (g) => ({ kind: 'chomp', chomp: g.view() }),
  move(g, playerId, raw) {
    const m = parseChompMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return g.eat(playerId, m.row, m.col, m.auto && !g.bots.has(playerId));
  },
  describe,
  // only the poison left: the player to move eats it after a short pause
  auto(g) {
    if (!g.poisonDue()) return null;
    const id = g.turnId!;
    return { delayMs: POISON_MS, run: () => g.eatPoison(id, true) };
  },
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as ChompTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
