import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, JhoomarEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  JHOOMAR_CUT, JHOOMAR_GOLD_POINTS, JHOOMAR_HANGING, JHOOMAR_RIVAL, JHOOMAR_SNIPS, gameOpt,
  type Card, type GameConfig, type JhoomarBead, type JhoomarThread, type JhoomarView,
} from '../../types.js';
import { fallsOf, jhoomarLayout, legalOf, posOf, type JPos } from './core.js';

/** Jhoomar's per-account counters (stats.perGame.jhoomar) */
export type JhoomarTally = { snips: number; won: number; gold: number; lost: number; bestScore: number };

const emptyStats = (): PlayerStats & { tallies: JhoomarTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { snips: 0, won: 0, gold: 0, lost: 0, bestScore: 0 },
});

const ev = (e: JhoomarEvent): GameEvent => ({ kind: 'jhoomar', ev: e });

/** Jhoomar: snip a thread touching your bead; whatever no longer hangs falls; most points (or, in Last cut, the last cut) wins */
export class JhoomarGame implements TableGame<Card> {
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
  readonly cols: number;
  readonly rows: number;
  /** lastcut only with two players */
  readonly duel: 'score' | 'lastcut';
  beads: JhoomarBead[];
  threads: JhoomarThread[];
  /** snips left (lastcut: no limit, not counted down) */
  readonly snips: Record<string, number>;
  readonly basket: Record<string, number>;
  starter: string;
  /** players out (left or kicked), first out first */
  readonly out: string[] = [];
  /** the game ended because everyone else walked out */
  walkout = false;
  /** lastcut: who snipped last */
  lastSnipper: string | null = null;
  moves = 0;
  last: JhoomarView['last'] = null;
  /** bumps when a turn ends (the turn timer's key) */
  turnSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    const n = order.length;
    if (n < 2 || n > 5) throw new GameError('Jhoomar needs 2 to 5 players');
    this.duel = n === 2 && gameOpt<string>(config, 'duel') === 'lastcut' ? 'lastcut' : 'score';
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    const lay = jhoomarLayout(n, rand);
    this.cols = lay.cols;
    this.rows = lay.rows;
    this.beads = lay.beads;
    this.threads = lay.threads;
    this.snips = Object.fromEntries(order.map((id) => [id, JHOOMAR_SNIPS[n] ?? 6]));
    this.basket = Object.fromEntries(order.map((id) => [id, 0]));
    this.starter = order[rand(n)];
    this.turnId = this.starter;
    if (!this.canSnip(this.starter)) this.passOn(this.starter);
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

  alive(): string[] {
    return this.order.filter((p) => !this.isOut(p));
  }

  seatOf(id: string): number {
    return this.order.indexOf(id);
  }

  pos(): JPos {
    return posOf(this.beads, this.threads);
  }

  /** threads this player may snip now (whoever's turn it is) */
  legalFor(id: string): number[] {
    if (this.isOut(id) || this.over || !this.order.includes(id)) return [];
    if (this.duel === 'score' && (this.snips[id] ?? 0) <= 0) return [];
    return legalOf(this.pos(), this.seatOf(id));
  }

  canSnip(id: string): boolean {
    return this.legalFor(id).length > 0;
  }

  /** own beads still hanging */
  hangingOf(id: string): number {
    const s = this.seatOf(id);
    return this.beads.filter((b) => b.alive && b.owner === s).length;
  }

  scoreOf(id: string): number {
    return this.duel === 'lastcut' ? this.basket[id] : this.basket[id] + JHOOMAR_HANGING * this.hangingOf(id);
  }

