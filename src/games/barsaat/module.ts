import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { BARSAAT_BAANDH_FIELDS, type AnnounceKind, type BarsaatAction, type BarsaatMoveInput } from '../../types.js';
import { contestOver } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { BarsaatGame, type BarsaatTally } from './game.js';

/** a game:move payload's Barsaat part: { type: 'lock', action } (Nadi Chor) | { type: 'lock', blocks } (Baandh) | { type: 'field', cell } */
export function parseBarsaatMove(raw: unknown): BarsaatMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'field') {
    if (!Number.isInteger(p.cell)) throw new GameError('Pick a square on the hillside');
    return { type: 'field', cell: p.cell as number, auto };
  }
  if (p.type !== 'lock') throw new GameError('Invalid move');
  return { type: 'lock', action: p.action as BarsaatAction | undefined, blocks: p.blocks as number[] | undefined, auto };
}

/** "+4.5" */
const plus = (k: number) => `+${k}`;

function describe(g: BarsaatGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  // 2v2: pointsOf gives the team's points
  if (e.kind === 'gameOver') return contestOver(g, (id) => g.pointsOf(id), n);
  if (e.kind !== 'barsaat') return null;
  const x = e.ev;
  if (x.type === 'start') {
    if (g.mode === 'nadi') return ['round', `Nadi Chor: ${g.rounds} rounds. Dig, pile or dam one square a round`];
    return ['round', `Baandh: pick ${BARSAAT_BAANDH_FIELDS[g.order.length]} fields each, then ${g.rounds} rounds of mud blocks`];
  }
  if (x.type === 'field') return ['play', `${n(x.playerId)} takes a field`];
  if (x.type !== 'reveal') return null;
  const gains = g.order.filter((id) => id in x.gained).map((id) => `${n(id)} ${plus(x.gained[id])}`).join(', ');
  if (g.mode === 'nadi') return ['round', `Rain after round ${x.round}: ${gains}`];
  return x.monsoon > 0 ? ['round', `Monsoon ×${x.monsoon} after round ${x.round}: ${gains}`] : null;
}

export const barsaatModule: GameModule<BarsaatGame> = {
  kind: 'barsaat',
  create: (order, config, rand, botIds) => new BarsaatGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'barsaat', barsaat: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseBarsaatMove(raw);
    // only people's moves can be stand-ins
    const auto = m.auto && !g.bots.has(playerId);
    if (m.type === 'field') return g.field(playerId, m.cell, auto);
    return g.lock(playerId, m, auto);
  },
  describe,
  // build rounds: bots' locks and the deadline on the server's clock; the draft runs on turns (bots through the driver)
  auto(g) {
    const step = g.nextStep();
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run, quiet: true } : null;
  },
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(botId, true), botId, level, rand), auto: !g.bots.has(botId) }),
  onStart(g, seats) {
    // Play again: the worst place last game drafts first (ties: the earliest seat)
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
    if (players < 2 || players > 5) throw new GameError('Barsaat needs 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as BarsaatTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
