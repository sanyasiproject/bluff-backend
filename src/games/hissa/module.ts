import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import { HISSA_GOODS, type AnnounceKind, type HissaMoveInput, type HissaTile } from '../../types.js';
import { contestOver } from '../mindkit/contest.js';
import type { GameModule } from '../module.js';
import { decide } from './brain.js';
import { HISSA_DEAL_MS, HissaGame, type HissaTally } from './game.js';

/** a game:move payload's Hissa part (see HissaMoveInput); auto marks a stand-in move */
export function parseHissaMove(raw: unknown): HissaMoveInput & { auto: boolean } {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const auto = p.auto === true;
  if (p.type === 'cut') {
    if (!Array.isArray(p.knives)) throw new GameError('Put each knife in a gap between two tiles');
    return { type: 'cut', knives: [...(p.knives as number[])], auto };
  }
  if (p.type === 'split') {
    if (!Array.isArray(p.pieces) || !p.pieces.every((x) => Array.isArray(x))) throw new GameError('Put every tile in exactly one pile');
    return { type: 'split', pieces: (p.pieces as number[][]).map((x) => [...x]), auto };
  }
  if (p.type === 'take') {
    if (!Number.isInteger(p.piece)) throw new GameError('Pick one of the pieces');
    return { type: 'take', piece: p.piece as number, auto };
  }
  throw new GameError('Invalid move');
}

/** a piece in words: "2 mango, 3 chilli and a spoiled tile" */
export function pieceWords(tiles: readonly HissaTile[]): string {
  const per = HISSA_GOODS.map(() => 0);
  let bad = 0;
  for (const t of tiles) {
    if (t.good < 0) bad++;
    else per[t.good] += t.baskets;
  }
  const parts = HISSA_GOODS.flatMap((g, i) => (per[i] > 0 ? [`${per[i]} ${g.name.toLowerCase()}`] : []));
  if (bad > 0) parts.push(bad === 1 ? 'a spoiled tile' : `${bad} spoiled tiles`);
  if (parts.length === 0) return 'nothing';
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function describe(g: HissaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  // 2v2: both winners named, or both teams tie
  if (e.kind === 'gameOver' && g.teams) return contestOver(g, (id) => g.scores()[id] ?? 0, n);
  if (e.kind === 'gameOver') {
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    const won = g.winners();
    if (g.closed || won.length === 0) return ['over', 'Game over. Only bots are left playing'];
    const pts = g.scores()[won[0]];
    if (won.length > 1) return ['over', `${won.map((id) => n(id)).join(' and ')} share the market with ${pts} points 🎉`];
    return ['over', `${n(won[0])} wins the market with ${pts} points 🎉`];
  }
  if (e.kind !== 'hissa') return null;
  const x = e.ev;
  if (x.type === 'round') return ['round', `Round ${x.round}: a new strip. ${n(x.cutter)} cuts 🔪`];
  if (x.type === 'cut') return ['play', `${n(x.playerId)} cut the strip into ${x.pieces.length} pieces`];
  const what = pieceWords(x.tiles.map((t) => g.tiles[t]));
  if (x.kept) return ['play', `${n(x.playerId)} keeps the last piece: ${what}`];
  return ['play', `${n(x.playerId)} took ${what}`];
}

function play(g: HissaGame, id: string, m: HissaMoveInput & { auto: boolean }): GameEvent[] {
  if (m.type === 'cut') return g.cut(id, m.knives, m.auto);
  if (m.type === 'split') return g.splitInto(id, m.pieces, m.auto);
  return g.take(id, m.piece, m.auto);
}

export const hissaModule: GameModule<HissaGame> = {
  kind: 'hissa',
  create: (order, config, rand, botIds) => new HissaGame(order, config, rand, botIds),
  view: (g) => ({ kind: 'hissa', hissa: g.view() }),
  move(g, playerId, raw) {
    const m = parseHissaMove(raw);
    // only people's moves can be stand-ins; a bot's own move never is
    return play(g, playerId, { ...m, auto: m.auto && !g.bots.has(playerId) });
  },
  describe,
  // the pause after a shared-out round, then a person's cut timer (bots cut and everyone takes through the driver and turn timer)
  auto(g) {
    if (g.over) return null;
    if (g.roundDone()) return { delayMs: HISSA_DEAL_MS, run: () => g.nextRound() };
    const id = g.turnId;
    if (g.phase !== 'cut' || !id || g.bots.has(id)) return null;
    return {
      delayMs: Math.max(0, g.cutEndsAt - g.now()),
      run: () => {
        if (g.over || g.phase !== 'cut' || g.turnId !== id) return [];
        const m = decide(g.view(), id, 'normal', Math.random);
        return play(g, id, { ...m, auto: true });
      },
    };
  },
  clock: () => null,
  // a person's botMove is the turn timer's stand-in
  botMove: (g, botId, level, rand) => ({ ...decide(g.view(), botId, level, rand), auto: !g.bots.has(botId) }),
  onStart(g, seats) {
    // Play again: the worst place last game cuts first (ties: the earliest seat)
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
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as HissaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
