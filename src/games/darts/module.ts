import { ordinal } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { EXTRA_NOTES, type AnnounceKind, type DartsMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { DartsGame, type DartsTally } from './game.js';

/** a game:move payload's Darts part: { type: 'throw', x, y } in board units (scoring radius 1); a bull-off dart too */
export function parseDartsMove(raw: unknown): DartsMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'throw') throw new GameError('Invalid move');
  if (typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new GameError('Aim at the board');
  // far off the board is a miss anyway
  const clamp = (v: number) => Math.max(-2, Math.min(2, v));
  return { type: 'throw', x: clamp(p.x), y: clamp(p.y) };
}

/** "A and B", "A, B and C" */
const names = (ids: string[], n: (id: string | null) => string): string => {
  const all = ids.map(n);
  return all.length <= 1 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
};

function describe(g: DartsGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'finish') {
    if (g.over && g.left.get(e.playerId)! > 0) return null;
    // a bull-off: only its winner is called out
    const bull = g.bullPlaced?.get(e.playerId);
    if (bull === false) return null;
    if (bull) return ['finish', e.place === 1 ? `${n(e.playerId)} wins the bull-off 🎯` : `${n(e.playerId)} wins the bull-off for ${ordinal(e.place)} 🎯`];
    return ['finish', e.place === 1 ? `${n(e.playerId)} checked out first! 🏆` : `${n(e.playerId)} checked out ${ordinal(e.place)}`];
  }
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed && won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (won.length === 0) return ['over', 'Game over'];
    return ['over', `Game over. ${won.map(n).join(' and ')} wins 🎉`];
  }
  if (e.kind !== 'darts') return null;
  const x = e.ev;
  if (x.type === 'turnEnd') {
    if (x.t180) return ['play', `ONE HUNDRED AND EIGHTY! 🎯 ${n(x.playerId)}`];
    if (x.bust) return ['pass', `Bust! ${n(x.playerId)} stays on ${g.left.get(x.playerId)}`];
    // zero with others still to throw this round
    if (x.out && g.waiting?.includes(x.playerId)) return ['finish', `${n(x.playerId)} hit zero! The rest finish the round`];
    return null;
  }
  if (x.type === 'again') return ['play', EXTRA_NOTES.rethrow(n(x.playerId))];
  if (x.type === 'bullOff') {
    if (x.round > 1) return ['round', `Still tied! ${names(x.ids, n)} throw again`];
    const prize = x.place === 1 ? 'closest to the bull wins' : `closest to the bull takes ${ordinal(x.place)}`;
    return ['round', `Bull-off! ${names(x.ids, n)}: ${prize}`];
  }
  // a bull-off dart scores nothing: no bullseye line
  return x.dart.ring === 'bull' && x.dart.dist === undefined ? ['round', `Bullseye for ${n(x.dart.playerId)}! 🐂`] : null;
}

export const dartsModule: GameModule<DartsGame> = {
  kind: 'darts',
  create: (order, config, rand, botIds) => new DartsGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'darts', darts: g.view() }),
  move(g, playerId, raw) {
    const m = parseDartsMove(raw);
    return g.throw(playerId, m.x, m.y, undefined, (raw as { standIn?: unknown }).standIn === true);
  },
  describe,
  // the finished turn (or bull-off dart) shows, then the next player steps up; bots throw here at a human pace
  auto(g) {
    const id = g.turnId;
    if (g.over || !id) return null;
    if (g.turnDone) return { delayMs: g.pauseLeftMs(), run: () => g.nextTurn() };
    if (!g.bots.has(id)) return null;
    return {
      delayMs: g.botPaceMs,
      run: () => {
        const m = decide(g, id, g.config.botLevel, g.jitter);
        return g.throw(id, m.x, m.y);
      },
    };
  },
  clock: () => null,
  // marked: a dart the turn timer threw can't be thrown again
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), standIn: true }),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}${g.longPause() ? '|long' : ''}`,
  inPlay: (g, id) => g.inPlay(id),
  // the last dart once more, once a game
  extra: {
    kind: 'rethrow',
    setBuyers: (g, seats) => g.setBuyers(seats),
    offer: (g, id) => g.againOffer(id),
    buy: (g, id) => g.throwAgain(id),
  },
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as DartsTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
