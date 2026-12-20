import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BetResult, GameEvent, MelaEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  MELA_BONUS_MAX, contestMate, contestTeamResult, contestTeamTotals, contestTeams, gameOpt, melaLegal, melaNeighbours, type Card, type GameConfig, type MelaPlot, type MelaRule, type MelaView,
} from '../../types.js';
import { melaMap } from './map.js';

/** Mela Maidan's per-account counters (stats.perGame.mela): stalls opened, best score */
export type MelaTally = { stalls: number; bestScore: number };

const RULES: MelaRule[] = ['snort', 'col', 'ekrang'];

const emptyStats = (): PlayerStats & { tallies: MelaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { stalls: 0, bestScore: 0 },
});

const ev = (e: MelaEvent): GameEvent => ({ kind: 'mela', ev: e });

/** Mela Maidan: turns from the starter; place a stall on a legal plot, pass with none; most coins (+ bonus) once nobody can place */
export class MelaGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams); partners' stalls may touch; null in solo play */
  readonly teams: [string[], string[]] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null;
  over = false;
  aborted = false;
  closed = false;
  walkout = false;
  readonly bots: Set<string>;
  readonly rule: MelaRule;
  plots: MelaPlot[];
  readonly edges: [number, number][];
  readonly nb: number[][];
  starter: string;
  bonus: Record<string, number> = {};
  /** two players: the second player's first turn may still swap */
  swapOpen = false;
  /** places, swaps and passes */
  moves = 0;
  last: MelaView['last'] = null;
  winnerIds: string[] = [];
  placeRec: Record<string, number> = {};
  /** bumps when a turn ends (the turn timer's key) */
  turnSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Mela Maidan needs 2 to 5 players');
    const rule = gameOpt<string>(config, 'rule') as MelaRule;
    this.rule = RULES.includes(rule) ? rule : 'snort';
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    for (const id of order) this.stats.set(id, emptyStats());
    const map = melaMap(order.length, rand);
    this.plots = map.plots;
    this.edges = map.edges;
    this.nb = melaNeighbours(this.plots.length, this.edges);
    this.starter = order[rand(order.length)];
    this.turnId = this.starter;
    this.setBonus();
  }

  /** read out at the start */
  get opening(): GameEvent[] {
    return [ev({ type: 'start' })];
  }

  /** 3+ players: the i-th mover from the starter gets min(i, MELA_BONUS_MAX) coins; 2 players use the swap instead */
  private setBonus(): void {
    const n = this.order.length;
    const at = this.order.indexOf(this.starter);
    this.bonus = Object.fromEntries(this.order.map((id, i) => [id, n < 3 ? 0 : Math.min((i - at + n) % n, MELA_BONUS_MAX)]));
  }

  /** Play again: the worst place last game starts */
  startWith(id: string): void {
    if (this.moves > 0 || this.over || !this.order.includes(id)) return;
    this.starter = id;
    this.turnId = id;
    this.setBonus();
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
    return !this.over && this.order.includes(id) && !this.isOut(id);
  }

  still(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  private tallyOf(id: string): MelaTally {
    return this.stats.get(id)!.tallies as MelaTally;
  }

  legalFor(id: string): number[] {
    const seat = this.order.indexOf(id);
    // 2v2: a partner's stall never stops a plot
    return melaLegal(this.plots, this.nb, seat, this.rule, this.teams ? contestMate(seat) : -1);
  }

  canSwap(id: string): boolean {
    return this.swapOpen && this.turnId === id && !this.over;
  }

  scoreOf(id: string): number {
    const seat = this.order.indexOf(id);
    return this.bonus[id] + this.plots.reduce((a, p) => a + (p.owner === seat ? p.coin : 0), 0);
  }

  /** own coins + bonus per player */
  ownScores(): Record<string, number> {
    return Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)]));
  }

  /** 2v2: each team's coins + bonuses, [seats 0 & 2, seats 1 & 3]; null solo */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(this.ownScores(), this.teams) : null;
  }

  /** a player's points as shown: their own, or 2v2 their team's */
  pointsOf(id: string): number {
    const t = this.teamScores();
    return t ? t[this.teams![0].includes(id) ? 0 : 1] : this.scoreOf(id);
  }

  scores(): Record<string, number> {
    return Object.fromEntries(this.order.map((id) => [id, this.pointsOf(id)]));
  }

  /** a pass is due: the player on turn has no plot (and no swap) while someone else still can place */
  passDue(): boolean {
    return !this.over && this.turnId !== null && !this.canSwap(this.turnId) && this.legalFor(this.turnId).length === 0;
  }

  private checkTurn(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
  }

  place(id: string, plot: number, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (!Number.isInteger(plot) || plot < 0 || plot >= this.plots.length) throw new GameError('Pick a plot on the fairground');
    if (this.plots[plot].owner >= 0) throw new GameError('That plot already has a stall');
    if (!this.legalFor(id).includes(plot)) {
      throw new GameError(this.rule === 'snort' ? "A rival's stall is next to that plot" : this.rule === 'col' ? 'Your own stall is next to that plot' : 'A stall is next to that plot');
    }
    this.plots[plot] = { ...this.plots[plot], owner: this.order.indexOf(id) };
    this.moves++;
    this.tallyOf(id).stalls++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'place', plot };
    // two players: the reply to the very first stall may swap
    this.swapOpen = this.order.length === 2 && this.moves === 1;
    return [ev({ type: 'place', playerId: id, plot, coin: this.plots[plot].coin, auto }), ...this.advance(id)];
  }

  /** the pie rule: the first stall becomes mine and the first player moves next */
  swap(id: string, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (!this.canSwap(id)) throw new GameError('You can swap only on your first turn after the first stall');
    const plot = this.plots.findIndex((p) => p.owner >= 0);
    this.plots[plot] = { ...this.plots[plot], owner: this.order.indexOf(id) };
    const was = this.order.find((p) => p !== id)!;
    this.tallyOf(was).stalls--;
    this.tallyOf(id).stalls++;
    this.swapOpen = false;
    this.moves++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'swap', plot };
    return [ev({ type: 'swap', playerId: id, plot, auto }), ...this.advance(id)];
  }

  /** the server's pass for a player with no legal plot */
  pass(): GameEvent[] {
    if (!this.passDue()) return [];
    const id = this.turnId!;
    this.moves++;
    this.last = { seq: this.moves, playerId: id, auto: true, type: 'pass', plot: null };
    return [ev({ type: 'pass', playerId: id }), ...this.advance(id)];
  }

  /** the next player still in; the game ends once nobody still in can place */
  private advance(from: string): GameEvent[] {
    this.turnSeq++;
    const still = this.still();
    if (still.every((p) => this.legalFor(p).length === 0)) return this.end();
    const n = this.order.length;
    const at = this.order.indexOf(from);
    for (let k = 1; k <= n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p)) {
        this.turnId = p;
        break;
      }
    }
    if (this.swapOpen && this.turnId === from) this.swapOpen = false;
    return [];
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.swapOpen = false;
    this.turnSeq++;
    if (this.teams) return this.endTeams();
    const score = this.scores();
    const sorted = (ids: string[]) => [...ids].sort((a, b) => score[b] - score[a] || this.order.indexOf(a) - this.order.indexOf(b));
    const still = sorted(this.still());
    const quit = sorted(this.order.filter((p) => this.forfeited.has(p)));
    this.places = [...still, ...quit];
    this.placeRec = {};
    const rank = (ids: string[], from: number) =>
      ids.forEach((id, i) => {
        const prev = ids[i - 1];
        this.placeRec[id] = prev !== undefined && score[prev] === score[id] ? this.placeRec[prev] : from + i;
      });
    rank(still, 1);
    rank(quit, still.length + 1);
    this.winnerIds = this.aborted || this.closed || still.length === 0 ? [] : still.filter((id) => this.placeRec[id] === 1);
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, score[id]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the team with more coins wins (places 1 and 2); winners, then the rest still in, then leavers */
  private endTeams(): GameEvent[] {
    const out = this.order.filter((id) => this.isOut(id));
    const r = contestTeamResult(this.teams!, this.teamScores()!, out, [...this.kicked]);
    this.winnerIds = this.aborted || this.closed ? [] : r.winnerIds;
    this.placeRec = r.places;
    this.places = [...r.winnerIds, ...this.still().filter((id) => !r.winnerIds.includes(id)), ...this.order.filter((id) => this.forfeited.has(id))];
    const own = this.ownScores();
    for (const id of this.order) {
      const t = this.tallyOf(id);
      t.bestScore = Math.max(t.bestScore, own[id]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    return this.drop(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    return this.drop(id, true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** a player leaves: their stalls stay on the ground; their turn passes on */
  private drop(id: string, kicked: boolean): GameEvent[] {
    const still = this.still();
    // 2v2: the game ends once a whole team is gone
    if (this.teams && this.teams.some((t) => t.every((p) => this.isOut(p)))) {
      this.aborted = kicked;
      this.walkout = !kicked;
      return this.end();
    }
    if (!this.teams && still.length <= 1) {
      this.aborted = kicked || still.length === 0;
      this.walkout = !this.aborted;
      return this.end();
    }
    if (this.turnId !== id) {
      this.turnSeq++;
      return this.still().every((p) => this.legalFor(p).length === 0) ? this.end() : [];
    }
    this.swapOpen = false;
    return this.advance(id);
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    return [...this.winnerIds];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  placeOf(id: string): number | null {
    if (!this.over || this.aborted) return null;
    return this.placeRec[id] ?? null;
  }

  view(meId: string, seated: boolean): MelaView {
    const me = seated && this.inPlay(meId) && this.turnId === meId ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const team = this.teamScores();
    return {
      seats: [...this.order],
      scores: this.scores(),
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: team,
      ownScores: team ? this.ownScores() : null,
      out: this.order.filter((id) => this.isOut(id)),
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places,
      rule: this.rule,
      plots: this.plots.map((p) => ({ ...p })),
      edges: this.edges.map(([a, b]) => [a, b] as [number, number]),
      bonus: { ...this.bonus },
      starter: this.starter,
      turnId: this.over ? null : this.turnId,
      legal: me ? this.legalFor(me) : [],
      canSwap: me ? this.canSwap(me) : false,
      last: this.last ? { ...this.last } : null,
    };
  }
}
