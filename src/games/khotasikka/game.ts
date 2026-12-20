import { secureRandom, type RandomInt } from '../../rand.js';
import { GameError } from '../../errors.js';
import type { BetResult, GameEvent, KhotaSikkaEvent, PlayerStats, TableGame } from '../../tableTypes.js';
import {
  KHOTA_CATCH, KHOTA_CATCH_SHARED, KHOTA_CLAIM_MS, KHOTA_COINS, KHOTA_DEALT, KHOTA_FORGE_MS, KHOTA_HIDDEN, KHOTA_PAN_MAX,
  KHOTA_SCALES_USES, KHOTA_WEIGHINGS, KHOTA_WRONG, contestMate, contestTeamIndex, contestTeamResult, contestTeams, contestTeamTotals, gameOpt,
  khotaReading, khotaThreePan,
  type Card, type GameConfig, type KhotaClaim, type KhotaExpert, type KhotaForgery, type KhotaSikkaView, type KhotaWeighing,
} from '../../types.js';

/** Khota Sikka's per-account counters (stats.perGame.khotasikka) */
export type KhotaTally = { caught: number; wrong: number; hidden: number; bestScore: number };

const emptyStats = (): PlayerStats & { tallies: KhotaTally } => ({
  bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0,
  tallies: { caught: 0, wrong: 0, hidden: 0, bestScore: 0 },
});

const ev = (e: KhotaSikkaEvent): GameEvent => ({ kind: 'khotasikka', ev: e });

/** one weighing as the server keeps it: who flipped it stays secret until the end */
export type KhotaRecord = Omit<KhotaWeighing, 'flipped'> & { flipped: string[] };

const EXPERTS: KhotaExpert[] = ['off', 'jugaad', 'scales', 'both'];

/** Khota Sikka: forge one dealt coin (lock-in), weigh in turns, everyone claims after each weighing (lock-in) */
export class KhotaSikkaGame implements TableGame<Card> {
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
  readonly bots: Set<string>;
  readonly expert: KhotaExpert;
  readonly coins: number;
  /** each player's secret coin numbers */
  readonly dealt: Record<string, number[]>;
  /** each player's forgery once forged */
  readonly forgery: Record<string, KhotaForgery | null>;
  phase: 'forge' | 'weigh' | 'claim' | 'over' = 'forge';
  readonly weighsLeft: Record<string, number>;
  readonly scalesLeft: Record<string, number>;
  history: KhotaRecord[] = [];
  caught: (KhotaForgery & { owner: string })[] = [];
  lastClaims: KhotaClaim[] | null = null;
  readonly jugaad: Record<string, 'off' | 'ready' | 'armed' | 'used'>;
  /** seats locked this step, first lock first */
  locked: string[] = [];
  /** this step's locked picks: a forge, a claim, or null for a pass */
  picks: Record<string, KhotaForgery | null> = {};
  /** stand-ins this step */
  autos: string[] = [];
  /** when the open lock step resolves anyway (server ms) */
  endsAt: number | null = null;
  starter: string;
  /** the last weigher: the next turn goes on from them */
  weigher: string | null = null;
  readonly scores: Record<string, number>;
  readonly out: string[] = [];
  walkout = false;
  moves = 0;
  /** bumps on every change (timers are keyed on it) */
  stepSeq = 0;

