import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, GotiMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { acceptsDraw, decide } from './brain.js';
import { GotiGame, type GotiTally } from './game.js';

/** a bot's pause before answering a draw offer (ms) */
const DRAW_ANSWER_MS = 1200;
/** the longest path a move can have (a chain can't take more than 20 pieces) */
const MAX_PATH = 24;

/** a game:move payload's Goti Kood part; auto marks the turn timer's stand-in move */
export function parseGotiMove(raw: unknown): GotiMoveInput & { auto?: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type === 'move') {
    const path = p.path;
    if (!Array.isArray(path) || path.length < 2 || path.length > MAX_PATH || !path.every((x) => Number.isInteger(x) && x >= 0 && x < 100)) {
      throw new GameError('That move is not allowed');
    }
    return { type: 'move', path: [...(path as number[])], auto: p.auto === true };
  }
  if (p.type === 'drawOffer' || p.type === 'resign') return { type: p.type };
  if (p.type === 'drawAnswer') {
    if (typeof p.yes !== 'boolean') throw new GameError('Invalid move');
    return { type: 'drawAnswer', yes: p.yes };
  }
  throw new GameError('Invalid move');
}

function describe(g: GotiGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const w = g.winner;
    const l = w ? g.order.find((id) => id !== w) ?? null : null;
    switch (g.end) {
      case 'nomoves': return ['over', `${n(l)} has no moves left. ${n(w)} wins 🎉`];
      case 'resign': return ['over', `${n(l)} resigns. ${n(w)} wins 🎉`];
      case 'agreed': return ['over', 'Draw agreed 🤝'];
      case 'repetition': return ['over', 'Same position three times. It’s a draw 🤝'];
      case 'quiet': return ['over', g.rules.style === 'international' ? '25 king moves each with no capture. It’s a draw 🤝' : '40 moves each with no capture. It’s a draw 🤝'];
      case 'left': return ['over', `Game over. ${n(w)} wins 🎉`];
      default: return ['over', 'Game over'];
    }
  }
  if (e.kind !== 'goti') return null;
  const x = e.ev;
  if (x.type === 'draw' && x.what === 'offer') return ['room', `${n(x.playerId)} offers a draw 🤝`];
  if (x.type === 'draw' && x.what === 'declined') return ['room', `${n(x.playerId)} says no to a draw`];
  if (x.type === 'move' && x.captured.length >= 3) return ['play', `${n(x.playerId)} takes ${x.captured.length} in one go! 🔥`];
  if (x.type === 'move' && x.crowned) return ['play', `${n(x.playerId)} gets a king 👑`];
  return null;
}

export const gotiModule: GameModule<GotiGame> = {
  kind: 'goti',
  create: (order, config, rand, botIds) => new GotiGame(order, config, rand, botIds),
  onStart: (g, seats) => g.seat(seats),
  view: (g) => ({ kind: 'goti', goti: g.view() }),
  move(g, playerId, raw) {
    const m = parseGotiMove(raw);
    if (m.type === 'move') return g.move(playerId, m.path, m.auto === true);
    if (m.type === 'drawOffer') return g.drawOfferBy(playerId);
    if (m.type === 'drawAnswer') return g.drawAnswer(playerId, m.yes);
    return g.resign(playerId);
  },
  describe,
  // a bot answers a draw offer after a short pause; its moves go through the driver's think pause
  auto(g) {
    const by = g.drawOffer;
    if (g.over || !by) return null;
    const bot = g.order.find((id) => id !== by && g.bots.has(id));
    if (!bot) return null;
    return { delayMs: DRAW_ANSWER_MS, run: () => g.drawAnswer(bot, acceptsDraw(g, bot)) };
  },
  clock: () => null,
  botMove: (g, botId, level, rand) => decide(g, botId, level, rand),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as GotiTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
