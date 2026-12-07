import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, GotiEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import { gameOpt, gotiQuietLimit, gotiSizeOf, type Card, type GameConfig, type GotiEnd, type GotiPiece, type GotiSide, type GotiStyle, type GotiView } from '../../types.js';
import { captureMoves, legalMoves, pathKey, PIECE_CODE, pieceOf, play, positionKey, startCells, type GotiMove, type GotiRules, type Side } from './rules.js';

/** Goti Kood's per-account counters (stats.perGame.goti) */
export type GotiTally = { captures: number; kings: number; multi: number };

const emptyStats = (): PlayerStats & { tallies: GotiTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { captures: 0, kings: 0, multi: 0 },
});

const ev = (e: GotiEvent): GameEvent => ({ kind: 'goti', ev: e });
const sideName = (s: Side): GotiSide => (s === 1 ? 'w' : 'b');

/** Goti Kood (checkers): classic, russian or international; white moves first; you lose when you can't move */
export class GotiGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  readonly teams = null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  readonly bots: Set<string>;
  readonly rules: GotiRules;
  readonly cells: Int8Array;
  toMove: Side = 1;
  white: string;
  black: string;
  /** legal moves of the side to move ([] once over) */
  legal: GotiMove[] = [];
  moves = 0;
  quiet = 0;
  /** positions seen since the last capture or man move, with the side to move */
  readonly seen = new Map<string, number>();
  drawOffer: string | null = null;
  /** the ply each player last offered a draw at (one offer per own move) */
  readonly offeredAt = new Map<string, number>();
  readonly taken: Record<GotiSide, number> = { w: 0, b: 0 };
  last: GotiView['last'] = null;
  winner: string | null = null;
  draw = false;
  end: GotiEnd | null = null;
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length !== 2) throw new GameError('Goti Kood needs 2 players');
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    const style = gameOpt<GotiStyle>(config, 'style');
    const size = gotiSizeOf(style);
    this.rules = { size, style, force: gameOpt<boolean>(config, 'force') !== false };
    this.cells = startCells(size);
    const first = rand(2);
    this.white = order[first];
    this.black = order[1 - first];
    this.turnId = this.white;
    this.refresh();
  }

  /** the room's seats: the host's colour choice; on Play again (random) the last game's loser plays white */
  seat(seats: { id: string; host: boolean; lastPlace?: number | null }[]): void {
    if (this.moves > 0) return;
    const host = seats.find((s) => s.host)?.id;
    const pick = gameOpt<string>(this.config, 'color');
    let white: string | null = null;
    if (host && this.order.includes(host) && (pick === 'white' || pick === 'black')) {
      white = pick === 'white' ? host : this.order.find((id) => id !== host)!;
    } else {
      const [a, b] = this.order.map((id) => seats.find((s) => s.id === id)?.lastPlace);
      if (typeof a === 'number' && typeof b === 'number' && a !== b) white = a > b ? this.order[0] : this.order[1];
    }
    if (!white) return;
    this.white = white;
    this.black = this.order.find((id) => id !== white)!;
    this.turnId = this.white;
  }

  /** tests: start from this position with this side to move */
  setPosition(cells: (GotiPiece | null)[], toMove: GotiSide = 'w'): void {
    cells.forEach((p, i) => (this.cells[i] = p ? PIECE_CODE[p] : 0));
    this.toMove = toMove === 'w' ? 1 : -1;
    this.turnId = this.idOf(this.toMove);
    this.seen.clear();
    this.refresh();
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(id: string): number {
    return -this.piecesOf(id);
  }

  sideOf(id: string): Side | null {
    return id === this.white ? 1 : id === this.black ? -1 : null;
  }

  idOf(side: Side): string {
    return side === 1 ? this.white : this.black;
  }

  piecesOf(id: string): number {
    const s = this.sideOf(id);
    if (!s) return 0;
    let n = 0;
    for (const v of this.cells) if (v * s > 0) n++;
    return n;
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  private check(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id)) throw new GameError("You're not playing this game");
  }

  /** plays a full path [from, land1, ...]; auto: the turn timer's stand-in */
  move(id: string, path: number[], auto = false): GameEvent[] {
    this.check(id);
    if (this.turnId !== id) throw new GameError('Not your turn');
    const key = pathKey(path);
    const m = this.legal.find((x) => pathKey(x.path) === key);
    if (!m) throw new GameError(this.whyNot(key));
    const side = this.toMove;
    play(this.cells, m);
    this.moves++;
    this.stepSeq++;
    const events: GameEvent[] = [];
    // a move by the one who was offered a draw says no to it
    if (this.drawOffer && this.drawOffer !== id) {
      events.push(ev({ type: 'draw', playerId: id, what: 'declined' }));
      this.drawOffer = null;
    }
    const t = this.stats.get(id)!.tallies as GotiTally;
    t.captures += m.captured.length;
    if (m.crowned) t.kings++;
    if (m.captured.length >= 3) t.multi++;
    this.taken[sideName(side)] += m.captured.length;
    // a capture or a man move can't be undone: older positions never come back
    if (m.captured.length > 0 || m.man) {
      this.quiet = 0;
      this.seen.clear();
    } else this.quiet++;
    this.last = { seq: this.moves, playerId: id, path: [...m.path], captured: [...m.captured], crowned: m.crowned, auto };
    events.unshift(ev({ type: 'move', playerId: id, path: [...m.path], captured: [...m.captured], crowned: m.crowned, auto }));
    this.toMove = side === 1 ? -1 : 1;
    this.turnId = this.idOf(this.toMove);
    this.refresh();
    if (this.legal.length === 0) return [...events, ...this.finish(id, 'nomoves')];
    if ((this.seen.get(positionKey(this.cells, this.toMove)) ?? 0) >= 3) return [...events, ...this.finish(null, 'repetition')];
    if (this.quiet >= gotiQuietLimit(this.rules.style)) return [...events, ...this.finish(null, 'quiet')];
    return events;
  }

  // the error for a path that isn't legal
  private whyNot(key: string): string {
    const caps = captureMoves(this.cells, this.toMove, this.rules);
    const capKeys = new Set(caps.map((c) => pathKey(c.path)));
    if (capKeys.has(key)) return 'Take the most pieces you can';
    if (this.rules.force && caps.length > 0) {
      const quiet = legalMoves(this.cells, this.toMove, { ...this.rules, force: false });
      if (quiet.some((q) => pathKey(q.path) === key)) return 'You must capture';
    }
    return 'That move is not allowed';
  }

  /** legal moves for the side to move, and this position counted once more */
  private refresh(): void {
    this.legal = legalMoves(this.cells, this.toMove, this.rules);
    const k = positionKey(this.cells, this.toMove);
    this.seen.set(k, (this.seen.get(k) ?? 0) + 1);
  }

  drawOfferBy(id: string): GameEvent[] {
    this.check(id);
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (this.drawOffer === id || this.offeredAt.get(id) === this.moves) throw new GameError('You already offered a draw');
    this.drawOffer = id;
    this.offeredAt.set(id, this.moves);
    this.stepSeq++;
    return [ev({ type: 'draw', playerId: id, what: 'offer' })];
  }

  drawAnswer(id: string, yes: boolean): GameEvent[] {
    this.check(id);
    if (!this.drawOffer || this.drawOffer === id) throw new GameError('No draw offer to answer');
    this.drawOffer = null;
    this.stepSeq++;
    if (!yes) return [ev({ type: 'draw', playerId: id, what: 'declined' })];
    return [ev({ type: 'draw', playerId: id, what: 'agreed' }), ...this.finish(null, 'agreed')];
  }

  resign(id: string): GameEvent[] {
    this.check(id);
    this.stepSeq++;
    const other = this.order.find((p) => p !== id)!;
    return [ev({ type: 'resign', playerId: id }), ...this.finish(other, 'resign')];
  }

  // winner null: a draw
  private finish(winner: string | null, end: GotiEnd): GameEvent[] {
    this.winner = winner;
    this.draw = winner === null;
    this.end = end;
    return this.stop();
  }

  private stop(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.drawOffer = null;
    this.legal = [];
    this.stepSeq++;
    const still = this.order.filter((p) => !this.isOut(p));
    this.places = this.winner ? [this.winner, ...still.filter((p) => p !== this.winner)] : still;
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.drop(true);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.drop(false);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.stop();
  }

  // a kick leaves no fair winner; a walk-out hands the game to the other
  private drop(left: boolean): GameEvent[] {
    const still = this.order.filter((p) => !this.isOut(p));
    this.aborted = !left || still.length === 0;
    if (!this.aborted) {
      this.winner = still[0];
      this.end = 'left';
    }
    return this.stop();
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed || !this.winner) return [];
    return [this.winner];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** winner 1, loser 2; a draw shares first */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.isOut(id) || !this.order.includes(id)) return null;
    return !this.winner || this.winner === id ? 1 : 2;
  }

  view(): GotiView {
    return {
      style: this.rules.style,
      size: this.rules.size,
      cells: Array.from(this.cells, pieceOf),
      white: this.white,
      black: this.black,
      turnId: this.over ? null : this.turnId,
      toMove: sideName(this.toMove),
      legal: this.over ? [] : this.legal.map((m) => [...m.path]),
      mustCapture: this.rules.force,
      moves: this.moves,
      last: this.last ? { ...this.last, path: [...this.last.path], captured: [...this.last.captured] } : null,
      quiet: this.quiet,
      quietLimit: gotiQuietLimit(this.rules.style),
      drawOffer: this.drawOffer,
      taken: { ...this.taken },
      winner: this.winner,
      draw: this.draw,
      end: this.end,
    };
  }
}
