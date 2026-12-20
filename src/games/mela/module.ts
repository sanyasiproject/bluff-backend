import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, MelaMoveInput } from '../../types.js';
import { contestOver } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { MelaGame, type MelaTally } from './game.js';

const RULE_LABEL = { snort: 'Mela', col: 'Bikhre', ekrang: 'Ek Rang' } as const;
/** the pause before the server passes a player with no plot */
const PASS_MS = 900;

/** a game:move payload's Mela part: { type: 'place', plot } | { type: 'swap' }; auto marks a stand-in move */
export function parseMelaMove(raw: unknown): MelaMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'swap') return { type: 'swap', auto };
  if (p.type !== 'place') throw new GameError('Invalid move');
  if (!Number.isInteger(p.plot)) throw new GameError('Pick a plot on the fairground');
  return { type: 'place', plot: p.plot as number, auto };
}

function describe(g: MelaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  // 2v2: pointsOf gives the team's coins
  if (e.kind === 'gameOver') return contestOver(g, (id) => g.pointsOf(id), n, 'coin');
  if (e.kind !== 'mela') return null;
  const x = e.ev;
  if (x.type === 'start') return ['round', `Mela Maidan (${RULE_LABEL[g.rule]}): place stalls; most coins wins`];
  if (x.type === 'place') return ['play', `${n(x.playerId)} opens a stall on a ${x.coin}-coin plot`];
  if (x.type === 'pass') return ['play', `${n(x.playerId)} has no free plot and passes`];
  return ['play', `${n(x.playerId)} swaps and takes the first stall`];
}

export const melaModule: GameModule<MelaGame> = {
  kind: 'mela',
  create: (order, config, rand, botIds) => new MelaGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'mela', mela: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseMelaMove(raw);
    // only people's moves can be stand-ins
    const auto = m.auto && !g.bots.has(playerId);
    return m.type === 'swap' ? g.swap(playerId, auto) : g.place(playerId, m.plot, auto);
  },
  describe,
  // the only automatic step: a player with no legal plot passes
  auto: (g) => (g.passDue() ? { delayMs: PASS_MS, run: () => g.pass() } : null),
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(botId, true), botId, level, rand), auto: !g.bots.has(botId) }),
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
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Mela Maidan needs 2 to 5 players');
  },
  turnKey: (g) => `${g.turnSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as MelaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
