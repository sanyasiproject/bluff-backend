import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, ImliEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import { contestTeamResult, contestTeams, contestTeamTotals, gameOpt, IMLI_DEAL_MAX, IMLI_DEAL_MIN, IMLI_SETUP, imliSow, type Card, type GameConfig, type ImliView } from '../../types.js';

/** Imli Daana's per-account counters (stats.perGame.imli) */
export type ImliTally = { sows: number; captures: number; tolls: number; kitties: number; bestBank: number };

/** the pause on the empty ring before the next game of a match is dealt */
export const IMLI_DEAL_MS = 2500;

const emptyStats = (): PlayerStats & { tallies: ImliTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { sows: 0, captures: 0, tolls: 0, kitties: 0, bestBank: 0 },
});

const ev = (e: ImliEvent): GameEvent => ({ kind: 'imli', ev: e });

/** a ring for this many players: every pit IMLI_DEAL_MIN..IMLI_DEAL_MAX seeds, IMLI_SETUP's total exactly */
export function imliDeal(players: number, rand: RandomInt): number[] {
  const [n, total] = IMLI_SETUP[players] ?? IMLI_SETUP[2];
  const pits = new Array<number>(n).fill(IMLI_DEAL_MIN);
  let extra = total - IMLI_DEAL_MIN * n;
  while (extra > 0) {
    const open = pits.flatMap((v, i) => (v < IMLI_DEAL_MAX ? [i] : []));
    pits[open[rand(open.length)]]++;
    extra--;
  }
  return pits;
}

