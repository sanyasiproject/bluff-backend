import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { KANCHE_DIRS, type AnnounceKind, type KancheDir, type KancheMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { KancheGame, type KancheTally } from './game.js';

const dirOf = (v: unknown): KancheDir => {
  if (!KANCHE_DIRS.includes(v as KancheDir)) throw new GameError('Pick a way to tilt');
  return v as KancheDir;
};

/** a game:move payload's Kanche Jhatka part: { type: 'place', cell } | { type: 'tilt', dir } | { type: 'turn', cell, dir }; auto marks a stand-in move */
export function parseKancheMove(raw: unknown): KancheMoveInput & { auto?: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true ? { auto: true } : {};
  if (p.type === 'place') {
    if (!Number.isInteger(p.cell)) throw new GameError('Drop it on an empty edge cell');
    return { type: 'place', cell: p.cell as number };
  }
  if (p.type === 'tilt') return { type: 'tilt', dir: dirOf(p.dir), ...auto };
  if (p.type === 'turn') {
    if (p.cell !== null && !Number.isInteger(p.cell)) throw new GameError('Drop it on an empty edge cell');
    return { type: 'turn', cell: p.cell as number | null, dir: dirOf(p.dir), ...auto };
  }
  throw new GameError('Invalid move');
}

function describe(g: KancheGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const won = g.winners();
    if (won.length === 0) return ['over', 'Game over'];
    return ['over', `${n(won[0])} wins with ${g.score.get(won[0]) ?? 0} locked marbles 🎉`];
  }
  if (e.kind === 'newRound') return ['round', 'Aakhri Chakkar! Last round'];
  if (e.kind !== 'kanche' || e.ev.type !== 'tilt' || e.ev.locked.length === 0) return null;
  const { playerId, gifts } = e.ev;
  const lines: string[] = [];
  const own = e.ev.locked.length - Object.values(gifts).reduce((a, b) => a + b, 0);
  if (own > 0) lines.push(`Jam gaya! ${n(playerId)} locks ${own} 🔒`);
  for (const [owner, k] of Object.entries(gifts)) lines.push(`Gift! ${n(playerId)} locked ${k} for ${n(owner)} 🎁`);
  // one announcement per event: a tilt that both locks and gifts is read as one line
  return lines.length > 0 ? ['play', lines.join(' · ')] : null;
}

export const kancheModule: GameModule<KancheGame> = {
  kind: 'kanche',
  create: (order, config, rand, botIds) => new KancheGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'kanche', kanche: g.view() }),
  move(g, playerId, raw) {
    const m = parseKancheMove(raw);
    if (m.type === 'place') return g.place(playerId, m.cell);
    // auto: a timeout or stand-in move for a person, never a bot's or one the person sent
    const auto = m.auto === true && !g.bots.has(playerId);
    if (m.type === 'tilt') return g.tilt(playerId, m.dir, auto);
    return g.turn(playerId, m.cell, m.dir, auto);
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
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
    if (worst) g.restartFrom(worst);
  },
  turnKey: (g) => `${g.turnSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as KancheTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
