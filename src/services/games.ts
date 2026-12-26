import { ObjectId } from 'mongodb';
import { istDay } from '../days.js';
import type { CatchDoc, Collections, GameDoc, GamePlayerDoc } from '../db/documents.js';
import { maybeModule } from '../games/registry.js';
import { HABIT_KEYS, habitsPipeline } from '../habits.js';
import type { GameRecord, PlayerStats } from '../models.js';
import {
  DAILY_GAME_REWARDS,
  GAME_HISTORY_DAYS,
  HARD_MISSIONS,
  levelOf,
  MIN_REWARD_GAME_SEC,
  PASS_XP,
  REPLAY_KEEP_DAYS,
  RESCUE,
  missionOf,
  SECRET_XP,
  xpOf,
  type CoinResult,
  type GameKind,
  type GamePage,
  type GameSummary,
  type ReplayResponse,
  type RescuePaid,
  type LifetimeStats,
} from '../types.js';
import type { InviteService } from './invites.js';
import type { LeagueService } from './league.js';
import { missionsWaitFor, type MissionCounts, type MissionDone, type MissionService } from './missions.js';
import { rankedSeats, type RankedService } from './ranked.js';
import type { RivalService } from './rivals.js';
import type { SeasonPassService } from './seasonPass.js';
import { ACCOUNT_FIELDS, AccountChange, type LoadedAccount } from './accountChange.js';
import { coinLedger } from './coinLedger.js';
import { StakeEscrow } from './escrow.js';
import { GameFees } from './gameFees.js';
import { RescueService, rescuesLeftOf } from './rescue.js';
import { boostOf } from './shop.js';
import { statsOf } from './users.js';

/** how long saved games are kept, in days */
export const GAME_KEEP_DAYS = { stopped: GAME_HISTORY_DAYS, finished: GAME_HISTORY_DAYS } as const;

/** saved games filter for one game; older games without a name are Bluff */
const gameFilter = (game: GameKind | null) => (game === null ? {} : game === 'bluff' ? { 'config.game': { $in: ['bluff', null] } } : { 'config.game': game });

/** a friendship's key: both user ids sorted and joined, as in services/friends.ts */
const pairKey = (a: string, b: string) => [a, b].sort().join('_');

/** a seat of the game being saved */
type Seat = GamePlayerDoc & { memberId: string };

/** a staked game's stakes while its accounts are written one after another */
interface Stakes {
  /** the stake moves: the game finished and somebody pays in */
  on: boolean;
  /** a stake was held for this account at the start */
  heldFor: (id: string) => boolean;
  /** this seat's held stake is paid in; any other held stake goes back */
  takes: (p: Seat | undefined) => boolean;
  winners: Seat[];
  /** what the saved game shows: bots' seats and every stake paid in */
  pot: number;
  /** paid in for sure before any winner is written: bots' seats, stakes with no hold, and the held stakes of everyone who didn't win */
  sure: number;
  /** each winner's own held stake as first read: every winner's part is worked out from these */
  own: Map<string, number>;
}

/** an account's write that lost to another one is worked out and tried again, up to this many tries with every piece and as many without missions and rank */
const MAX_TRIES = 5;

/** the mission counters that need to know who is friends with whom */
const FRIEND_COUNTERS = ['friendGames', 'friendWins'] as const;

/** one game's numbers in the shape of lifetime stats */
const asLifetime = (p: GamePlayerDoc, crazy7 = false): LifetimeStats => ({
  gamesPlayed: 1,
  wins: p.won ? 1 : 0,
  losses: p.loser ? 1 : 0,
  bluffs: p.stats.bluffs,
  bluffsCaught: p.stats.caught,
  goodCalls: p.stats.goodCalls,
  wrongCalls: p.stats.wrongCalls,
  cardsPickedUp: p.stats.pickedUp,
  plays: p.stats.plays ?? 0,
  chances: p.stats.chances ?? 0,
  crazy7Games: crazy7 ? 1 : 0,
  bonusXp: 0,
});

/** stats.perGame.<kind>: played, wins and (registry games) the game's own counters */
function perGameInc(game: GameKind, p: GamePlayerDoc): Record<string, number> {
  const out: Record<string, number> = { [`stats.perGame.${game}.played`]: 1, [`stats.perGame.${game}.wins`]: p.won ? 1 : 0 };
  if (!maybeModule(game)) return out;
  for (const [k, n] of Object.entries(p.stats.tallies ?? {})) {
    // only plain counter names reach the update
    if (/^[a-z][a-zA-Z0-9]{0,30}$/.test(k) && !BEST_TALLY.test(k) && k !== 'played' && k !== 'wins' && Number.isFinite(n)) out[`stats.perGame.${game}.${k}`] = n;
  }
  return out;
}

/** a registry game's best* counters (Fruit's bestReflex: 1000 − best reaction ms) keep the highest game, not a sum */
const BEST_TALLY = /^best[A-Z][a-zA-Z0-9]{0,26}$/;

/** stats.perGame.<kind>.best*: the highest one game reached, for $max */
function perGameMax(game: GameKind, p: GamePlayerDoc): Record<string, number> | null {
  if (!maybeModule(game)) return null;
  const out = Object.entries(p.stats.tallies ?? {}).filter(([k, n]) => BEST_TALLY.test(k) && Number.isFinite(n));
  return out.length > 0 ? Object.fromEntries(out.map(([k, n]) => [`stats.perGame.${game}.${k}`, n])) : null;
}

