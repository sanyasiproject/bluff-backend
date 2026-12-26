import { ObjectId, type Filter, type UpdateFilter, type WithId } from 'mongodb';
import { istDay } from '../days.js';
import type { Actor, Collections, RankedDoc, UserDoc } from '../db/documents.js';
import type { GameRecord } from '../models.js';
import { DEFAULT_RATING, rate, type Rating } from '../rating.js';
import {
  divisionOf,
  RANK_DIVISIONS,
  RANK_PROTECTION,
  RANK_SEASON_DROP,
  SEASON_START_DELAY_DAYS,
  type CoinResult,
  type PublicProfile,
  type RankDivisionId,
  type RankView,
  type SeasonResult,
} from '../types.js';
import { ApiError } from '../http/errors.js';
import type { AccountChange } from './accountChange.js';
import { rankedSeasonDates, rankedSeasonNow, type SettingsService } from './settings.js';

/** rank points for each point of hidden skill (mu) won or lost */
const POINTS_PER_MU = 40;
/** a write that lost to another one is tried again, up to this many tries in all */
const MAX_TRIES = 5;

/** still playing when somebody stopped the game: behind everyone who had finished, ahead of whoever gave up */
const OPEN = 90;
/** walked out, stopped the game, or got no place */
const LAST = 99;

/** one logged-in person a game rates */
export interface RankedSeat {
  memberId: string;
  /** their account */
  userId: string;
  won: boolean;
  /** finishing rank (1 is best, equal ranks tie) */
  rank: number;
  /** who they play for: themselves, a shared seat or a 2v2 team. They are only compared with the other sides */
  side: string;
  /** 2v2: rated together with their partner */
  team?: boolean;
  /** somebody else stopped the game while they played on: they can win points but never lose any */
  safe?: boolean;
}

/** one player's result from a rated game */
export type RankResult = NonNullable<CoinResult['rank']>;

/**
 * shares of a full win's points a win and a loss move, by the division shown: higher divisions climb slower and fall faster.
 * Server-only on purpose: never in types.ts, so no app or player sees them
 */
const RANK_RATES: Record<RankDivisionId, { win: number; loss: number }> = {
  bronze: { win: 1, loss: 0.25 },
  silver: { win: 0.9, loss: 0.3 },
  gold: { win: 0.8, loss: 0.33 },
  platinum: { win: 0.7, loss: 0.35 },
  diamond: { win: 0.6, loss: 0.35 },
  badshah: { win: 0.5, loss: 0.33 },
};

/** the top division has no end, so it counts as this wide when working out how far into it someone is */
const TOP_DIVISION_WIDTH = 700;
const DAY_MS = 86_400_000;

/** points as one scale of divisions: the division's index plus how far into it (Gold 950 is 2.5) */
export function divisionPosition(points: number): number {
  const i = RANK_DIVISIONS.indexOf(divisionOf(points));
  const from = RANK_DIVISIONS[i].min;
  const to = RANK_DIVISIONS[i + 1]?.min ?? from + TOP_DIVISION_WIDTH;
  return i + (points - from) / (to - from);
}

/** the points at a place on that scale; nothing below 0 */
function pointsAt(position: number): number {
  if (position <= 0) return 0;
  const i = Math.min(Math.floor(position), RANK_DIVISIONS.length - 1);
  const from = RANK_DIVISIONS[i].min;
  const to = RANK_DIVISIONS[i + 1]?.min ?? from + TOP_DIVISION_WIDTH;
  return Math.round(from + (position - i) * (to - from));
}

/** where a new season starts someone who ended the last one on these points: RANK_SEASON_DROP divisions lower */
export const seasonStartPoints = (points: number): number => pointsAt(divisionPosition(points) - RANK_SEASON_DROP);

/** the division shown for these points: the one they're in, or the one above while within RANK_PROTECTION of its start (floor) */
export const shownDivision = (points: number, floor = 0) => divisionOf(Math.max(points, floor));

/** the start of the division shown after a change: up when points reach a new division, kept within the protection, else down */
export function shownFloor(points: number, floor0: number): number {
  const reached = divisionOf(points).min;
  if (reached >= floor0) return reached;
  return points >= floor0 - RANK_PROTECTION ? floor0 : reached;
}

