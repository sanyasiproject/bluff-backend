import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { rastaDist, type AnnounceKind, type RastaMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { RastaGame, type RastaTally } from './game.js';

/** a game:move payload's Rasta Rok part: { type: 'step', to } | { type: 'wall', r, c, o }; auto marks a stand-in move */
export function parseRastaMove(raw: unknown): RastaMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'step') {
    if (!Number.isInteger(p.to)) throw new GameError("You can't step there");
    return { type: 'step', to: p.to as number, auto };
  }
  if (p.type === 'wall') {
    if (!Number.isInteger(p.r) || !Number.isInteger(p.c) || (p.o !== 'h' && p.o !== 'v')) throw new GameError("That wall doesn't fit there");
    return { type: 'wall', r: p.r as number, c: p.c as number, o: p.o, auto };
  }
  throw new GameError('Invalid move');
}

function describe(g: RastaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const w = g.winners()[0];
    if (!w) return ['over', 'Game over'];
    if (g.end === 'goal') return ['over', `${n(w)} reaches the far side and wins 🎉`];
    if (g.end === 'limit') return ['over', `Turn limit reached. ${n(w)} is closest and wins 🎉`];
    return ['over', `Game over. ${n(w)} wins 🎉`];
  }
  if (e.kind !== 'rasta') return null;
  const p = e.ev.playerId;
  const s = g.seatOf(p);
  if (e.ev.type === 'wall') return g.wallsLeft[s] === 0 ? ['room', `${n(p)} has no walls left`] : null;
  // one step from the goal after this step (the walls are as they were)
  return !g.over && rastaDist(g.walls, e.ev.to, g.sides[s]) === 1 ? ['play', `${n(p)} is one step away! 🏁`] : null;
}

export const rastaModule: GameModule<RastaGame> = {
  kind: 'rasta',
  checkStart(_config, players) {
    if (players !== 2 && players !== 4) throw new GameError('Rasta Rok is for 2 or 4 players');
  },
  create: (order, config, rand, botIds) => new RastaGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'rasta', rasta: g.view() }),
  move(g, playerId, raw) {
    const m = parseRastaMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    const auto = m.auto && !g.bots.has(playerId);
    if (m.type === 'step') return g.step(playerId, m.to, auto);
    return g.wall(playerId, { r: m.r, c: m.c, o: m.o }, auto);
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // the bot reads only its own view; a person's botMove is the turn timer's stand-in
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(), botId, level, rand), auto: !g.bots.has(botId) }),
  onStart(g, seats) {
    // Play again: the worst last place starts (ties: the earliest seat)
    let worst: string | null = null;
    let worstPlace = -Infinity;
    for (const id of g.order) {
      const p = seats.find((s) => s.id === id)?.lastPlace;
      if (typeof p === 'number' && p > worstPlace) {
        worstPlace = p;
        worst = id;
      }
    }
    // everyone shared a place last time (a closed table): the random starter stays
    const known = g.order.map((id) => seats.find((s) => s.id === id)?.lastPlace).filter((p) => typeof p === 'number');
    if (worst && !(known.length === g.order.length && known.every((p) => p === worstPlace))) g.startWith(worst);
  },
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as RastaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
