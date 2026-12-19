import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, MindFormatEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import type { Card, GameConfig, MindFormat, MindSides } from '../../types.js';

/** how a mind game ended: on the board, or a walk-out */
export type MindEnd = 'play' | 'left';

const emptyStats = (): PlayerStats => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: {},
});

/** a random whole number in [lo, hi] */
export const between = (rand: RandomInt, lo: number, hi: number): number => lo + rand(hi - lo + 1);

/** 2 players: a duel; 4 with 2v2 on: teams; otherwise (3-4) a knockout */
export const mindFormatOf = (config: GameConfig, players: number): MindFormat =>
  players === 2 ? 'duel' : config.teams && players === 4 ? 'teams' : 'knockout';

/** the shared table of the pile games: seats, turns, the three formats, the winner, walk-outs and places */
export abstract class MindDuel implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  readonly format: MindFormat;
  /** teams: [seats 0 & 2, seats 1 & 3] */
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
  starter: string;
  moves = 0;
  stepSeq = 0;
  winner: string | null = null;
  winnerIds: string[] = [];
  end: MindEnd | null = null;
  /** who the end line names as beaten: no move left, or took the last coin (misère) */
  // knockout (last move wins): the one left at the end, who finishes last
  loser: string | null = null;
  /** no longer playing (knocked out, left or kicked), first out first */
  // knockout: round winners are in it too (top)
  readonly out: string[] = [];
  /** knockout (last move wins): the round winners, 1st first */
  readonly top: string[] = [];
  /** knockout: the deal number */
  round = 1;
  /** teams: the seat whose turn it is (a partner plays the turns of a seat that left) */
  seat = 0;
  /** knockout: who just went out; a fresh deal follows after the hold (turnId null meanwhile) */
  // or who just won the round
  pending: string | null = null;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    title = 'This game',
  ) {
    if (order.length < 2 || order.length > 4) throw new GameError(`${title} is for 2 to 4 players`);
    this.format = mindFormatOf(config, order.length);
    this.teams = this.format === 'teams' ? [[order[0], order[2]], [order[1], order[3]]] : null;
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    this.seat = rand(order.length);
    this.starter = order[this.seat];
    this.turnId = this.starter;
  }

  /** a game saved before round winners: none yet (its out players keep the places below) */
  static revive(g: MindDuel): void {
    if (!Array.isArray(g.top)) Object.assign(g, { top: [] });
  }

  /** a fresh position from the options (the start, and knockout's next rounds) */
  protected abstract deal(): void;

  /** this game's own event around a format step */
  protected abstract wrap(e: MindFormatEvent): GameEvent;

  /** Play again: this player moves first (before any move only) */
  startWith(id: string): void {
    if (this.moves > 0 || !this.order.includes(id) || this.isOut(id)) return;
    this.starter = id;
    this.seat = this.order.indexOf(id);
    this.turnId = id;
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(_id: string): number {
    return 0;
  }

  /** a duel's other player */
  other(id: string): string {
    return this.order[0] === id ? this.order[1] : this.order[0];
  }

  /** teams: 0 for seats 0 & 2, 1 for seats 1 & 3 */
  teamOf(id: string): number {
    return this.order.indexOf(id) % 2;
  }

  /** teams: the player opposite */
  partnerOf(id: string): string {
    return this.order[(this.order.indexOf(id) + 2) % 4];
  }

  isOut(id: string): boolean {
    return this.out.includes(id) || this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.over;
  }

  /** players still in, seat order */
  still(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** the next player still in after id, seat order */
  after(id: string): string | null {
    const at = this.order.indexOf(id);
    for (let k = 1; k <= this.order.length; k++) {
      const p = this.order[(at + k) % this.order.length];
      if (!this.isOut(p)) return p;
    }
    return null;
  }

  // teams: who plays seat s (the partner once its player is gone)
  private actor(s: number): string {
    const p = this.order[s];
    return this.isOut(p) ? this.order[(s + 2) % 4] : p;
  }

  /** the mover's checks: game on, seated, their turn */
  protected check(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
  }

  /** a move counted; the turn passes on (teams: seat by seat, so the teams alternate) */
  protected played(id: string): void {
    this.moves++;
    this.stepSeq++;
    if (this.format === 'teams') {
      this.seat = (this.seat + 1) % 4;
      this.turnId = this.actor(this.seat);
    } else this.turnId = this.format === 'knockout' ? this.after(id) : this.other(id);
  }

  /** the position is done after id's move: moverWins (normal play) or the mover loses (misère) */
  protected settle(id: string, moverWins: boolean): GameEvent[] {
    if (this.format === 'duel') {
      this.loser = moverWins ? this.other(id) : id;
      return this.finish(moverWins ? id : this.other(id));
    }
    // knockout: the last mover wins the round
    if (this.format === 'knockout' && moverWins) return this.roundWon(id);
    // the player to move now has no move, or the mover took the last coin
    // (knockout: only misère's mover now)
    const lost = moverWins ? this.turnId! : id;
    this.loser = lost;
    if (this.format === 'teams') return this.teamWins(1 - this.teamOf(lost), 'play');
    return this.knockOut(lost);
  }

  /** ended on the board */
  protected finish(winner: string): GameEvent[] {
    this.winner = winner;
    this.winnerIds = [winner];
    this.end = 'play';
    return this.stop();
  }

  private teamWins(team: number, end: MindEnd): GameEvent[] {
    this.winnerIds = this.teams![team].filter((p) => !this.isOut(p));
    this.winner = this.winnerIds[0] ?? null;
    this.end = end;
    return this.stop();
  }

  // knockout, last move wins: the mover takes the best place open, then as a misère out
  private roundWon(id: string): GameEvent[] {
    this.top.push(id);
    return this.knockOut(id);
  }

  // knockout: out below everyone still in; the last one in wins, else a fresh deal after the hold
  // last move wins: the first round winner wins and the one left finishes last
  private knockOut(id: string): GameEvent[] {
    this.out.push(id);
    this.stepSeq++;
    const events = [this.wrap({ type: 'out', playerId: id, round: this.round })];
    const still = this.still();
    if (still.length === 1) {
      if (this.top.length > 0) this.loser = still[0];
      this.winIs(this.top[0] ?? still[0]);
      this.end = 'play';
      return [...events, ...this.stop()];
    }
    this.pending = id;
    this.turnId = null;
    return events;
  }

  /** knockout after the hold: a fresh deal for the players still in; the player after the one who went out starts */
  freshDeal(): GameEvent[] {
    if (this.over || this.pending === null) return [];
    const first = this.after(this.pending)!;
    this.pending = null;
    this.round++;
    this.deal();
    this.turnId = first;
    this.stepSeq++;
    return [this.wrap({ type: 'deal', round: this.round, starterId: first, players: this.still().length })];
  }

  private stop(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.pending = null;
    this.stepSeq++;
    if (this.format === 'duel') {
      const still = this.still();
      this.places = this.winner ? [this.winner, ...still.filter((p) => p !== this.winner)] : still;
    } else {
      const placed = this.order.filter((p) => this.placeOf(p) !== null);
      this.places = placed.length > 0 ? placed.sort((a, b) => this.placeOf(a)! - this.placeOf(b)!) : this.still();
    }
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
    // knockout: a round winner keeps the win
    if (this.top.length > 0) this.winIs(this.top[0]);
    return this.stop();
  }

  private winIs(id: string): void {
    this.winner = id;
    this.winnerIds = [id];
  }

  // a kick leaves no fair winner; a walk-out hands the game to the other
  private drop(id: string, left: boolean): GameEvent[] {
    this.out.push(id);
    if (this.format === 'teams') return this.dropTeam(id, left);
    const still = this.still();
    if (this.format === 'duel' || still.length <= 1) {
      // knockout with a round winner: the one left takes the best place open, the round winner keeps the win
      const placed = this.top.length > 0 && still.length === 1;
      this.aborted = !placed && (!left || still.length === 0);
      if (!this.aborted) {
        this.winIs(this.top[0] ?? still[0]);
        this.end = 'left';
      }
      return this.stop();
    }
    // knockout: placed below everyone still in; their turn passes on
    this.stepSeq++;
    if (this.turnId === id) this.turnId = this.after(id);
    return [];
  }

  // teams: the partner plays on alone; a team with nobody left loses (the last one kicked: nobody wins)
  private dropTeam(id: string, left: boolean): GameEvent[] {
    const partner = this.partnerOf(id);
    if (this.isOut(partner)) {
      this.aborted = !left;
      return this.aborted ? this.stop() : this.teamWins(1 - this.teamOf(id), 'left');
    }
    this.stepSeq++;
    if (this.turnId === id) this.turnId = partner;
    return [this.wrap({ type: 'left', playerId: id, partnerId: partner })];
  }

  winners(): string[] {
    // closed: only a knockout round winner (set by close) still wins
    if (this.aborted || !this.over || !this.winner) return [];
    return [...this.winnerIds];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** duel: winner 1, loser 2; teams: winners 1, the rest 2; knockout: the last one in 1, then the later out the better */
  // knockout, last move wins: round winners from 1st down, leavers from the bottom up
  placeOf(id: string): number | null {
    if (this.aborted || !this.order.includes(id) || this.kicked.has(id)) return null;
    // out players are placed at once: knockout below everyone still in, a 2v2 leaver 2nd
    if (!this.over) return !this.isOut(id) || this.format === 'duel' ? null : this.format === 'teams' ? 2 : (this.standings()[id] ?? null);
    if (this.format === 'knockout') return this.standings()[id] ?? null;
    if (this.closed) return null;
    if (this.format === 'teams') return this.winnerIds.includes(id) ? 1 : 2;
    if (this.isOut(id)) return null;
    return this.winner === id ? 1 : 2;
  }

  // knockout: everyone still in shares 1st (only the winner, unless closed), then out players, the later out ranking better
  // now: round winners 1st, 2nd ... in order; the others out from the bottom (first out last); once over, those still in share the best place open
  private standings(): Record<string, number> {
    const places: Record<string, number> = {};
    const counted = this.order.filter((id) => !this.kicked.has(id)).length;
    this.top.forEach((id, i) => (places[id] = i + 1));
    const gone = this.out.filter((id) => !this.top.includes(id) && !this.kicked.has(id));
    gone.forEach((id, i) => (places[id] = counted - i));
    if (this.over) for (const id of this.still()) places[id] = this.top.length + 1;
    return places;
  }

  /** places for the view: everyone once over, out players as soon as they are out */
  placesView(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) out[id] = p;
    }
    return out;
  }

  /** the view's format fields */
  sides(): MindSides {
    return {
      format: this.format,
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      out: [...this.out],
      left: this.out.filter((id) => this.forfeited.has(id) || this.kicked.has(id)),
      round: this.round,
      winnerIds: this.winners(),
    };
  }

  /** the view's turn and winner fields */
  protected head(): { seats: string[]; turnId: string | null; moves: number; winner: string | null; places: Record<string, number> } {
    return { seats: [...this.order], turnId: this.over ? null : this.turnId, moves: this.moves, winner: this.winner, places: this.placesView() };
  }
}
