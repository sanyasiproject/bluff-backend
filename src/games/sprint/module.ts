import { GameError } from '../../errors.js';
import { ordinal } from '../../rand.js';
import type { GameEvent } from '../../tableTypes.js';
import { SPRINT_HZ, SPRINT_LANES, type AnnounceKind, type SprintMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { SprintGame, type SprintTally } from './game.js';

/** a game:move payload's Sadak Sprint part: { type: 'input', tick, lane, boost }; tick a whole number ≥ 0, lane 0..2 */
export function parseSprintMove(raw: unknown): SprintMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const { tick, lane, boost } = p;
  const tickOk = typeof tick === 'number' && Number.isSafeInteger(tick) && tick >= 0;
  const laneOk = typeof lane === 'number' && Number.isInteger(lane) && lane >= 0 && lane < SPRINT_LANES;
  if (p.type === 'input' && tickOk && laneOk && typeof boost === 'boolean') return { type: 'input', tick, lane, boost };
  throw new GameError('Invalid move');
}

/** coalesced view pushes for people's inputs (ms) */
export const SPRINT_PUSH_MS = 100;

/** a step on the race clock as seconds, one decimal: 824 → "41.2" */
export const raceSeconds = (tick: number): string => (tick / SPRINT_HZ).toFixed(2);

function describe(g: SprintGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed && won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (won.length === 0) return ['over', 'Game over'];
    return ['over', won.length > 1 ? `Game over. ${won.map(n).join(' and ')} share the win 🎉` : `Game over. ${n(won[0])} wins 🎉`];
  }
  if (e.kind !== 'sprint') return null;
  const x = e.ev;
  // only the big moments: no line per input, hit or can
  if (x.type === 'go') return ['round', 'Go! 🏎️'];
  if (x.type === 'finish') return ['finish', `${n(x.playerId)} finishes ${ordinal(x.place)}! 🏁 (${raceSeconds(x.tick)} s)`];
  if (x.type === 'timeUp') return ['round', "Time's up! The rest are placed by distance"];
  return null;
}

export const sprintModule: GameModule<SprintGame> = {
  kind: 'sprint',
  create: (order, config, rand, botIds) => new SprintGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'sprint', sprint: g.view() }),
  move(g, playerId, raw) {
    const m = parseSprintMove(raw);
    return g.input(playerId, m.tick, m.lane, m.boost);
  },
  describe,
  // the green light, then a step every 200 ms (bots, finishes, the end); never quiet, so the ghosts move on every phone
  auto(g) {
    const step = g.nextStep();
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run } : null;
  },
  clock: () => null,
  // nobody has a turn, so this is only a fallback: bots drive through auto()
  botMove: (g, id) => ({ type: 'input', tick: g.tick, lane: g.car(id).lane, boost: false }),
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  // inputs come only when the lane or nitro changes, with room to spare
  moveRate: 120,
  // inputs go out with the next view, at most every 100 ms
  live: { ms: SPRINT_PUSH_MS, is: (e) => e.kind === 'sprint' && e.ev.type === 'input' },
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as SprintTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