/** one finished season, for the history */
const resultOf = (doc: RankedDoc): SeasonResult => ({
  season: doc.season,
  division: shownDivision(doc.points, doc.floor).id,
  points: doc.points,
  games: doc.games,
  wins: doc.wins,
});

/**
 * the standing to use in this season: the stored one when it's this season's; one from an earlier season carried into this one
 * (dropped a little for each season since, skill kept, games counted again); null with none stored or one from a later season
 */
export function standingIn(doc: RankedDoc | undefined, season: number): RankedDoc | null {
  if (!doc || doc.season > season) return null;
  if (doc.season === season) return doc;
  let points = doc.points;
  for (let s = doc.season; s < season; s++) points = seasonStartPoints(points);
  return { season, mu: doc.mu, sigma: doc.sigma, points, floor: divisionOf(points).min, games: 0, wins: 0, day: '', today: 0, debt: 0 };
}

/** earlier seasons played, newest first: the saved ones plus a stored standing not yet moved into the season now on */
export function seasonsPlayed(u: Pick<UserDoc, 'ranked' | 'rankHistory'>, season = rankedSeasonNow()): SeasonResult[] {
  const list = [...(u.rankHistory ?? [])];
  const doc = u.ranked;
  if (doc && doc.season < season && doc.games > 0 && !list.some((h) => h.season === doc.season)) list.push(resultOf(doc));
  return list.filter((h) => h.season < season).sort((a, b) => b.season - a.season);
}

/** the hidden skill to rate from: the stored one, or a fresh start */
const ratingOf = (doc: RankedDoc | null): Rating =>
  doc && Number.isFinite(doc.mu) && Number.isFinite(doc.sigma) && doc.sigma > 0 ? { mu: doc.mu, sigma: doc.sigma } : { ...DEFAULT_RATING };

/** my standing this season for my own screens; everyone starts at Bronze 0, or where last season's standing carries them */
export function rankViewOf(
  doc: RankedDoc | undefined,
  season = rankedSeasonNow(),
  now = new Date(),
  history: SeasonResult[] = [],
): RankView {
  const r = standingIn(doc, season);
  const dates = rankedSeasonDates();
  return {
    season,
    points: r?.points ?? 0,
    division: shownDivision(r?.points ?? 0, r?.floor ?? 0).id,
    floor: r?.floor ?? 0,
    games: r?.games ?? 0,
    wins: r?.wins ?? 0,
    today: r && r.day === istDay(now) ? r.today : 0,
    startedAt: dates.startedAt?.toISOString() ?? null,
    nextAt: dates.nextAt?.toISOString() ?? null,
    history,
  };
}

/** division and points for a player card; Bronze 0 before any ranked game */
export function rankBadgeOf(doc: RankedDoc | undefined, season = rankedSeasonNow()): NonNullable<PublicProfile['rank']> {
  const r = standingIn(doc, season);
  return { division: shownDivision(r?.points ?? 0, r?.floor ?? 0).id, points: r?.points ?? 0 };
}

/**
 * the people a game rates and their finishing ranks: winners 1, then by place, walk-outs tied last (2v2: by team). A game somebody
 * stopped puts them last, keeps the places of everyone who had finished, and ranks those still playing in between. Never bots, guests
 * or removed players; empty with fewer than 2 sides, or for a game an admin, an error or an empty room ended
 */
export function rankedSeats(record: Pick<GameRecord, 'status' | 'stoppedBy' | 'players'>): RankedSeat[] {
  const stopped = record.status !== 'finished';
  if (stopped && !record.stoppedBy) return [];
  type Person = GameRecord['players'][number] & { userId: string };
  const people = record.players.filter((p): p is Person => !!p.userId && !p.bot && !p.kicked);
  const sideOf = (p: Person) => (p.team !== undefined ? `team${p.team}` : p.side !== undefined ? `seat${p.side}` : p.memberId);
  // a 2v2 seat's own place says nothing about its team
  const placed = (p: Person) => !p.left && p.team === undefined && p.place !== null;
  const stopper = stopped ? people.find((p) => p.memberId === record.stoppedBy && !p.left && !placed(p)) : undefined;
  // stopping costs the last place only while somebody on another side is really there to finish against
  const gaveUp = !!stopper && people.some((p) => sideOf(p) !== sideOf(stopper) && !p.left && (placed(p) || !p.offline));
  const seats = people.flatMap((p): RankedSeat[] => {
    const seat = { memberId: p.memberId, userId: p.userId, won: p.won && !p.left, side: sideOf(p), ...(p.team !== undefined && { team: true }) };
    if (p.left) return [{ ...seat, rank: LAST }];
    if (placed(p) && !p.won) return [{ ...seat, rank: 1 + p.place! }];
    if (!stopped) return [{ ...seat, rank: p.won ? 1 : p.team !== undefined ? 2 : LAST }];
    if (p === stopper && gaveUp) return [{ ...seat, rank: LAST }];
    // no result for someone whose partner stopped the game, or who was offline just then
    if ((gaveUp && sideOf(p) === sideOf(stopper!)) || (p.offline && p !== stopper)) return [];
    return [{ ...seat, rank: OPEN, safe: true }];
  });
  return new Set(seats.map((s) => s.side)).size < 2 ? [] : seats;
}

