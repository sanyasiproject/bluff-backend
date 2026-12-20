import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, HissaEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  contestTeamResult, contestTeams, gameOpt, hissaAdd, hissaPieces, hissaPool, hissaScores, HISSA_CUT_MS, HISSA_GOODS, HISSA_ROUNDS, HISSA_SPOILED_RATE, HISSA_TILES,
  type Card, type GameConfig, type HissaTile, type HissaView,
} from '../../types.js';

/** the pause after a round is shared out, so everyone sees who took what before the next strip */
export const HISSA_DEAL_MS = 2500;

/** Hissa's per-account counters (stats.perGame.hissa) */
export type HissaTally = { cuts: number; bestScore: number };

const emptyStats = (): PlayerStats & { tallies: HissaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { cuts: 0, bestScore: 0 },
});

const ev = (e: HissaEvent): GameEvent => ({ kind: 'hissa', ev: e });

/** a fresh strip: each tile a random good with 1..3 baskets, or spoiled (never a strip of only spoiled tiles) */
export function hissaStrip(count: number, rand: RandomInt): HissaTile[] {
  for (;;) {
    const out: HissaTile[] = [];
    for (let i = 0; i < count; i++) {
      if (rand(1000) < HISSA_SPOILED_RATE * 1000) out.push({ good: -1, baskets: 0 });
      else out.push({ good: rand(HISSA_GOODS.length), baskets: 1 + rand(3) });
    }
    if (out.filter((t) => t.good < 0).length * 3 <= count) return out;
  }
}