/** a player's numbers as saved: the Bluff bot habits only feed the account (addHabits), nothing reads them from saved games */
const savedStats = ({ habits: _habits, ...stats }: PlayerStats): PlayerStats => stats;

/** saves games, settles stakes, pays daily game rewards, counts missions, and adds to lifetime stats */
export class GameRecorder {
  /** stakes held at a game's start */
  private readonly escrow: StakeEscrow;
  /** what games that cost coins took at their start */
  private readonly fees: GameFees;
  private readonly rescue: RescueService;

  constructor(
    private readonly cols: Collections,
    private readonly missions: MissionService,
    private readonly league: LeagueService,
    private readonly ranked: RankedService,
    private readonly pass?: SeasonPassService,
    private readonly rivals?: RivalService,
    private readonly invites?: InviteService,
  ) {
    this.escrow = new StakeEscrow(cols);
    this.fees = new GameFees(cols);
    this.rescue = new RescueService(cols);
  }

  async save(record: GameRecord): Promise<CoinResult[]> {
    // a stopped game with no coins in it that was over at once, or that no account played, changes nothing: it isn't kept, so a start-stop loop can't fill the database
    const idle = record.status === 'ended_early' && record.config.stake === 0 && !record.held && !record.fees && !record.stakesLost;
    if (idle && (record.endedAt.getTime() - record.startedAt.getTime() < MIN_REWARD_GAME_SEC * 1000 || !record.players.some((p) => p.userId))) return [];
    // one game settles once: the first save claims its id, another copy of it (a deploy overlap) is skipped
    const gameOid = record.gameId && ObjectId.isValid(record.gameId) ? new ObjectId(record.gameId) : null;
    if (gameOid) {
      const claim = await this.cols.games.updateOne({ _id: gameOid }, { $setOnInsert: { endedAt: record.endedAt } }, { upsert: true });
      if (claim.upsertedCount === 0) {
        console.warn(`[games] game ${record.gameId} in room ${record.roomCode} was already saved; this copy is skipped`);
        return [];
      }
    }
    try {
      return await this.saveClaimed(record, gameOid);
    } catch (err) {
      // the claim goes with a failed save, so nothing half-made stays in the list
      if (gameOid) await this.cols.games.deleteOne({ _id: gameOid, players: { $exists: false } }).catch(() => {});
      throw err;
    }
  }

