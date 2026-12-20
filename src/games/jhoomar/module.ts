import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, JhoomarMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { contestOver } from '../mindkit/contest.js';
import { decide } from './brain.js';
import { JhoomarGame, type JhoomarTally } from './game.js';

/** a game:move payload's Jhoomar part: { type: 'snip', thread }; auto marks a stand-in move */
export function parseJhoomarMove(raw: unknown): JhoomarMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'snip') throw new GameError('Invalid move');
  if (!Number.isInteger(p.thread)) throw new GameError('Pick a thread to snip');
  return { type: 'snip', thread: p.thread as number, auto: p.auto === true };
}

const points = (k: number) => `${k} point${k === 1 ? '' : 's'}`;
const beads = (k: number) => `${k} bead${k === 1 ? '' : 's'}`;

function describe(g: JhoomarGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'jhoomar' && e.ev.type === 'snip') {
    const { playerId, fell, gained, lost } = e.ev;
    const who = n(playerId);
    if (fell.length === 0) return ['play', `${who} snipped a thread. Nothing fell`];
    if (g.duel === 'lastcut') return ['play', `${who} snipped a thread: ${beads(fell.length)} fell`];
    const parts = [`${beads(fell.length)} fell`];
    if (gained > 0) parts.push(`+${gained} for ${who}`);
    if (lost > 0) parts.push(`${who} lost ${beads(lost)}`);
    return ['play', `${who} snipped a thread: ${parts.join(', ')}`];
  }
  if (e.kind !== 'gameOver') return null;
  // 2v2: the team lines (both winners named, or both teams tie)
  if (g.teams) return contestOver(g, (id) => g.scoreOf(id), n);
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  if (g.duel === 'lastcut') return ['over', `Game over. ${n(won[0])} made the last cut and wins 🏆`];
  const k = g.scoreOf(won[0]);
  return ['over', won.length > 1 ? `Game over. ${won.map(n).join(' and ')} share first with ${points(k)} 🎉` : `Game over. ${n(won[0])} wins with ${points(k)} 🎉`];
}

export const jhoomarModule: GameModule<JhoomarGame> = {
  kind: 'jhoomar',
  create: (order, config, rand, botIds) => new JhoomarGame(order, config, rand, botIds),
  view: (g, meId) => ({ kind: 'jhoomar', jhoomar: g.view(meId) }),
  move(g, playerId, raw) {
    const m = parseJhoomarMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return g.snip(playerId, m.thread, m.auto && !g.bots.has(playerId));
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // a person's botMove is the turn timer's stand-in
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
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
    if (players < 2 || players > 5) throw new GameError('Jhoomar is for 2 to 5 players');
  },
  turnKey: (g) => `${g.turnSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as JhoomarTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
