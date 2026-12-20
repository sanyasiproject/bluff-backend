import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { contestTeamTotals, type AnnounceKind } from '../../types.js';
import { contestOver, names } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { IMLI_DEAL_MS, ImliGame, type ImliTally } from './game.js';

/** a game:move payload's Imli part: { type: 'sow', pit }; auto marks a stand-in move */
export function parseImliMove(raw: unknown): { type: 'sow'; pit: number; auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'sow') throw new GameError('Invalid move');
  if (!Number.isInteger(p.pit)) throw new GameError('Pick a pit on the ring');
  return { type: 'sow', pit: p.pit as number, auto: p.auto === true };
}

const seedsOf = (k: number) => `${k} seed${k === 1 ? '' : 's'}`;

function describe(g: ImliGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'imli') {
    const x = e.ev;
    if (x.type === 'deal') return ['round', `Game ${x.game} of ${g.games}: ${n(x.firstId)} sows first 🫘`];
    if (x.type === 'gameEnd') {
      if (g.games === 1) return null;
      if (g.teams) {
        // 2v2: the teams' pooled banks this game
        const [a, b] = contestTeamTotals(x.banks, g.teams);
        if (a === b) return ['round', `Game ${x.game} done. Both teams banked ${seedsOf(a)}`];
        return ['round', `Game ${x.game} done. ${names(g.teams[a > b ? 0 : 1].map(n))} banked the most: ${seedsOf(Math.max(a, b))}`];
      }
      const best = Math.max(...Object.values(x.banks));
      const top = Object.keys(x.banks).filter((id) => x.banks[id] === best);
      return ['round', `Game ${x.game} done. ${top.map(n).join(' and ')} banked the most: ${seedsOf(best)}`];
    }
    const who = n(x.playerId);
    if (x.capture > 0) {
      const kitty = x.kittyWon > 0 ? ` plus the kitty's ${x.kittyWon}` : '';
      return ['play', `${who} sowed pit ${x.pit + 1} and captured ${x.capture}${kitty} 🫘`];
    }
    if (x.toRival) return ['play', `${who} sowed pit ${x.pit + 1}. The last seed strayed to ${n(x.toRival)}`];
    return ['play', `${who} sowed pit ${x.pit + 1}. The last seed strayed into the kitty`];
  }
  if (e.kind !== 'gameOver') return null;
  // 2v2: both winners named, or both teams tie
  if (g.teams) return contestOver(g, (id) => g.teamScoreOf(id), n, 'seed');
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  const k = g.scoreOf(won[0]);
  return ['over', won.length > 1 ? `Game over. ${won.map(n).join(' and ')} share first with ${seedsOf(k)} 🎉` : `Game over. ${n(won[0])} wins with ${seedsOf(k)} 🎉`];
}

export const imliModule: GameModule<ImliGame> = {
  kind: 'imli',
  create: (order, config, rand, botIds) => new ImliGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'imli', imli: g.view() }),
  move(g, playerId, raw) {
    const m = parseImliMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return g.sow(playerId, m.pit, m.auto && !g.bots.has(playerId));
  },
  describe,
  // the empty ring holds a moment, then the match's next game is dealt; bots play through the driver
  auto: (g) => (g.dealing && !g.over ? { delayMs: IMLI_DEAL_MS, run: () => g.deal() } : null),
  clock: () => null,
  // a person's botMove is the turn timer's stand-in
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(), botId, level, rand), auto: !g.bots.has(botId) }),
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
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as ImliTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
