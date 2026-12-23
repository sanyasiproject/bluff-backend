import { gauss, secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, DartsEvent, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import { standingsOf } from '../../standings.js';
import { COIN_TEXT, dartScore, DARTS_PER_TURN, gameOpt, PARTY_COLORS_8, type Card, type DartsBullOff, type DartThrow, type DartsView, type GameConfig } from '../../types.js';

/** Darts' per-account counters (stats.perGame.darts) */
export type DartsTally = { t180: number; bulls: number; checkouts: number };

/** extra shake the server adds to a person's throw: none, the sweep aim is the skill (bots aim with their own noise) */
export const DART_SHAKE = 0;
/** how long the board shows a finished turn's darts before the next player steps up (ms) */
export const DARTS_TURN_PAUSE_MS = 1_600;
/** a bot's pause before each dart (ms: from, plus up to) */
const BOT_PACE = [1_100, 700] as const;
/** from this many players a round of turns would drag: a shorter pause between turns and quicker bots */
export const DARTS_BIG_TABLE = 6;
export const DARTS_BIG_PAUSE_MS = 1_100;
const BOT_PACE_BIG = [800, 500] as const;
/** the pause after a poor dart its thrower can pay to throw again, so there's time to decide (ms) */
export const DARTS_AGAIN_PAUSE_MS = 4_000;
/** a dart that scored this or less is a poor one (a bust too) */
export const DARTS_POOR_SCORE = 10;
/** a turn's poor last dart is on offer only this close to zero (one dart could win), so early darts keep nobody waiting */
export const DARTS_AGAIN_FROM = 60;
/** and only until its thrower let this many of those offers run out */
export const DARTS_AGAIN_ASKS = 2;
/** the app is told this much less than the real time left, so a slow phone is never late (ms) */
export const DARTS_AGAIN_SPARE_MS = 700;

const emptyStats = (): PlayerStats & { tallies: DartsTally } => ({
  bluffs: 0,
  caught: 0,
  goodCalls: 0,
  wrongCalls: 0,
  pickedUp: 0,
  plays: 0,
  chances: 0,
  tallies: { t180: 0, bulls: 0, checkouts: 0 },
});

const ev = (e: DartsEvent): GameEvent => ({ kind: 'darts', ev: e });

/** Darts 301 / 501: 1–3 darts a turn (the host's pick), count down to exactly 0; below 0 is a bust; fair rounds end in bull-offs; no cards */
export class DartsGame implements TableGame<Card> {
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
  readonly start: 301 | 501;
  readonly bots: Set<string>;
  readonly left = new Map<string, number>();
  thrown: DartThrow[] = [];
  turnStart: number;
  last: DartThrow | null = null;
  /** the turn's darts are done (3 thrown, bust or out): the board shows them, then the next player steps up */
  turnDone = false;
  /** darts so far (last.seq) */
  seq = 0;
  /** goes up with every dart and turn change: drivers key their timers on it */
  stepSeq = 0;
  /** a bot's pause before its next dart (ms at speed 1) */
  botPaceMs: number = BOT_PACE[0];
  /** darts a turn (opts.darts) */
  readonly perTurn: number;
  /** the random first seat: every round starts there, or at the next seat still in play */
  starter: string;
  /** the turn round, from 1 */
  round = 1;
  /** this round's throwers in seat order from its first seat */
  roundOrder: string[] = [];
  /** who has had their turn this round */
  played = new Set<string>();
  /** hit zero this round, placed when it ends */
  waiting: string[] = [];
  /** players who hit zero in the same round, throwing one dart each at the bull */
  bullOff: DartsBullOff | null = null;
  /** groups still to place after the bull-off on now, best places first (round: their next bull-off round) */
  bullQueue: { ids: string[]; round: number }[] = [];
  /** players a bull-off placed: true for its winner (the announcer's line) */
  bullPlaced = new Map<string, boolean>();
  /** seats with someone who can pay to throw a dart again */
  buyers = new Set<string>();
  /** seats that threw a dart again (once a game) */
  rethrown = new Set<string>();
  /** offers at a turn's end each seat let run out (missing in older saves) */
  unused?: Map<string, number>;
  /** the last dart while it can still be taken back. doneAt: when it ended the turn; timed: it was on offer in this pause, so the pause counts from doneAt */
  undo: { id: string; doneAt: number | null; timed: boolean } | null = null;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly jitter: () => number = Math.random,
  ) {
    if (order.length < 2 || order.length > PARTY_COLORS_8.length) throw new GameError(`Darts needs 2 to ${PARTY_COLORS_8.length} players`);
    this.start = gameOpt<number>(config, 'start') === 501 ? 501 : 301;
    const darts = gameOpt<number>(config, 'darts');
    this.perTurn = darts === 2 || darts === 3 ? darts : 1;
    this.bots = new Set(botIds);
    for (const id of order) {
      this.left.set(id, this.start);
      this.stats.set(id, emptyStats());
    }
    this.starter = order[rand(order.length)];
    this.beginRound();
    this.turnId = this.roundOrder[0];
    this.turnStart = this.start;
    this.paceBot();
  }

  /** a game saved before fair rounds: the old three darts a turn, rounds counted from the player on turn */
  static revive(g: DartsGame): void {
    // a game saved before darts could be thrown again
    g.buyers ??= new Set();
    g.rethrown ??= new Set();
    g.undo ??= null;
    if (g.perTurn !== undefined) return;
    Object.assign(g, { perTurn: DARTS_PER_TURN, starter: g.turnId ?? g.order[0], round: 1, waiting: [], bullOff: null, bullQueue: [], bullPlaced: new Map() });
    g.beginRound();
    if (g.turnDone && g.turnId) g.played.add(g.turnId);
  }

  hand(_id: string): Card[] {
    return [];
  }

  handValueOf(id: string): number {
    return this.left.get(id) ?? 0;
  }

  isOut(id: string): boolean {
    return this.kicked.has(id) || this.forfeited.has(id);
  }

  inPlay(id: string): boolean {
    return this.order.includes(id) && !this.isOut(id) && !this.places.includes(id);
  }

  /** still taking turns: in play and not waiting on a zero */
  private takesTurns(id: string): boolean {
    return this.inPlay(id) && !this.waiting.includes(id);
  }

  private tallyOf(id: string): DartsTally {
    return this.stats.get(id)!.tallies as DartsTally;
  }

  /** a dart aimed at (x, y): the hand's shake moves it a little, then it scores. standIn: the turn timer or a bot threw it for them */
  throw(id: string, x: number, y: number, shake = DART_SHAKE, standIn = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (this.turnDone) throw new GameError('Wait for the next turn');
    const hx = x + gauss(this.jitter) * shake;
    const hy = y + gauss(this.jitter) * shake;
    const hit = dartScore(hx, hy);
    this.undo = null;
    if (this.bullOff) return this.bullDart(id, hx, hy, hit);
    const before = this.left.get(id)!;
    const after = before - hit.score;
    const bust = after < 0;
    this.seq++;
    this.stepSeq++;
    const dart: DartThrow = { seq: this.seq, playerId: id, x: round3(hx), y: round3(hy), ...hit, dart: this.thrown.length + 1, bust };
    this.thrown.push(dart);
    this.last = dart;
    if (hit.ring === 'bull') this.tallyOf(id).bulls++;
    const turnTotal = this.thrown.reduce((s, d) => s + d.score, 0);
    const events: GameEvent[] = [ev({ type: 'throw', dart: { ...dart }, turnTotal })];
    this.paceBot();
    if (!standIn && !this.bots.has(id)) this.undo = { id, doneAt: null, timed: false };
    if (bust) {
      this.left.set(id, this.turnStart);
      return [...events, ...this.endTurn(id, turnTotal, true, false)];
    }
    this.left.set(id, after);
    if (after === 0) {
      // a winning dart stays
      this.undo = null;
      this.tallyOf(id).checkouts++;
      return [...events, ...this.endTurn(id, turnTotal, false, true)];
    }
    if (this.thrown.length >= this.perTurn) return [...events, ...this.endTurn(id, turnTotal, false, false)];
    return events;
  }

  /** a bull-off dart: only how far from the centre it lands counts; scores stay as they are */
  private bullDart(id: string, hx: number, hy: number, hit: ReturnType<typeof dartScore>): GameEvent[] {
    this.seq++;
    this.stepSeq++;
    const x = round3(hx);
    const y = round3(hy);
    const dart: DartThrow = { seq: this.seq, playerId: id, x, y, ...hit, dart: 1, bust: false, dist: round3(Math.hypot(x, y)) };
    this.bullOff!.thrown.push(dart);
    this.thrown = [dart];
    this.last = dart;
    this.turnDone = true;
    this.paceBot();
    return [ev({ type: 'throw', dart: { ...dart }, turnTotal: 0 }), ...this.settle()];
  }

  private endTurn(id: string, total: number, bust: boolean, out: boolean): GameEvent[] {
    this.turnDone = true;
    this.played.add(id);
    const t180 = !bust && this.thrown.length === DARTS_PER_TURN && total === 180;
    if (t180) this.tallyOf(id).t180++;
    // zero waits for the round to finish, so everyone gets as many turns
    if (out) this.waiting.push(id);
    // after a good last dart the pause is too short to decide, so it stays
    if (!this.poorDart()) this.undo = null;
    if (this.undo) Object.assign(this.undo, { doneAt: Date.now(), timed: this.canUndo() });
    return [ev({ type: 'turnEnd', playerId: id, total: bust ? 0 : total, bust, out, t180 }), ...this.settleUnlessOffered()];
  }

  /** the last dart's thrower can pay to throw it again */
  private canUndo(): boolean {
    const u = this.undo;
    return !!u && !this.over && this.inPlay(u.id) && this.buyers.has(u.id) && !this.rethrown.has(u.id) && !(this.turnDone && (this.unused?.get(u.id) ?? 0) >= DARTS_AGAIN_ASKS);
  }

  /** settle, but the round's end waits for the pause while the dart that finished it can be thrown again */
  private settleUnlessOffered(): GameEvent[] {
    if (this.turnDone && this.canUndo()) return [];
    const events = this.settle();
    // places given or a bull-off on: that dart stays
    if (events.length > 0) this.undo = null;
    return events;
  }

  /** who can pay now: the pause may get longer or shorter */
  setBuyers(seats: ReadonlySet<string>): void {
    this.buyers = new Set(seats);
    if (this.undo && this.turnDone && this.canUndo()) this.undo.timed = true;
  }

  /** this seat can pay to throw its last dart again: ms left to decide (null: until the next dart); null when it can't */
  againOffer(id: string): { ms: number | null } | null {
    const u = this.undo;
    if (!u || u.id !== id || !this.canUndo()) return null;
    if (!this.turnDone) return { ms: null };
    const left = this.pauseEndsIn(u.doneAt);
    return left > 0 ? { ms: Math.max(0, left - DARTS_AGAIN_SPARE_MS) } : null;
  }

  /** paid: the last dart never happened, and its thrower throws it again */
  throwAgain(id: string): GameEvent[] {
    if (!this.againOffer(id)) throw new GameError(COIN_TEXT.extraNotNow);
    const total = this.thrown.reduce((s, d) => s + d.score, 0);
    const dart = this.thrown.pop()!;
    if (dart.ring === 'bull') this.tallyOf(id).bulls--;
    this.left.set(id, this.turnStart - (total - dart.score));
    this.played.delete(id);
    this.rethrown.add(id);
    this.undo = null;
    this.turnDone = false;
    // no last dart: going back to an older one would make apps show it landing again
    this.last = null;
    this.stepSeq++;
    this.paceBot();
    return [ev({ type: 'again', playerId: id, dart: { ...dart } })];
  }

  /** a new round: everyone still in play, in seat order from the starter (or the next seat still in play) */
  private beginRound(): void {
    const n = this.order.length;
    const at = this.order.indexOf(this.starter);
    this.roundOrder = [];
    for (let step = 0; step < n; step++) {
      const id = this.order[(at + step) % n];
      if (this.inPlay(id)) this.roundOrder.push(id);
    }
    this.played = new Set();
    this.waiting = [];
  }

  /** who has thrown in the bull-off on now */
  private bullThrown(): Set<string> {
    return new Set(this.bullOff?.thrown.map((d) => d.playerId) ?? []);
  }

  /** the next to throw: the bull-off's next player, else the round's next; null when everyone has */
  private nextActor(): string | null {
    if (this.bullOff) {
      const done = this.bullThrown();
      return this.bullOff.ids.find((id) => !done.has(id) && this.inPlay(id)) ?? null;
    }
    return this.roundOrder.find((id) => !this.played.has(id) && this.takesTurns(id)) ?? null;
  }

  /** can still throw now (in the bull-off, or in this round) */
  private isActor(id: string): boolean {
    if (this.bullOff) return this.bullOff.ids.includes(id) && !this.bullThrown().has(id) && this.inPlay(id);
    return this.roundOrder.includes(id) && !this.played.has(id) && this.takesTurns(id);
  }

  /** after a turn, a bull-off dart or someone leaving: a finished round or bull-off gives its places */
  private settle(): GameEvent[] {
    if (this.over) return [];
    if (this.bullOff) {
      const b = this.bullOff;
      b.ids = b.ids.filter((id) => this.inPlay(id));
      const done = this.bullThrown();
      // everyone has thrown, or only one is left: they take the better place
      return b.ids.length <= 1 || b.ids.every((id) => done.has(id)) ? this.endBullOff() : [];
    }
    return this.nextActor() ? [] : this.endRound();
  }

  /** the round is over: one who hit zero takes the next place; two or more have a bull-off for theirs */
  private endRound(): GameEvent[] {
    const out = this.waiting.filter((id) => this.inPlay(id));
    this.waiting = [];
    if (out.length >= 2) return this.startBullOff(out, 1);
    return [...(out.length === 1 ? this.place(out[0]) : []), ...this.checkEnd()];
  }

  private startBullOff(ids: string[], round: number): GameEvent[] {
    const place = this.places.length + 1;
    this.bullOff = { ids, thrown: [], place, round };
    return [ev({ type: 'bullOff', ids: [...ids], place, round })];
  }

  /** every tied player has thrown: closest first; exact ties throw again for their shared places */
  private endBullOff(): GameEvent[] {
    const b = this.bullOff!;
    this.bullOff = null;
    const dist = new Map(b.thrown.filter((d) => b.ids.includes(d.playerId)).map((d) => [d.playerId, d.dist!]));
    // a stable sort keeps tied players in their throwing order
    const ranked = b.ids.filter((id) => dist.has(id)).sort((p, q) => dist.get(p)! - dist.get(q)!);
    const groups: string[][] = [];
    for (const id of ranked) {
      const last = groups[groups.length - 1];
      if (last && dist.get(last[0]) === dist.get(id)) last.push(id);
      else groups.push([id]);
    }
    // the one left when the rest walked out, before throwing
    for (const id of b.ids) if (!dist.has(id)) groups.push([id]);
    const [first, ...rest] = groups;
    this.bullQueue = [...rest.map((ids) => ({ ids, round: b.round + 1 })), ...this.bullQueue];
    const events: GameEvent[] = [];
    if (first?.length === 1) {
      this.bullPlaced.set(first[0], true);
      events.push(...this.place(first[0]));
    } else if (first) this.bullQueue.unshift({ ids: first, round: b.round + 1 });
    return [...events, ...this.placeQueued()];
  }

  /** places the waiting bull-off groups in order until one needs another throw; then checks for the end */
  private placeQueued(): GameEvent[] {
    const events: GameEvent[] = [];
    while (this.bullQueue.length > 0) {
      const g = this.bullQueue.shift()!;
      const ids = g.ids.filter((id) => this.inPlay(id));
      if (ids.length >= 2) return [...events, ...this.startBullOff(ids, g.round)];
      if (ids.length === 1) {
        this.bullPlaced.set(ids[0], false);
        events.push(...this.place(ids[0]));
      }
    }
    return [...events, ...this.checkEnd()];
  }

  private place(id: string): GameEvent[] {
    this.places.push(id);
    return [{ kind: 'finish', playerId: id, place: this.places.length }];
  }

  /** one player or none still in play: the last one takes the last place and the game ends */
  private checkEnd(): GameEvent[] {
    const still = this.order.filter((p) => this.inPlay(p));
    if (still.length > 1) return [];
    return [...(still[0] ? this.place(still[0]) : []), ...this.end()];
  }

  /** after the pause: the next player steps up */
  nextTurn(): GameEvent[] {
    if (this.over || !this.turnDone) return [];
    if (this.longPause()) (this.unused ??= new Map()).set(this.undo!.id, (this.unused.get(this.undo!.id) ?? 0) + 1);
    // a round's end that waited for the pause (nothing when it's done already)
    const events = this.settle();
    if (!this.over) this.advance();
    return events;
  }

  /** the next thrower steps up; a new round once everyone has had their turn */
  private advance(): void {
    this.turnDone = false;
    this.undo = null;
    this.thrown = [];
    this.stepSeq++;
    let next = this.nextActor();
    if (!next && !this.bullOff) {
      this.round++;
      this.beginRound();
      next = this.nextActor();
    }
    this.turnId = next;
    this.turnStart = next ? this.left.get(next)! : 0;
    this.paceBot();
  }

  private paceBot(): void {
    const pace = this.order.length >= DARTS_BIG_TABLE ? BOT_PACE_BIG : BOT_PACE;
    this.botPaceMs = pace[0] + this.jitter() * pace[1];
  }

  /** how long a finished turn shows before the next player steps up (ms) */
  turnPauseMs(): number {
    if (this.longPause()) return DARTS_AGAIN_PAUSE_MS;
    return this.order.length >= DARTS_BIG_TABLE ? DARTS_BIG_PAUSE_MS : DARTS_TURN_PAUSE_MS;
  }

  /** the last dart was a poor one where it counts: a bust, or hardly any points close to zero */
  private poorDart(): boolean {
    const d = this.thrown[this.thrown.length - 1];
    return !!d && (d.bust || (d.score <= DARTS_POOR_SCORE && this.left.get(d.playerId)! + d.score <= DARTS_AGAIN_FROM));
  }

  /** a turn's poor last dart on offer: time to decide (part of the turn key, so timers follow when it changes) */
  longPause(): boolean {
    return this.turnDone && this.canUndo();
  }

  /** ms of the pause still to go */
  pauseLeftMs(): number {
    // counted from the turn's end once the dart was on offer: replanning never moves its end
    return this.undo?.timed ? this.pauseEndsIn(this.undo.doneAt) : this.turnPauseMs();
  }

  private pauseEndsIn(doneAt: number | null): number {
    return Math.max(0, (doneAt ?? 0) + this.turnPauseMs() - Date.now());
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.turnDone = false;
    this.undo = null;
    // a walk-out can end the game mid-round or mid bull-off: the final view shows neither
    this.waiting = [];
    this.bullOff = null;
    this.stepSeq++;
    return [{ kind: 'gameOver', loserId: null }];
  }

  /** a player walks out: they lose and still pay */
  leave(id: string): GameEvent[] {
    if (this.over || !this.inPlay(id)) return [];
    const held = this.settleHeld(id);
    // the game is over, or they have their place: nothing is lost
    if (this.over || !this.inPlay(id)) return held;
    this.forfeited.add(id);
    return [...held, ...this.drop(id, false)];
  }

  /** the host removed a player: they pay and win nothing */
  removePlayer(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.kicked.has(id)) return [];
    const held = this.settleHeld(id);
    if (this.over || (held.length > 0 && !this.inPlay(id))) return held;
    this.kicked.add(id);
    return [...held, ...this.drop(id, true)];
  }

  /** no person is left playing */
  close(): GameEvent[] {
    if (this.over) return [];
    this.closed = true;
    return this.end();
  }

  /** the thrower or someone on zero goes while the round's end waits for the pause: the places come first, as without the wait */
  private settleHeld(id: string): GameEvent[] {
    if (!this.undo || !this.turnDone || (this.undo.id !== id && !this.waiting.includes(id))) return [];
    const events = this.settle();
    if (events.length > 0) this.undo = null;
    return events;
  }

  private drop(id: string, kicked: boolean): GameEvent[] {
    // a turn in progress doesn't count
    if (this.turnId === id && !this.turnDone && !this.bullOff) this.left.set(id, this.turnStart);
    this.stepSeq++;
    // their own dart stays once they're gone
    if (this.undo?.id === id) this.undo = null;
    this.waiting = this.waiting.filter((p) => p !== id);
    const still = this.order.filter((p) => this.inPlay(p));
    if (still.length <= 1) {
      // the one left already hit zero: that's their place
      const events = still[0] && this.left.get(still[0]) === 0 ? this.place(still[0]) : [];
      if (this.places.length === 0) {
        // a kick leaves no fair winner; a walk-out hands the game to whoever is left
        if (kicked || !still[0]) {
          this.aborted = kicked;
          return this.end();
        }
        this.places.push(still[0]);
        return [{ kind: 'finish', playerId: still[0], place: 1 }, ...this.end()];
      }
      return [...events, ...this.end()];
    }
    // their going may finish the round or the bull-off; the next thrower steps up at once if it was their go
    const events = this.settleUnlessOffered();
    if (!this.over && !this.turnDone && (this.turnId === null || !this.isActor(this.turnId))) this.advance();
    return events;
  }

  /** first to check out */
  winners(): string[] {
    if (this.aborted || !this.over) return [];
    return this.places.slice(0, 1);
  }

  /** everyone who didn't win (walk-outs included, removed players not) */
  losers(): string[] {
    if (this.aborted) return [];
    const won = this.winners();
    if (won.length === 0) return [...this.forfeited];
    return this.order.filter((id) => !won.includes(id) && !this.kicked.has(id));
  }

  /** once over: checkouts in order, then the rest by fewest points left */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted) return standingsOf(this.places, [], () => 0).get(id) ?? null;
    return standingsOf(this.places, this.order.filter((p) => !this.isOut(p)), (p) => this.left.get(p)!).get(id) ?? null;
  }

  /** the table as everyone sees it (no secrets); left and places in seat order */
  view(): DartsView {
    const places: Record<string, number> = {};
    this.places.forEach((id, i) => (places[id] = i + 1));
    const b = this.bullOff;
    return {
      start: this.start,
      perTurn: this.perTurn,
      round: this.round,
      waiting: [...this.waiting],
      bullOff: b ? { ids: [...b.ids], thrown: b.thrown.map((d) => ({ ...d })), place: b.place, round: b.round } : null,
      left: Object.fromEntries(this.order.map((id) => [id, this.left.get(id)!])),
      turnId: this.over ? null : this.turnId,
      thrown: this.thrown.map((d) => ({ ...d })),
      turnStart: this.turnStart,
      last: this.last ? { ...this.last } : null,
      places,
    };
  }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
