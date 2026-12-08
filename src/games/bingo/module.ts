import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { BINGO_GOAL, type AnnounceKind, type BingoMoveInput } from '../../types.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { BingoGame, type BingoTally } from './game.js';

/** a game:move payload's Bingo part (see BingoMoveInput); auto marks a stand-in call */
export function parseBingoMove(raw: unknown): BingoMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'auto' || p.type === 'ready') return { type: p.type, auto };
  if (p.type === 'grid') {
    if (!Array.isArray(p.grid) || p.grid.length !== 25 || !p.grid.every((n) => Number.isInteger(n))) throw new GameError('Put each number 1 to 25 once');
    return { type: 'grid', grid: [...(p.grid as number[])], auto };
  }
  if (p.type === 'call') {
    if (!Number.isInteger(p.num)) throw new GameError('Pick a number from 1 to 25');
    return { type: 'call', num: p.num as number, auto };
  }
  throw new GameError('Invalid move');
}

function play(g: BingoGame, id: string, m: BingoMoveInput & { auto: boolean }): GameEvent[] {
  if (m.type === 'grid') return g.setGrid(id, m.grid);
  if (m.type === 'auto') return g.autoFill(id);
  if (m.type === 'ready') return g.markReady(id, m.auto || g.bots.has(id));
  // only people's calls can be stand-ins; a bot's own call never is
  return g.call(id, m.num, m.auto && !g.bots.has(id));
}

/** a timed-out person's call: the Hard pick from their own grid */
function timeoutCall(g: BingoGame, id: string): GameEvent[] {
  const m = decide(g.view(id, true), id, 'hard', () => 0);
  return m.type === 'call' ? g.call(id, m.num, true) : [];
}

function describe(g: BingoGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed || won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    if (g.bingo.length > 0) return ['over', `BINGO! ${n(won[0])} wins 🎉`];
    return ['over', `Game over. ${n(won[0])} wins 🎉`];
  }
  if (e.kind !== 'bingo') return null;
  const x = e.ev;
  if (x.type === 'start') return ['round', `Grids ready. ${n(x.starter)} calls first 🔢`];
  if (x.type !== 'call') return null;
  // one line per event: someone one line away is the bigger news (shown, not spoken)
  const close = g.still().find((p) => x.lines[p] === BINGO_GOAL - 1 && g.linesBefore(p, x.num) < BINGO_GOAL - 1);
  if (close && !g.over) return ['room', `${n(close)} needs one more line! 👀`];
  return ['play', `${n(x.playerId)} calls ${x.num}`];
}

export const bingoModule: GameModule<BingoGame> = {
  kind: 'bingo',
  create: (order, config, rand, botIds) => new BingoGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'bingo', bingo: g.view(meId, seated) }),
  move: (g, playerId, raw) => play(g, playerId, parseBingoMove(raw)),
  describe,
  // setup: bots getting ready, then the setup end; play: a person's call timer (bots play through the driver)
  auto(g) {
    if (g.over) return null;
    const now = g.now();
    if (g.phase === 'setup') {
      let bot: string | null = null;
      let at = Infinity;
      for (const id of g.order) {
        const t = g.botReadyAt.get(id);
        if (t !== undefined && !g.isOut(id) && !g.ready.has(id) && t < at) {
          bot = id;
          at = t;
        }
      }
      if (bot && at < g.setupEndsAt) {
        const id = bot;
        return { delayMs: Math.max(0, at - now), run: () => g.markReady(id, true) };
      }
      return { delayMs: Math.max(0, g.setupEndsAt - now), run: () => g.startPlay() };
    }
    const id = g.turnId;
    if (!id || g.bots.has(id)) return null;
    return { delayMs: Math.max(0, (g.callEndsAt ?? now) - now), run: () => timeoutCall(g, id) };
  },
  clock: () => null,
  // a person's botMove is a stand-in call
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(botId, true), botId, level, rand), auto: !g.bots.has(botId) }),
  onStart(g, seats) {
    // Play again: the worst place last game calls first (ties: the earliest seat); all equal: keep the random pick
    const known = seats.filter((s) => typeof s.lastPlace === 'number');
    if (known.length === 0 || (known.length > 1 && known.every((s) => s.lastPlace === known[0].lastPlace))) return;
    let pick: string | null = null;
    let worst = -Infinity;
    for (const s of known) {
      if ((s.lastPlace as number) > worst) {
        worst = s.lastPlace as number;
        pick = s.id;
      }
    }
    if (pick) g.startWith(pick);
  },
  turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
  inPlay: (g, id) => g.inPlay(id),
  // grid taps arrive one by one during setup
  moveRate: 60,
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as BingoTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
