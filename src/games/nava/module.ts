import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, NavaMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { NavaGame, type NavaTally } from './game.js';

const point = (x: unknown): number => {
  if (!Number.isInteger(x)) throw new GameError('Invalid move');
  return x as number;
};

/** a game:move payload's Navakankari part; auto marks the turn timer's stand-in move */
export function parseNavaMove(raw: unknown): NavaMoveInput & { auto?: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'place') return { type: 'place', to: point(p.to), auto };
  if (p.type === 'move') return { type: 'move', from: point(p.from), to: point(p.to), auto };
  if (p.type === 'remove') return { type: 'remove', at: point(p.at), auto };
  if (p.type === 'resign') return { type: 'resign' };
  throw new GameError('Invalid move');
}

function describe(g: NavaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const w = g.winner;
    const l = w ? g.order.find((id) => id !== w) ?? null : null;
    switch (g.end) {
      case 'two': return ['over', `${n(l)} is down to 2 gotis. ${n(w)} wins 🎉`];
      case 'blocked': return ['over', `${n(l)} has no moves left. ${n(w)} wins 🎉`];
      case 'quiet': return ['over', '50 moves with no goti taken. It’s a draw 🤝'];
      case 'repetition': return ['over', 'Same position three times. It’s a draw 🤝'];
      case 'resign': return ['over', `${n(l)} resigns. ${n(w)} wins 🎉`];
      case 'left': return ['over', `Game over. ${n(w)} wins 🎉`];
      default: return ['over', 'Game over'];
    }
  }
  if (e.kind !== 'nava') return null;
  const x = e.ev;
  if ((x.type === 'place' || x.type === 'move') && x.mills >= 2) return ['play', `${n(x.playerId)} makes two lines at once! 🔥`];
  if ((x.type === 'place' || x.type === 'move') && x.mills === 1) return ['play', `${n(x.playerId)} makes a line of three! ⭕`];
  // the step that just let someone fly for the first time
  if (x.type !== 'resign' && g.flyNote && g.flyNote.seq === g.stepSeq) return ['room', `${n(g.flyNote.ids[0])} can fly now ✈️`];
  return null;
}

export const navaModule: GameModule<NavaGame> = {
  kind: 'nava',
  create: (order, config, rand, botIds) => new NavaGame(order, config, rand, botIds),
  onStart(g, seats) {
    // Play again: the last game's loser places first; a draw keeps the random pick
    let pick: string | null = null;
    let worst = -Infinity;
    let tie = false;
    for (const s of seats) {
      if (typeof s.lastPlace !== 'number') continue;
      if (s.lastPlace > worst) {
        worst = s.lastPlace;
        pick = s.id;
        tie = false;
      } else if (s.lastPlace === worst) tie = true;
    }
    if (pick && !tie) g.startWith(pick);
  },
  view: (g) => ({ kind: 'nava', nava: g.view() }),
  move(g, playerId, raw) {
    const m = parseNavaMove(raw);
    if (m.type === 'place') return g.place(playerId, m.to, m.auto === true);
    if (m.type === 'move') return g.slide(playerId, m.from, m.to, m.auto === true);
    if (m.type === 'remove') return g.remove(playerId, m.at, m.auto === true);
    return g.resign(playerId);
  },
  describe,
  auto: () => null,
  clock: () => null,
  botMove: (g, botId, level, rand) => decide(g, botId, level, rand),
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as NavaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
