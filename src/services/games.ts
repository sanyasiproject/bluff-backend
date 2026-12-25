import { ObjectId, type AnyBulkWriteOperation } from 'mongodb';
import { istDay } from '../days.js';
import type { CatchDoc, Collections, GameDoc, GamePlayerDoc, UserDoc } from '../db/documents.js';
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
import type { MissionCounts, MissionDone, MissionService } from './missions.js';
import { rankedSeats, type RankedService } from './ranked.js';
import type { RivalService } from './rivals.js';
import type { SeasonPassService } from './seasonPass.js';
import { coinLedger } from './coinLedger.js';
import { StakeEscrow } from './escrow.js';
import { GameFees } from './gameFees.js';
import { RescueService } from './rescue.js';
import { boostOf } from './shop.js';
import { statsOf } from './users.js';

/** how long saved games are kept, in days */
export const GAME_KEEP_DAYS = { stopped: GAME_HISTORY_DAYS, finished: GAME_HISTORY_DAYS } as const;

/** saved games filter for one game; older games without a name are Bluff */
const gameFilter = (game: GameKind | null) => (game === null ? {} : game === 'bluff' ? { 'config.game': { $in: ['bluff', null] } } : { 'config.game': game });

/** a friendship's key: both user ids sorted and joined, as in services/friends.ts */
const pairKey = (a: string, b: string) => [a, b].sort().join('_');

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
    const players: (GamePlayerDoc & { memberId: string })[] = record.players.map((p) => ({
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

    // shop boosts running for each account, read once when the game ends; they only touch games that count
    const boosts = counts ? await this.boostsOf(players) : new Map<string, { xp: number; coins: number }>();
    const boostOfP = (p: GamePlayerDoc) => (p.userId ? boosts.get(p.userId.toHexString()) : undefined) ?? { xp: 1, coins: 1 };
    const boostCoins = new Map<string, number>();
    const addBoostCoins = (memberId: string, n: number) => n > 0 && boostCoins.set(memberId, (boostCoins.get(memberId) ?? 0) + n);

    // coins only move when the game really finished; a stopped game costs nobody anything
    const pot = finished ? await this.settleStake(players, record.config.stake, record) : 0;
    // except a staked game a player ended before anyone won: every player's held stake is lost
    if (!finished && record.stakesLost) await this.loseHeld(players, record);
    // stakes still held (a stopped game, removed players) go back
    await this.releaseHeld(record);
    // what the game itself cost: spent, or back
    const fees = await this.settleFees(players, record);
    if (finished) await this.settleBets(players, record.bets);
    if (counts) await this.payDailyGameRewards(players, (p) => boostOfP(p).coins, addBoostCoins);
    // a game few people play gives coins to everyone who played it to the end, win or lose
    const stayed = new Set(record.players.filter((p) => !p.kicked && !p.left).map((p) => p.memberId));
    const given = counts && record.give ? await this.payGive(players.filter((p) => p.userId && stayed.has(p.memberId)), record.give) : new Set<string>();
    for (const p of players) if (given.has(p.memberId)) p.give = record.give;

    const doc: GameDoc = {
      _id: gameOid ?? new ObjectId(),
      roomCode: record.roomCode,
      config: record.config,
      status: record.status,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      durationSec,
      stake: record.config.stake,
      pot,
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

    // a secret mission card done pays bonus XP, only in a game that counts for a logged-in player who wasn't removed
    const secretDone = new Set(record.players.filter((p) => p.secret?.done).map((p) => p.memberId));
    const secretXpOf = (p: GamePlayerDoc & { memberId: string }) => (counts && p.userId && !p.kicked && secretDone.has(p.memberId) ? SECRET_XP : 0);
    // a shop XP boost adds to this game's own XP (not missions or secret cards), in a game that counts
    const boostXpOf = (p: GamePlayerDoc & { memberId: string }) =>
      counts && p.userId && !p.kicked ? Math.round(xpOf(asLifetime(p)) * (boostOfP(p).xp - 1)) : 0;

    if (finished) await this.addLifetimeStats(players, record.config.game ?? 'bluff', (p) => secretXpOf(p) + boostXpOf(p));
    if (finished) await this.updateWinStreaks(players);
    // how each person really plays, for the bots; a stopped game's plays count too
    if ((record.config.game ?? 'bluff') === 'bluff') await this.addHabits(players);
    // missions move only with games that count, like the daily ladder; finished ones are paid as they're saved
    const missionsDone = counts
      ? await this.countMissions(players, record.config, new Set(rated.map((s) => s.memberId)), secretDone, (p) => boostOfP(p).coins, addBoostCoins)
      : new Map<string, MissionDone[]>();
    // the weekly friends league counts games of 2+ logged-in people that count; never coins
    const people = players.filter((p) => p.userId && !p.kicked);
    if (counts && people.length >= 2) {
      const bluff = (record.config.game ?? 'bluff') === 'bluff';
      await this.league
        .count(people.map((p) => ({ userId: p.userId!, won: p.won, goodCalls: bluff ? p.stats.goodCalls : 0, cleanBluffs: bluff ? Math.max(0, p.stats.bluffs - p.stats.caught) : 0 })))
        .catch((err: Error) => console.error('[league] could not count a game:', err.message));
    }
    // new players who came through a friend's link: their sure coins, and the friend spin for who brought them
    const welcomes =
      counts && people.length >= 2 && this.invites
        ? await this.invites.count(people.map((p) => p.userId!)).catch((err: Error) => {
            console.error('[invites] could not count a game:', err.message);
            return new Map<string, NonNullable<CoinResult['welcome']>>();
          })
        : new Map<string, NonNullable<CoinResult['welcome']>>();
    // every game is ranked: each person's rank points move by where they finished
    const ranks = await this.ranked.rate(rated).catch((err: Error) => {
      console.error('[ranked] could not rate a game:', err.message);
      return new Map<string, NonNullable<CoinResult['rank']>>();
    });

    // season pass XP: games that count, wins and missions finished, for logged-in people who weren't removed
    const passXp = new Map<string, number>();
    if (counts && this.pass) {
      for (const p of people) {
        // a bought hard mission doesn't move the pass: coins can't buy its rewards
        const done = (missionsDone.get(p.memberId) ?? []).filter((d) => !HARD_MISSIONS.some((h) => h.id === d.id)).length;
        const xp = PASS_XP.game + (p.won ? PASS_XP.win : 0) + PASS_XP.mission * done;
        try {
          await this.pass.addXp(p.userId!, xp);
          passXp.set(p.memberId, xp);
        } catch (err) {
          // a pass hiccup never costs the game's other results
          console.error('[pass] could not add XP:', (err as Error).message);
        }
      }
    }

    const today = istDay();
    const accounts = await this.cols.users
      .find(
        { _id: { $in: players.flatMap((p) => (p.userId ? [p.userId] : [])) } },
        { projection: { coins: 1, stats: 1, gamesToday: 1, gamesTodayDay: 1, winStreak: 1 } },
      )
      .toArray();
    const byId = new Map(accounts.map((u) => [u._id.toHexString(), u]));
    // whoever this game left low gets rescue coins, before anyone sees the result
    const rescued = new Map<string, RescuePaid>();
    for (const u of accounts.filter((a) => a.coins < RESCUE.below)) {
      const r = await this.rescue.pay(u._id, today).catch((err: Error) => {
        console.error('[rescue] could not pay:', err.message);
        return null;
      });
      if (!r) continue;
      u.coins = r.user.coins;
      rescued.set(u._id.toHexString(), r.paid);
    }
    return players.map((p) => {
      const u = p.userId ? byId.get(p.userId.toHexString()) : undefined;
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
        ...fees.get(p.memberId),
        ...(p.give && { give: p.give }),
      };
    });
  }

  /** every logged-in, non-kicked player pays the stake (held at the start, or taken now); the winner gets the whole pot.
   * With no winner (only bots were left), whoever walked out or was knocked out still pays; their stake just goes */
  private async settleStake(players: (GamePlayerDoc & { memberId: string })[], stake: number, record: Pick<GameRecord, 'held' | 'gameId'> = {}): Promise<number> {
    if (stake <= 0) return 0;
    const anyWinner = players.some((p) => p.won);
    const pays = (p: GamePlayerDoc) => anyWinner || p.loser || (p.place !== null && p.place > 1);
    // a draw has no winner and no loser: nothing is paid in, so held stakes go back (releaseHeld)
    if (!players.some((p) => p.userId && !p.kicked && pays(p))) return 0;
    // bots have no coins, but their seats still count: a person who wins takes the stake for every seat
    let pot = stake * players.filter((p) => p.bot && !p.kicked).length;
    for (const p of players) {
      if (!p.userId || p.kicked || !pays(p)) continue;
      // held at the start: already out of their coins, so it's only paid in (nothing if it was given back)
      if (record.gameId && record.held && Object.hasOwn(record.held, p.userId.toHexString())) {
        const paid = await this.escrow.take(p.userId, record.gameId);
        p.coinChange -= paid;
        pot += paid;
        continue;
      }
      // never below zero: take the stake, or what's left if an admin removed coins mid-game
      const before = await this.cols.users.findOneAndUpdate(
        { _id: p.userId },
        [{ $set: { coins: { $max: [0, { $subtract: ['$coins', stake] }] } } }],
        { returnDocument: 'before', projection: { coins: 1 } },
      );
      const paid = Math.min(before?.coins ?? 0, stake);
      coinLedger.add('stake', -paid);
      p.coinChange -= paid;
      pot += paid;
    }
    // one winner takes it all; a winning 2v2 team splits it (any odd coin goes to the first). A bot's share just goes
    const winners = players.filter((p) => p.won);
    for (const [i, w] of winners.entries()) {
      const share = Math.floor(pot / winners.length) + (i === 0 ? pot % winners.length : 0);
      if (share === 0 || !w.userId) continue;
      await this.cols.users.updateOne({ _id: w.userId! }, { $inc: { coins: share } });
      coinLedger.add('win', share);
      w.coinChange += share;
    }
    return pot;
  }

  /** a staked game ended before anyone won: each player's held stake is taken and goes to nobody (removed players are left to releaseHeld) */
  private async loseHeld(players: (GamePlayerDoc & { memberId: string })[], record: GameRecord): Promise<void> {
    if (!record.gameId || !record.held) return;
    for (const p of players) {
      if (!p.userId || p.kicked || !Object.hasOwn(record.held, p.userId.toHexString())) continue;
      p.coinChange -= await this.escrow.take(p.userId, record.gameId);
    }
  }

  /** stakes held for this game and not paid in go back to their accounts */
  private async releaseHeld(record: GameRecord): Promise<void> {
    if (!record.gameId || !record.held) return;
    for (const id of Object.keys(record.held)) if (ObjectId.isValid(id)) await this.escrow.refund(new ObjectId(id), record.gameId);
  }

  /** coins for playing, in one write; returns who got them. A database hiccup never stops the save */
  private async payGive(players: (GamePlayerDoc & { memberId: string })[], coins: number): Promise<Set<string>> {
    if (players.length === 0) return new Set();
    try {
      await this.cols.users.updateMany({ _id: { $in: players.map((p) => p.userId!) } }, { $inc: { coins } });
    } catch (err) {
      console.error('[gives] could not pay coins for playing:', (err as Error).message);
      return new Set();
    }
    coinLedger.add('game_give', coins * players.length);
    return new Set(players.map((p) => p.memberId));
  }

  /** the game's price each person paid at the start: back when the game was stopped early or they were removed, spent otherwise. Returns each member's line.
   * A database hiccup never stops the save: a price that isn't settled here goes back later (GameFees.refundOrphans) */
  private async settleFees(players: (GamePlayerDoc & { memberId: string })[], record: GameRecord): Promise<Map<string, Pick<CoinResult, 'fee' | 'feeBack'>>> {
    const out = new Map<string, Pick<CoinResult, 'fee' | 'feeBack'>>();
    const { gameId, fees } = record;
    if (!gameId || !fees) return out;
    const settle = async (userId: string, amount: number) => {
      const p = players.find((x) => x.userId?.toHexString() === userId);
      const back = record.feeBack === true || p?.kicked === true;
      const coins = await this.fees.settle(new ObjectId(userId), gameId, amount, back);
      if (p && coins > 0) out.set(p.memberId, back ? { feeBack: coins } : { fee: coins });
    };
    await Promise.all(Object.entries(fees).map(([id, amount]) => settle(id, amount).catch((err: Error) => console.error('[fees] could not settle a game price:', err.message))));
    return out;
  }

  /** each bet's loser pays the winner, never below zero; bets with a removed or guest player don't count.
   * Bots have no coins: what a person loses to a bot is gone, what they win from one is new */
  private async settleBets(players: (GamePlayerDoc & { memberId: string })[], bets: GameRecord['bets']): Promise<void> {
    const byMember = new Map(players.map((p) => [p.memberId, p]));
    const counts = (p: GamePlayerDoc | undefined): p is GamePlayerDoc => !!p && !p.kicked && (!!p.userId || !!p.bot);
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
      }
      if (to.userId) {
        await this.cols.users.updateOne({ _id: to.userId }, { $inc: { coins: paid } });
        coinLedger.add('bet', paid);
        to.betChange = (to.betChange ?? 0) + paid;
      }
    }
  }

  /** each logged-in player's running shop boosts (1 when none) */
  private async boostsOf(players: GamePlayerDoc[]): Promise<Map<string, { xp: number; coins: number }>> {
    const ids = players.flatMap((p) => (p.userId && !p.kicked ? [p.userId] : []));
    if (ids.length === 0) return new Map();
    const now = new Date();
    const users = await this.cols.users.find({ _id: { $in: ids } }, { projection: { shop: 1 } }).toArray();
    return new Map(users.map((u) => [u._id.toHexString(), { xp: boostOf(u, 'xp', now), coins: boostOf(u, 'coins', now) }]));
  }

  /** adds one to each player's games today (IST); reaching a DAILY_GAME_REWARDS step pays its coins (more with a coin boost), win or lose */
  private async payDailyGameRewards<P extends GamePlayerDoc & { memberId: string }>(
    players: P[],
    coinBoostOf: (p: P) => number,
    onBoost: (memberId: string, extra: number) => void,
  ): Promise<void> {
    const today = istDay();
    for (const p of players) {
      if (!p.userId || p.kicked) continue;
      // one atomic step: a new day restarts the count, so each count is reached once a day
      const user = await this.cols.users.findOneAndUpdate(
        { _id: p.userId },
        [
          {
            $set: {
              gamesToday: { $cond: [{ $eq: ['$gamesTodayDay', today] }, { $add: [{ $ifNull: ['$gamesToday', 0] }, 1] }, 1] },
              gamesTodayDay: today,
            },
          },
        ],
        { returnDocument: 'after', projection: { gamesToday: 1 } },
      );
      const base = DAILY_GAME_REWARDS.find((r) => r.games === user?.gamesToday)?.coins ?? 0;
      const reward = Math.floor(base * coinBoostOf(p));
      if (reward > 0) {
        await this.cols.users.updateOne({ _id: p.userId }, { $inc: { coins: reward } });
        coinLedger.add('daily_games', reward);
        p.bonus = reward;
        onBoost(p.memberId, reward - base);
      }
    }
  }

  /** a finished game: a win adds one to the win streak, anything else starts it again (logged-in players who weren't removed) */
  private async updateWinStreaks(players: GamePlayerDoc[]): Promise<void> {
    const updates: AnyBulkWriteOperation<UserDoc>[] = players
      .filter((p) => p.userId && !p.kicked)
      .map((p) => ({
        updateOne: { filter: { _id: p.userId! }, update: p.won ? { $inc: { winStreak: 1 } } : { $set: { winStreak: 0 } } },
      }));
    if (updates.length > 0) await this.cols.users.bulkWrite(updates);
  }

  /** bonusXpOf: XP from the player's secret mission card this game */
  private async addLifetimeStats<P extends GamePlayerDoc>(players: P[], game: GameKind, bonusXpOf: (p: P) => number): Promise<void> {
    // plays and chances feed the Bluff lie rate: only Bluff games add them
    const bluff = game === 'bluff';
    const updates: AnyBulkWriteOperation<UserDoc>[] = players
      .filter((p) => p.userId && !p.kicked)
      .map((p) => ({
        updateOne: {
          filter: { _id: p.userId! },
          update: {
            $inc: {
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
              'stats.bonusXp': bonusXpOf(p),
              // every game by kind, with a registry game's own counters
              ...perGameInc(game, p),
            },
            ...(perGameMax(game, p) ? { $max: perGameMax(game, p)! } : {}),
          },
        },
      }));
    if (updates.length > 0) await this.cols.users.bulkWrite(updates);
  }

  /** counts a game for each logged-in, non-removed player's missions; returns what each one finished, by member id */
  private async countMissions(
    players: (GamePlayerDoc & { memberId: string })[],
    config: GameRecord['config'],
    /** whose rank points this game moves */
    rated: Set<string>,
    secretDone: Set<string>,
    coinBoostOf: (p: GamePlayerDoc & { memberId: string }) => number,
    onBoost: (memberId: string, extra: number) => void,
  ): Promise<Map<string, MissionDone[]>> {
    const crazy7 = config.game === 'crazy7';
    const bluff = (config.game ?? 'bluff') === 'bluff';
    const counted = players.filter((p) => p.userId && !p.kicked);
    // a failed friends lookup only loses this game's friends missions
    const friends = await this.friendPairs(counted.map((p) => p.userId!.toHexString())).catch((err: Error) => {
      console.error('[missions] could not read friends:', err.message);
      return new Set<string>();
    });
    const done = new Map<string, MissionDone[]>();
    for (const p of counted) {
      const me = p.userId!.toHexString();
      // another logged-in, non-removed player of this game is an accepted friend
      const withFriend = counted.some((q) => q.userId!.toHexString() !== me && friends.has(pairKey(me, q.userId!.toHexString())));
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
        secrets: secretDone.has(p.memberId) ? 1 : 0,
        bluffWins: bluff && p.won ? 1 : 0,
        bluffs: bluff ? p.stats.bluffs : 0,
        rankedGames: rated.has(p.memberId) ? 1 : 0,
        rankedWins: rated.has(p.memberId) && p.won ? 1 : 0,
        teamWins: config.teams && bluff && p.won ? 1 : 0,
        friendWins: withFriend && p.won ? 1 : 0,
        lastCalls: crazy7 ? (p.stats.lastCalls ?? 0) : 0,
        stacks: crazy7 ? (p.stats.stacks ?? 0) : 0,
        // a registry game's own counters (Ludo: games, wins, kills, gotis home, sixes)
        ...(maybeModule(config.game)?.missionCounts(p.stats.tallies ?? {}, p.won) ?? {}),
      };
      try {
        const boost = coinBoostOf(p);
        const finishedNow = await this.missions.count(p.userId!, tally, undefined, boost);
        done.set(p.memberId, finishedNow);
        // the boost's share of the coins paid
        onBoost(p.memberId, finishedNow.reduce((sum, d) => sum + d.coins - (missionOf(d.id)?.coins ?? d.coins), 0));
      } catch (err) {
        // a missions hiccup never costs the game's other results
        console.error('[missions] could not count a game:', (err as Error).message);
      }
    }
    return done;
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

  /** adds this game's true plays to each account's habits, older games fading (server only; the bots read them at the next join or deal) */
  private async addHabits(players: GamePlayerDoc[]): Promise<void> {
    const updates: AnyBulkWriteOperation<UserDoc>[] = players.flatMap((p) => {
      const h = p.stats.habits;
      // a game with nothing to learn from (Seedhi, no turns) leaves the old ones as they were
      if (!p.userId || !h || !HABIT_KEYS.some((k) => h[k] > 0)) return [];
      return [{ updateOne: { filter: { _id: p.userId }, update: habitsPipeline(h) } }];
    });
    if (updates.length > 0) await this.cols.users.bulkWrite(updates);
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