/** Hissa: one strip a round; the cutter (rotating) cuts one piece per player, the others take one each from the cutter's left, the cutter keeps the last */
export class HissaGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams); null in solo play */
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
  readonly split: 'strip' | 'free';
  readonly rounds: number;
  readonly tileCount: number;
  /** 1-based */
  round = 1;
  tiles: HissaTile[] = [];
  phase: 'cut' | 'choose' = 'cut';
  cutter: string;
  starter: string;
  pieces: number[][] | null = null;
  taken: (string | null)[] = [];
  /** players still to take a piece this round, in order (the head is on turn) */
  queue: string[] = [];
  readonly have: Record<string, number[]> = {};
  /** players out (left or kicked), first out first */
  readonly out: string[] = [];
  walkout = false;
  /** cuts and takes played */
  moves = 0;
  last: HissaView['last'] = null;
  /** when a person's cut runs out (a stand-in cut is made) */
  cutEndsAt = 0;
  /** bumps on every change (the timers' key) */
  stepSeq = 0;
  /** 2v2: the winners and places fixed at the end (contestTeamResult) */
  private teamWon: string[] = [];
  private teamPlaces: Record<string, number> = {};

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Hissa needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.split = gameOpt<string>(config, 'split') === 'free' ? 'free' : 'strip';
    this.rounds = HISSA_ROUNDS[order.length];
    this.tileCount = HISSA_TILES[order.length];
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.have[id] = [0, 0, 0, 0, 0, 0];
    }
    this.cutter = order[rand(order.length)];
    this.starter = this.cutter;
    this.deal();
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

  /** live scores by player (holdings of everyone, leavers too, decide the majorities); 2v2: each partner gets the team's score */
  scores(): Record<string, number> {
    const t = this.teamScores();
    if (t) return Object.fromEntries(this.order.map((id, i) => [id, t[i % 2]]));
    const s = hissaScores(this.order.map((id) => this.have[id]));
    return Object.fromEntries(this.order.map((id, i) => [id, s[i] || 0]));
  }

  /** 2v2: each team's pooled holdings [seats 0 & 2, seats 1 & 3]; null in solo play */
  teamHave(): [number[], number[]] | null {
    return this.teams ? hissaPool(this.order.map((id) => this.have[id])) : null;
  }

  /** 2v2: the two teams' scores on their pooled baskets; null in solo play */
  teamScores(): [number, number] | null {
    const pool = this.teamHave();
    if (!pool) return null;
    const [a, b] = hissaScores(pool);
    return [a || 0, b || 0];
  }

  /** Play again: the worst place last game cuts first */
  startWith(id: string): void {
    if (this.moves > 0 || this.over || !this.order.includes(id) || this.isOut(id)) return;
    this.cutter = id;
    this.starter = id;
    this.turnId = id;
    this.cutEndsAt = this.now() + HISSA_CUT_MS;
    this.stepSeq++;
  }

  /** a new strip for the cutter */
  private deal(): void {
    this.tiles = hissaStrip(this.tileCount, this.rand);
    this.phase = 'cut';
    this.pieces = null;
    this.taken = [];
    this.queue = [];
    this.turnId = this.cutter;
    this.cutEndsAt = this.now() + HISSA_CUT_MS;
    this.stepSeq++;
  }

  /** the next player still in after `id` in seat order */
  private nextAfter(id: string): string {
    const n = this.order.length;
    const at = this.order.indexOf(id);
    for (let k = 1; k <= n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p)) return p;
    }
    return id;
  }

  /** a round shared out and its pause over: the next strip, or the end */
  nextRound(): GameEvent[] {
    if (this.over || this.phase !== 'choose' || this.turnId !== null) return [];
    if (this.round >= this.rounds) return this.end();
    this.round++;
    this.cutter = this.nextAfter(this.cutter);
    this.deal();
    return [ev({ type: 'round', round: this.round, cutter: this.cutter })];
  }

  /** the round is shared out: nobody on turn until the next strip (or the end after the last round) */
  roundDone(): boolean {
    return !this.over && this.phase === 'choose' && this.turnId === null;
  }

  private tally(id: string): HissaTally {
    return this.stats.get(id)!.tallies as HissaTally;
  }

  private checkTurn(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
  }

  /** strip mode: knives in distinct gaps, one fewer than the players still in */
  cut(id: string, knives: number[], auto = false): GameEvent[] {
    this.checkTurn(id);
    if (this.phase !== 'cut') throw new GameError('The strip is already cut');
    if (this.split !== 'strip') throw new GameError('Sort the tiles into piles');
    const need = this.alive().length - 1;
    if (!Array.isArray(knives) || knives.some((g) => !Number.isInteger(g) || g < 0 || g > this.tiles.length - 2)) throw new GameError('Put each knife in a gap between two tiles');
    if (new Set(knives).size !== knives.length) throw new GameError('One knife per gap');
    if (knives.length !== need) throw new GameError(need === 1 ? 'Drop exactly 1 knife' : `Drop exactly ${need} knives`);
    return this.share(id, hissaPieces(this.tiles.length, knives), auto);
  }

  /** free mode: one non-empty pile per player still in, every tile once */
  splitInto(id: string, piles: number[][], auto = false): GameEvent[] {
    this.checkTurn(id);
    if (this.phase !== 'cut') throw new GameError('The strip is already cut');
    if (this.split !== 'free') throw new GameError('Cut with knives');
    const need = this.alive().length;
    if (!Array.isArray(piles) || piles.length !== need) throw new GameError(`Make exactly ${need} piles`);
    const seen = new Set<number>();
    for (const p of piles) {
      if (!Array.isArray(p) || p.length === 0) throw new GameError('Every pile needs at least one tile');
      for (const t of p) {
        if (!Number.isInteger(t) || t < 0 || t >= this.tiles.length || seen.has(t)) throw new GameError('Put every tile in exactly one pile');
        seen.add(t);
      }
    }
    if (seen.size !== this.tiles.length) throw new GameError('Put every tile in exactly one pile');
    // tiles in strip order; piles ordered by their first tile
    const sorted = piles.map((p) => [...p].sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]);
    return this.share(id, sorted, auto);
  }

  private share(id: string, pieces: number[][], auto: boolean): GameEvent[] {
    this.pieces = pieces;
    this.taken = pieces.map(() => null);
    this.phase = 'choose';
    // everyone else still in, from the cutter's left
    const n = this.order.length;
    const at = this.order.indexOf(id);
    this.queue = [];
    for (let k = 1; k < n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p)) this.queue.push(p);
    }
    this.moves++;
    this.tally(id).cuts++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'cut', piece: null };
    this.turnId = this.queue[0] ?? null;
    this.stepSeq++;
    return [ev({ type: 'cut', playerId: id, pieces: pieces.map((p) => [...p]), auto })];
  }

  /** take a free piece (the cutter takes only when more than one is left after everyone else) */
  take(id: string, piece: number, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (this.phase !== 'choose' || !this.pieces) throw new GameError('Wait for the cut');
    if (!Number.isInteger(piece) || piece < 0 || piece >= this.pieces.length) throw new GameError('Pick one of the pieces');
    if (this.taken[piece] !== null) throw new GameError('That piece is taken');
    const events = [this.give(id, piece, false, auto)];
    if (id === this.cutter) {
      // the cutter's pick after a leaver: what is left over goes to nobody
      this.turnId = null;
      this.stepSeq++;
      return [...events, ...this.afterRound()];
    }
    this.queue = this.queue.filter((p) => p !== id);
    return [...events, ...this.advance()];
  }

  private give(id: string, piece: number, kept: boolean, auto: boolean): GameEvent {
    const tiles = this.pieces![piece];
    this.taken[piece] = id;
    this.have[id] = hissaAdd(this.have[id], tiles.map((t) => this.tiles[t]));
    this.moves++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'take', piece };
    this.stepSeq++;
    return ev({ type: 'take', playerId: id, piece, tiles: [...tiles], kept, auto });
  }

  /** the next chooser; then the cutter keeps the last piece (or picks one of several after a leaver) */
  private advance(): GameEvent[] {
    this.queue = this.queue.filter((p) => !this.isOut(p));
    if (this.queue.length > 0) {
      this.turnId = this.queue[0];
      this.stepSeq++;
      return [];
    }
    const free = this.taken.flatMap((t, i) => (t === null ? [i] : []));
    if (!this.isOut(this.cutter) && free.length > 1) {
      this.turnId = this.cutter;
      this.stepSeq++;
      return [];
    }
    const events: GameEvent[] = [];
    if (!this.isOut(this.cutter) && free.length === 1) events.push(this.give(this.cutter, free[0], true, false));
    this.turnId = null;
    this.stepSeq++;
    return [...events, ...this.afterRound()];
  }

  /** the last round ends the game at once; earlier rounds wait for the deal pause */
  private afterRound(): GameEvent[] {
    if (this.round >= this.rounds) return this.end();
    return [];
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.stepSeq++;
    if (this.teams) return this.endTeams();
    const sc = this.scores();
    const still = this.alive().sort((a, b) => sc[b] - sc[a]);
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...still, ...gone];
    for (const p of still) {
      const t = this.tally(p);
      t.bestScore = Math.max(t.bestScore, sc[p]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the team with the higher pooled score wins (a team still in beats one that walked out); both partners place 1 */
  private endTeams(): GameEvent[] {
    const t = this.teamScores()!;
    const r = contestTeamResult(this.teams!, t, this.out, [...this.kicked]);
    this.teamWon = this.aborted || this.closed ? [] : r.winnerIds;
    this.teamPlaces = r.places;
    const won = this.teamWon;
    const still = this.alive();
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...won, ...still.filter((p) => !won.includes(p)), ...gone];
    // best-score counters: Hissa only scores teams
    this.order.forEach((p, i) => {
      if (this.isOut(p)) return;
      const tl = this.tally(p);
      tl.bestScore = Math.max(tl.bestScore, t[i % 2]);
    });
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.out.push(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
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
    // 2v2: the game ends once a team has nobody still in (the partner plays on with their own seat)
    const ended = this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : left.length <= 1;
    if (ended) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    if (this.phase === 'cut') {
      // the cutter left: the next player cuts this strip
      if (this.cutter !== id) return [];
      this.cutter = this.nextAfter(id);
      this.turnId = this.cutter;
      this.cutEndsAt = this.now() + HISSA_CUT_MS;
      return [];
    }
    if (this.turnId === null) return [];
    if (this.turnId === id) {
      if (id === this.cutter) {
        this.turnId = null;
        return this.afterRound();
      }
      this.queue = this.queue.filter((p) => p !== id);
      return this.advance();
    }
    this.queue = this.queue.filter((p) => p !== id);
    return [];
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    if (this.teams) return [...this.teamWon];
    const sc = this.scores();
    const still = this.alive();
    const best = Math.max(...still.map((p) => sc[p]));
    return still.filter((p) => sc[p] === best);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** once over: those still in by points (equal points share a place), then the leavers, the later out ranks better; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.teams) return this.teamPlaces[id] ?? null;
    const still = this.alive();
    const sc = this.scores();
    if (still.includes(id)) return 1 + still.filter((p) => sc[p] > sc[id]).length;
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  /** nothing is secret in Hissa: every seat and watcher sees the same table */
  view(): HissaView {
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    return {
      seats: [...this.order],
      scores: this.scores(),
      out: [...this.out],
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: null,
      split: this.split,
      round: this.round,
      rounds: this.rounds,
      tiles: this.tiles.map((t) => ({ ...t })),
      phase: this.over ? 'over' : this.phase,
      cutter: this.cutter,
      turnId: this.over ? null : this.turnId,
      pieces: this.pieces ? this.pieces.map((p) => [...p]) : null,
      taken: [...this.taken],
      have: Object.fromEntries(this.order.map((id) => [id, [...this.have[id]]])),
      teamHave: this.teamHave(),
      last: this.last ? { ...this.last } : null,
    };
  }
}
