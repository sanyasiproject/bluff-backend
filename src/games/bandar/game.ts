import { GameError } from '../../errors.js';
import { secureRandom, type RandomInt } from '../../rand.js';
import type { BandarEvent, BetResult, GameEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  BANDAR_GROW_EVERY, BANDAR_LOCK_MS, BANDAR_ROUNDS, BANDAR_SCATTER, BANDAR_SNATCH, bandarKidStep, bandarYard, contestTeamIndex, contestTeamResult,
  contestTeams, contestTeamTotals, gridKing,
  type BandarKid, type BandarMonkey, type BandarView, type BotLevel, type Card, type GameConfig,
} from '../../types.js';
import { decide } from './brain.js';
import { freeCells, playRound, type BandarBoard, type BandarPick } from './core.js';

/** Bandar Aaya!'s per-account counters (stats.perGame.bandar) */
export type BandarTally = { bestScore: number; caught: number; mangoes: number };

/** how long a round's reveal shows before the next lock-in counts down */
export const BANDAR_REVEAL_MS = 1_500;
/** bots lock this long after a round opens (ms, plus up to BANDAR_BOT_SPREAD) */
const BANDAR_BOT_MIN = 1_500;
const BANDAR_BOT_SPREAD = 2_500;

const emptyStats = (): PlayerStats & { tallies: BandarTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { bestScore: 0, caught: 0, mangoes: 0 },
});

const ev = (e: BandarEvent): GameEvent => ({ kind: 'bandar', ev: e });

/** Bandar Aaya!: everyone locks one of nine moves at once; monkeys chase the nearest kid; most mangoes after 20 rounds wins */
export class BandarGame implements TableGame<Card> {
  readonly hands = new Map<string, Card[]>();
  readonly stats = new Map<string, PlayerStats>();
  readonly kicked = new Set<string>();
  readonly forfeited = new Set<string>();
  /** 2v2 (config.teams, 4 players): [seats 0 & 2, seats 1 & 3]; null otherwise */
  readonly teams: [string[], string[]] | null;
  /** 2v2: each seat index's team; null otherwise */
  readonly team: number[] | null;
  readonly bets: BetResult[] = [];
  readonly endedEarly = false;
  pile: Card[] = [];
  places: string[] = [];
  /** lock-in: nobody has a turn */
  turnId: string | null = null;
  over = false;
  aborted = false;
  closed = false;
  /** the game ended because everyone else walked out */
  walkout = false;
  readonly bots: Set<string>;
  readonly rounds = BANDAR_ROUNDS;
  readonly size: number;
  readonly trees: boolean[];
  readonly gates: number[];
  readonly homes: number[];
  readonly kids: BandarKid[];
  monkeys: BandarMonkey[] = [];
  mango: boolean[];
  round = 1;
  /** rounds resolved */
  moves = 0;
  endsAt: number;
  /** this round's locks by player (stand-ins marked auto) */
  readonly locks = new Map<string, BandarPick & { auto: boolean }>();
  /** when each bot locks this round */
  readonly botPlans = new Map<string, number>();
  last: BandarView['last'] = null;
  /** finishing place by player once over (ties share) */
  readonly placeNum = new Map<string, number>();
  winnerIds: string[] = [];
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    private readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
    readonly jitter: () => number = Math.random,
    readonly now: () => number = Date.now,
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Bandar Aaya! needs 2 to 5 players');
    this.bots = new Set(botIds);
    this.teams = contestTeams(order, config.teams);
    this.team = contestTeamIndex(config.teams, order.length);
    const yard = bandarYard(order.length);
    this.size = yard.size;
    this.trees = yard.trees;
    this.gates = yard.gates;
    this.homes = yard.homes;
    this.kids = order.map((_, i) => ({ cell: yard.gates[i], mangoes: 0, banana: true }));
    for (let j = 0; j <= order.length; j++) this.monkeys.push({ cell: yard.homes[j % yard.homes.length], home: yard.homes[j % yard.homes.length], pinned: 0 });
    this.mango = new Array<boolean>(this.size * this.size).fill(false);
    for (const id of order) this.stats.set(id, emptyStats());
    this.topUp();
    this.endsAt = this.now() + BANDAR_LOCK_MS;
    this.planBots(this.now());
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

  /** a player's own kid's mangoes */
  scoreOf(id: string): number {
    return this.kids[this.order.indexOf(id)]?.mangoes ?? 0;
  }