  private async saveClaimed(record: GameRecord, gameOid: ObjectId | null): Promise<CoinResult[]> {
    const finished = record.status === 'finished';
    const durationSec = Math.round((record.endedAt.getTime() - record.startedAt.getTime()) / 1000);
    // only real games count towards the daily rewards: finished and long enough
    const counts = finished && durationSec >= MIN_REWARD_GAME_SEC;
    // who this game moves rank points for: a game somebody stopped too (they come last)
    const rated = durationSec >= MIN_REWARD_GAME_SEC ? rankedSeats(record) : [];
    const nameOf = new Map(record.players.map((p) => [p.memberId, p.name]));
    const players: Seat[] = record.players.map((p) => ({
      memberId: p.memberId,
      userId: p.userId ? new ObjectId(p.userId) : null,
      name: p.name,
      guest: !p.userId && !p.bot,
      bot: p.bot,
      place: p.place,
      won: finished && p.won && !p.kicked,
      loser: p.loser,
      kicked: p.kicked,
      coinChange: 0,
      bonus: 0,
      betChange: 0,
      stats: p.stats,
      // partners of one shared seat (rivals skip them)
      ...(p.side !== undefined && { side: p.side }),
    }));
    const now = new Date();
    const today = istDay(now);
    const game = record.config.game ?? 'bluff';
    const seatOf = new Map(players.flatMap((p) => (p.userId ? [[p.userId.toHexString(), p] as const] : [])));

    // every account the game touches is read ONCE, here: each one's pieces all decide from that and go out as one write
    const accounts = await this.accountsOf([...seatOf.keys(), ...Object.keys(record.held ?? {}), ...Object.keys(record.fees ?? {})]);
    const userOf = (p: GamePlayerDoc) => (p.userId ? accounts.get(p.userId.toHexString()) : undefined);

    // shop boosts running for each account, read once when the game ends; they only touch games that count
    const boosts = new Map<string, { xp: number; coins: number }>();
    for (const p of counts ? players : []) {
      const u = p.kicked ? undefined : userOf(p);
      if (u) boosts.set(u._id.toHexString(), { xp: boostOf(u, 'xp', now), coins: boostOf(u, 'coins', now) });
    }
    const boostOfP = (p: GamePlayerDoc) => (p.userId ? boosts.get(p.userId.toHexString()) : undefined) ?? { xp: 1, coins: 1 };
    const boostCoins = new Map<string, number>();
    const addBoostCoins = (memberId: string, n: number) => n > 0 && boostCoins.set(memberId, (boostCoins.get(memberId) ?? 0) + n);

    // coins only move when the game really finished; a stopped game costs nobody anything
    const stakes = await this.stakesOf(players, record, accounts);

    const feeLines = new Map<string, Pick<CoinResult, 'fee' | 'feeBack'>>();
    /** the coins a game moves before its bets: stakes paid in or given back, the winners' parts, what the game itself cost */
    const early = async (change: AccountChange) => {
      const p = seatOf.get(change.user._id.toHexString());
      this.settleStake(change, p, stakes, record.gameId);
      // what the game itself cost: spent, or back
      await this.settleFee(change, p, record, feeLines);
    };

    // a secret mission card done pays bonus XP, only in a game that counts for a logged-in player who wasn't removed
    const secretDone = new Set(record.players.filter((p) => p.secret?.done).map((p) => p.memberId));
    const secretXpOf = (p: Seat) => (counts && p.userId && !p.kicked && secretDone.has(p.memberId) ? SECRET_XP : 0);
    // a shop XP boost adds to this game's own XP (not missions or secret cards), in a game that counts
    const boostXpOf = (p: Seat) => (counts && p.userId && !p.kicked ? Math.round(xpOf(asLifetime(p)) * (boostOfP(p).xp - 1)) : 0);
    // a game few people play gives coins to everyone who played it to the end, win or lose
    const stayed = new Set(record.players.filter((p) => !p.kicked && !p.left).map((p) => p.memberId));
    const people = players.filter((p) => p.userId && !p.kicked);
    const ratedIds = new Set(rated.map((s) => s.memberId));
    // everyone's skill going into the game
    const skills = this.ranked.ratingsBefore(rated, (id) => accounts.get(id)?.ranked);
    // friendships are only read when somebody's missions ask for them; a failed lookup only loses this game's friends missions
    let pairs: Promise<Set<string>> | null = null;
    const friends = () =>
      (pairs ??= this.friendPairs(people.map((p) => p.userId!.toHexString())).catch((err: Error) => {
        console.error('[missions] could not read friends:', err.message);
        return new Set<string>();
      }));
    const missionsDone = new Map<string, MissionDone[]>();
    const ranks = new Map<string, NonNullable<CoinResult['rank']>>();
    const passXp = new Map<string, number>();

    /** everything else the game changes on an account: the daily ladder, coins for playing, stats, streak, habits, missions, league, rank and pass */
    const late = async (change: AccountChange) => {
      const p = seatOf.get(change.user._id.toHexString());
      if (!p) return;
      if (counts && !p.kicked) this.payDailyGameRewards(change, p, today, boostOfP(p).coins, addBoostCoins);
      if (counts && record.give && stayed.has(p.memberId)) this.payGive(change, p, record.give);
      if (finished && !p.kicked) {
        this.addLifetimeStats(change, p, game, secretXpOf(p) + boostXpOf(p));
        this.updateWinStreak(change, p);
      }
      // how each person really plays, for the bots; a stopped game's plays count too
      if (game === 'bluff') this.addHabits(change, p);
      if (counts && !p.kicked) {
        let done: MissionDone[] = [];
        // missions move only with games that count, like the daily ladder; finished ones are paid as they're saved
        if (!change.lean) {
          try {
            const boost = boostOfP(p).coins;
            const finishedNow = await this.countMissions(change, p, { config: record.config, counted: people, rated: ratedIds, secretDone, friends, now }, boost);
            done = finishedNow;
            change.onSaved(() => {
              missionsDone.set(p.memberId, finishedNow);
              // the boost's share of the coins paid
              addBoostCoins(p.memberId, finishedNow.reduce((sum, d) => sum + d.coins - (missionOf(d.id)?.coins ?? d.coins), 0));
            });
          } catch (err) {
            // a missions hiccup never costs the game's other results
            console.error('[missions] could not count a game:', (err as Error).message);
          }
        }
        // the weekly friends league counts games of 2+ logged-in people that count; never coins
        if (people.length >= 2) {
          const bluff = game === 'bluff';
          try {
            this.league.countInto(change, { won: p.won, goodCalls: bluff ? p.stats.goodCalls : 0, cleanBluffs: bluff ? Math.max(0, p.stats.bluffs - p.stats.caught) : 0 }, now);
          } catch (err) {
            console.error('[league] could not count a game:', (err as Error).message);
          }
        }
        // season pass XP: games that count, wins and missions finished, for logged-in people who weren't removed
        if (this.pass) {
          // a bought hard mission doesn't move the pass: coins can't buy its rewards
          const xp = PASS_XP.game + (p.won ? PASS_XP.win : 0) + PASS_XP.mission * done.filter((d) => !HARD_MISSIONS.some((h) => h.id === d.id)).length;
          try {
            this.pass.addXpInto(change, xp, now);
            change.onSaved(() => passXp.set(p.memberId, xp));
          } catch (err) {
            // a pass hiccup never costs the game's other results
            console.error('[pass] could not add XP:', (err as Error).message);
          }
        }
      }
      // every game is ranked: each person's rank points move by where they finished
      const seat = change.lean ? undefined : rated.find((s) => s.memberId === p.memberId);
      if (!seat) return;
      try {
        const rank = this.ranked.rateInto(change, seat, rated, skills, now);
        if (rank) change.onSaved(() => ranks.set(p.memberId, rank));
      } catch (err) {
        console.error('[ranked] could not rate a game:', (err as Error).message);
      }
    };

    // whoever didn't win is written first: a winner's part needs every stake that was paid in
    const order = [...accounts.keys()].sort((a, b) => Number(stakes.winners.includes(seatOf.get(a)!)) - Number(stakes.winners.includes(seatOf.get(b)!)));
    if (finished && this.betsMove(players, record.bets)) {
      // a bet is paid from what its loser holds once the stake and the price have moved, and before the game's rewards: those coins go out first
      for (const id of order) await this.write(accounts, id, early);
      await this.settleBets(players, record.bets, accounts);
      for (const id of order) await this.write(accounts, id, late);
    } else {
      for (const id of order) {
        await this.write(accounts, id, async (change) => {
          await early(change);
          await late(change);
        });
      }
    }

    const doc: GameDoc = {
      _id: gameOid ?? new ObjectId(),
      roomCode: record.roomCode,
      config: record.config,
      status: record.status,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      durationSec,
      stake: record.config.stake,
      pot: stakes.pot,
      players: players.map(({ memberId: _memberId, ...p }) => ({ ...p, stats: savedStats(p.stats) })),
      // who caught whom lying, between logged-in players who weren't removed (for the rivals records)
      catches: finished ? this.catchesOf(players, record.catches) : [],
      winnerName: players.find((p) => p.won)?.name ?? null,
      loserName: players.find((p) => p.loser)?.name ?? null,
      awards: record.awards.map((a) => ({
        emoji: a.emoji,
        title: a.title,
        detail: a.detail,
        names: a.playerIds.map((id) => nameOf.get(id) ?? 'Someone'),
      })),
      // the step-by-step replay, when the room recorded one and someone with an account can open it
      ...(record.replay && record.replay.steps.length > 0 && players.some((p) => p.userId) ? { replay: record.replay } : {}),
      // games that count go into the head-to-head totals right away
      ...(counts && { rivalsCounted: true }),
    };
    if (gameOid) await this.cols.games.replaceOne({ _id: gameOid }, doc);
    else await this.cols.games.insertOne(doc);
    if (counts) await this.rivals?.count(doc).catch((err: Error) => console.error('[rivals] could not count a game:', err.message));

    // new players who came through a friend's link: their sure coins, and the friend spin for who brought them
    const welcomes =
      counts && people.length >= 2 && this.invites
        ? await this.invites.count(people.map((p) => p.userId!), now, people.flatMap((p) => userOf(p) ?? [])).catch((err: Error) => {
            console.error('[invites] could not count a game:', err.message);
            return new Map<string, NonNullable<CoinResult['welcome']>>();
          })
        : new Map<string, NonNullable<CoinResult['welcome']>>();
    for (const [id, w] of welcomes) {
      const u = accounts.get(id);
      if (u) u.coins += w.coins;
    }

    // whoever this game left low gets rescue coins, before anyone sees the result
    const rescued = new Map<string, RescuePaid>();
    for (const p of players) {
      const u = userOf(p);
      // not asked for when the account as saved can't be due: a stake still held, a closed account, or today's are used up
      if (!u || u.coins >= RESCUE.below || u.held || u.deletedAt || u.blocked === true || rescuesLeftOf(u, today) === 0) continue;
      const r = await this.rescue.pay(u._id, today).catch((err: Error) => {
        console.error('[rescue] could not pay:', err.message);
        return null;
      });
      if (!r) continue;
      u.coins = r.user.coins;
      rescued.set(u._id.toHexString(), r.paid);
    }
    return players.map((p) => {
      const u = userOf(p);
      return {
        playerId: p.memberId,
        change: p.coinChange,
        bonus: p.bonus,
        coins: u?.coins ?? null,
        level: u ? levelOf(statsOf(u)) : null,
        gamesToday: u ? (u.gamesTodayDay === today ? (u.gamesToday ?? 0) : 0) : null,
        counted: counts && !!u && !p.kicked,
        bets: p.betChange ?? 0,
        // same rule as addLifetimeStats: finished games of logged-in players who weren't removed
        xp: finished && u && !p.kicked ? xpOf(asLifetime(p)) : 0,
        // both already added to coins and stats.bonusXp above
        missionsDone: u ? (missionsDone.get(p.memberId) ?? []) : [],
        secretXp: u ? secretXpOf(p) : 0,
        boostXp: u ? boostXpOf(p) : 0,
        boostCoins: u ? (boostCoins.get(p.memberId) ?? 0) : 0,
        rank: u ? (ranks.get(p.memberId) ?? null) : null,
        winStreak: finished && u && !p.kicked ? (u.winStreak ?? 0) : null,
        passXp: u ? (passXp.get(p.memberId) ?? 0) : 0,
        ...(u && welcomes.has(u._id.toHexString()) && { welcome: welcomes.get(u._id.toHexString()) }),
        ...(u && rescued.has(u._id.toHexString()) && { rescue: rescued.get(u._id.toHexString()) }),
        ...feeLines.get(p.memberId),
        ...(p.give && { give: p.give }),
      };
    });
  }