  constructor(
    readonly order: string[],
    readonly config: GameConfig,
    readonly rand: RandomInt = secureRandom,
    botIds: string[] = [],
  ) {
    if (order.length < 2 || order.length > 5) throw new GameError('Khota Sikka needs 2 to 5 players');
    const n = order.length;
    const ex = gameOpt<string>(config, 'expert') as KhotaExpert;
    this.expert = EXPERTS.includes(ex) ? ex : 'off';
    this.coins = KHOTA_COINS[n];
    this.bots = new Set(botIds);
    for (const id of order) this.stats.set(id, emptyStats());
    // deal KHOTA_DEALT coins each from a shuffled bag: nobody shares a coin
    const bag = Array.from({ length: this.coins }, (_, i) => i + 1);
    for (let i = bag.length - 1; i > 0; i--) {
      const j = rand(i + 1);
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    this.dealt = Object.fromEntries(order.map((id, s) => [id, bag.slice(s * KHOTA_DEALT, (s + 1) * KHOTA_DEALT).sort((a, b) => a - b)]));
    this.forgery = Object.fromEntries(order.map((id) => [id, null]));
    this.weighsLeft = Object.fromEntries(order.map((id) => [id, KHOTA_WEIGHINGS[n]]));
    const scales = this.expert === 'scales' || this.expert === 'both';
    this.scalesLeft = Object.fromEntries(order.map((id) => [id, scales ? KHOTA_SCALES_USES : 0]));
    const jug = this.expert === 'jugaad' || this.expert === 'both';
    this.jugaad = Object.fromEntries(order.map((id) => [id, jug ? 'ready' : 'off']));
    this.scores = Object.fromEntries(order.map((id) => [id, 0]));
    this.teams = contestTeams(order, config.teams);
    this.team = contestTeamIndex(config.teams, n);
    this.starter = order[rand(n)];
    this.endsAt = Date.now() + KHOTA_FORGE_MS;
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

  /** 2v2: my partner's id; null otherwise */
  mateOf(id: string): string | null {
    const s = this.order.indexOf(id);
    return this.teams && s >= 0 ? this.order[contestMate(s)] : null;
  }

  /** 2v2: each team's pooled points; null otherwise */
  teamScores(): [number, number] | null {
    return this.teams ? contestTeamTotals(this.scores, this.teams) : null;
  }

  /** what the table counts for a player: 2v2 their team's pooled points, else their own */
  scoreOf(id: string): number {
    const ts = this.teamScores();
    const s = this.order.indexOf(id);
    return ts && this.team && s >= 0 ? ts[this.team[s]] : (this.scores[id] ?? 0);
  }

  /** Play again: the worst place last game weighs first */
  startWith(id: string): void {
    if (this.moves > 0 || this.phase !== 'forge' || !this.order.includes(id) || this.isOut(id)) return;
    this.starter = id;
  }

  tally(id: string): KhotaTally {
    return this.stats.get(id)!.tallies as KhotaTally;
  }

  /** the lock step on now (forge or claim) */
  get locking(): boolean {
    return this.phase === 'forge' || this.phase === 'claim';
  }

  /** in-play seats that still have to lock this step */
  waiting(): string[] {
    return this.locking ? this.alive().filter((p) => !this.locked.includes(p)) : [];
  }

  /** hidden forgeries (not caught), every forger's, leavers' too */
  hidden(): (KhotaForgery & { owner: string })[] {
    return this.order.flatMap((id) => {
      const f = this.forgery[id];
      return f && !this.caught.some((c) => c.owner === id) ? [{ ...f, owner: id }] : [];
    });
  }

  isCaught(coin: number): boolean {
    return this.caught.some((c) => c.coin === coin);
  }

  /** the weighing my Jugaad flipped (index into history), null if none yet */
  flipOf(id: string): number | null {
    const k = this.history.findIndex((h) => h.flipped.includes(id));
    return k < 0 ? null : k;
  }

  private checkPlayer(id: string): void {
    if (this.over) throw new GameError('The game is over');
    if (!this.order.includes(id) || this.isOut(id)) throw new GameError("You're not playing this game");
  }

  private checkCoin(coin: unknown): number {
    if (!Number.isInteger(coin) || (coin as number) < 1 || (coin as number) > this.coins) throw new GameError('No such coin');
    return coin as number;
  }

  private checkDir(dir: unknown): 1 | -1 {
    if (dir !== 1 && dir !== -1) throw new GameError('Pick heavy or light');
    return dir;
  }

  private checkLock(id: string): void {
    this.checkPlayer(id);
    if (this.locked.includes(id)) throw new GameError('Already locked');
  }

  /** forge step: one of my dealt coins, heavy (1) or light (-1) */
  forge(id: string, coin: unknown, dir: unknown, auto = false): GameEvent[] {
    this.checkLock(id);
    if (this.phase !== 'forge') throw new GameError('Coins are already forged');
    const c = this.checkCoin(coin);
    const d = this.checkDir(dir);
    if (!this.dealt[id].includes(c)) throw new GameError("That's not your coin");
    this.picks[id] = { coin: c, dir: d };
    return this.lock(id, auto);
  }

  /** claim step: name one coin heavy or light */
  claim(id: string, coin: unknown, dir: unknown, auto = false): GameEvent[] {
    this.checkLock(id);
    if (this.phase !== 'claim') throw new GameError('Claims open after a weighing');
    const c = this.checkCoin(coin);
    const d = this.checkDir(dir);
    if (this.forgery[id]?.coin === c) throw new GameError("You can't claim your own fake");
    const mate = this.mateOf(id);
    if (mate && this.forgery[mate]?.coin === c) throw new GameError("That's your partner's coin");
    if (this.isCaught(c)) throw new GameError('That coin is already caught');
    this.picks[id] = { coin: c, dir: d };
    return this.lock(id, auto);
  }

  /** claim step: no claim this time */
  pass(id: string, auto = false): GameEvent[] {
    this.checkLock(id);
    if (this.phase !== 'claim') throw new GameError('Claims open after a weighing');
    this.picks[id] = null;
    return this.lock(id, auto);
  }

  private lock(id: string, auto: boolean): GameEvent[] {
    this.locked.push(id);
    if (auto) this.autos.push(id);
    this.stepSeq++;
    const out = [ev({ type: 'lock', playerId: id, auto })];
    if (this.waiting().length === 0) out.push(...this.resolve());
    return out;
  }

  /** arm or disarm my one Jugaad flip (any time while it is unused) */
  setJugaad(id: string, armed: unknown): GameEvent[] {
    this.checkPlayer(id);
    if (typeof armed !== 'boolean') throw new GameError('Invalid move');
    const j = this.jugaad[id];
    if (j === 'off') throw new GameError('Jugaad is off at this table');
    if (j === 'used') throw new GameError('Your Jugaad is used up');
    if (armed && this.caught.some((c) => c.owner === id)) throw new GameError('Your coin is caught: nothing to flip');
    this.jugaad[id] = armed ? 'armed' : 'ready';
    this.stepSeq++;
    return [];
  }

  private checkTurn(id: string): void {
    this.checkPlayer(id);
    if (this.phase !== 'weigh') throw new GameError(this.phase === 'forge' ? 'Forge your coin first' : 'Claims first');
    if (this.turnId !== id) throw new GameError('Not your turn');
    if (this.weighsLeft[id] <= 0) throw new GameError('No weighings left');
  }

  /** checks pans: arrays of the same size 1..KHOTA_PAN_MAX, coins distinct, none caught */
  checkPans(pans: unknown[]): number[][] {
    const out: number[][] = [];
    const seen = new Set<number>();
    for (const p of pans) {
      if (!Array.isArray(p) || p.length < 1 || p.length > KHOTA_PAN_MAX) throw new GameError(`Put 1 to ${KHOTA_PAN_MAX} coins on each pan`);
      const pan: number[] = [];
      for (const x of p) {
        const c = this.checkCoin(x);
        if (seen.has(c)) throw new GameError('A coin can go on one pan only');
        if (this.isCaught(c)) throw new GameError('Caught coins stay off the pans');
        seen.add(c);
        pan.push(c);
      }
      out.push(pan.sort((a, b) => a - b));
    }
    if (out.some((p) => p.length !== out[0].length)) throw new GameError('Every pan needs the same number of coins');
    return out;
  }

  /** every forgery as it weighs now: an armed Jugaad on a pan flips (and is spent) */
  private weighed(pans: number[][]): { forgeries: KhotaForgery[]; flipped: string[] } {
    const flipped: string[] = [];
    const forgeries: KhotaForgery[] = [];
    for (const id of this.order) {
      const f = this.forgery[id];
      if (!f || this.isCaught(f.coin)) continue;
      const on = pans.some((p) => p.includes(f.coin));
      if (on && this.jugaad[id] === 'armed') {
        this.jugaad[id] = 'used';
        flipped.push(id);
        forgeries.push({ coin: f.coin, dir: f.dir === 1 ? -1 : 1 });
      } else forgeries.push({ ...f });
    }
    return { forgeries, flipped };
  }

  /** my turn: two pans, the needle reads heavy minus light notches */
  weigh(id: string, left: unknown, right: unknown, auto = false): GameEvent[] {
    this.checkTurn(id);
    const pans = this.checkPans([left, right]);
    const { forgeries, flipped } = this.weighed(pans);
    const reading = khotaReading(pans[0], pans[1], forgeries);
    return this.weighDone(id, { by: id, pans, ask: 'tilt', reading, result: [], flipped }, auto);
  }

  /** expert: three pans, told which hold the heaviest (or middle) weight */
  scales(id: string, pans: unknown, ask: unknown, auto = false): GameEvent[] {
    this.checkTurn(id);
    if (this.expert !== 'scales' && this.expert !== 'both') throw new GameError('Three pans is an expert option');
    if (this.scalesLeft[id] <= 0) throw new GameError('No three-pan weighings left');
    if (!Array.isArray(pans) || pans.length !== 3) throw new GameError('Load all three pans');
    if (ask !== 'heaviest' && ask !== 'middle') throw new GameError('Ask for the heaviest or the middle pan');
    const ps = this.checkPans(pans);
    const { forgeries, flipped } = this.weighed(ps);
    const result = khotaThreePan(ps, forgeries, ask);
    this.scalesLeft[id]--;
    return this.weighDone(id, { by: id, pans: ps, ask, reading: 0, result, flipped }, auto);
  }

  private weighDone(id: string, rec: KhotaRecord, auto: boolean): GameEvent[] {
    this.history.push(rec);
    this.weighsLeft[id]--;
    this.weigher = id;
    this.moves++;
    this.stepSeq++;
    this.openStep('claim');
    return [ev({ type: 'weigh', playerId: id, ask: rec.ask, pans: rec.pans.map((p) => [...p]), reading: rec.reading, result: [...rec.result], auto })];
  }

  private openStep(phase: 'claim' | 'forge'): void {
    this.phase = phase;
    this.turnId = null;
    this.locked = [];
    this.picks = {};
    this.autos = [];
    this.endsAt = Date.now() + (phase === 'claim' ? KHOTA_CLAIM_MS : KHOTA_FORGE_MS);
  }

  /** the deadline: everyone still choosing gets a stand-in (a random forge; a pass in a claim window) */
  timeout(): GameEvent[] {
    if (!this.locking || this.over) return [];
    const out: GameEvent[] = [];
    for (const id of this.waiting()) {
      if (this.phase === 'forge') {
        const coins = this.dealt[id];
        out.push(...this.forge(id, coins[this.rand(coins.length)], this.rand(2) ? 1 : -1, true));
      } else out.push(...this.pass(id, true));
      if (!this.locking) break;
    }
    return out;
  }

  /** every seat has locked: forge or settle the claims */
  private resolve(): GameEvent[] {
    this.stepSeq++;
    this.endsAt = null;
    if (this.phase === 'forge') {
      for (const id of this.order) {
        const p = this.picks[id];
        // a leaver who never forged: one of their coins at random still hides among the rest
        if (p) this.forgery[id] = { ...p };
        else {
          const coins = this.dealt[id];
          this.forgery[id] = { coin: coins[this.rand(coins.length)], dir: this.rand(2) ? 1 : -1 };
        }
      }
      this.moves++;
      this.locked = [];
      this.picks = {};
      this.autos = [];
      this.phase = 'weigh';
      const first = this.nextWeigher(this.starter, true);
      if (!first) return [ev({ type: 'forged' }), ...this.end()];
      this.turnId = first;
      return [ev({ type: 'forged' })];
    }
    return this.settleClaims();
  }

  /** right claims catch a hidden forgery (+3 alone, +2 each shared); every other claim costs 1 */
  private settleClaims(): GameEvent[] {
    const claims: KhotaClaim[] = [];
    const caughtNow: number[] = [];
    const mine = this.order.flatMap((id) => (this.picks[id] ? [{ id, ...this.picks[id]! }] : []));
    const right = new Set<string>();
    for (const f of this.hidden()) {
      const hits = mine.filter((c) => c.coin === f.coin && c.dir === f.dir && c.id !== f.owner && c.id !== this.mateOf(f.owner));
      if (hits.length === 0) continue;
      const pts = hits.length > 1 ? KHOTA_CATCH_SHARED : KHOTA_CATCH;
      for (const h of hits) {
        right.add(h.id);
        this.scores[h.id] += pts;
        this.tally(h.id).caught++;
        claims.push({ by: h.id, coin: h.coin, dir: h.dir, right: true, points: pts });
      }
      this.caught.push({ coin: f.coin, dir: f.dir, owner: f.owner });
      caughtNow.push(f.coin);
      // a caught coin can't flip any more
      if (this.jugaad[f.owner] === 'armed') this.jugaad[f.owner] = 'ready';
    }
    for (const c of mine) {
      if (right.has(c.id)) continue;
      this.scores[c.id] += KHOTA_WRONG;
      this.tally(c.id).wrong++;
      claims.push({ by: c.id, coin: c.coin, dir: c.dir, right: false, points: KHOTA_WRONG });
    }
    claims.sort((a, b) => this.order.indexOf(a.by) - this.order.indexOf(b.by));
    this.lastClaims = claims;
    this.moves++;
    this.locked = [];
    this.picks = {};
    this.autos = [];
    const out = [ev({ type: 'claims', claims: claims.map((c) => ({ ...c })), caught: caughtNow })];
    this.phase = 'weigh';
    const next = this.hidden().length > 0 ? this.nextWeigher(this.weigher ?? this.starter, false) : null;
    if (!next) return [...out, ...this.end()];
    this.turnId = next;
    return out;
  }

  /** the next player still in with weighings left, in seat order from `from` (itself first when `self`) */
  nextWeigher(from: string, self: boolean): string | null {
    const n = this.order.length;
    const at = this.order.indexOf(from);
    for (let k = self ? 0 : 1; k <= n; k++) {
      const p = this.order[(at + k) % n];
      if (!this.isOut(p) && this.weighsLeft[p] > 0) return p;
    }
    return null;
  }

  private end(): GameEvent[] {
    if (this.over) return [];
    // forgeries never caught pay their forgers (still in)
    if (!this.aborted && !this.closed) {
      for (const f of this.hidden()) {
        if (this.isOut(f.owner)) continue;
        this.scores[f.owner] += KHOTA_HIDDEN;
        this.tally(f.owner).hidden++;
      }
    }
    this.over = true;
    this.phase = 'over';
    this.turnId = null;
    this.endsAt = null;
    this.locked = [];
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
    // 2v2: the game ends once a whole team is gone
    const done = this.teams ? this.teams.some((t) => t.every((p) => this.isOut(p))) : left.length <= 1;
    if (done) {
      // a kick leaves no fair winner; a walk-out hands the game to whoever is left
      if (kicked || left.length === 0) this.aborted = true;
      else this.walkout = true;
      return this.end();
    }
    // a lock step waits only for seats still in
    if (this.locking) return this.waiting().length === 0 ? this.resolve() : [];
    if (this.turnId !== id) return [];
    const next = this.nextWeigher(id, false);
    if (!next) return this.end();
    this.turnId = next;
    return [];
  }

  /** the best score among those still in; ties share */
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

  /** once over: those still in by score (equal scores share), then the leavers, the later out ranks better; kicked players have none */
  placeOf(id: string): number | null {
    if (!this.over || this.aborted || this.kicked.has(id) || !this.order.includes(id)) return null;
    if (this.teams) return this.placeRec[id] ?? null;
    const still = this.alive();
    if (still.includes(id)) return 1 + still.filter((p) => this.scores[p] > this.scores[id]).length;
    const gone = this.out.filter((p) => !this.kicked.has(p));
    return still.length + gone.length - gone.indexOf(id);
  }

  /** the table as `meId` sees it: secrets only for their own seat (2v2: also the partner's forgery and Jugaad); watchers see none until the end */
  view(meId: string, seated: boolean): KhotaSikkaView {
    const me = seated && this.order.includes(meId) ? meId : null;
    const places: Record<string, number> = {};
    if (this.over) for (const id of this.order) {
      const p = this.placeOf(id);
      if (p !== null) places[id] = p;
    }
    const pick = me ? this.picks[me] : undefined;
    const myLock = me && this.locked.includes(me) ? { forge: this.phase === 'forge' && pick ? { ...pick } : null, claim: this.phase === 'claim' && pick ? { ...pick } : null } : null;
    const mate = me ? this.mateOf(me) : null;
    const mateForgery = mate ? this.forgery[mate] : null;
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
      expert: this.expert,
      coins: this.coins,
      phase: this.phase,
      turnId: this.phase === 'weigh' ? this.turnId : null,
      weighsLeft: { ...this.weighsLeft },
      scalesLeft: { ...this.scalesLeft },
      history: this.history.map((h) => ({ ...h, pans: h.pans.map((p) => [...p]), result: [...h.result], flipped: this.over ? [...h.flipped] : null })),
      caught: this.caught.map((c) => ({ ...c })),
      lastClaims: this.lastClaims ? this.lastClaims.map((c) => ({ ...c })) : null,
      lock: { locked: this.locking ? [...this.locked] : [], endsAt: this.locking ? this.endsAt : null, now: Date.now() },
      myDealt: me ? [...this.dealt[me]] : [],
      myForgery: me && this.forgery[me] ? { ...this.forgery[me]! } : null,
      myJugaad: me ? this.jugaad[me] : 'off',
      myLock,
      forgeries: this.over ? Object.fromEntries(this.order.flatMap((id) => (this.forgery[id] ? [[id, { ...this.forgery[id]! }]] : []))) : null,
      partnerForgery: mateForgery ? { ...mateForgery } : null,
      partnerJugaad: mate ? this.jugaad[mate] : null,
    };
  }
}