  /** 2v2: each team's pooled mangoes (both kids'); null otherwise */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])), this.teams) : null;
  }

  /** what the table counts for a player: 2v2 their team's mangoes, else their own */
  pointsOf(id: string): number {
    const ts = this.teamScores();
    const s = this.order.indexOf(id);
    return ts && this.team && s >= 0 ? ts[this.team[s]] : this.scoreOf(id);
  }

  private tallyOf(id: string): BandarTally {
    return this.stats.get(id)!.tallies as BandarTally;
  }

  private board(): BandarBoard {
    return { size: this.size, trees: this.trees, gates: this.gates, homes: this.homes, kids: this.kids, monkeys: this.monkeys, mango: this.mango };
  }

  /** mangoes back up to 2n + 5 on free cells */
  private topUp(): void {
    const want = 2 * this.order.length + 5;
    let have = this.mango.filter(Boolean).length;
    const free = freeCells(this.board());
    const spots = free.flatMap((f, i) => (f ? [i] : []));
    while (have < want && spots.length > 0) {
      const i = spots.splice(this.rand(spots.length), 1)[0];
      this.mango[i] = true;
      have++;
    }
  }

  private planBots(openAt: number): void {
    this.botPlans.clear();
    for (const id of this.still()) if (this.bots.has(id)) this.botPlans.set(id, openAt + BANDAR_BOT_MIN + Math.round(this.jitter() * BANDAR_BOT_SPREAD));
  }

  /** the next timed step: a bot locks, or the round resolves at its deadline */
  nextStep(): { at: number; run: () => GameEvent[] } | null {
    if (this.over) return null;
    let step: { at: number; run: () => GameEvent[] } = { at: this.endsAt, run: () => this.resolve() };
    for (const [id, at] of this.botPlans) {
      if (at < step.at && this.inPlay(id) && !this.locks.has(id)) step = { at, run: () => this.botLock(id) };
    }
    return step;
  }

  private botLock(id: string): GameEvent[] {
    this.botPlans.delete(id);
    if (this.over || !this.inPlay(id) || this.locks.has(id)) return [];
    const level = (this.config.botLevel ?? 'hard') as BotLevel;
    const m = decide(this.view(id, true), id, level, this.jitter);
    return this.lock(id, m.move, m.banana === true);
  }

  /** locks a player's move for this round; the round resolves once everyone still in has locked */
  lock(id: string, move: number, banana: boolean, auto = false): GameEvent[] {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
    if (this.locks.has(id)) throw new GameError('Already locked');
    const kid = this.kids[this.order.indexOf(id)];
    if (!Number.isInteger(move) || move < 0 || move > 8) throw new GameError('Pick one of the nine moves');
    if (bandarKidStep(this.size, this.trees, kid.cell, move) < 0) throw new GameError("You can't go there");
    if (banana && !kid.banana) throw new GameError('Your banana is already thrown');
    this.locks.set(id, { move, banana, auto });
    this.botPlans.delete(id);
    this.stepSeq++;
    const events = [ev({ type: 'lock', playerId: id, auto })];
    if (this.still().every((p) => this.locks.has(p))) events.push(...this.resolve());
    return events;
  }

  /** the round's reveal: stand-ins for anyone still choosing, then steps 1–8, new monkeys, mango top-up */
  private resolve(): GameEvent[] {
    if (this.over) return [];
    const events: GameEvent[] = [];
    for (const id of this.still()) {
      if (this.locks.has(id)) continue;
      const m = decide(this.view(id, true), id, 'normal', this.jitter);
      this.locks.set(id, { move: m.move, banana: m.banana === true, auto: true });
      events.push(ev({ type: 'lock', playerId: id, auto: true }));
    }
    this.stepSeq++;
    this.botPlans.clear();
    const picks = this.order.map((id) => (this.inPlay(id) ? (this.locks.get(id) ?? null) : null));
    const moves: Record<string, number> = {};
    for (const id of this.order) {
      const p = this.locks.get(id);
      if (p && this.inPlay(id)) moves[id] = p.move;
    }
    const out = playRound(this.board(), picks);
    const picked: Record<string, number> = {};
    for (const i of out.picked) {
      picked[this.order[i]] = 1;
      this.tallyOf(this.order[i]).mangoes++;
    }
    // (8) a caught kid loses up to 3 mangoes, scattered near where it was caught, and starts again at its gate
    const caught: Record<string, number> = {};
    for (const i of out.caught) {
      const kid = this.kids[i];
      const lose = Math.min(BANDAR_SNATCH, kid.mangoes);
      kid.mangoes -= lose;
      caught[this.order[i]] = lose;
      this.tallyOf(this.order[i]).caught++;
      const free = freeCells(this.board());
      const spots = free.flatMap((f, c) => (f && gridKing(this.size, c, kid.cell) <= BANDAR_SCATTER ? [c] : []));
      for (let n = 0; n < lose && spots.length > 0; n++) this.mango[spots.splice(this.rand(spots.length), 1)[0]] = true;
      kid.cell = this.gates[i];
    }
    const newMonkey = this.round % BANDAR_GROW_EVERY === 0 && this.round < this.rounds && this.monkeys.length < 2 * this.order.length;
    if (newMonkey) this.addMonkey();
    this.topUp();
    this.moves++;
    this.last = { round: this.round, moves, bananas: out.bananas.map((i) => this.order[i]), picked, caught, squabbles: out.squabbles, newMonkey };
    events.push(ev({ type: 'reveal', round: this.round, caught: Object.keys(caught), bananas: this.last.bananas, newMonkey }));
    this.locks.clear();
    if (this.round >= this.rounds) return [...events, ...this.end()];
    this.round++;
    const openAt = this.now() + BANDAR_REVEAL_MS;
    this.endsAt = openAt + BANDAR_LOCK_MS;
    this.planBots(openAt);
    return events;
  }

  /** one more monkey at a free home (from homes[j % 6] on) */
  private addMonkey(): void {
    const j = this.monkeys.length;
    const taken = new Set([...this.monkeys.map((m) => m.cell), ...this.kids.map((k) => k.cell)]);
    let at = this.homes[j % this.homes.length];
    for (let k = 0; k < this.homes.length; k++) {
      const h = this.homes[(j + k) % this.homes.length];
      if (!taken.has(h)) {
        at = h;
        break;
      }
    }
    this.mango[at] = false;
    this.monkeys.push({ cell: at, home: at, pinned: 0 });
  }

  private end(): GameEvent[] {
    this.over = true;
    this.stepSeq++;
    this.botPlans.clear();
    this.endsAt = 0;
    // most mangoes first; ties share a place; walk-outs below everyone still in; kicked players get none
    const rank = (ids: string[], from: number) => {
      const sorted = [...ids].sort((a, b) => this.scoreOf(b) - this.scoreOf(a) || this.order.indexOf(a) - this.order.indexOf(b));
      sorted.forEach((id, i) => {
        const prev = sorted[i - 1];
        this.placeNum.set(id, prev !== undefined && this.scoreOf(prev) === this.scoreOf(id) ? this.placeNum.get(prev)! : from + i);
      });
      return sorted;
    };
    const still = rank(this.still(), 1);
    const quit = rank(this.order.filter((p) => this.forfeited.has(p)), still.length + 1);
    this.places = [...still, ...quit];
    const done = this.aborted || this.closed || still.length === 0;
    this.winnerIds = done ? [] : still.filter((id) => this.placeNum.get(id) === 1);
    if (this.teams) {
      // 2v2: the team with more mangoes wins together; a team with nobody left loses
      const r = contestTeamResult(this.teams, this.teamScores()!, this.order.filter((p) => this.isOut(p)), [...this.kicked]);
      this.placeNum.clear();
      for (const [id, p] of Object.entries(r.places)) this.placeNum.set(id, p);
      this.winnerIds = this.aborted || this.closed ? [] : r.winnerIds;
      this.places = [...r.winnerIds, ...still.filter((p) => !r.winnerIds.includes(p)), ...quit];
    }
    for (const id of this.order) this.tallyOf(id).bestScore = this.scoreOf(id);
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

  /** the leaver's kid leaves the yard (no longer chased); the rest may resolve now */
  private drop(id: string, kicked: boolean): GameEvent[] {
    this.stepSeq++;
    this.botPlans.delete(id);
    this.locks.delete(id);
    this.kids[this.order.indexOf(id)].cell = -1;
    const still = this.still();
    // 2v2: the game ends once a whole team is gone
    const gone = this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : still.length <= 1;
    if (gone) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      this.aborted = kicked || still.length === 0;
      this.walkout = !this.aborted;
      return this.end();
    }
    if (still.every((p) => this.locks.has(p))) return this.resolve();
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
    return this.placeNum.get(id) ?? null;
  }

  /** what one member sees: the whole yard; only their own locked move (watchers: none); 2v2 scores are the team's */
  view(meId: string, seated: boolean): BandarView {
    const me = seated && this.order.includes(meId) ? meId : null;
    const mine = me ? this.locks.get(me) : undefined;
    const places: Record<string, number> = {};
    if (this.over) for (const [id, p] of this.placeNum) places[id] = p;
    return {
      seats: [...this.order],
      scores: Object.fromEntries(this.order.map((id) => [id, this.pointsOf(id)])),
      teams: this.teams ? [[...this.teams[0]], [...this.teams[1]]] : null,
      teamScores: this.teamScores(),
      ownScores: this.teams ? Object.fromEntries(this.order.map((id) => [id, this.scoreOf(id)])) : null,
      out: this.order.filter((id) => this.isOut(id)),
      moves: this.moves,
      over: this.over,
      winnerIds: this.over ? this.winners() : [],
      places,
      size: this.size,
      trees: [...this.trees],
      gates: [...this.gates],
      homes: [...this.homes],
      kids: this.kids.map((k) => ({ ...k })),
      monkeys: this.monkeys.map((m) => ({ ...m })),
      mangoes: this.mango.flatMap((has, i) => (has ? [i] : [])),
      round: this.round,
      rounds: this.rounds,
      lock: { locked: this.over ? [] : this.order.filter((id) => this.locks.has(id)), endsAt: this.over ? null : this.endsAt, now: this.now() },
      myLock: mine ? { move: mine.move, banana: mine.banana } : null,
      last: this.last ? structuredClone(this.last) : null,
    };
  }
}
