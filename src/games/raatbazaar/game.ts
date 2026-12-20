import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BetResult, GameEvent, PlayerStats, RaatBazaarEvent, TableGame } from '../../tableTypes.js';
import {
  RAAT_LOCK_MS, RAAT_MINUTES, RAAT_RUNNERS, RAAT_SETUP_MINUTES, contestTeamIndex, contestTeamResult, contestTeams, contestTeamTotals, gameOpt, raatDistances, raatNextHop, raatPay,
  type BotLevel, type Card, type GameConfig, type RaatBazaarView, type RaatNode, type RaatRunner, type RaatStall,
} from '../../types.js';
import { decide } from './brain.js';
import { raatMap } from './map.js';

/** Raat Bazaar's per-account counters (stats.perGame.raatbazaar) */
export type RaatTally = { bestScore: number; stalls: number };

/** the pause after a minute's reveal before the next minute counts, the first market's look, the pause between markets */
export const RAAT_REVEAL_MS = 1_000;
export const RAAT_START_MS = 3_000;
export const RAAT_MARKET_MS = 3_500;
/** with every seat locked (standing orders), a minute still lasts this long after it opens */
export const RAAT_MIN_MS = 1_000;

const emptyStats = (): PlayerStats & { tallies: RaatTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { bestScore: 0, stalls: 0 },
});

const ev = (e: RaatBazaarEvent): GameEvent => ({ kind: 'raatbazaar', ev: e });

