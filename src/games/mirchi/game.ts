import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, MirchiEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  contestMate, contestTeamIndex, contestTeamResult, contestTeams, contestTeamTotals, gridNear8, mirchiField, mirchiReach,
  MIRCHI_BURN_PAY, MIRCHI_BURNT, MIRCHI_CARRY, MIRCHI_CLOSED, MIRCHI_DIGGERS, MIRCHI_GOLD, MIRCHI_GOLD_YIELD, MIRCHI_LOCK_MS,
  MIRCHI_NEUTRAL, MIRCHI_PLANT, MIRCHI_PLANT_MS, MIRCHI_ROUNDS, MIRCHI_SPARES,
  type Card, type GameConfig, type MirchiDigger, type MirchiOrder, type MirchiView,
} from '../../types.js';

/** Mirchi Maidan's per-account counters (stats.perGame.mirchi) */
export type MirchiTally = { banked: number; burns: number; burnPays: number; bestScore: number };

/** hidden[] code: no chilli (-1 is a neutral chilli, 0.. the planter's seat) */
export const NO_CHILLI = -2;

const emptyStats = (): PlayerStats & { tallies: MirchiTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { banked: 0, burns: 0, burnPays: 0, bestScore: 0 },
});

const ev = (e: MirchiEvent): GameEvent => ({ kind: 'mirchi', ev: e });

const copyOrder = (o: MirchiOrder): MirchiOrder => ({ ...o });
/** what rivals see of an order: a pickup or a plant looks like a wait */
export const publicOrder = (o: MirchiOrder): MirchiOrder => (o.kind === 'pickup' || o.kind === 'plant' ? { kind: 'wait' } : copyOrder(o));

