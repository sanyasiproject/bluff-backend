// Plain moves for any game, for persistence tests (the turn timer's safe moves, copied).
import { fallback, seatView } from '../../src/crazy7/brain.js';
import { GameError } from '../../src/game.js';
import { maybeModule } from '../../src/games/registry.js';
import { Room } from '../../src/rooms.js';
import { parseConfig } from '../../src/validate.js';
import { claimsAllowed, RANG_COLORS, type Card, type GameKind, type Rank } from '../../src/types.js';

function bluff(room: Room, id: string): void {
  const g = room.game!;
  if (g.lastPlay) {
    try {
      g.pass(id);
      return;
    } catch (err) {
      if (!(err instanceof GameError)) throw err;
    }
  }
  const hand = g.hand(id);
  const claims: readonly Rank[] = g.roundRank ? claimsAllowed(g.roundRank, g.config.seedhi) : [];
  if (claims.length === 0) return void g.play(id, [hand[0].id], hand[0].rank);
  const honest = (c: Card) => claims.find((r) => g.backs(c, r));
  const card = hand.find((c) => honest(c)) ?? hand[0];
  g.play(id, [card.id], honest(card) ?? claims[0]);
}

function crazy7(room: Room, id: string): void {
  const g = room.c7!;
  const view = seatView(room.view(id));
  if (!view) return;
  const action = fallback(view);
  if (action.kind === 'play') {
    if (g.hand(id).length === 2 && g.canCall(id)) g.call(id);
    g.play(id, action.cardId, action.suit);
    if (g.atRisk === id && g.canCall(id)) g.call(id);
  } else if (action.kind === 'pick') g.pick(id);
  else g.pass(id);
}

function rang(room: Room, id: string): void {
  const g = room.rang!;
  const legal = g.playable(id);
  if (legal.length > 0) {
    const hand = g.hand(id);
    const card = legal.find((c) => c.color !== null) ?? legal[0];
    const most = RANG_COLORS.reduce((best, c) => (hand.filter((x) => x.color === c).length > hand.filter((x) => x.color === best).length ? c : best), RANG_COLORS[0]);
    if (hand.length === 2 && g.canCall(id)) g.call(id);
    g.play(id, card.id, { color: card.color === null ? most : undefined });
    if (g.atRisk === id && g.canCall(id)) g.call(id);
  } else if (g.canPick(id)) g.pick(id);
  else g.pass(id);
}

/** one step of whichever game is on (an automatic step, or the player to move); false once nothing more happens */
export function step(room: Room, rand: () => number = Math.random): boolean {
  const g = room.table;
  if (!g || g.over) return false;
  const mod = maybeModule(room.config.game);
  if (mod) {
    const p = room.plugged!;
    const a = mod.auto(p);
    if (a) {
      a.run();
      return true;
    }
    if (!p.turnId) return false;
    if (room.config.game === 'chess') {
      // chess bots think in workers: a random legal move instead
      const pos = (p as unknown as { position(): { legalMoves(): unknown[]; uci(m: unknown): string } }).position();
      const moves = pos.legalMoves();
      if (moves.length === 0) return false;
      const uci = pos.uci(moves[Math.floor(rand() * moves.length)]);
      mod.move(p, p.turnId, { type: 'move', uci, ply: (p as unknown as { uci: string[] }).uci.length });
      return true;
    }
    mod.move(p, p.turnId, mod.botMove(p, p.turnId, 'normal', rand));
    return true;
  }
  // stepwise games: automatic picks and passes come one at a time
  if (room.c7?.autoDue) return void room.c7.stepAuto(), true;
  if (room.rang?.autoDue) return void room.rang.stepAuto(), true;
  if (!g.turnId) return false;
  const id = g.turnId;
  if (room.rang) rang(room, id);
  else if (room.c7) crazy7(room, id);
  else bluff(room, id);
  return true;
}

/** a room of `people` people and `bots` bots playing `kind` */
export function playing(kind: GameKind, people = 2, bots = 0, opts?: Record<string, unknown>): Room {
  const r = new Room('SAVE');
  const ms = Array.from({ length: people }, (_, i) => r.addMember(`P${i}`));
  for (const m of ms) {
    m.games = [kind];
    m.hasRang = true;
    m.hasTwists = true;
  }
  r.setConfig(ms[0].id, parseConfig({ decks: 1, bluffRule: 'one', game: kind, ...(opts ? { opts } : {}) }));
  for (let i = 0; i < bots; i++) r.addBot(ms[0].id, `Bot${i}`);
  r.start(ms[0].id);
  return r;
}

/** steps until over or `n` steps, recording each for the replay like the room does */
export function run(r: Room, n: number): number {
  let k = 0;
  while (k < n && step(r)) {
    r.recordStep([`step ${k}`], []);
    k++;
  }
  return k;
}