  scores(): Record<string, number> {
    return Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)]));
  }

  /** Play again: the worst place last game starts */
  startWith(id: string): void {
    if (this.moves > 0 || this.over || !this.order.includes(id) || this.isOut(id)) return;
    this.starter = id;
    this.turnId = id;
    if (!this.canSnip(id)) this.passOn(id);
  }

  private tally(id: string): JhoomarTally {
    return this.stats.get(id)!.tallies as JhoomarTally;
  }

  /** a turn: snip one thread touching one of my beads */
  snip(id: string, thread: number, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (!Number.isInteger(thread) || thread < 0 || thread >= this.threads.length || !this.threads[thread].alive) throw new GameError('That thread is already cut');
    if (!this.legalFor(id).includes(thread)) throw new GameError('Snip a thread touching one of your beads');
    const seat = this.seatOf(id);
    const fell = fallsOf(this.pos(), thread);
    let gained = 0;
    let lost = 0;
    const t = this.tally(id);
    for (const i of fell) {
      const o = this.beads[i].owner;
      if (o === seat) lost++;
      else if (o < 0) {
        t.gold++;
        gained += JHOOMAR_GOLD_POINTS;
      } else {
        t.won++;
        gained += JHOOMAR_RIVAL;
      }
    }
    // Last cut: every cut is worth the same
    if (this.duel === 'lastcut') gained = JHOOMAR_CUT;
    t.snips++;
    t.lost += lost;
    // dead: the snipped thread and every thread touching a fallen bead
    const gone = new Set(fell);
    this.beads = this.beads.map((b, i) => (gone.has(i) ? { ...b, alive: false } : b));
    this.threads = this.threads.map((th, k) => (th.alive && (k === thread || gone.has(th.b) || (th.a >= 0 && gone.has(th.a))) ? { ...th, alive: false } : th));
    this.basket[id] += gained;
    if (this.duel === 'score') this.snips[id]--;
    this.lastSnipper = id;
    this.moves++;
    this.turnSeq++;
    this.last = { seq: this.moves, playerId: id, auto, thread, fell: [...fell], gained, lost };
    return [ev({ type: 'snip', playerId: id, thread, fell: [...fell], gained, lost, auto }), ...this.passOn(id)];
  }

  /** hands the turn on from `from`: the next player in seat order who can snip; the game ends when nobody can */
  private passOn(from: string): GameEvent[] {
    const n = this.order.length;
    const at = this.order.indexOf(from);
    if (this.duel === 'lastcut') {
      // the other player must cut; one who can't loses
      const other = this.order[(at + 1) % n];
      if (this.isOut(other) || !this.canSnip(other)) return this.end();
      this.turnId = other;
      return [];
    }
    for (let k = 1; k <= n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p) && this.canSnip(p)) {
        this.turnId = p;
        return [];
      }
    }
    return this.end();
  }

  private end(): GameEvent[] {
    this.over = true;
    this.turnId = null;
    this.turnSeq++;
    const still = this.alive();
    const gone = [...this.out].reverse().filter((p) => !this.kicked.has(p));
    this.places = [...still.sort((a, b) => (this.placeOf(a) ?? 9) - (this.placeOf(b) ?? 9)), ...gone];
    for (const p of still) {
      const t = this.tally(p);
      t.bestScore = Math.max(t.bestScore, this.scoreOf(p));
    }
    return [{ kind: 'gameOver', loserId: null }];
  }

  leave(id: string): GameEvent[] {
    if (this.over || !this.order.includes(id) || this.isOut(id)) return [];
    this.forfeited.add(id);
    this.out.push(id);
    return this.dropOut(id, false);
  }

  removePlayer(id: string): GameEvent[] {
    // a player who already forfeited stays as they were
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
    this.turnSeq++;
    const left = this.alive();
    if (left.length <= 1) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    if (this.turnId !== id) return [];
    // the leaver's turn ends here
    return this.passOn(id);
  }

  /** first place: the most points among those still in (ties share); Last cut: whoever cut last */
  winners(): string[] {
    if (this.aborted || !this.over || this.closed) return [];
    const still = this.alive();
    if (this.walkout) return still;
    if (this.duel === 'lastcut') return this.lastSnipper && still.includes(this.lastSnipper) ? [this.lastSnipper] : still;
    const best = Math.max(...still.map((p) => this.scoreOf(p)));
    return still.filter((p) => this.scoreOf(p) === best);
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
    const still = this.alive();
    if (still.includes(id)) {
      if (this.walkout) return 1;
      if (this.duel === 'lastcut') return this.winners().includes(id) ? 1 : 2;
      return 1 + still.filter((p) => this.scoreOf(p) > this.scoreOf(id)).length;
    }
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  view(meId: string): JhoomarView {
    const places: Record<string, number> = {};
    if (this.over) {
      for (const id of this.order) {
        const p = this.placeOf(id);
        if (p !== null) places[id] = p;
      }
    }
    return {
      seats: [...this.order],
      scores: this.scores(),
      out: [...this.out],
      moves: this.moves,
      over: this.over,
      winnerIds: this.over ? this.winners() : [],
      places,
      cols: this.cols,
      rows: this.rows,
      duel: this.duel,
      beads: this.beads.map((b) => ({ ...b })),
      threads: this.threads.map((t) => ({ ...t })),
      turnId: this.over ? null : this.turnId,
      snipsLeft: this.duel === 'lastcut' ? null : { ...this.snips },
      basket: { ...this.basket },
      hanging: Object.fromEntries(this.order.map((id) => [id, this.hangingOf(id)])),
      legal: !this.over && this.turnId === meId ? this.legalFor(meId) : [],
      last: this.last ? { ...this.last, fell: [...this.last.fell] } : null,
    };
  }
}