/** the average of the people sharing a seat: a seat counts as one player, however many play it */
const average = (list: Rating[]): Rating => ({
  mu: list.reduce((sum, r) => sum + r.mu, 0) / list.length,
  sigma: Math.sqrt(list.reduce((sum, r) => sum + r.sigma * r.sigma, 0) / list.length),
});

/** a 2v2 team as two ratings; a bot or a guest in it counts as a new player */
const pairOf = (list: Rating[]): Rating[] => (list.length < 2 ? [...list, { ...DEFAULT_RATING }] : list);

/** one person's skill after a game: their side against every other side; null when nothing was decided for them */
export function ratingAfter(seat: RankedSeat, seats: RankedSeat[], before: Map<string, Rating>, mine: Rating): Rating | null {
  const skill = (s: RankedSeat) => before.get(s.memberId)!;
  const rivals = [...new Set(seats.map((s) => s.side))].filter((side) => side !== seat.side).map((side) => {
    const all = seats.filter((s) => s.side === side);
    // a shared seat somebody left counts as the people who played on
    const rank = Math.min(...all.map((s) => s.rank));
    return { rank, ratings: seat.team ? pairOf(all.map(skill)) : [average(all.filter((s) => s.rank === rank).map(skill))] };
  });
  // stopped by somebody else: only those who gave up are behind them for certain
  if (seat.safe && !rivals.some((r) => r.rank === LAST)) return null;
  const own = seat.team ? pairOf([mine, ...seats.filter((s) => s !== seat && s.side === seat.side).map(skill)]) : [mine];
  const after = rate([own, ...rivals.map((r) => r.ratings)], [seat.rank, ...rivals.map((r) => r.rank)])[0][0];
  return seat.safe && after.mu <= mine.mu ? null : after;
}

/** a standing after one rated game: hidden skill moves freely; points move within the daily cap and never below 0; the division shown has a RANK_PROTECTION buffer */
export function nextStanding(
  prev: RankedDoc | null,
  season: number,
  before: Rating,
  after: Rating,
  won: boolean,
  day: string,
  /** they hold a Rank Shield: a loss that would cost points costs none and uses it up */
  shield = false,
): { doc: RankedDoc; result: RankResult; shielded: boolean } {
  const points0 = prev?.points ?? 0;
  const floor0 = prev?.floor ?? 0;
  const sofar = prev && prev.day === day ? prev.today : 0;
  const skill = Math.round(POINTS_PER_MU * (after.mu - before.mu));
  // by the division shown: wins give less and losses weigh more the higher it is (1:4 in Bronze to 1:1.5 at the top)
  const division = shownDivision(points0, floor0);
  const rate = RANK_RATES[division.id];
  const raw = Math.round(skill * (skill < 0 ? rate.loss : rate.win));
  // no daily limit: every win and loss counts in full; only 0 stops a loss
  const capped = Math.max(0, points0 + raw);
  // a shield stops a loss that would really cost points; nothing is owed for it
  const shielded = shield && capped < points0;
  const points = shielded ? points0 : capped;
  const change = points - points0;
  const doc: RankedDoc = {
    season,
    mu: after.mu,
    sigma: after.sigma,
    points,
    // the division shown: up on reaching a new one, kept while within the protection, down below it
    floor: shownFloor(points, floor0),
    games: (prev?.games ?? 0) + 1,
    wins: (prev?.wins ?? 0) + (won ? 1 : 0),
    day,
    today: sofar + change,
    // nothing is owed any more: 0 simply stops a loss
    debt: 0,
  };
  // a shield, 0 points stopping a loss, or the protection keeping the division
  const held = shielded ? 'shield' : raw < 0 && points !== points0 + raw ? 'floor' : change < 0 && points < doc.floor ? 'grace' : null;
  return { doc, result: { before: points0, after: points, division: shownDivision(points, doc.floor).id, held }, shielded };
}