  /** the accounts by id, read in ONE query with everything a game's end decides from */
  private async accountsOf(ids: string[]): Promise<Map<string, LoadedAccount>> {
    const oids = [...new Set(ids)].filter((id) => /^[0-9a-f]{24}$/i.test(id)).map((id) => new ObjectId(id));
    if (oids.length === 0) return new Map();
    const users = await this.cols.users.find({ _id: { $in: oids } }, { projection: ACCOUNT_FIELDS }).toArray();
    return new Map(users.map((u) => [u._id.toHexString(), u]));
  }

  /**
   * one account's pieces in ONE guarded update, and the account as saved back into the map. When something a piece decided from
   * changed since the read (another game, a mission swap, a stake given back), nothing is written: the account is read again
   * and every piece worked out again, so nothing is paid twice and nothing is lost
   */
  private async write(accounts: Map<string, LoadedAccount>, id: string, build: (change: AccountChange) => Promise<void>): Promise<void> {
    for (let tries = 0; tries < 2 * MAX_TRIES; tries++) {
      const user = accounts.get(id);
      if (!user) return;
      // missions and rank kept losing to other writes: the rest of the game is saved without them
      if (tries === MAX_TRIES) console.error('[games] gave up saving missions and rank with a game after', MAX_TRIES, 'tries');
      const change = new AccountChange(user, tries >= MAX_TRIES);
      await build(change);
      if (change.empty) return;
      const saved = await this.cols.users.findOneAndUpdate(change.filter(), change.pipeline(), { returnDocument: 'after', projection: ACCOUNT_FIELDS });
      if (saved) {
        accounts.set(id, saved);
        change.saved(saved);
        return;
      }
      const fresh = await this.cols.users.findOne({ _id: user._id }, { projection: ACCOUNT_FIELDS });
      // the account is gone: there is nothing to save
      if (!fresh) {
        accounts.delete(id);
        return;
      }
      accounts.set(id, fresh);
    }
    console.error('[games] gave up saving an account after', 2 * MAX_TRIES, 'tries');
  }

