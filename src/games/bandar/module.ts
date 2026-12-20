import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, BandarMoveInput } from '../../types.js';
import { names } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { BandarGame, type BandarTally } from './game.js';

/** a game:move payload's Bandar Aaya! part: { type: 'lock', move: 0..8, banana? } */
export function parseBandarMove(raw: unknown): BandarMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'lock') throw new GameError('Invalid move');
  if (!Number.isInteger(p.move)) throw new GameError('Pick one of the nine moves');
  if (p.banana !== undefined && typeof p.banana !== 'boolean') throw new GameError('Invalid move');
  return { type: 'lock', move: p.move as number, banana: p.banana === true };
}

function describe(g: BandarGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver' && g.teams) {
    // 2v2: both partners named, or both teams tie
    if (g.aborted) return ['over', 'Game stopped, a team lost its players. No coins moved'];
    const won = g.winners();
    if (g.closed || won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    const k = g.pointsOf(won[0]);
    if (g.teams.every((t) => t.some((id) => won.includes(id)))) return ['over', `Game over. Both teams tie with ${k} mangoes 🤝`];
    const verb = won.length > 1 ? 'win' : 'wins';
    if (g.walkout) return ['over', `Game over. ${names(won.map((id) => n(id)))} ${verb} 🎉`];
    return ['over', `${names(won.map((id) => n(id)))} ${verb} with ${k} mangoes 🥭`];
  }
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed && won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (won.length === 0) return ['over', 'Game over'];
    if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
    if (won.length > 1) return ['over', `Game over. ${won.map((id) => n(id)).join(' and ')} win 🎉`];
    return ['over', `${n(won[0])} wins with ${g.scoreOf(won[0])} mangoes 🥭`];
  }
  if (e.kind !== 'bandar') return null;
  const x = e.ev;
  if (x.type !== 'reveal') return null;
  if (x.caught.length === 1) return ['play', `Bandar aaya! ${n(x.caught[0])} got caught 🐒`];
  if (x.caught.length > 1) return ['play', `Bandar aaya! ${x.caught.length} kids got caught 🐒`];
  if (x.bananas.length > 0) return ['play', `${n(x.bananas[0])} threw the banana 🍌`];
  if (x.newMonkey) return ['round', 'One more monkey joins 🐒'];
  return null;
}

export const bandarModule: GameModule<BandarGame> = {
  kind: 'bandar',
  create: (order, config, rand, botIds) => new BandarGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'bandar', bandar: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseBandarMove(raw);
    return g.lock(playerId, m.move, m.banana === true);
  },
  describe,
  // bots' locks and each round's deadline (stand-ins for anyone still choosing), on the server's clock
  auto(g) {
    const step = g.nextStep();
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run, quiet: true } : null;
  },
  clock: () => null,
  // nobody has a turn: bots lock through auto(); this answers from the bot's own view
  botMove: (g, botId, level, rand) => decide(g.view(botId, true), botId, level, rand),
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Bandar Aaya! needs 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as BandarTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
