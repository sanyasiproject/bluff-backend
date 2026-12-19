import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, DomineeringEvent, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import { domineeringCornerCells, gameOpt, type Card, type DomineeringCorner, type DomineeringPiece, type DomineeringView, type GameConfig, type MindFormat } from '../../types.js';
import { domCornerFits, domCorners, domFits, domPartner, domPieces, domPlaces, domSize, type DomDir, type DomLay, type DomPieces } from './core.js';

/** Domineering's per-account counters (stats.perGame.domineering) */
export type DomineeringTally = { dominoes: number };

/** who can play: 2, or 4 in 2 vs 2 */
export const DOM_PLAYERS_TEXT = 'Domineering needs 2 players, or 4 in 2 vs 2';

const emptyStats = (): PlayerStats & { tallies: DomineeringTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { dominoes: 0 },
});

const ev = (e: DomineeringEvent): GameEvent => ({ kind: 'domineering', ev: e });

/** Domineering: one player lays dominoes down, the other across; down moves first; whoever can't lay one on their turn loses (2 vs 2: per team) */
// pieces 'corners': either side may lay an L corner (3 squares of a 2x2 box) instead; stuck = neither fits
// lay 'both': everyone may lay a domino down or across (the roles still pick who moves first)
export class DomineeringGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  readonly format: MindFormat;
  /** 2 vs 2: [seats 0 & 2, seats 1 & 3] */
  readonly teams: [string[], string[]] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  readonly bots: Set<string>;
  readonly size: number;
  /** size * size, row-major: -1 empty, else the seat whose domino covers it */
  readonly cells: number[];
  /** 'corners': L corners may be laid too */
  readonly pieces: DomPieces;
  /** 'both': every player may lay down or across */
  readonly lay: DomLay;
  /** every laid piece in laying order (the apps draw from this) */
  readonly laid: DomineeringPiece[] = [];
  /** who lays down (and moves first); 2 vs 2: their team lays down */
  down: string;
  /** 2 vs 2: their team lays across */
  across: string;
  winner: string | null = null;
  winnerIds: string[] = [];
  /** who couldn't lay a domino (or, with corners on, a corner either) */
  stuck: string | null = null;
  /** the game ended because the other walked out */
  walkout = false;
  /** players who left or were removed, first out first */
  readonly out: string[] = [];
  /** 2 vs 2: the seat whose turn it is (a partner plays the turns of a seat that left) */
  turnSeat = 0;
  moves = 0;
  /** bumps on every change (the turn timer's key) */
  stepSeq = 0;
  last: DomineeringView['last'] = null;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    const teams = !!config.teams && order.length === 4;
    if (order.length !== 2 && !teams) throw new GameError(DOM_PLAYERS_TEXT);
    this.format = teams ? 'teams' : 'duel';
    this.teams = teams ? [[order[0], order[2]], [order[1], order[3]]] : null;
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    this.size = domSize(gameOpt<number>(config, 'size'));
    this.cells = new Array<number>(this.size * this.size).fill(-1);
    this.pieces = domPieces(gameOpt<string>(config, 'pieces'));
    this.lay = gameOpt<string>(config, 'lay') === 'both' ? 'both' : 'own';
    // 2 vs 2: seat 0 or 1, so a random team lays down
    const first = rand(2);
    this.down = order[first];
    this.across = order[1 - first];
    this.turnSeat = first;
    this.turnId = this.down;
  }

  /** a game saved before L corners: plain dominoes, laid rebuilt from the board (in board order) */
  static revive(g: DomineeringGame): void {
    // a game saved before both ways: everyone lays their own way
    if (g.lay === undefined) Object.assign(g, { lay: 'own' });
    if (g.pieces !== undefined) return;
    const laid: DomineeringPiece[] = [];
    const seen = new Set<number>();
    // row-major, so a domino's top or left square comes first
    g.cells.forEach((seat, cell) => {
      if (seat === -1 || seen.has(cell)) return;
      const other = domPartner(cell, g.size, g.dirOf(g.order[seat]));
      seen.add(other);
      laid.push({ seat, cells: [cell, other] });
    });
    Object.assign(g, { pieces: 'dominoes', laid, last: g.last ? { ...g.last, corner: null } : null });
  }

  /** the room's seats: the host's role choice; on Play again (random) the last game's loser lays down; 2 vs 2: seat 0's team takes the choice */
  seat(seats: { id: string; host: boolean; lastPlace?: number | null }[]): void {
    if (this.moves > 0 || this.over) return;
    const pick = gameOpt<string>(this.config, 'role');
    if (this.teams) return this.seatTeams(seats, pick);
    const host = seats.find((s) => s.host)?.id;
    let down: string | null = null;
    if (host && this.order.includes(host) && (pick === 'down' || pick === 'across')) {
      down = pick === 'down' ? host : this.order.find((id) => id !== host)!;
    } else {
      const [a, b] = this.order.map((id) => seats.find((s) => s.id === id)?.lastPlace);
      if (typeof a === 'number' && typeof b === 'number' && a !== b) down = a > b ? this.order[0] : this.order[1];
    }
    if (!down) return;
    this.down = down;
    this.across = this.order.find((id) => id !== down)!;
    this.turnSeat = this.order.indexOf(down);
    this.turnId = this.down;
  }

  // 2 vs 2: down / across is seat 0's team's role; random: on Play again the losing team lays down
  private seatTeams(seats: { id: string; lastPlace?: number | null }[], pick: string): void {
    let team: number | null = pick === 'down' ? 0 : pick === 'across' ? 1 : null;
    if (team === null) {
      const best = (t: number) => {
        const ps = this.teams![t].map((id) => seats.find((s) => s.id === id)?.lastPlace).filter((p): p is number => typeof p === 'number');
        return ps.length > 0 ? Math.min(...ps) : null;
      };
      const [a, b] = [best(0), best(1)];
      if (a !== null && b !== null && a !== b) team = a > b ? 0 : 1;
    }
    if (team === null) return;
    this.down = this.order[team];
    this.across = this.order[1 - team];
    this.turnSeat = team;
    this.turnId = this.down;
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(_id: string): number {
    return 0;
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  /** 2 vs 2: 0 for seats 0 & 2, 1 for seats 1 & 3 */
  teamOf(id: string): number {
    return this.order.indexOf(id) % 2;
  }

  dirOf(id: string): DomDir {
    if (this.teams) return this.teamOf(id) === this.teamOf(this.down) ? 'down' : 'across';
    return id === this.down ? 'down' : 'across';
  }

  /** every player's direction (partners share their team's) */
  roles(): Record<string, DomDir> {
    return Object.fromEntries(this.order.map((id) => [id, this.dirOf(id)]));
  }

  /** cells this player could lay a domino from now */
  placesOf(id: string): number[] {
    return domPlaces(this.cells, this.size, this.dirOf(id));
  }

  /** L corners that fit now (none with corners off); either side may lay them */
  cornersOpen(): { cell: number; corner: DomineeringCorner }[] {
    return this.pieces === 'corners' ? domCorners(this.cells, this.size) : [];
  }

  /** every piece this player could lay now: their dominoes, plus corners when on */
  // both ways: dominoes down and across
  optionsOf(id: string): number {
    const dominoes = this.lay === 'both' ? domPlaces(this.cells, this.size, 'down').length + domPlaces(this.cells, this.size, 'across').length : this.placesOf(id).length;
    return dominoes + this.cornersOpen().length;
  }

  // who moves after id: the other player, or (2 vs 2) the next seat's player (its partner once it is gone)
  private next(id: string): { id: string; seat: number } {
    if (!this.teams) return { id: this.order[1 - this.order.indexOf(id)], seat: 0 };
    const seat = (this.turnSeat + 1) % 4;
    const p = this.order[seat];
    return { id: this.isOut(p) ? this.order[(seat + 2) % 4] : p, seat };
  }

  /** way: needed when both ways are on; otherwise it may only be the player's own way */
  place(id: string, cell: number, auto = false, way?: DomDir): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (this.lay === 'both' && !way) throw new GameError('Pick down or across');
    if (this.lay === 'own' && way && way !== this.dirOf(id)) throw new GameError(`You lay ${way === 'down' ? 'across' : 'down'} in this game`);
    const dir = way ?? this.dirOf(id);
    if (!domFits(this.cells, this.size, cell, dir)) throw new GameError(dir === 'down' ? 'No room for a domino down there' : 'No room for a domino across there');
    (this.stats.get(id)!.tallies as DomineeringTally).dominoes++;
    return this.layPiece(id, [cell, domPartner(cell, this.size, dir)], cell, dir, null, auto);
  }

  /** an L corner: the 2x2 box's top-left square and the square of it left empty */
  corner(id: string, cell: number, corner: DomineeringCorner, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (this.pieces !== 'corners') throw new GameError('Corners are off in this game');
    if (!domCornerFits(this.cells, this.size, cell, corner)) throw new GameError("That corner doesn't fit there");
    return this.layPiece(id, domineeringCornerCells(this.size, cell, corner)!, cell, this.dirOf(id), corner, auto);
  }

  // covers the squares, then the turn moves on (or the next player is stuck)
  // dir: the domino's way (a corner: the player's own way, as before)
  private layPiece(id: string, squares: number[], cell: number, dir: DomDir, corner: DomineeringCorner | null, auto: boolean): GameEvent[] {
    const s = this.order.indexOf(id);
    for (const i of squares) this.cells[i] = s;
    this.laid.push({ seat: s, cells: [...squares] });
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, cell, dir, corner };
    // a corner too (cell: its box's top-left square; which corner is in last)
    const events = [ev({ type: 'place', playerId: id, cell, dir, auto })];
    const next = this.next(id);
    if (this.teams) this.turnSeat = next.seat;
    // the next player has nowhere to lay a domino: they (2 vs 2: their team) lose at once
    // with corners on, nor a corner
    if (this.optionsOf(next.id) === 0) {
      this.stuck = next.id;
      this.winIs(this.teams ? this.teams[this.teamOf(id)].filter((p) => !this.isOut(p)) : [id]);
      return [...events, ev({ type: 'stuck', playerId: next.id }), ...this.end()];
    }
    this.turnId = next.id;
    return events;
  }

  private winIs(ids: string[]): void {
    this.winnerIds = ids;
    this.winner = ids[0] ?? null;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.stepSeq++;
    const still = this.order.filter((p) => !this.isOut(p));
    this.places = [...this.winnerIds, ...still.filter((p) => !this.winnerIds.includes(p))];
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.drop(id, true);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.drop(id, false);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  // a kick leaves no fair winner; a walk-out hands the game to the other (2 vs 2: the partner plays on alone until both are gone)
  private drop(id: string, left: boolean): GameEvent[] {
    this.stepSeq++;
    this.out.push(id);
    if (this.teams) {
      const partner = this.order[(this.order.indexOf(id) + 2) % 4];
      if (!this.isOut(partner)) {
        if (this.turnId === id) this.turnId = partner;
        return [ev({ type: 'left', playerId: id, partnerId: partner })];
      }
      this.aborted = !left;
      if (!this.aborted) {
        this.winIs(this.teams[1 - this.teamOf(id)].filter((p) => !this.isOut(p)));
        this.walkout = true;
      }
      return this.end();
    }
    const still = this.order.filter((p) => !this.isOut(p));
    this.aborted = !left || still.length === 0;
    if (!this.aborted) {
      this.winIs([still[0]]);
      this.walkout = true;
    }
    return this.end();
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed || this.winnerIds.length === 0) return [];
    return [...this.winnerIds];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** winner 1, the other 2 (a leaver too); 2 vs 2: the winning team 1, the rest 2; closed with no winner: both 1 */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.winnerIds.length === 0) return this.isOut(id) ? null : 1;
    return this.winnerIds.includes(id) ? 1 : 2;
  }

  view(): DomineeringView {
    const per = <T>(f: (id: string) => T): Record<string, T> => Object.fromEntries(this.order.map((id) => [id, f(id)]));
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      seats: [...this.order],
      turnId: this.over ? null : this.turnId,
      size: this.size,
      cells: [...this.cells],
      roles: this.roles(),
      pieces: this.pieces,
      lay: this.lay,
      laid: this.laid.map((p) => ({ seat: p.seat, cells: [...p.cells] })),
      options: per((id) => this.optionsOf(id)),
      last: this.last ? { ...this.last } : null,
      moves: this.moves,
      winner: this.winners()[0] ?? null,
      places,
      format: this.format,
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      out: [...this.out],
      // everyone out left or was removed
      left: [...this.out],
      round: 1,
      winnerIds: this.winners(),
    };
  }
}