  /** a finished game's stake: every logged-in, non-kicked player pays it (held at the start, or taken now); the winner gets the whole pot.
   * With no winner (only bots were left), whoever walked out or was knocked out still pays; their stake just goes */
  private async stakesOf(players: Seat[], record: GameRecord, accounts: Map<string, LoadedAccount>): Promise<Stakes> {
    const finished = record.status === 'finished';
    const stake = record.config.stake;
    const anyWinner = players.some((p) => p.won);
    const pays = (p: GamePlayerDoc) => anyWinner || p.loser || (p.place !== null && p.place > 1);
    // a draw has no winner and no loser: nothing is paid in, so held stakes go back
    const on = finished && stake > 0 && players.some((p) => p.userId && !p.kicked && pays(p));
    const heldFor = (id: string) => !!record.gameId && !!record.held && Object.hasOwn(record.held, id);
    const s: Stakes = {
      on,
      heldFor,
      // except a staked game a player ended before anyone won: every player's held stake is lost
      takes: (p) => !!p && !p.kicked && ((on && pays(p)) || (!finished && !!record.stakesLost)),
      // one winner takes it all; a winning 2v2 team splits it (any odd coin goes to the first). A bot's share just goes
      winners: on ? players.filter((p) => p.won) : [],
      pot: 0,
      sure: 0,
      own: new Map(),
    };
    if (!on) return s;
    // bots have no coins, but their seats still count: a person who wins takes the stake for every seat
    s.sure = stake * players.filter((p) => p.bot && !p.kicked).length;
    s.sure += await this.takeUnheld(players.filter((p) => p.userId && !p.kicked && pays(p) && !heldFor(p.userId.toHexString())), stake, accounts);
    s.pot = s.sure;
    for (const w of s.winners) {
      const u = w.userId ? accounts.get(w.userId.toHexString()) : undefined;
      if (u && heldFor(u._id.toHexString())) s.own.set(u._id.toHexString(), u.held && u.held.game === record.gameId ? u.held.amount : 0);
    }
    return s;
  }

  /** one account's part of the stake, in its one write: a held stake is paid in or goes back (guarded on the hold), and a winner takes their part of the pot */
  private settleStake(change: AccountChange, p: Seat | undefined, s: Stakes, gameId: string | undefined): void {
    const id = change.user._id.toHexString();
    /** their own stake that went back since the first read */
    let short = 0;
    if (p && gameId && s.heldFor(id) && s.takes(p)) {
      // held at the start: already out of their coins, so it's only paid in (nothing if it was given back)
      const paid = this.escrow.takeInto(change, gameId);
      short = (s.own.get(id) ?? paid) - paid;
      change.onSaved(() => {
        p.coinChange -= paid;
        if (!s.on) return;
        s.pot += paid;
        if (!s.own.has(id)) s.sure += paid;
      });
    } else if (gameId && s.heldFor(id)) {
      // stakes still held (a stopped game, removed players) go back
      this.escrow.refundInto(change, gameId);
    }
    const place = p ? s.winners.indexOf(p) : -1;
    if (!p || place < 0) return;
    const all = s.sure + [...s.own.values()].reduce((sum, n) => sum + n, 0);
    const share = Math.floor(all / s.winners.length) + (place === 0 ? all % s.winners.length : 0);
    // a winner whose own stake went back in between takes that much less, so no coin is made
    const part = Math.max(0, share - short);
    if (part === 0) return;
    change.inc('coins', part);
    change.onSaved(() => {
      coinLedger.add('win', part);
      p.coinChange += part;
    });
  }

  /** older staked games with no hold: every logged-in, non-kicked player who pays has the stake taken now, each in its own write (what was really paid is only known then); returns what was paid in */
  private async takeUnheld(payers: Seat[], stake: number, accounts: Map<string, LoadedAccount>): Promise<number> {
    let paidIn = 0;
    for (const p of payers) {
      // never below zero: take the stake, or what's left if an admin removed coins mid-game
      const before = await this.cols.users.findOneAndUpdate(
        { _id: p.userId! },
        [{ $set: { coins: { $max: [0, { $subtract: ['$coins', stake] }] } } }],
        { returnDocument: 'before', projection: { coins: 1 } },
      );
      const paid = Math.min(before?.coins ?? 0, stake);
      coinLedger.add('stake', -paid);
      p.coinChange -= paid;
      paidIn += paid;
      const u = accounts.get(p.userId!.toHexString());
      if (u) u.coins -= paid;
    }
    return paidIn;
  }

  /** coins for playing, in the account's one write */
  private payGive(change: AccountChange, p: Seat, coins: number): void {
    change.inc('coins', coins);
    change.onSaved(() => {
      coinLedger.add('game_give', coins);
      p.give = coins;
    });
  }

