import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, KhazanaMoveInput, KhazanaTerrain } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { KHAZANA_ROUNDS, KhazanaGame, type KhazanaTally } from './game.js';
import { dist } from './map.js';

/** a game:move payload's Khazana part (see KhazanaMoveInput); auto marks a stand-in move */
export function parseKhazanaMove(raw: unknown): KhazanaMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  const cell = (): number => {
    if (!Number.isInteger(p.cell)) throw new GameError('Pick a cell on the map');
    return p.cell as number;
  };
  // no jeep (or null): stay where it is
  const jeep = (): number | undefined => {
    if (p.jeep === undefined || p.jeep === null) return undefined;
    if (!Number.isInteger(p.jeep)) throw new GameError('Drive to a cell on the map');
    return p.jeep as number;
  };
  if (p.type === 'ask') {
    if (typeof p.of !== 'string' || p.of === '') throw new GameError('Ask one of your rivals');
    const j = jeep();
    return j === undefined ? { type: 'ask', cell: cell(), of: p.of, auto } : { type: 'ask', cell: cell(), of: p.of, jeep: j, auto };
  }
  if (p.type === 'dig') {
    const j = jeep();
    return j === undefined ? { type: 'dig', cell: cell(), auto } : { type: 'dig', cell: cell(), jeep: j, auto };
  }
  if (p.type === 'leak') return { type: 'leak', cell: cell(), auto };
  throw new GameError('Invalid move');
}

const WORD: Record<KhazanaTerrain, string> = { grass: 'grass', forest: 'forest', water: 'water', desert: 'desert', hills: 'hill' };

/** a cell in plain words, by its landmark or its terrain */
export function whereOf(g: KhazanaGame, cell: number): string {
  const { forts, halts, rail, terrain } = g.map;
  if (forts.includes(cell)) return 'a fort';
  if (halts.includes(cell)) return 'a rail halt';
  if (forts.some((f) => dist(f, cell) === 1)) return 'a cell near a fort';
  if (halts.some((h) => dist(h, cell) === 1)) return 'a cell near a rail halt';
  if (rail.includes(cell)) return 'a cell on the rail line';
  return `a ${WORD[terrain[cell]]} cell`;
}

function describe(g: KhazanaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const w = g.winners()[0];
    if (w && g.found) return ['over', `${n(w)} dug and found the khazana! 💰`];
    if (w) return ['over', `Game over. ${n(w)} wins 🎉`];
    if (g.capped) return ['over', `Game over. Nobody found the khazana in ${KHAZANA_ROUNDS} rounds`];
    return ['over', 'Game over'];
  }
  if (e.kind !== 'khazana') return null;
  const x = e.ev;
  const where = whereOf(g, x.cell);
  if (x.type === 'ask') return ['play', `${n(x.playerId)} asked ${n(x.of)} about ${where}: ${x.answer}`];
  // a find is told by the game-over line; a failed dig also sticks the jeep for a turn
  if (x.type === 'dig') {
    if (x.found) return null;
    return ['play', `${n(x.playerId)} dug at ${where}, but ${n(x.stoppedBy)}'s tip says no. ${n(x.playerId)}'s jeep is stuck in the sand and misses a turn`];
  }
  return ['room', `${n(x.playerId)} put a no cube on ${where}`];
}

export const khazanaModule: GameModule<KhazanaGame> = {
  kind: 'khazana',
  create: (order, config, rand, botIds) => new KhazanaGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'khazana', khazana: g.view(meId, seated) }),
  // staked tables and cup matches: watchers see no tips until the game is over
  watchView: (g) => ({ kind: 'khazana', khazana: g.view('', false, true) }),
  move(g, playerId, raw) {
    const m = parseKhazanaMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    const auto = m.auto && !g.bots.has(playerId);
    if (m.type === 'ask') return g.ask(playerId, m.cell, m.of, m.jeep, auto);
    if (m.type === 'dig') return g.dig(playerId, m.cell, m.jeep, auto);
    return g.leak(playerId, m.cell, auto);
  },
  describe,
  // bots play through the driver's think pause
  auto: () => null,
  clock: () => null,
  // a person's botMove is the turn timer's stand-in (the leak too), from their own view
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
  // every step: the leak gets its own turn time
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as KhazanaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
