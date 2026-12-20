import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, MirchiMoveInput, MirchiOrder } from '../../types.js';
import { contestOver } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { MirchiGame, type MirchiTally } from './game.js';

/** a bot's pause before it locks (ms at speed 1) */
const BOT_PAUSE = { plant: 2600, round: 1700 };

const int = (x: unknown): number => (typeof x === 'number' && Number.isInteger(x) ? x : NaN);

function parseOrder(raw: unknown): MirchiOrder {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  switch (o.kind) {
    case 'wait':
    case 'pickup':
    case 'sniff':
      return { kind: o.kind };
    case 'walk':
      return { kind: 'walk', to: int(o.to) };
    case 'dig':
    case 'plant':
      return { kind: o.kind, cell: int(o.cell) };
    default:
      throw new GameError('Invalid move');
  }
}

/** a game:move payload's Mirchi part; auto marks a stand-in move */
export function parseMirchiMove(raw: unknown): MirchiMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'plant') {
    if (!Array.isArray(p.cells)) throw new GameError('Invalid move');
    return { type: 'plant', cells: p.cells.map(int), auto };
  }
  if (p.type === 'set') return { type: 'set', digger: int(p.digger), order: parseOrder(p.order), auto };
  if (p.type === 'lock') {
    if (p.orders === undefined) return { type: 'lock', auto };
    if (!Array.isArray(p.orders)) throw new GameError('Invalid move');
    return { type: 'lock', orders: p.orders.map(parseOrder), auto };
  }
  throw new GameError('Invalid move');
}

const baskets = (k: number) => `${k} basket${k === 1 ? '' : 's'}`;
const points = (k: number) => `${k} point${k === 1 ? '' : 's'}`;

function describe(g: MirchiGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'mirchi') {
    const x = e.ev;
    if (x.type === 'planted') return ['round', 'The chillies are planted. Start digging!'];
    if (x.type !== 'reveal') return null;
    const parts: string[] = [];
    for (const b of x.burns) {
      const who = n(g.order[b.seat]);
      if (b.planter < 0) parts.push(`${who} burnt on a wild chilli`);
      else if (b.planter === b.seat) parts.push(`${who} burnt on their own chilli`);
      else parts.push(`${who} burnt on ${n(g.order[b.planter])}'s chilli`);
    }
    for (const [id, k] of Object.entries(x.banked)) parts.push(`${n(id)} banked ${baskets(k)}`);
    return parts.length ? ['play', `Round ${x.round}: ${parts.join(' · ')}`] : null;
  }
  if (e.kind !== 'gameOver') return null;
  // 2v2: both partners named, or both teams tie
  if (g.teams) return contestOver(g, (id) => g.scoreOf(id), n);
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over'];
  if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
  const k = g.scores[won[0]];
  return ['over', won.length > 1 ? `Game over. ${won.map(n).join(' and ')} share first with ${points(k)} 🎉` : `Game over. ${n(won[0])} wins with ${points(k)} 🎉`];
}

/** the payload a seat gets at the deadline: the weakest bot's choice */
const standIn = (g: MirchiGame, id: string): number[] | MirchiOrder[] => {
  const m = decide(g, id, 'normal', Math.random);
  return m.type === 'plant' ? m.cells : m.type === 'lock' ? (m.orders ?? []) : [];
};

export const mirchiModule: GameModule<MirchiGame> = {
  kind: 'mirchi',
  create: (order, config, rand, botIds) => new MirchiGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'mirchi', mirchi: g.view(meId, seated) }),
  // watchers on staked tables: nobody's secrets (the plain view hides them from every non-seat already)
  watchView: (g) => ({ kind: 'mirchi', mirchi: g.view('', false) }),
  move(g, playerId, raw) {
    const m = parseMirchiMove(raw);
    const auto = m.auto && !g.bots.has(playerId);
    if (m.type === 'plant') return g.plant(playerId, m.cells, auto);
    if (m.type === 'set') return g.set(playerId, m.digger, m.order);
    return g.lock(playerId, m.orders, auto);
  },
  describe,
  auto(g) {
    if (g.over) return null;
    const key = `${g.phase}|${g.round}`;
    const bots = g.waiting().filter((id) => g.bots.has(id));
    if (bots.length > 0) {
      return {
        delayMs: g.phase === 'plant' ? BOT_PAUSE.plant : BOT_PAUSE.round,
        run: () => {
          const out: GameEvent[] = [];
          for (const id of bots) {
            if (g.over || `${g.phase}|${g.round}` !== key || !g.waiting().includes(id)) continue;
            const m = decide(g, id, g.config.botLevel, Math.random);
            out.push(...(m.type === 'plant' ? g.plant(id, m.cells) : g.lock(id, m.type === 'lock' ? m.orders : undefined)));
          }
          return out;
        },
      };
    }
    if (g.endsAt === null) return null;
    return { delayMs: Math.max(0, g.endsAt - Date.now()), run: () => g.timeUp((id) => standIn(g, id)) };
  },
  clock: () => null,
  // a person's botMove is only a stand-in (the deadline step plays it)
  botMove: (g, botId, level, rand) => ({ ...decide(g, botId, level, rand), auto: !g.bots.has(botId) }),
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as MirchiTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