  /** the game's price a person paid at the start: back when the game was stopped early or they were removed, spent otherwise; in the account's one write, with the member's line.
   * A database hiccup never stops the save: a price that isn't settled here goes back later (GameFees.refundOrphans) */
  private async settleFee(change: AccountChange, p: Seat | undefined, record: GameRecord, lines: Map<string, Pick<CoinResult, 'fee' | 'feeBack'>>): Promise<void> {
    const { gameId, fees } = record;
    const id = change.user._id.toHexString();
    if (!gameId || !fees || !Object.hasOwn(fees, id)) return;
    const back = record.feeBack === true || p?.kicked === true;
    try {
      const coins = await this.fees.settle(change.user._id, gameId, fees[id], back, change);
      if (p && coins > 0) change.onSaved(() => lines.set(p.memberId, back ? { feeBack: coins } : { fee: coins }));
    } catch (err) {
      console.error('[fees] could not settle a game price:', (err as Error).message);
    }
  }

  /** a bet that moves coins: both sides count and at least one is a person with an account */
  private betsMove(players: Seat[], bets: GameRecord['bets']): boolean {
    const byMember = new Map(players.map((p) => [p.memberId, p]));
    const counts = (p: GamePlayerDoc | undefined): p is GamePlayerDoc => !!p && !p.kicked && (!!p.userId || !!p.bot);
    return bets.some((bet) => {
      const from = byMember.get(bet.from);
      const to = byMember.get(bet.to);
      return counts(from) && counts(to) && !(from.bot && to.bot);
    });
  }
  /** each bet's loser pays the winner, never below zero; bets with a removed or guest player don't count.
   * Bots have no coins: what a person loses to a bot is gone, what they win from one is new.
   * Each bet is its own write: what its loser could really pay is only known then, and its winner gets exactly that */
  private async settleBets(players: Seat[], bets: GameRecord['bets'], accounts: Map<string, LoadedAccount>): Promise<void> {
    const byMember = new Map(players.map((p) => [p.memberId, p]));
    const counts = (p: GamePlayerDoc | undefined): p is GamePlayerDoc => !!p && !p.kicked && (!!p.userId || !!p.bot);
    /** the balance as last read moves with the bet, for accounts nothing else is written to after it */
    const moved = (userId: ObjectId, coins: number) => {
      const u = accounts.get(userId.toHexString());
      if (u) u.coins += coins;
    };
    for (const bet of bets) {
      const from = byMember.get(bet.from);
      const to = byMember.get(bet.to);
      if (!counts(from) || !counts(to) || (from.bot && to.bot)) continue;
      let paid = bet.amount;
      if (from.userId) {
        const before = await this.cols.users.findOneAndUpdate(
          { _id: from.userId },
          [{ $set: { coins: { $max: [0, { $subtract: ['$coins', bet.amount] }] } } }],
          { returnDocument: 'before', projection: { coins: 1 } },
        );
        paid = Math.min(before?.coins ?? 0, bet.amount);
        if (paid === 0) continue;
        coinLedger.add('bet', -paid);
        from.betChange = (from.betChange ?? 0) - paid;
        moved(from.userId, -paid);
      }
      if (to.userId) {
        await this.cols.users.updateOne({ _id: to.userId }, { $inc: { coins: paid } });
        coinLedger.add('bet', paid);
        to.betChange = (to.betChange ?? 0) + paid;
        moved(to.userId, paid);
      }
    }
  }

  /** adds one to the player's games today (IST); reaching a DAILY_GAME_REWARDS step pays its coins (more with a coin boost), win or lose */
  private payDailyGameRewards(change: AccountChange, p: Seat, today: string, coinBoost: number, onBoost: (memberId: string, extra: number) => void): void {
    const stepAt = (games: number | undefined) => {
      const base = DAILY_GAME_REWARDS.find((r) => r.games === games)?.coins ?? 0;
      return { base, reward: Math.floor(base * coinBoost) };
    };
    // one atomic step: a new day restarts the count, so each count is reached once a day
    const games = { $cond: [{ $eq: ['$gamesTodayDay', today] }, { $add: [{ $ifNull: ['$gamesToday', 0] }, 1] }, 1] };
    change.expr('gamesToday', games);
    change.set('gamesTodayDay', today);
    // the step's coins ride in the same write: the database picks them by the count it reaches
    change.add('coins', { $switch: { branches: DAILY_GAME_REWARDS.map((r) => ({ case: { $eq: [games, r.games] }, then: stepAt(r.games).reward })), default: 0 } });
    change.onSaved((saved) => {
      const { base, reward } = stepAt(saved.gamesToday);
      if (reward <= 0) return;
      coinLedger.add('daily_games', reward);
      p.bonus = reward;
      onBoost(p.memberId, reward - base);
    });
  }

  /** a finished game: a win adds one to the win streak, anything else starts it again (logged-in players who weren't removed) */
  private updateWinStreak(change: AccountChange, p: GamePlayerDoc): void {
    if (p.won) change.inc('winStreak', 1);
    else change.set('winStreak', 0);
  }