/** Imli Daana (IOI 2001 Ioiwari): sow any pit of one shared ring; tolls, captures and the kitty go to banks; match: one game per player */
export class ImliGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams), partners opposite on the turn order; null in solo play */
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
  /** games in this match (1 for 'single') */
  readonly games: number;
  /** 1-based */
  game = 1;
  pits: number[];
  /** this game's banks */
  banks: Record<string, number>;
  /** banks of the games already finished, summed */
  readonly past: Record<string, number>;
  kitty = 0;
  /** this game's first mover */
  firstId: string;
  /** the match's first mover (later games rotate from here) */
  starter: string;
  /** the ring is empty and the next game is about to be dealt */
  dealing = false;
  /** players who left or were removed, first out first */
  readonly out: string[] = [];
  /** the game ended because everyone else walked out */
  walkout = false;
  /** sows played (all games) */
  moves = 0;
  last: ImliView['last'] = null;
  /** bumps on every change (the turn timer's key) */
  stepSeq = 0;
  /** 2v2: the winners and places fixed at the end (contestTeamResult) */
  private teamWon: string[] = [];
  private teamPlaces: Record<string, number> = {};

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Imli Daana needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.games = gameOpt<string>(config, 'games') === 'single' ? 1 : order.length;
    for (const id of order) this.stats.set(id, emptyStats());
    this.banks = Object.fromEntries(order.map((id) => [id, 0]));
    this.past = Object.fromEntries(order.map((id) => [id, 0]));
    this.pits = imliDeal(order.length, rand);
    this.turnId = order[rand(order.length)];
    this.firstId = this.turnId;
    this.starter = this.turnId;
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

  /** players still in, in seat order */
  alive(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** match total: finished games plus this one's bank (a player's own; 2v2 see teamScoreOf) */
  scoreOf(id: string): number {
    return this.past[id] + this.banks[id];
  }

  /** 2v2: both teams' pooled match totals [seats 0 & 2, seats 1 & 3]; null in solo play */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])), this.teams) : null;
  }

  /** the score that ranks a player: 2v2 the team's pooled banks, else their own */
  teamScoreOf(id: string): number {
    const t = this.teamScores();
    if (!t || !this.teams) return this.scoreOf(id);
    return this.teams[0].includes(id) ? t[0] : t[1];
  }

  /** Play again: the worst place last game starts (and the rotation runs on from there) */
  startWith(id: string): void {
    if (this.moves > 0 || this.over || !this.order.includes(id) || this.isOut(id)) return;
    this.turnId = id;
    this.firstId = id;
    this.starter = id;
  }

  private tally(id: string): ImliTally {
    return this.stats.get(id)!.tallies as ImliTally;
  }

  /** the next player still in after `from` in seat order */
  private nextAfter(from: string): string {
    const n = this.order.length;
    const at = this.order.indexOf(from);
    for (let k = 1; k <= n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p)) return p;
    }
    return from;
  }

  /** with two players a stray last seed goes to the other one */
  private rivalOf(id: string): string {
    return this.order[1 - this.order.indexOf(id)];
  }

  /** a turn: sow every seed of a non-empty pit clockwise (imliSow) */
  sow(id: string, pit: number, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.dealing || this.turnId !== id) throw new GameError('Not your turn');
    if (!Number.isInteger(pit) || pit < 0 || pit >= this.pits.length) throw new GameError('Pick a pit on the ring');
    if (this.pits[pit] === 0) throw new GameError('That pit is empty');
    const seeds = this.pits[pit];
    const r = imliSow(this.pits, pit, this.order.length, this.kitty);
    const kittyWon = r.capture > 0 ? this.kitty : 0;
    this.pits = r.pits;
    this.kitty = r.kitty;
    this.banks[id] += r.toMover;
    let toRival: string | null = null;
    if (r.toRival > 0) {
      toRival = this.rivalOf(id);
      this.banks[toRival] += r.toRival;
    }
    const t = this.tally(id);
    t.sows++;
    t.tolls += r.toll;
    if (r.capture > 0) t.captures++;
    if (kittyWon > 0) t.kitties++;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, from: pit, land: r.land, toll: r.toll, capture: r.capture, stray: r.stray, kittyWon };
    const out: GameEvent[] = [ev({ type: 'sow', playerId: id, pit, seeds, land: r.land, toll: r.toll, capture: r.capture, stray: r.stray, kittyWon, toRival, auto })];
    if (this.pits.every((v) => v === 0)) return [...out, ...this.gameEnd()];
    this.turnId = this.nextAfter(id);
    return out;
  }

  /** the ring is empty: the kitty left is lost; the match deals again after a pause, else it is over */
  private gameEnd(): GameEvent[] {
    const lost = this.kitty;
    this.kitty = 0;
    for (const p of this.order) {
      const t = this.tally(p);
      t.bestBank = Math.max(t.bestBank, this.banks[p]);
    }
    const events = [ev({ type: 'gameEnd', game: this.game, banks: { ...this.banks }, lost })];
    if (this.game >= this.games) return [...events, ...this.end()];
    this.dealing = true;
    this.turnId = null;
    return events;
  }

  /** the next game of the match: banks into the totals, a fresh ring, the next seat in from the last game's first mover starts */
  deal(): GameEvent[] {
    if (!this.dealing || this.over) return [];
    for (const p of this.order) {
      this.past[p] += this.banks[p];
      this.banks[p] = 0;
    }
    this.dealing = false;
    this.game++;
    this.pits = imliDeal(this.order.length, this.rand);
    this.firstId = this.nextAfter(this.firstId);
    this.turnId = this.firstId;
    this.stepSeq++;
    return [ev({ type: 'deal', game: this.game, firstId: this.firstId })];
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.dealing = false;
    this.stepSeq++;
    if (this.teams) {
      // 2v2: the team with more pooled seeds wins (a team still in beats one that walked out); both partners place 1
      const r = contestTeamResult(this.teams, this.teamScores()!, this.out, [...this.kicked]);
      this.teamWon = this.aborted || this.closed ? [] : r.winnerIds;
      this.teamPlaces = r.places;
      const won = this.teamWon;
      const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
      this.places = [...won, ...this.alive().filter((p) => !won.includes(p)), ...gone];
      return [{ kind: 'gameOver', loserId: null }];
    }
    const still = this.alive().sort((a, b) => this.scoreOf(b) - this.scoreOf(a));
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...still, ...gone];
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.out.push(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already left stays as they were
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.out.push(id);
    return this.dropOut(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  private dropOut(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    const left = this.alive();
    // 2v2: the game ends once a team has nobody still in (the partner sows on alone)
    const ended = this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : left.length <= 1;
    if (ended) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    // the leaver's turn passes on; their banked seeds stay in the totals
    if (this.turnId === id) this.turnId = this.nextAfter(id);
    return [];
  }

  /** the best match total among those still in; ties share */
  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    if (this.teams) return [...this.teamWon];
    const still = this.alive();
    const best = Math.max(...still.map((p) => this.scoreOf(p)));
    return still.filter((p) => this.scoreOf(p) === best);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** once over: those still in by total (equal totals share), then the leavers, the later out ranks better; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.teams) return this.teamPlaces[id] ?? null;
    const still = this.alive();
    if (still.includes(id)) return 1 + still.filter((p) => this.scoreOf(p) > this.scoreOf(id)).length;
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  /** nothing is secret: every seat and watcher sees the same ring */
  view(): ImliView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      seats: [...this.order],
      scores: Object.fromEntries(this.order.map((id) => [id, this.teamScoreOf(id)])),
      out: [...this.out],
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: this.teams ? Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])) : null,
      pits: [...this.pits],
      banks: { ...this.banks },
      kitty: this.kitty,
      game: this.game,
      games: this.games,
      firstId: this.firstId,
      turnId: this.over || this.dealing ? null : this.turnId,
      last: this.last ? { ...this.last } : null,
    };
  }
}
