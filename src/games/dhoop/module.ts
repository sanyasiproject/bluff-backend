import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { DHOOP_ACTIONS, DHOOP_PHASE_NAMES, type AnnounceKind, type DhoopAction, type DhoopMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { contestOver } from '../mindkit/contest.js';
import { decide } from './brain.js';
import { DhoopGame, type DhoopTally } from './game.js';

const KINDS: readonly DhoopAction['kind'][] = ['plant', 'grow', 'sell'];

/** a game:move payload's Dhoop Chhaon part (see DhoopMoveInput); auto marks a stand-in lock */
export function parseDhoopMove(raw: unknown): DhoopMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type !== 'lock') throw new GameError('Invalid move');
  const list = p.actions === undefined ? [] : p.actions;
  if (!Array.isArray(list) || list.length > DHOOP_ACTIONS) throw new GameError(`Lock in up to ${DHOOP_ACTIONS} actions`);
  const actions = list.map((a): DhoopAction => {
    const x = a && typeof a === 'object' ? (a as Record<string, unknown>) : {};
    if (!KINDS.includes(x.kind as DhoopAction['kind']) || !Number.isInteger(x.cell)) throw new GameError('Pick a cell in the park');
    return { kind: x.kind as DhoopAction['kind'], cell: x.cell as number };
  });
  return { type: 'lock', actions, auto: p.auto === true };
}

/** a random number in [0, 1) from the game's own source */
const floatOf = (g: DhoopGame) => () => g.rand(1_000_000) / 1_000_000;

/** a seat's lock from its own view: bots at the table's level, people timed out by the weakest level (marked auto) */
function lockFor(g: DhoopGame, id: string): GameEvent[] {
  const bot = g.bots.has(id);
  const m = decide(g.view(id, true), id, bot ? g.config.botLevel : 'normal', floatOf(g));
  try {
    return g.lock(id, m.actions, !bot);
  } catch (err) {
    if (!(err instanceof GameError)) throw err;
    return g.lock(id, [], !bot);
  }
}

/** the deadline: everyone still choosing gets a stand-in, which resolves the phase */
function standIns(g: DhoopGame): GameEvent[] {
  const phase = g.phase;
  const out: GameEvent[] = [];
  for (const id of g.waiting()) {
    if (g.over || g.phase !== phase) break;
    out.push(...lockFor(g, id));
  }
  return out;
}

function describe(g: DhoopGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    // 2v2: the team lines (both winners named, or both teams tie)
    if (g.teams) return contestOver(g, (id) => g.scoreOf(id), n);
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const won = g.winners();
    if (won.length === 0) return ['over', 'Game over'];
    if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
    const pts = `${g.scores[won[0]]} ${g.scores[won[0]] === 1 ? 'point' : 'points'}`;
    if (won.length > 1) return ['over', `Sunset. ${won.map((id) => n(id)).join(' and ')} share the park with ${pts} 🎉`];
    return ['over', `Sunset. ${n(won[0])} wins the park with ${pts} 🎉`];
  }
  if (e.kind !== 'dhoop' || e.ev.type !== 'reveal') return null;
  const x = e.ev;
  const sellers = Object.entries(x.sold);
  if (sellers.length > 0) {
    const said = sellers.map(([id, pts]) => `${n(id)} sold for ${pts}`).join(', ');
    return ['play', `${said}. The tariff is now ${g.tariff} ☀️`];
  }
  // a new day (the last phase's reveal is told by the game-over line)
  if (!g.over && g.phase % 3 === 0) return ['round', `Day ${g.phase / 3 + 1}: ${DHOOP_PHASE_NAMES[0]} ☀️`];
  return null;
}

export const dhoopModule: GameModule<DhoopGame> = {
  kind: 'dhoop',
  create: (order, config, rand, botIds) => new DhoopGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'dhoop', dhoop: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseDhoopMove(raw);
    // only people's locks can be stand-ins; a bot's own lock never is
    return g.lock(playerId, m.actions, m.auto && !g.bots.has(playerId));
  },
  describe,
  // bots lock after a short think; at the deadline everyone still choosing gets a stand-in
  auto(g) {
    if (g.over) return null;
    const now = g.now();
    let bot: string | null = null;
    let at = Infinity;
    for (const id of g.waiting()) {
      const t = g.botAt[id];
      if (t !== undefined && t < at) {
        bot = id;
        at = t;
      }
    }
    if (bot && at < g.endsAt) {
      const id = bot;
      return { delayMs: Math.max(0, at - now), run: () => lockFor(g, id) };
    }
    return { delayMs: Math.max(0, g.endsAt - now), run: () => standIns(g) };
  },
  clock: () => null,
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(botId, true), botId, level, rand), auto: !g.bots.has(botId) }),
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Dhoop Chhaon is for 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as DhoopTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