  /** bonusXp: XP from the player's secret mission card this game */
  private addLifetimeStats(change: AccountChange, p: GamePlayerDoc, game: GameKind, bonusXp: number): void {
    // plays and chances feed the Bluff lie rate: only Bluff games add them
    const bluff = game === 'bluff';
    const inc: Record<string, number> = {
      'stats.gamesPlayed': 1,
      'stats.wins': p.won ? 1 : 0,
      'stats.losses': p.loser ? 1 : 0,
      'stats.bluffs': p.stats.bluffs,
      'stats.bluffsCaught': p.stats.caught,
      'stats.goodCalls': p.stats.goodCalls,
      'stats.wrongCalls': p.stats.wrongCalls,
      'stats.cardsPickedUp': p.stats.pickedUp,
      'stats.plays': bluff ? (p.stats.plays ?? 0) : 0,
      'stats.chances': bluff ? (p.stats.chances ?? 0) : 0,
      'stats.crazy7Games': game === 'crazy7' ? 1 : 0,
      'stats.rangGames': game === 'rang' ? 1 : 0,
      'stats.bonusXp': bonusXp,
      // every game by kind, with a registry game's own counters
      ...perGameInc(game, p),
    };
    for (const [path, n] of Object.entries(inc)) change.inc(path, n);
    for (const [path, n] of Object.entries(perGameMax(game, p) ?? {})) change.max(path, n);
  }

  /** counts a game for one logged-in, non-removed player's missions, in the account's one write; returns what they finished */
  private async countMissions(
    change: AccountChange,
    p: Seat,
    g: {
      config: GameRecord['config'];
      /** the game's logged-in players who weren't removed */
      counted: Seat[];
      /** whose rank points this game moves */
      rated: Set<string>;
      secretDone: Set<string>;
      /** pair keys of the accepted friendships among the counted players, read on first use */
      friends: () => Promise<Set<string>>;
      now: Date;
    },
    coinBoost: number,
  ): Promise<MissionDone[]> {
    const { config } = g;
    const crazy7 = config.game === 'crazy7';
    const bluff = (config.game ?? 'bluff') === 'bluff';
    const me = p.userId!.toHexString();
    const others = g.counted.filter((q) => q.userId!.toHexString() !== me);
    // friendships matter only while one of their unfinished missions counts games with a friend
    const asks = others.length > 0 && missionsWaitFor(change.user.missions, me, FRIEND_COUNTERS, g.now);
    const pairs = asks ? await g.friends() : new Set<string>();
    // another logged-in, non-removed player of this game is an accepted friend
    const withFriend = others.some((q) => pairs.has(pairKey(me, q.userId!.toHexString())));
    const tally: MissionCounts = {
      games: 1,
      wins: p.won ? 1 : 0,
      goodCalls: bluff ? p.stats.goodCalls : 0,
      cleanBluffs: bluff ? Math.max(0, p.stats.bluffs - p.stats.caught) : 0,
      crazy7Games: crazy7 ? 1 : 0,
      crazy7Wins: crazy7 && p.won ? 1 : 0,
      rangGames: config.game === 'rang' ? 1 : 0,
      rangWins: config.game === 'rang' && p.won ? 1 : 0,
      sevens: crazy7 ? (p.stats.sevens ?? 0) : 0,
      friendGames: withFriend ? 1 : 0,
      secrets: g.secretDone.has(p.memberId) ? 1 : 0,
      bluffWins: bluff && p.won ? 1 : 0,
      bluffs: bluff ? p.stats.bluffs : 0,
      rankedGames: g.rated.has(p.memberId) ? 1 : 0,
      rankedWins: g.rated.has(p.memberId) && p.won ? 1 : 0,
      teamWins: config.teams && bluff && p.won ? 1 : 0,
      friendWins: withFriend && p.won ? 1 : 0,
      lastCalls: crazy7 ? (p.stats.lastCalls ?? 0) : 0,
      stacks: crazy7 ? (p.stats.stacks ?? 0) : 0,
      // a registry game's own counters (Ludo: games, wins, kills, gotis home, sixes)
      ...(maybeModule(config.game)?.missionCounts(p.stats.tallies ?? {}, p.won) ?? {}),
    };
    return this.missions.countInto(change, tally, g.now, coinBoost);
  }

  /** catches between logged-in players who weren't removed, by user id; older records have none */
  private catchesOf(players: (GamePlayerDoc & { memberId: string })[], catches: GameRecord['catches'] | undefined): CatchDoc[] {
    const userOf = new Map(players.filter((p) => p.userId && !p.kicked).map((p) => [p.memberId, p.userId!]));
    return (catches ?? []).flatMap((c) => {
      const by = userOf.get(c.by);
      const of = userOf.get(c.of);
      return by && of && c.n > 0 ? [{ by, of, n: c.n }] : [];
    });
  }