/** one player's new standing from what was read of the account, and what must still be so when it is written; null when nothing moves */
function standingStep(
  seat: RankedSeat,
  /** their skill after this game, from what it is right now */
  afterFrom: (mine: Rating) => Rating | null,
  stored: RankedDoc | undefined,
  shields: number,
  day: string,
  season: number,
): { guard: Filter<UserDoc>; doc: RankedDoc; result: RankResult; shielded: boolean; history: SeasonResult | null } | null {
  // a new season started since this game was read: it belongs to the old one, which is over
  if (stored && stored.season > season) return null;
  const prev = standingIn(stored, season);
  // my rating as it is now; everyone else's as it was going into this game
  const mine = ratingOf(prev);
  const after = afterFrom(mine);
  if (!after) return null;
  const { doc, result, shielded } = nextStanding(prev, season, mine, after, seat.won, day, shields > 0);
  const guard: Filter<UserDoc> = stored ? { 'ranked.season': stored.season, 'ranked.games': stored.games } : { ranked: { $exists: false } };
  // a shield is used up in the same write, and only if it's still there
  if (shielded) guard['shop.shields'] = { $gte: 1 };
  return { guard, doc, result, shielded, history: stored && stored.season < season && stored.games > 0 ? resultOf(stored) : null };
}

/** rank: every game moves it by finishing place. A hidden skill rating per season, shown as rank points with divisions and their 50-point protection */
export class RankedService {
  constructor(
    private readonly cols: Collections,
    private readonly settings: SettingsService,
  ) {}

  /** rates one game's people (rankedSeats); each rated player's result by member id */
  async rate(seats: RankedSeat[], now = new Date()): Promise<Map<string, RankResult>> {
    const out = new Map<string, RankResult>();
    if (seats.length < 2) return out;
    const day = istDay(now);
    const season = this.settings.rankedSeason;
    const users = await this.cols.users.find({ _id: { $in: seats.map((s) => new ObjectId(s.userId)) } }, { projection: { ranked: 1, 'shop.shields': 1 } }).toArray();
    const stored = new Map(users.map((u) => [u._id.toHexString(), u.ranked]));
    const shieldsOf = new Map(users.map((u) => [u._id.toHexString(), u.shop?.shields ?? 0]));
    // everyone's skill going into the game
    const before = new Map(seats.map((s) => [s.memberId, ratingOf(standingIn(stored.get(s.userId), season))]));
    for (const seat of seats) {
      if (!stored.has(seat.userId)) continue;
      const result = await this.save(seat, (mine) => ratingAfter(seat, seats, before, mine), stored.get(seat.userId), shieldsOf.get(seat.userId) ?? 0, day, season);
      if (result) out.set(seat.memberId, result);
    }
    return out;
  }

  /** everyone's skill going into a game, by member id, from their accounts as the game's end read them */
  ratingsBefore(seats: RankedSeat[], rankedOf: (userId: string) => RankedDoc | undefined): Map<string, Rating> {
    const season = this.settings.rankedSeason;
    return new Map(seats.map((s) => [s.memberId, ratingOf(standingIn(rankedOf(s.userId), season))]));
  }

  /** one player's part of rate as a part of the account's one write when a game is saved: guarded by what was read, like save; null when nothing moves */
  rateInto(into: AccountChange, seat: RankedSeat, seats: RankedSeat[], before: Map<string, Rating>, now = new Date()): RankResult | null {
    if (seats.length < 2) return null;
    const user = into.user;
    const step = standingStep(seat, (mine) => ratingAfter(seat, seats, before, mine), user.ranked, user.shop?.shields ?? 0, istDay(now), this.settings.rankedSeason);
    if (!step) return null;
    into.need(step.guard);
    into.set('ranked', step.doc);
    if (step.shielded) {
      into.inc('shop.shields', -1);
      into.inc('shop.rev', 1);
    }
    if (step.history) into.push('rankHistory', step.history);
    return step.result;
  }