/** Raat Bazaar: two runners each walk a shared night market; each minute is a lock-in; stalls pay rate x minutes left */
export class RaatBazaarGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2: [seats 0 & 2, seats 1 & 3] (contestTeams); null in solo play */
  readonly teams: [string[], string[]] | null;
  /** 2v2: each seat index's team; null in solo play */
  readonly team: number[] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  /** everyone moves at once: nobody has a turn */
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  /** the game ended because everyone else walked out */
  walkout = false;
  readonly bots: Set<string>;
  readonly advanced: boolean;
  readonly markets: number;
  market = 1;
  minute = 0;
  nodes: RaatNode[] = [];
  lanes: [number, number][] = [];
  stalls: RaatStall[] = [];
  gates: number[] = [];
  runners: RaatRunner[] = [];
  /** standing orders by player, by runner (target junction or null) */
  readonly orders = new Map<string, (number | null)[]>();
  /** pressed Lock (or a stand-in) this minute */
  readonly locked = new Set<string>();
  /** when this minute starts counting (after the last reveal) and when it resolves anyway */
  openAt: number;
  endsAt: number;
  /** a market just closed: the next one opens at this time */
  nextAt: number | null = null;
  /** each bot's planned decision time this minute */
  readonly botPlans = new Map<string, number>();
  /** what each player earned themselves (2v2: their part of the team's pool) */
  readonly scores = new Map<string, number>();
  moves = 0;
  last: RaatBazaarView['last'] = null;
  winnerIds: string[] = [];
  placeMap: Record<string, number> = {};
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    private readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly jitter: () => number = Math.random,
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Raat Bazaar needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.team = contestTeamIndex(config.teams, order.length);
    this.advanced = gameOpt<boolean>(config, 'advanced') === true;
    this.markets = Number(gameOpt<number>(config, 'markets')) === 1 ? 1 : 3;
    for (const id of order) {
      this.stats.set(id, emptyStats());
      this.scores.set(id, 0);
    }
    this.layOut();
    this.openAt = this.now() + RAAT_START_MS;
    this.endsAt = this.openAt + RAAT_LOCK_MS;
    this.planBots();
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

  /** players still in, in seat order */
  still(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  /** the score that ranks a player: 2v2 the team's pooled earnings, else their own */
  scoreOf(id: string): number {
    if (!this.teams) return this.scores.get(id) ?? 0;
    const [a, b] = this.teamScores()!;
    return this.teams[0].includes(id) ? a : b;
  }

  /** 2v2: each team's pooled earnings [seats 0 & 2, seats 1 & 3]; null in solo play */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(Object.fromEntries(this.scores), this.teams) : null;
  }

  private tallyOf(id: string): RaatTally {
    return this.stats.get(id)!.tallies as RaatTally;
  }

  /** a new market: new map, every runner at its gate, no orders */
  private layOut(): void {
    const m = raatMap(this.order.length, this.advanced, this.rand);
    this.nodes = m.nodes;
    this.lanes = m.lanes;
    this.stalls = m.stalls;
    this.gates = m.gates;
    this.minute = 0;
    this.runners = [];
    this.order.forEach((id, seat) => {
      this.orders.set(id, new Array<number | null>(RAAT_RUNNERS).fill(null));
      if (this.isOut(id)) return;
      for (let k = 0; k < RAAT_RUNNERS; k++) this.runners.push({ seat, k, node: m.gates[seat], work: 0 });
    });
    this.locked.clear();
  }

  dist(): number[][] {
    return raatDistances(this.nodes.length, this.lanes);
  }

  /** locked this minute: pressed Lock, or every runner holds a live order */
  isLocked(id: string): boolean {
    return this.locked.has(id) || (this.orders.get(id) ?? []).every((o) => o !== null);
  }

  private planBots(): void {
    this.botPlans.clear();
    for (const id of this.order) if (this.bots.has(id) && this.inPlay(id)) this.botPlans.set(id, this.openAt - RAAT_MIN_MS + 250 + Math.round(this.jitter() * 1_500));
  }

  /** the next timed step: a bot decides, the minute resolves (early once everyone is locked), the next market opens */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over) return null;
    if (this.nextAt !== null) return { at: this.nextAt, run: () => this.nextMarket() };
    const still = this.still();
    let step: { at: number; run: () => GameEvent[] } = still.every((id) => this.isLocked(id))
      ? { at: this.openAt + RAAT_MIN_MS, run: () => this.resolve() }
      : { at: this.endsAt, run: () => this.resolve() };
    for (const [id, at] of this.botPlans) if (at < step.at && this.inPlay(id) && !this.locked.has(id)) step = { at, run: () => this.botAct(id) };
    return step;
  }

  /** a bot sets both runners from its own view and locks */
  private botAct(id: string): GameEvent[] {
    this.botPlans.delete(id);
    if (!this.inPlay(id) || this.nextAt !== null || this.locked.has(id)) return [];
    const level = (this.config.botLevel ?? 'hard') as BotLevel;
    this.orders.set(id, decide(this.view(id, true), id, level, this.jitter));
    this.locked.add(id);
    this.stepSeq++;
    return [ev({ type: 'lock', playerId: id, auto: false })];
  }

  private playable(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.nextAt !== null) throw new GameError('The next market is opening');
  }

  /** sets one runner's standing order (null: stop; its own junction: wait or open the stall there) */
  setOrder(id: string, runner: number, node: number | null): GameEvent[] {
    this.playable(id);
    if (!Number.isInteger(runner) || runner < 0 || runner >= RAAT_RUNNERS) throw new GameError('Pick one of your runners');
    if (node !== null) {
      if (!Number.isInteger(node) || node < 0 || node >= this.nodes.length) throw new GameError('Pick a junction on the map');
      if (this.stalls.some((s) => s.node === node && s.openedBy.length > 0)) throw new GameError('That stall is already open');
    }
    const mine = this.orders.get(id)!;
    const was = this.isLocked(id);
    mine[runner] = node;
    this.stepSeq++;
    return !was && this.isLocked(id) ? [ev({ type: 'lock', playerId: id, auto: false })] : [];
  }

  /** done for this minute (a second lock changes nothing) */
  lock(id: string): GameEvent[] {
    this.playable(id);
    if (this.locked.has(id)) return [];
    const was = this.isLocked(id);
    this.locked.add(id);
    this.stepSeq++;
    return was ? [] : [ev({ type: 'lock', playerId: id, auto: false })];
  }

  /** the minute ends: stand-ins for anyone still choosing, then every runner walks, works or opens at once */
  private resolve(): GameEvent[] {
    const events: GameEvent[] = [];
    for (const id of this.still()) {
      if (this.isLocked(id)) continue;
      // a stand-in: the weakest brain's orders for runners with none; the rest keep theirs
      const pick = decide(this.view(id, true), id, 'normal', this.jitter);
      const mine = this.orders.get(id)!;
      mine.forEach((o, k) => {
        if (o === null) mine[k] = pick[k];
      });
      this.locked.add(id);
      events.push(ev({ type: 'lock', playerId: id, auto: true }));
    }
    const t = this.minute + 1;
    const dist = this.dist();
    const openers = new Map<number, Set<number>>();
    for (const r of this.runners) {
      const to = this.orders.get(this.order[r.seat])?.[r.k] ?? null;
      if (to === null) continue;
      if (r.node === to) {
        const si = this.stalls.findIndex((s) => s.node === to && s.openedBy.length === 0);
        if (si < 0) continue;
        const s = this.stalls[si];
        if (s.setup) r.work++;
        if (!s.setup || r.work >= RAAT_SETUP_MINUTES) openers.set(si, (openers.get(si) ?? new Set()).add(r.seat));
      } else {
        r.node = raatNextHop(dist, this.lanes, r.node, to);
        r.work = 0;
      }
    }
    const opened: { stall: number; seats: string[]; each: number }[] = [];
    for (const [si, seats] of [...openers].sort((a, b) => a[0] - b[0])) {
      const s = this.stalls[si];
      const by = [...seats].sort((a, b) => a - b);
      // 2v2 splits between teams (partners together get it all); a team's share goes to its lower opening seat
      const team = this.team;
      const paidSeats = team ? by.filter((seat, i) => by.findIndex((x) => team[x] === team[seat]) === i) : by;
      const each = Math.floor(raatPay(s.rate, t, s.setup) / paidSeats.length);
      s.openedBy = by;
      s.minute = t;
      s.paid = each;
      const ids = by.map((seat) => this.order[seat]);
      for (const seat of paidSeats) this.scores.set(this.order[seat], this.scores.get(this.order[seat])! + each);
      for (const id of ids) this.tallyOf(id).stalls++;
      opened.push({ stall: si, seats: ids, each });
    }
    // orders to an opened stall clear; work there stops
    const shut = new Set(this.stalls.filter((s) => s.openedBy.length > 0).map((s) => s.node));
    for (const o of this.orders.values()) o.forEach((to, k) => {
      if (to !== null && shut.has(to)) o[k] = null;
    });
    for (const r of this.runners) if (shut.has(r.node)) r.work = 0;
    this.minute = t;
    this.moves++;
    this.stepSeq++;
    this.locked.clear();
    this.last = { market: this.market, minute: t, opened };
    events.push(ev({ type: 'minute', market: this.market, minute: t, opened: opened.map((o) => ({ ...o, seats: [...o.seats] })) }));
    if (t >= RAAT_MINUTES || this.stalls.every((s) => s.openedBy.length > 0)) {
      if (this.market >= this.markets) return [...events, ...this.end()];
      this.nextAt = this.now() + RAAT_MARKET_MS;
      this.botPlans.clear();
      return events;
    }
    this.openAt = this.now() + RAAT_REVEAL_MS;
    this.endsAt = this.openAt + RAAT_LOCK_MS;
    this.planBots();
    return events;
  }

  private nextMarket(): GameEvent[] {
    this.stepSeq++;
    this.market++;
    this.nextAt = null;
    this.layOut();
    this.openAt = this.now() + RAAT_REVEAL_MS;
    this.endsAt = this.openAt + RAAT_LOCK_MS;
    this.planBots();
    return [ev({ type: 'market', market: this.market })];
  }

  /** places: higher score first, ties share; walk-outs below everyone still in; kicked players get none */
  private end(): GameEvent[] {
    this.over = true;
    this.nextAt = null;
    this.botPlans.clear();
    this.stepSeq++;
    if (this.teams) return this.endTeams();
    const sc = (id: string) => this.scores.get(id)!;
    const seat = (id: string) => this.order.indexOf(id);
    const rank = (ids: string[]) => [...ids].sort((a, b) => sc(b) - sc(a) || seat(a) - seat(b));
    const still = rank(this.still());
    const quit = rank(this.order.filter((p) => this.forfeited.has(p)));
    this.places = [...still, ...quit];
    this.placeMap = {};
    const placeIn = (ids: string[], from: number) =>
      ids.forEach((id, i) => {
        this.placeMap[id] = i > 0 && sc(ids[i - 1]) === sc(id) ? this.placeMap[ids[i - 1]] : from + i;
      });
    placeIn(still, 1);
    placeIn(quit, still.length + 1);
    const top = still.length ? sc(still[0]) : 0;
    this.winnerIds = this.aborted || this.closed || still.length === 0 ? [] : still.filter((id) => sc(id) === top);
    for (const id of this.order) this.tallyOf(id).bestScore = sc(id);
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** 2v2: the team with more pooled earnings wins (a team still in beats one that walked out); both partners place 1 */
  private endTeams(): GameEvent[] {
    const teams = this.teams!;
    const out = this.order.filter((p) => this.isOut(p));
    const r = contestTeamResult(teams, this.teamScores()!, out, [...this.kicked]);
    this.winnerIds = this.aborted || this.closed ? [] : r.winnerIds;
    this.placeMap = r.places;
    const won = this.winnerIds;
    const still = this.still();
    this.places = [...won, ...still.filter((p) => !won.includes(p)), ...this.order.filter((p) => this.forfeited.has(p))];
    // best-score counters keep each player's own earnings
    for (const id of this.order) this.tallyOf(id).bestScore = this.scores.get(id)!;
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

  /** the leaver's runners leave the market; their score stays for placing last */
  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    this.botPlans.delete(id);
    const seat = this.order.indexOf(id);
    this.runners = this.runners.filter((r) => r.seat !== seat);
    this.orders.set(id, new Array<number | null>(RAAT_RUNNERS).fill(null));
    this.locked.delete(id);
    const still = this.still();
    // 2v2: the game ends once a team has nobody still in (the partner plays on alone)
    const ended = this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : still.length <= 1;
    if (ended) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || still.length === 0;
      this.walkout = !this.aborted;
      return this.end();
    }
    return [];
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
    return this.placeMap[id] ?? null;
  }

  /** what one member sees: the whole market, every runner, and only their own seat's orders */
  view(meId: string, seated: boolean): RaatBazaarView {
    const me = seated && this.order.includes(meId) && !this.isOut(meId) ? meId : null;
    const open = !this.over && this.nextAt === null;
    return {
      seats: [...this.order],
      scores: Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])),
      out: this.order.filter((id) => this.isOut(id)),
      moves: this.moves,
      over: this.over,
      winnerIds: this.winners(),
      places: this.over && !this.aborted ? { ...this.placeMap } : {},
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: this.teams ? Object.fromEntries(this.order.map((id) => [id, this.scores.get(id)!])) : null,
      advanced: this.advanced,
      market: this.market,
      markets: this.markets,
      nodes: this.nodes.map((n) => ({ ...n })),
      lanes: this.lanes.map(([a, b]) => [a, b] as [number, number]),
      stalls: this.stalls.map((s) => ({ ...s, openedBy: [...s.openedBy] })),
      gates: [...this.gates],
      runners: this.runners.map((r) => ({ ...r })),
      minute: this.minute,
      minutes: RAAT_MINUTES,
      lock: { locked: open ? this.still().filter((id) => this.isLocked(id)) : [], endsAt: open ? this.endsAt : null, now: this.now() },
      myOrders: me ? [...this.orders.get(me)!] : null,
      last: this.last ? { ...this.last, opened: this.last.opened.map((o) => ({ ...o, seats: [...o.seats] })) } : null,
    };
  }
}
