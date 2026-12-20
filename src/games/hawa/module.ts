import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { HAWA_SHIFT_ROUND, type AnnounceKind, type HawaMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { contestOver } from '../mindkit/contest.js';
import { decide } from './brain.js';
import { HawaGame, type HawaTally } from './game.js';

/** a game:move payload's Hawa Ka Rukh part: { type: 'set', balloon, d } | { type: 'lock', d? } */
export function parseHawaMove(raw: unknown): HawaMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const d = (x: unknown): -1 | 0 | 1 => {
    if (x !== -1 && x !== 0 && x !== 1) throw new GameError('Pick up, hold or down');
    return x;
  };
  if (p.type === 'set') {
    if (!Number.isInteger(p.balloon)) throw new GameError('Pick one of your balloons');
    return { type: 'set', balloon: p.balloon as number, d: d(p.d) };
  }
  if (p.type === 'lock') {
    if (p.d === undefined || p.d === null) return { type: 'lock' };
    if (!Array.isArray(p.d) || p.d.length > 5) throw new GameError('Pick up, hold or down');
    return { type: 'lock', d: p.d.map(d) };
  }
  throw new GameError('Invalid move');
}

function describe(g: HawaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    // 2v2: the team lines (both winners named, or both teams tie)
    if (g.teams) return contestOver(g, (id) => g.scoreOf(id), n);
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed && won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (won.length === 0) return ['over', 'Game over'];
    if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
    if (won.length > 1) return ['over', `Game over. ${won.map((id) => n(id)).join(' and ')} share 1st with ${g.scores.get(won[0]) ?? 0} points 🤝`];
    return ['over', `${n(won[0])} wins with ${g.scores.get(won[0]) ?? 0} points 🎉`];
  }
  if (e.kind !== 'hawa') return null;
  const x = e.ev;
  if (x.type !== 'reveal' || g.over) return null;
  // the next round is the monsoon shift
  if (x.round + 1 === HAWA_SHIFT_ROUND) return ['round', 'Monsoon shift! The high wind now blows west 🌬️'];
  return null;
}

export const hawaModule: GameModule<HawaGame> = {
  kind: 'hawa',
  create: (order, config, rand, botIds) => new HawaGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'hawa', hawa: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseHawaMove(raw);
    if (m.type === 'set') return g.set(playerId, m.balloon, m.d);
    return g.lock(playerId, m.d);
  },
  describe,
  // bots' locks and the round's deadline, on the server's clock
  auto(g) {
    const step = g.nextStep();
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run, quiet: true } : null;
  },
  clock: () => null,
  // nobody has a turn: bots lock through auto(); this answers from the bot's own view
  botMove: (g, botId, level, rand) => decide(g.view(botId, true), botId, level, rand),
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Hawa Ka Rukh needs 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  moveRate: 40,
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as HawaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
