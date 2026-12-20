import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, KhazanaEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  gameOpt,
  KHAZANA_DRIVE,
  KHAZANA_REACH,
  MAX_SEATS,
  type Card,
  type GameConfig,
  type KhazanaMark,
  type KhazanaTip,
  type KhazanaView,
} from '../../types.js';
import { around, dist, inMap, jeepStarts, makeMap, type KhazanaMap } from './map.js';
import { possibleOf, type Seen } from './reason.js';
import { dealTips, poolOf, tipAllows, tipText, type Deal } from './tips.js';

/** with no find after this many full rounds the game ends with no winner */
export const KHAZANA_ROUNDS = 40;

/** maps that deal a fair set of tips, tried per game; the broadest deal wins */
export const KHAZANA_MAPS_TRIED = 4;

/** Khazana's per-account counters (stats.perGame.khazana) */
export type KhazanaTally = { asks: number; digs: number; found: number };

const emptyStats = (): PlayerStats & { tallies: KhazanaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { asks: 0, digs: 0, found: 0 },
});

const ev = (e: KhazanaEvent): GameEvent => ({ kind: 'khazana', ev: e });
const tip = (id: string): KhazanaTip => ({ id, text: tipText(id) });

/** Khazana Khoj: one secret tip each, together they fit one cell; drive, ask rivals about cells, leak after a "no", dig to win */
export class KhazanaGame implements TableGame<Card> {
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
  /** opts.helper: views carry the cells still possible */
  readonly helper: boolean;
  /** opts.tips hard: tips can also say where it is not */
  readonly hard: boolean;
  readonly map!: KhazanaMap;
  /** the tips this map can deal (the view's tipPool) */
  readonly pool!: string[];
  /** each player's secret tip id */
  readonly tipOf: Record<string, string> = {};
  readonly treasure!: number;
  readonly jeeps: Record<string, number> = {};
  readonly marks: KhazanaMark[] = [];
  step: 'act' | 'leak' = 'act';
  starter: string;
  /** turns each player has had (the round cap) */
  readonly turns: Record<string, number> = {};
  /** players who left or were removed, first out first; their tips are public */
  readonly out: string[] = [];
  /** jeeps stuck after a failed dig: they miss their next turn */
  readonly stuck: string[] = [];
  winnerId: string | null = null;
  /** the treasure was dug up */
  found = false;
  /** the game ended because everyone else walked out */
  walkout = false;
  /** the round cap ran out with no find */
  capped = false;
  /** asks, digs and leaks played */
  moves = 0;
  last: KhazanaView['last'] = null;
  /** bumps on every change (the turn timer's key: a leak gets its own time) */
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > MAX_SEATS) throw new GameError(`Khazana Khoj needs 2 to ${MAX_SEATS} players`);
    this.helper = gameOpt<boolean>(config, 'helper') !== false;
    this.hard = gameOpt<string>(config, 'tips') === 'hard';
    this.bots = new Set(botIds);
    // the broadest deal of a few maps that deal at all (broad tips make a longer hunt)
    let best: { map: KhazanaMap; pool: string[]; deal: Deal } | null = null;
    for (let tries = 0, dealt = 0; dealt < KHAZANA_MAPS_TRIED; tries++) {
      if (tries > 500) throw new Error('khazana: no fair deal');
      const map = makeMap(rand);
      const pool = poolOf(map, this.hard);
      const deal = dealTips(map, pool, order.length, rand);
      if (!deal) continue;
      dealt++;
      if (!best || deal.score > best.deal.score) best = { map, pool, deal };
    }
    this.map = best!.map;
    this.pool = best!.pool;
    this.treasure = best!.deal.treasure;
    order.forEach((id, i) => (this.tipOf[id] = best!.deal.tips[i]));
    const starts = jeepStarts(order.length, this.map.terrain, rand);
    order.forEach((id, i) => {
      this.jeeps[id] = starts[i];
      this.turns[id] = 0;
      this.stats.set(id, emptyStats());
    });
    this.turnId = order[rand(order.length)];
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

  seatOf(id: string): number {
    return this.order.indexOf(id);
  }

  /** players still hunting, in seat order */
  active(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  markOf(playerId: string, cell: number): KhazanaMark | undefined {
    return this.marks.find((m) => m.playerId === playerId && m.cell === cell);
  }

  /** what one player may see: their tip, every mark and the public tips */
  seenBy(id: string): Seen {
    const known: Record<string, string> = {};
    for (const p of this.out) if (p !== id) known[p] = this.tipOf[p];
    return {
      map: this.map,
      pool: this.pool,
      me: id,
      myTip: this.tipOf[id],
      seats: this.order,
      active: this.active(),
      marks: this.marks,
      known,
    };
  }

  /** cells this player may leak on: their tip rules the treasure out and they have no mark there yet */
  leakCells(id: string): number[] {
    const out: number[] = [];
    for (let c = 0; c < this.map.terrain.length; c++) if (!tipAllows(this.map, this.tipOf[id], c) && !this.markOf(id, c)) out.push(c);
    return out;
  }

  /** a dig there is allowed: nobody's no mark, and the digger's own tip allows it */
  canDig(id: string, cell: number): boolean {
    return !this.marks.some((m) => m.cell === cell && m.kind === 'no') && tipAllows(this.map, this.tipOf[id], cell);
  }

  /** some ask or dig is open this turn (drive, then within reach) */
  canAct(id: string): boolean {
    const rivals = this.active().filter((p) => p !== id);
    return around(this.jeeps[id], KHAZANA_DRIVE + KHAZANA_REACH).some(
      (c) => rivals.some((r) => !this.markOf(r, c)) || this.canDig(id, c),
    );
  }

  /** Play again: the worst place last game starts */
  startWith(id: string): void {
    if (this.moves > 0 || this.step !== 'act' || !this.order.includes(id) || this.isOut(id)) return;
    this.turnId = id;
    this.starter = id;
  }

  private tally(id: string): KhazanaTally {
    return this.stats.get(id)!.tallies as KhazanaTally;
  }

  private checkTurn(id: string, step: 'act' | 'leak'): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (step === 'act' && this.step === 'leak') throw new GameError('Place your no cube first');
    if (step === 'leak' && this.step !== 'leak') throw new GameError('You place a no cube only after a "no"');
  }

  /** where the jeep ends up (the drive checked, nothing moved yet) */
  private driveTo(id: string, jeep: number | undefined): number {
    const cur = this.jeeps[id];
    if (jeep === undefined || jeep === cur) return cur;
    if (!inMap(jeep)) throw new GameError('Drive to a cell on the map');
    if (dist(cur, jeep) > KHAZANA_DRIVE) throw new GameError(`Your jeep drives at most ${KHAZANA_DRIVE} steps a turn`);
    return jeep;
  }

  private checkReach(from: number, cell: number): void {
    if (!inMap(cell)) throw new GameError('Pick a cell on the map');
    if (dist(from, cell) > KHAZANA_REACH) throw new GameError(`Pick a cell within ${KHAZANA_REACH} steps of your jeep`);
  }

  /** drive (optional), then ask a rival about a cell near the jeep; they answer truthfully with a mark; a "no" means I leak next */
  ask(id: string, cell: number, of: string, jeep?: number, auto = false): GameEvent[] {
    this.checkTurn(id, 'act');
    const from = this.driveTo(id, jeep);
    this.checkReach(from, cell);
    if (of === id || !this.order.includes(of)) throw new GameError('Ask one of your rivals');
    if (this.isOut(of)) throw new GameError("They're out of the game");
    if (this.markOf(of, cell)) throw new GameError('They already have a mark there');
    this.jeeps[id] = from;
    const answer = tipAllows(this.map, this.tipOf[of], cell) ? 'yes' : 'no';
    this.marks.push({ cell, playerId: of, kind: answer });
    this.tally(id).asks++;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'ask', cell, of, answer };
    const events = [ev({ type: 'ask', playerId: id, of, cell, answer, auto })];
    return [...events, ...(answer === 'yes' ? this.endTurn(id) : this.toLeak(id))];
  }

  /** drive (optional), then dig near the jeep: rivals after me in seat order check it; the first whose tip rules it out stops it */
  dig(id: string, cell: number, jeep?: number, auto = false): GameEvent[] {
    this.checkTurn(id, 'act');
    const from = this.driveTo(id, jeep);
    this.checkReach(from, cell);
    if (this.marks.some((m) => m.cell === cell && m.kind === 'no')) throw new GameError('A no cube already rules that cell out');
    if (!tipAllows(this.map, this.tipOf[id], cell)) throw new GameError('Your own tip rules that out');
    this.jeeps[id] = from;
    if (!this.markOf(id, cell)) this.marks.push({ cell, playerId: id, kind: 'yes' });
    this.tally(id).digs++;
    // everyone's tip counts (a leaver's is public), so a dig the tips don't all allow always fails
    let stoppedBy: string | null = null;
    const n = this.order.length;
    for (let k = 1; k < n && stoppedBy === null; k++) {
      const p = this.order[(this.seatOf(id) + k) % n];
      if (!tipAllows(this.map, this.tipOf[p], cell)) {
        stoppedBy = p;
        this.marks.push({ cell, playerId: p, kind: 'no' });
      }
    }
    const found = stoppedBy === null;
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'dig', cell, found, stoppedBy };
    const events = [ev({ type: 'dig', playerId: id, cell, found, stoppedBy, auto })];
    if (!found) {
      // a failed dig: leak, and the jeep is stuck for the next turn
      if (!this.stuck.includes(id)) this.stuck.push(id);
      return [...events, ...this.toLeak(id)];
    }
    this.found = true;
    this.winnerId = id;
    this.tally(id).found++;
    return [...events, ...this.end()];
  }

  /** after a "no": a no cube of my own where my tip rules the treasure out; ends the turn */
  leak(id: string, cell: number, auto = false): GameEvent[] {
    this.checkTurn(id, 'leak');
    if (!inMap(cell)) throw new GameError('Pick a cell on the map');
    if (tipAllows(this.map, this.tipOf[id], cell)) throw new GameError('Your tip allows the treasure there. Pick a cell it rules out');
    if (this.markOf(id, cell)) throw new GameError('You already have a mark there');
    this.marks.push({ cell, playerId: id, kind: 'no' });
    this.moves++;
    this.stepSeq++;
    this.last = { seq: this.moves, playerId: id, auto, type: 'leak', cell };
    return [ev({ type: 'leak', playerId: id, cell, auto }), ...this.endTurn(id)];
  }

  /** a "no" or a failed dig: the leak step, unless no cell is left to leak on */
  private toLeak(id: string): GameEvent[] {
    if (this.leakCells(id).length === 0) return this.endTurn(id);
    this.step = 'leak';
    return [];
  }

  private endTurn(id: string): GameEvent[] {
    this.turns[id]++;
    this.step = 'act';
    this.stepSeq++;
    return this.passTurn(id);
  }

  /** the next player in seat order who can do something; a stuck jeep (or a player with nothing to do) lets the turn go by */
  private passTurn(from: string): GameEvent[] {
    const n = this.order.length;
    const at = this.seatOf(from);
    // twice round: everyone stuck at once misses one turn each, then play goes on
    for (let k = 1; k <= 2 * n; k++) {
      if (this.active().every((p) => this.turns[p] >= KHAZANA_ROUNDS)) break;
      const p = this.order[(at + k) % n];
      if (this.isOut(p)) continue;
      const s = this.stuck.indexOf(p);
      if (s >= 0) {
        this.stuck.splice(s, 1);
        this.turns[p]++;
        continue;
      }
      if (this.canAct(p)) {
        this.turnId = p;
        return [];
      }
      this.turns[p]++;
    }
    // the round cap, or nobody can do anything
    this.capped = true;
    return this.end();
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.step = 'act';
    this.stepSeq++;
    const stayed = this.active().filter((p) => p !== this.winnerId);
    const left = this.out.filter((p) => !this.kicked.has(p));
    this.places = [...(this.winnerId ? [this.winnerId] : []), ...stayed, ...left];
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.unstick(id);
    this.out.push(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already left stays as they were
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.kicked.add(id);
    this.unstick(id);
    this.out.push(id);
    return this.dropOut(id, true);
  }

  private unstick(id: string): void {
    const s = this.stuck.indexOf(id);
    if (s >= 0) this.stuck.splice(s, 1);
  }

  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** out of turns, tip public; one hunter left wins (a kick leaves no fair winner) */
  private dropOut(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    const left = this.active();
    if (left.length <= 1) {
      if (kicked || left.length === 0) this.aborted = true;
      else {
        this.winnerId = left[0];
        this.walkout = true;
      }
      return this.end();
    }
    if (this.turnId !== id) return [];
    // the leaver's turn ends here (a leak step too)
    this.step = 'act';
    return this.passTurn(id);
  }

  winners(): string[] {
    if (this.aborted || !this.over || this.closed || !this.winnerId) return [];
    return [this.winnerId];
  }

  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** the finder 1, everyone still in 2, leavers after them; no find: everyone still in shares 1; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    // closed with only bots playing: those still in share first
    if (this.closed) return this.isOut(id) ? null : 1;
    const gone = this.forfeited.has(id);
    if (!this.winnerId) return gone ? 2 : 1;
    if (id === this.winnerId) return 1;
    if (!gone) return 2;
    return this.active().some((p) => p !== this.winnerId) ? 3 : 2;
  }

  /** the table as one member sees it: only my own tip (and leavers' public tips) until the game is over; watch: no tips at all */
  view(meId: string, seated: boolean, watch = false): KhazanaView {
    const mine = seated && this.order.includes(meId) ? meId : null;
    let tips: Record<string, KhazanaTip> | null = null;
    if (this.over) tips = Object.fromEntries(this.order.map((id) => [id, tip(this.tipOf[id])]));
    else if (!watch && this.out.length > 0) tips = Object.fromEntries(this.out.map((id) => [id, tip(this.tipOf[id])]));
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const hunting = mine !== null && !watch && !this.over && !this.isOut(mine);
    return {
      seats: [...this.order],
      turnId: this.over ? null : this.turnId,
      terrain: [...this.map.terrain],
      forts: [...this.map.forts],
      halts: [...this.map.halts],
      rail: [...this.map.rail],
      // players still hunting
      jeeps: Object.fromEntries(this.active().map((id) => [id, this.jeeps[id]])),
      marks: this.marks.map((m) => ({ ...m })),
      tipPool: this.pool.map(tip),
      myTip: mine && !watch ? tip(this.tipOf[mine]) : null,
      tips,
      step: this.step,
      stuck: [...this.stuck],
      possible: this.helper && hunting ? possibleOf(this.seenBy(mine!)) : null,
      treasure: this.found || this.over ? this.treasure : null,
      last: this.last ? { ...this.last } : null,
      moves: this.moves,
      winner: this.winners()[0] ?? null,
      over: this.over,
      places,
    };
  }
}