  /**
   * books the next season to start SEASON_START_DELAY_DAYS from now; the season now on and when the next starts.
   * from: the season the admin saw, so a stale screen can't book an extra one
   */
  async newSeason(by: Actor, from?: number, now = new Date()): Promise<{ season: number; nextSeasonAt: string }> {
    const season = this.settings.rankedSeason;
    if (from !== undefined && from !== season) throw new ApiError(409, 'The season already changed. Have a look first');
    const at = new Date(now.getTime() + SEASON_START_DELAY_DAYS * DAY_MS);
    if (!(await this.settings.scheduleNextSeason(by.userId, at, now))) throw new ApiError(409, 'The next season is already booked');
    await this.log(by, `Ranked season ${season + 1} booked to start on ${at.toISOString().slice(0, 10)}`);
    return { season, nextSeasonAt: at.toISOString() };
  }

  /** calls off the booked season before it starts */
  async cancelNewSeason(by: Actor): Promise<void> {
    if (!(await this.settings.cancelNextSeason(by.userId))) throw new ApiError(409, 'No new season is booked');
    await this.log(by, `Ranked season ${this.settings.rankedSeason + 1} called off`);
  }

  /** starts the booked season once its time has come; its number, or null when nothing was due */
  startDueSeason(now = new Date()): Promise<number | null> {
    return this.settings.startDueSeason(now);
  }

  /**
   * moves a standing from an earlier season into the one now on (when the player opens the app): the old season goes into the
   * history and the new one starts RANK_SEASON_DROP divisions lower. Guarded like a rated game, so neither overwrites the other
   */
  async rollover(u: WithId<UserDoc>): Promise<WithId<UserDoc>> {
    const season = this.settings.rankedSeason;
    const doc = u.ranked;
    if (!doc || doc.season >= season) return u;
    const update: UpdateFilter<UserDoc> = { $set: { ranked: standingIn(doc, season)! } };
    if (doc.games > 0) update.$push = { rankHistory: resultOf(doc) };
    const after = await this.cols.users.findOneAndUpdate({ _id: u._id, 'ranked.season': doc.season, 'ranked.games': doc.games }, update, {
      returnDocument: 'after',
    });
    return after ?? (await this.cols.users.findOne({ _id: u._id })) ?? u;
  }

  /** in the admin's own history, like the other app-wide settings */
  private async log(by: Actor, detail: string): Promise<void> {
    if (!by.userId) return;
    await this.cols.audit.insertOne({
      _id: new ObjectId(),
      action: 'settings',
      targetUserId: by.userId,
      byUserId: by.userId,
      via: by.via,
      detail,
      createdAt: new Date(),
    });
  }

  /** saves one player's new standing, guarded by what was read, so another game or a new season in between is never overwritten; null if the account is gone or nothing moved */
  private async save(
    seat: RankedSeat,
    /** their skill after this game, from what it is right now */
    afterFrom: (mine: Rating) => Rating | null,
    first: RankedDoc | undefined,
    firstShields: number,
    day: string,
    season: number,
  ): Promise<RankResult | null> {
    let stored = first;
    let shields = firstShields;
    const _id = new ObjectId(seat.userId);
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      const step = standingStep(seat, afterFrom, stored, shields, day, season);
      if (!step) return null;
      const { doc, result, shielded, history } = step;
      const update: UpdateFilter<UserDoc> = shielded ? { $set: { ranked: doc }, $inc: { 'shop.shields': -1, 'shop.rev': 1 } } : { $set: { ranked: doc } };
      // a standing from an earlier season moves into this one: that season goes into the history
      if (history) update.$push = { rankHistory: history };
      if ((await this.cols.users.updateOne({ _id, ...step.guard }, update)).matchedCount === 1) return result;
      const user = await this.cols.users.findOne({ _id }, { projection: { ranked: 1, 'shop.shields': 1 } });
      if (!user) return null;
      stored = user.ranked;
      shields = user.shop?.shields ?? 0;
    }
    console.error('[ranked] gave up saving a rank after', MAX_TRIES, 'tries');
    return null;
  }
}
