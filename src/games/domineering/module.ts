import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, DomineeringMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { isDomCorner } from './core.js';
import { DOM_PLAYERS_TEXT, DomineeringGame, type DomineeringTally } from './game.js';

/** a game:move payload's Domineering part: { type: 'place', cell } or { type: 'corner', cell, corner }; auto marks a stand-in move */
// place may carry dir 'down' | 'across' (needed when both ways are on)
export function parseDomineeringMove(raw: unknown): DomineeringMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type === 'corner') {
    if (!Number.isInteger(p.cell) || !isDomCorner(p.corner)) throw new GameError("That corner doesn't fit there");
    return { type: 'corner', cell: p.cell as number, corner: p.corner, auto: p.auto === true };
  }
  if (p.type !== 'place') throw new GameError('Invalid move');
  if (!Number.isInteger(p.cell)) throw new GameError('Pick a square for your domino');
  if (p.dir != null && p.dir !== 'down' && p.dir !== 'across') throw new GameError('Pick down or across');
  return { type: 'place', cell: p.cell as number, ...(p.dir ? { dir: p.dir as 'down' | 'across' } : {}), auto: p.auto === true };
}

function describe(g: DomineeringGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'domineering') {
    // 2 vs 2: the partner plays on alone
    if (e.ev.type === 'left') return ['play', `${n(e.ev.playerId)} left. ${n(e.ev.partnerId)} plays on for the team`];
    // the stuck step is told with the game over line
    if (e.ev.type !== 'place' || g.over || g.last?.seq !== g.moves) return null;
    // the next player is down to their last spot
    const next = g.turnId;
    // with corners on too: a corner that fits always leaves both a down and an across domino, so one option is a domino
    return next && g.optionsOf(next) === 1 ? ['play', `${n(next)} has room for just one more domino 😬`] : null;
  }
  if (e.kind !== 'gameOver') return null;
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  // 2 vs 2 with both partners still in: both names
  const who = won.length === 2 ? `${n(won[0])} and ${n(won[1])} win 🎉` : `${n(won[0])} wins 🎉`;
  if (g.walkout) return ['over', `Game over. ${who}`];
  // with corners on too: no domino room means no corner fits either
  return ['over', `${n(g.stuck)} has no room for a domino. ${who}`];
}

export const domineeringModule: GameModule<DomineeringGame> = {
  kind: 'domineering',
  create: (order, config, rand, botIds) => new DomineeringGame(order, config, rand, botIds),
  // the host's role choice, or on Play again (random) the last game's loser lays down
  onStart: (g, seats) => g.seat(seats),
  view: (g) => ({ kind: 'domineering', domineering: g.view() }),
  move(g, playerId, raw) {
    const m = parseDomineeringMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    const auto = m.auto && !g.bots.has(playerId);
    if (m.type === 'corner') return g.corner(playerId, m.cell, m.corner, auto);
    return g.place(playerId, m.cell, auto, m.dir);
  },
  describe,
  // 2 players, or 4 in 2 vs 2 (no knockout)
  checkStart(config, players) {
    if (players === 2 || (players === 4 && config.teams)) return;
    throw new GameError(DOM_PLAYERS_TEXT);
  },
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // a person's stand-in is Hard: 2 plies, deterministic and quick
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as DomineeringTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