  /** pair keys of the accepted friendships among these accounts */
  private async friendPairs(userIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(userIds)];
    const pairs = ids.flatMap((a, i) => ids.slice(i + 1).map((b) => pairKey(a, b)));
    if (pairs.length === 0) return new Set();
    const links = await this.cols.friends.find({ pair: { $in: pairs }, status: 'accepted' }, { projection: { pair: 1 } }).toArray();
    return new Set(links.map((f) => f.pair));
  }

  /** adds this game's true plays to the account's habits, older games fading (server only; the bots read them at the next join or deal) */
  private addHabits(change: AccountChange, p: GamePlayerDoc): void {
    const h = p.stats.habits;
    // a game with nothing to learn from (Seedhi, no turns) leaves the old ones as they were
    if (!h || !HABIT_KEYS.some((k) => h[k] > 0)) return;
    change.stages(habitsPipeline(h));
  }

  /** drops the replay of games older than REPLAY_KEEP_DAYS (the result stays); walks only games still holding one, oldest first */
  async clearOldReplays(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - REPLAY_KEEP_DAYS * 86_400_000);
    const res = await this.cols.games.updateMany({ replay: { $exists: true }, endedAt: { $lt: before } }, { $unset: { replay: '' } });
    return res.modifiedCount;
  }

  /**
   * deletes stopped games after GAME_KEEP_DAYS.stopped, the rest after GAME_KEEP_DAYS.finished and chess games older than that;
   * never finished games the head-to-head totals haven't counted yet (stats, ratings and leaderboards live on the accounts)
   */
  async clearOldGames(now = new Date()): Promise<number> {
    const before = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const stopped = await this.cols.games.deleteMany({ status: 'ended_early', endedAt: { $lt: before(GAME_KEEP_DAYS.stopped) } });
    const finished = await this.cols.games.deleteMany({
      status: 'finished',
      endedAt: { $lt: before(GAME_KEEP_DAYS.finished) },
      $or: [{ rivalsCounted: true }, { durationSec: { $lt: MIN_REWARD_GAME_SEC } }],
    });
    const chess = await this.cols.chessGames.deleteMany({ endedAt: { $lt: before(GAME_KEEP_DAYS.finished) } });
    return stopped.deletedCount + finished.deletedCount + chess.deletedCount;
  }

  /** clearOldGames once per IST month (the first check on or after the 1st), claimed on the settings so only one server runs it; null when already done */
  async clearOldGamesMonthly(now = new Date()): Promise<number | null> {
    const month = istDay(now).slice(0, 7);
    const claim = await this.cols.settings.updateOne({ _id: 'app', gamesClearedMonth: { $ne: month } }, { $set: { gamesClearedMonth: month } });
    if (claim.modifiedCount === 0) return null;
    try {
      return await this.clearOldGames(now);
    } catch (err) {
      // a failed run (a timeout) gives the month back, so the next check tries again instead of waiting a month
      await this.cols.settings.updateOne({ _id: 'app', gamesClearedMonth: month }, { $unset: { gamesClearedMonth: '' } }).catch(() => undefined);
      throw err;
    }
  }

  /** a saved game's replay for someone who played in it (or an admin); null when it isn't theirs or has none */
  async replayFor(gameId: string, userId: ObjectId, admin: boolean): Promise<ReplayResponse | null> {
    if (!ObjectId.isValid(gameId) || !/^[0-9a-f]{24}$/i.test(gameId)) return null;
    const filter = admin ? { _id: new ObjectId(gameId) } : { _id: new ObjectId(gameId), 'players.userId': userId };
    const g = await this.cols.games.findOne(filter, { projection: { status: 1, startedAt: 1, endedAt: 1, replay: 1 } });
    if (!g?.replay) return null;
    return { id: g._id.toHexString(), status: g.status, startedAt: g.startedAt.toISOString(), endedAt: g.endedAt.toISOString(), ...g.replay };
  }

  async recentFor(userId: ObjectId, limit: number): Promise<GameSummary[]> {
    // the replay's steps stay in the database; the list only says one exists
    const games = await this.cols.games
      .find({ 'players.userId': userId }, { projection: { 'replay.steps': 0 } })
      .sort({ endedAt: -1 })
      .limit(limit)
      .toArray();
    return games.map((g: GameDoc) => this.summaryOf(g, userId));
  }

  /** one page of a player's saved games, newest first, optionally one game only; a page past the end becomes the last page */
  async pageFor(userId: ObjectId, page: number, size: number, game: GameKind | null): Promise<GamePage> {
    const filter = { 'players.userId': userId, ...gameFilter(game) };
    const [total, groups] = await Promise.all([
      this.cols.games.countDocuments(filter),
      this.cols.games
        .aggregate<{ _id: GameKind; count: number }>([
          { $match: { 'players.userId': userId } },
          { $group: { _id: { $ifNull: ['$config.game', 'bluff'] }, count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);
    const shown = Math.min(Math.max(1, page), Math.max(1, Math.ceil(total / size)));
    const games =
      total === 0
        ? []
        : await this.cols.games
            .find(filter, { projection: { 'replay.steps': 0 } })
            .sort({ endedAt: -1 })
            .skip((shown - 1) * size)
            .limit(size)
            .toArray();
    const byGame = groups.map((g) => ({ game: g._id, count: g.count })).sort((a, b) => b.count - a.count || a.game.localeCompare(b.game));
    return { games: games.map((g) => this.summaryOf(g, userId)), total, page: shown, size, game, byGame };
  }

  /** a saved game as one player's list entry */
  private summaryOf(g: GameDoc, userId: ObjectId): GameSummary {
    const me = g.players.find((p) => p.userId?.equals(userId));
    return {
      id: g._id.toHexString(),
      roomCode: g.roomCode,
      endedAt: g.endedAt.toISOString(),
      durationSec: g.durationSec,
      status: g.status,
      game: g.config.game ?? 'bluff',
      decks: g.config.decks,
      stake: g.stake ?? 0,
      place: me?.place ?? null,
      won: me?.won ?? false,
      lost: me?.loser ?? false,
      kicked: me?.kicked ?? false,
      // stake and bets together
      coinChange: (me?.coinChange ?? 0) + (me?.betChange ?? 0),
      bonus: me?.bonus ?? 0,
      my: me
        ? { bluffs: me.stats.bluffs, caught: me.stats.caught, goodCalls: me.stats.goodCalls, wrongCalls: me.stats.wrongCalls, pickedUp: me.stats.pickedUp, picks: me.stats.picks ?? 0 }
        : null,
      myAwards: me ? g.awards.filter((a) => a.names.includes(me.name)).map((a) => ({ emoji: a.emoji, title: a.title })) : [],
      players: g.players.map((p) => ({ name: p.name, place: p.place, loser: p.loser, guest: p.guest, kicked: p.kicked ?? false, bot: p.bot ?? false })),
      hasReplay: !!g.replay,
    };
  }
}