/** Mirchi Maidan: plant chillies at once, then lock-in rounds with diggers that dig, carry and bank crop */
export class MirchiGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2 (config.teams, 4 players): [seats 0 & 2, seats 1 & 3]; null otherwise */
  readonly teams: [string[], string[]] | null;
  /** 2v2: each seat index's team; null otherwise */
  readonly team: number[] | null;
  /** 2v2 once over: the winning team's players still in (a tie: everyone still in) */
  teamWinners: string[] = [];
  /** 2v2 once over: 1 the winning team, 2 the other (kicked players none) */
  placeRec: Record<string, number> = {};
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  walkout = false;
  readonly bots: Set<string>;
  readonly size: number;
  readonly homeRow: number;
  readonly centre: number[];
  readonly per: number;
  /** per cell: NO_CHILLI, -1 neutral, or the planter's seat */
  hidden: number[];
  /** per cell: MIRCHI_CLOSED, MIRCHI_BURNT or the number shown */
  open: number[];
  gold: boolean[];
  burnt: { cell: number; planter: number }[] = [];
  dropped: { cell: number; baskets: number }[] = [];
  /** seat by seat, digger k inside */
  diggers: MirchiDigger[];
  /** by digger index: holds a spare chilli */
  holding: boolean[];
  spares: Record<string, number>;
  sniffLeft: string[];
  sniffed: Record<string, { cell: number; chilli: boolean }[]>;
  phase: 'plant' | 'play' | 'over' = 'plant';
  /** 1-based round of the play phase (0 while planting) */
  round = 0;
  readonly rounds = MIRCHI_ROUNDS;
  /** this step's locks: plant cells or round orders */
  plantLocks: Record<string, number[]> = {};
  locks: Record<string, MirchiOrder[]> = {};
  /** a seat's orders set so far this round (Pair up: each partner sets a digger) */
  drafts: Record<string, MirchiOrder[]> = {};
  /** seats whose lock this step was a stand-in */
  autoLocked: string[] = [];
  /** when the open step resolves anyway */
  endsAt: number | null;
  /** each player's own points (banked + burn pays); 2v2 the team's score is both partners' added */
  readonly scores: Record<string, number>;
  readonly out: string[] = [];
  moves = 0;
  last: MirchiView['last'] = null;
  /** bumps on every change (the driver's timer key) */
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Mirchi Maidan needs 2 to 5 players');
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    const n = order.length;
    const f = mirchiField(n);
    this.size = f.size;
    this.homeRow = f.homeRow;
    this.centre = f.centre;
    this.per = MIRCHI_DIGGERS[n] ?? 2;
    const cells = f.size * f.size;
    this.hidden = new Array(cells).fill(NO_CHILLI);
    this.open = new Array(cells).fill(MIRCHI_CLOSED);
    this.gold = this.placeGold(MIRCHI_GOLD[n] ?? 4);
    this.diggers = f.starts.flatMap((cs, seat) => cs.map((cell, k) => ({ seat, k, cell, carry: 0, home: cell })));
    this.holding = this.diggers.map(() => false);
    this.spares = Object.fromEntries(order.map((id) => [id, MIRCHI_SPARES]));
    this.sniffLeft = [...order];
    this.sniffed = Object.fromEntries(order.map((id) => [id, []]));
    this.scores = Object.fromEntries(order.map((id) => [id, 0]));
    this.teams = contestTeams(order, config.teams);
    this.team = contestTeamIndex(config.teams, n);
    this.endsAt = Date.now() + MIRCHI_PLANT_MS;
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

  /** 2v2: the partner's seat index of a seat; -1 otherwise */
  mateSeat(seat: number): number {
    return this.teams && seat >= 0 ? contestMate(seat) : -1;
  }

  /** 2v2: each team's pooled points; null otherwise */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(this.scores, this.teams) : null;
  }

  /** what the table counts for a player: 2v2 their team's pooled points (one basket), else their own */
  scoreOf(id: string): number {
    const ts = this.teamScores();
    const s = this.order.indexOf(id);
    return ts && this.team && s >= 0 ? ts[this.team[s]] : (this.scores[id] ?? 0);
  }

  rowOf(cell: number): number {
    return Math.floor(cell / this.size);
  }

  inField(cell: unknown): cell is number {
    return Number.isInteger(cell) && (cell as number) >= 0 && (cell as number) < this.open.length;
  }

  /** cells a chilli may go: not the home row, the centre or a gold cell, still closed */
  plantable(cell: number): boolean {
    return this.inField(cell) && this.rowOf(cell) !== this.homeRow && !this.centre.includes(cell) && !this.gold[cell] && this.open[cell] === MIRCHI_CLOSED;
  }

  /** gold cells: away from the home row and the centre, never touching each other */
  private placeGold(count: number): boolean[] {
    const s = this.size;
    const gold: boolean[] = new Array(s * s).fill(false);
    const ok = (i: number) => this.rowOf(i) < this.homeRow - 1 && !this.centre.includes(i) && !gold[i] && gridNear8(s, i).every((j) => !gold[j]);
    for (let placed = 0, tries = 0; placed < count && tries < 5000; tries++) {
      const i = this.rand(s * s);
      if (!ok(i)) continue;
      gold[i] = true;
      placed++;
    }
    return gold;
  }

  diggersOf(id: string): MirchiDigger[] {
    const seat = this.order.indexOf(id);
    return this.diggers.filter((d) => d.seat === seat);
  }

  /** chillies touching a cell now: hidden ones and burnt ones */
  countAround(cell: number): number {
    return gridNear8(this.size, cell).filter((j) => this.hidden[j] !== NO_CHILLI || this.open[j] === MIRCHI_BURNT).length;
  }

  /** opens a safe closed cell with its number; a 0 opens its closed neighbours too (never gold cells) */
  openCell(cell: number): void {
    const stack = [cell];
    while (stack.length) {
      const i = stack.pop()!;
      if (this.open[i] !== MIRCHI_CLOSED || this.hidden[i] !== NO_CHILLI) continue;
      this.open[i] = this.countAround(i);
      if (this.open[i] !== 0) continue;
      for (const j of gridNear8(this.size, i)) if (this.open[j] === MIRCHI_CLOSED && !this.gold[j] && this.hidden[j] === NO_CHILLI) stack.push(j);
    }
  }

  private checkSeat(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
  }

  /** seats still in that have not locked this step */
  waiting(): string[] {
    const locked = this.phase === 'plant' ? this.plantLocks : this.locks;
    return this.alive().filter((id) => !locked[id]);
  }

  /** the opening plant: exactly MIRCHI_PLANT closed cells, not home row, centre or gold */
  plant(id: string, cells: number[], auto = false): GameEvent[] {
    this.checkSeat(id);
    if (this.phase !== 'plant') throw new GameError('Planting is over');
    if (this.plantLocks[id]) throw new GameError('Already locked');
    const need = MIRCHI_PLANT[this.order.length] ?? 4;
    if (!Array.isArray(cells) || cells.length !== need) throw new GameError(`Plant exactly ${need} chillies`);
    if (new Set(cells).size !== cells.length) throw new GameError('Pick different cells');
    if (!cells.every((c) => this.plantable(c))) throw new GameError("A chilli can't go there");
    this.plantLocks[id] = [...cells];
    return this.locked(id, auto);
  }

  /** why one digger's order can't be played, or null */
  orderError(id: string, k: number, o: MirchiOrder): string | null {
    const seat = this.order.indexOf(id);
    const d = this.diggers.find((x) => x.seat === seat && x.k === k);
    if (!d || !o || typeof o !== 'object') return 'Invalid move';
    const i = this.diggers.indexOf(d);
    const near = gridNear8(this.size, d.cell);
    switch (o.kind) {
      case 'wait':
        return null;
      case 'walk':
        return this.inField(o.to) && mirchiReach(this.size, this.open, d.cell).includes(o.to) ? null : "Your digger can't walk there";
      case 'dig':
        return this.inField(o.cell) && near.includes(o.cell) && this.open[o.cell] === MIRCHI_CLOSED ? null : 'Dig a closed cell next to your digger';
      case 'pickup':
        if (this.rowOf(d.cell) !== this.homeRow) return 'Pick up a spare on the home row';
        if (this.holding[i]) return 'This digger already holds a chilli';
        return (this.spares[id] ?? 0) > 0 ? null : 'No spare chillies left';
      case 'plant':
        if (!this.holding[i]) return 'This digger holds no chilli';
        return near.includes(o.cell) && this.plantable(o.cell) ? null : "A chilli can't go there";
      case 'sniff':
        return this.sniffLeft.includes(id) ? null : 'Your sniff is used up';
      default:
        return 'Invalid move';
    }
  }

  private checkOrders(id: string, orders: MirchiOrder[]): void {
    if (!Array.isArray(orders) || orders.length !== this.per) throw new GameError('Give every digger an order');
    orders.forEach((o, k) => {
      const why = this.orderError(id, k, o);
      if (why) throw new GameError(why);
    });
    if (orders.filter((o) => o.kind === 'sniff').length > 1) throw new GameError('One sniff a game');
    if (orders.filter((o) => o.kind === 'pickup').length > (this.spares[id] ?? 0)) throw new GameError('No spare chillies left');
  }

  private checkRound(id: string): void {
    this.checkSeat(id);
    if (this.phase !== 'play') throw new GameError('Plant your chillies first');
    if (this.locks[id]) throw new GameError('Already locked');
  }

  /** one digger's order, not locked yet (my seat sees it) */
  set(id: string, k: number, o: MirchiOrder): GameEvent[] {
    this.checkRound(id);
    if (!Number.isInteger(k) || k < 0 || k >= this.per) throw new GameError('Invalid move');
    const why = this.orderError(id, k, o);
    if (why) throw new GameError(why);
    const draft = this.draftOf(id);
    draft[k] = copyOrder(o);
    this.drafts[id] = draft;
    this.stepSeq++;
    return [];
  }

  draftOf(id: string): MirchiOrder[] {
    return Array.from({ length: this.per }, (_, k) => copyOrder(this.drafts[id]?.[k] ?? { kind: 'wait' }));
  }

  /** locks my seat's orders this round: the given orders, else the ones set so far (unset diggers wait) */
  lock(id: string, orders?: MirchiOrder[], auto = false): GameEvent[] {
    this.checkRound(id);
    const all = orders ?? this.draftOf(id);
    this.checkOrders(id, all);
    this.locks[id] = all.map(copyOrder);
    return this.locked(id, auto);
  }

  private locked(id: string, auto: boolean): GameEvent[] {
    this.stepSeq++;
    if (auto) this.autoLocked.push(id);
    const out = [ev({ type: 'lock', playerId: id, auto })];
    if (this.waiting().length > 0) return out;
    return [...out, ...(this.phase === 'plant' ? this.resolvePlant() : this.resolveRound())];
  }

  /** a random free cell a chilli may go */
  private freeCell(taken: Set<number>): number {
    const free: number[] = [];
    for (let i = 0; i < this.open.length; i++) if (this.plantable(i) && this.hidden[i] === NO_CHILLI && !taken.has(i)) free.push(i);
    return free.length ? free[this.rand(free.length)] : -1;
  }

  /** everyone's plant shows at once: clashes move, neutrals join, the home row and the centre open */
  private resolvePlant(): GameEvent[] {
    const picks = this.alive().flatMap((id) => (this.plantLocks[id] ?? []).map((cell) => ({ seat: this.order.indexOf(id), cell })));
    const count = new Map<number, number>();
    for (const p of picks) count.set(p.cell, (count.get(p.cell) ?? 0) + 1);
    const taken = new Set(picks.map((p) => p.cell));
    for (const p of picks) {
      const cell = count.get(p.cell)! > 1 ? this.freeCell(taken) : p.cell;
      if (cell < 0) continue;
      taken.add(cell);
      this.hidden[cell] = p.seat;
    }
    for (let k = 0; k < (MIRCHI_NEUTRAL[this.order.length] ?? 4); k++) {
      const cell = this.freeCell(taken);
      if (cell >= 0) this.hidden[cell] = -1;
    }
    for (let c = 0; c < this.size; c++) this.openCell(this.homeRow * this.size + c);
    for (const c of this.centre) this.openCell(c);
    this.plantLocks = {};
    this.moves++;
    this.phase = 'play';
    this.round = 1;
    this.openStep();
    return [ev({ type: 'planted' })];
  }

  private openStep(): void {
    this.locks = {};
    this.drafts = {};
    this.autoLocked = [];
    this.endsAt = Date.now() + MIRCHI_LOCK_MS;
    this.stepSeq++;
  }

  private tally(id: string): MirchiTally {
    return this.stats.get(id)!.tallies as MirchiTally;
  }

  private dropAt(cell: number, baskets: number): void {
    if (baskets <= 0) return;
    const pile = this.dropped.find((p) => p.cell === cell);
    if (pile) pile.baskets += baskets;
    else this.dropped.push({ cell, baskets });
  }

  /** every seat's orders play out at once: plants and pickups, then digs, then walks, then dropped baskets and banking */
  private resolveRound(): GameEvent[] {
    const alive = this.alive();
    const orderOf = (d: MirchiDigger): MirchiOrder => this.locks[this.order[d.seat]]?.[d.k] ?? { kind: 'wait' };
    const acting = this.diggers.filter((d) => alive.includes(this.order[d.seat]));
    const digCells = new Set(acting.flatMap((d) => {
      const o = orderOf(d);
      return o.kind === 'dig' ? [o.cell] : [];
    }));
    // 1. pickups, plants and sniffs (secret)
    for (const d of acting) {
      const o = orderOf(d);
      const id = this.order[d.seat];
      const i = this.diggers.indexOf(d);
      if (o.kind === 'pickup' && !this.holding[i] && this.spares[id] > 0) {
        this.holding[i] = true;
        this.spares[id]--;
      } else if (o.kind === 'plant' && this.holding[i] && this.hidden[o.cell] === NO_CHILLI && !digCells.has(o.cell) && this.plantable(o.cell)) {
        this.hidden[o.cell] = d.seat;
        this.holding[i] = false;
      }
    }
    for (const d of acting) {
      const id = this.order[d.seat];
      if (orderOf(d).kind !== 'sniff' || !this.sniffLeft.includes(id)) continue;
      this.sniffLeft = this.sniffLeft.filter((p) => p !== id);
      const read = gridNear8(this.size, d.cell).filter((j) => this.open[j] === MIRCHI_CLOSED).map((cell) => ({ cell, chilli: this.hidden[cell] !== NO_CHILLI }));
      const keep = (this.sniffed[id] ?? []).filter((s) => !read.some((r) => r.cell === s.cell));
      this.sniffed[id] = [...keep, ...read];
    }
    // 2. digs: every digger on one cell counts
    const burns: { seat: number; k: number; cell: number; planter: number }[] = [];
    const burntNow = new Set<MirchiDigger>();
    for (const cell of [...digCells].sort((a, b) => a - b)) {
      const on = acting.filter((d) => {
        const o = orderOf(d);
        return o.kind === 'dig' && o.cell === cell;
      });
      const planter = this.hidden[cell];
      if (planter !== NO_CHILLI) {
        for (const d of on) {
          const id = this.order[d.seat];
          this.dropAt(d.cell, d.carry);
          d.carry = 0;
          d.cell = d.home;
          burntNow.add(d);
          burns.push({ seat: d.seat, k: d.k, cell, planter });
          this.tally(id).burns++;
          const owner = planter >= 0 ? this.order[planter] : null;
          // the pay goes to a rival planter only (2v2: on the other team)
          const rival = this.team ? planter >= 0 && this.team[planter] !== this.team[d.seat] : planter !== d.seat;
          if (owner && rival && !this.isOut(owner)) {
            this.scores[owner] += MIRCHI_BURN_PAY;
            this.tally(owner).burnPays++;
          }
        }
        this.hidden[cell] = NO_CHILLI;
        this.open[cell] = MIRCHI_BURNT;
        this.burnt.push({ cell, planter });
      } else {
        const gain = this.gold[cell] ? MIRCHI_GOLD_YIELD : 1;
        for (const d of on) d.carry = Math.min(MIRCHI_CARRY, d.carry + gain);
        this.openCell(cell);
      }
    }
    // 3. walks
    for (const d of acting) {
      const o = orderOf(d);
      if (o.kind === 'walk' && !burntNow.has(d)) d.cell = o.to;
    }
    // 4. dropped baskets, then banking on the home row
    for (const d of acting) {
      if (burntNow.has(d)) continue;
      const pile = this.dropped.find((p) => p.cell === d.cell);
      if (!pile) continue;
      const take = Math.min(pile.baskets, MIRCHI_CARRY - d.carry);
      d.carry += take;
      pile.baskets -= take;
    }
    this.dropped = this.dropped.filter((p) => p.baskets > 0);
    const banked: Record<string, number> = {};
    for (const d of acting) {
      if (this.rowOf(d.cell) !== this.homeRow || d.carry === 0) continue;
      const id = this.order[d.seat];
      banked[id] = (banked[id] ?? 0) + d.carry;
      this.scores[id] += d.carry;
      this.tally(id).banked += d.carry;
      d.carry = 0;
    }
    const orders: Record<string, MirchiOrder[]> = {};
    for (const id of alive) orders[id] = (this.locks[id] ?? []).map(publicOrder);
    const round = this.round;
    this.last = { round, orders, burns, banked };
    this.moves++;
    const out: GameEvent[] = [ev({ type: 'reveal', round, burns: burns.map((b) => ({ ...b })), banked: { ...banked } })];
    if (this.round >= this.rounds) return [...out, ...this.end()];
    this.round++;
    this.openStep();
    return out;
  }

  /** the deadline: seats still choosing get their stand-in (`standIn` gives the payload), then the step resolves */
  timeUp(standIn: (id: string) => MirchiOrder[] | number[]): GameEvent[] {
    if (this.over) return [];
    const out: GameEvent[] = [];
    for (const id of this.waiting()) {
      if (this.over) break;
      const pick = standIn(id);
      out.push(...(this.phase === 'plant' ? this.plant(id, pick as number[], true) : this.lock(id, pick as MirchiOrder[], true)));
    }
    return out;
  }

  private end(): GameEvent[] {
    this.over = true;
    this.phase = 'over';
    this.endsAt = null;
    this.stepSeq++;
    const still = this.alive().sort((a, b) => this.scores[b] - this.scores[a]);
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...still, ...gone];
    if (this.teams) {
      // 2v2: the team with more pooled points wins together; a team with nobody left loses
      const r = contestTeamResult(this.teams, this.teamScores()!, this.out, [...this.kicked]);
      this.teamWinners = this.aborted || this.closed ? [] : r.winnerIds;
      this.placeRec = r.places;
      this.places = [...r.winnerIds, ...still.filter((p) => !r.winnerIds.includes(p)), ...gone];
    }
    for (const p of still) {
      const t = this.tally(p);
      t.bestScore = Math.max(t.bestScore, this.scores[p]);
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.out.push(id);
    return this.dropOut(false);
  }

  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.out.push(id);
    return this.dropOut(true);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  private dropOut(kicked: boolean): GameEvent[] {
    this.stepSeq++;
    const left = this.alive();
    // 2v2: the game ends once a whole team is gone
    const done = this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : left.length <= 1;
    if (done) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    // the step waited only on the leaver
    if (this.waiting().length === 0) return this.phase === 'plant' ? this.resolvePlant() : this.resolveRound();
    return [];
  }

  /** the most points among those still in; ties share */
  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    if (this.teams) return [...this.teamWinners];
    const still = this.alive();
    const best = Math.max(...still.map((p) => this.scores[p]));
    return still.filter((p) => this.scores[p] === best);
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** once over: those still in by points (equal points share a place), then the leavers, the later out ranks better */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.teams) return this.placeRec[id] ?? null;
    const still = this.alive();
    if (still.includes(id)) return 1 + still.filter((p) => this.scores[p] > this.scores[id]).length;
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  /** the table as `meId` sees it: their own chillies, spares, sniffs and orders only (2v2: also the partner's chillies once planted; watchers: none) */
  view(meId: string, seated = true): MirchiView {
    const seat = seated ? this.order.indexOf(meId) : -1;
    const me = seat >= 0 ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const locked = this.phase === 'plant' ? Object.keys(this.plantLocks) : Object.keys(this.locks);
    const myChillies = !me ? [] : this.phase === 'plant' ? [...(this.plantLocks[me] ?? [])] : this.hidden.flatMap((h, i) => (h === seat ? [i] : []));
    const mate = me ? this.mateSeat(seat) : -1;
    return {
      seats: [...this.order],
      scores: Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])),
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: this.teams ? { ...this.scores } : null,
      out: [...this.out],
      moves: this.moves,
      over: this.over,
      winnerIds: this.over ? this.winners() : [],
      places,
      size: this.size,
      homeRow: this.homeRow,
      phase: this.phase,
      open: [...this.open],
      gold: [...this.gold],
      burnt: this.burnt.map((b) => ({ ...b })),
      dropped: this.dropped.map((p) => ({ ...p })),
      diggers: this.diggers.map((d) => ({ ...d })),
      sniffLeft: [...this.sniffLeft],
      round: this.round,
      rounds: this.rounds,
      lock: { locked: this.order.filter((id) => locked.includes(id)), endsAt: this.over ? null : this.endsAt, now: Date.now() },
      myChillies,
      myHolding: me ? this.diggers.filter((d) => d.seat === seat).map((d) => this.holding[this.diggers.indexOf(d)]) : [],
      mySpares: me ? (this.spares[me] ?? 0) : 0,
      mySniffed: me ? (this.sniffed[me] ?? []).filter((s) => this.open[s.cell] === MIRCHI_CLOSED).map((s) => ({ ...s })) : [],
      partnerChillies: mate >= 0 && this.phase !== 'plant' ? this.hidden.flatMap((h, i) => (h === mate ? [i] : [])) : null,
      myDraft: me && this.phase === 'play' ? this.draftOf(me) : null,
      myLock: me && this.locks[me] ? this.locks[me].map(copyOrder) : null,
      last: this.last
        ? {
            round: this.last.round,
            orders: Object.fromEntries(Object.entries(this.last.orders).map(([id, os]) => [id, os.map(copyOrder)])),
            burns: this.last.burns.map((b) => ({ ...b })),
            banked: { ...this.last.banked },
          }
        : null,
    };
  }
}
