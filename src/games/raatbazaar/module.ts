import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, RaatBazaarMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { RaatBazaarGame, type RaatTally } from './game.js';
import { RAAT_BIG } from './map.js';

/** a game:move payload's Raat Bazaar part: { type: 'order', runner, node | null } or { type: 'lock' } */
export function parseRaatBazaarMove(raw: unknown): RaatBazaarMoveInput {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (p.type === 'lock') return { type: 'lock' };
  if (p.type === 'order') {
    if (!Number.isInteger(p.runner)) throw new GameError('Pick one of your runners');
    if (p.node !== null && !Number.isInteger(p.node)) throw new GameError('Pick a junction on the map');
    return { type: 'order', runner: p.runner as number, node: p.node as number | null };
  }
  throw new GameError('Invalid move');
}

const joined = (names: string[]) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** 2v2's end line: both winners named, or a tie (money has no unit, as in solo play) */
function teamOver(g: RaatBazaarGame, n: (id: string | null) => string): [AnnounceKind, string] {
  if (g.aborted) return ['over', 'Game stopped, a team lost its players. No coins moved'];
  const won = g.winners();
  if (won.length === 0) return ['over', 'Game over. Only bots are left playing'];
  const k = g.scoreOf(won[0]);
  if (g.teams!.every((t) => t.some((id) => won.includes(id)))) return ['over', `Game over. Both teams tie with ${k} 🤝`];
  const w = joined(won.map((id) => n(id)));
  const verb = won.length > 1 ? 'win' : 'wins';
  return ['over', g.walkout ? `Game over. ${w} ${verb} 🎉` : `Game over. ${w} ${verb} with ${k} 🎉`];
}

function describe(g: RaatBazaarGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver' && g.teams) return teamOver(g, n);
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed && won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (won.length === 0) return ['over', 'Game over'];
    if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
    if (won.length > 1) return ['over', `Game over. ${joined(won.map((id) => n(id)))} share 1st with ${g.scores.get(won[0]) ?? 0} 🎉`];
    return ['over', `${n(won[0])} wins with ${g.scores.get(won[0]) ?? 0} 🎉`];
  }
  if (e.kind !== 'raatbazaar') return null;
  const x = e.ev;
  if (x.type === 'market') return ['round', `Market ${x.market} of ${g.markets} opens 🏮`];
  if (x.type !== 'minute') return null;
  // the table hears about split stalls and big ones; small openings only show on the board
  for (const o of x.opened) {
    const rate = g.stalls[o.stall]?.rate ?? 0;
    if (o.seats.length < 2) continue;
    const who = joined(o.seats.map((id) => n(id)));
    // 2v2: partners opening together keep it all; two teams split it
    const sides = g.teams ? new Set(o.seats.map((id) => (g.teams![0].includes(id) ? 0 : 1))).size : o.seats.length;
    if (sides === 1) return ['play', `${who} open the ${rate} stall together: +${o.each} 🏮`];
    return ['play', `${who} split the ${rate} stall: ${o.each} ${g.teams ? 'a team' : 'each'}`];
  }
  const big = x.opened.find((o) => (g.stalls[o.stall]?.rate ?? 0) >= RAAT_BIG);
  if (big) return ['play', `${n(big.seats[0])} opens the ${g.stalls[big.stall].rate} stall: +${big.each} 🏮`];
  return null;
}

export const raatbazaarModule: GameModule<RaatBazaarGame> = {
  kind: 'raatbazaar',
  create: (order, config, rand, botIds) => new RaatBazaarGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'raatbazaar', raatbazaar: g.view(meId, seated) }),
  move(g, playerId, raw) {
    const m = parseRaatBazaarMove(raw);
    return m.type === 'lock' ? g.lock(playerId) : g.setOrder(playerId, m.runner, m.node);
  },
  describe,
  // bots' orders, each minute's end and the next market, on the server's clock
  auto(g) {
    const step = g.nextStep();
    return step ? { delayMs: Math.max(0, step.at - g.now()), run: step.run, quiet: true } : null;
  },
  clock: () => null,
  // nobody has a turn: bots act through auto(); this is one step toward the bot's orders (a changed order, else lock)
  botMove(g, botId, level, rand) {
    const v = g.view(botId, true);
    const want = decide(v, botId, level, rand);
    const k = want.findIndex((to, i) => to !== (v.myOrders?.[i] ?? null));
    return k >= 0 ? { type: 'order', runner: k, node: want[k] } : { type: 'lock' };
  },
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Raat Bazaar needs 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}`,
  inPlay: (g, id) => g.inPlay(id),
  moveRate: 40,
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as RaatTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
