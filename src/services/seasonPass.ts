import { coinLedger } from './coinLedger.js';
import { type Document, type ObjectId, type Filter, type UpdateFilter, type WithId } from 'mongodb';
import type { Collections, PassDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import {
  MAX_SHIELDS,
  PASS_CYCLE_DAYS,
  PASS_SHIELD_COINS,
  PASS_TIER_XP,
  PASS_TIERS,
  passTierOf,
  type PassClaimAllResponse,
  type PassClaimResponse,
  type PassResponse,
  type PassReward,
} from '../types.js';
import type { AccountChange } from './accountChange.js';
import { rankedSeasonDates, type SettingsService } from './settings.js';
import { toPublicUser } from './users.js';

const DAY_MS = 86_400_000;
/** how often Claim all works the rewards out again when the account changed in between */
const CLAIM_ALL_TRIES = 5;

/** the pass on at some moment: its ranked season, its cycle in that season, and when it started and ends */
export interface PassCycle {
  season: number;
  cycle: number;
  startedAt: Date;
  endsAt: Date;
}

/**
 * the pass on at `now`: with no season booked, back-to-back PASS_CYCLE_DAYS cycles from the season's start;
 * a booked season keeps the cycle it was booked in and ends it on its own start
 */
export function passCycleOf(season: number, dates: ReturnType<typeof rankedSeasonDates>, now: Date): PassCycle {
  const start = dates.startedAt ?? now;
  const len = PASS_CYCLE_DAYS * DAY_MS;
  // a booking saved before the pass had its own clock keeps the season's first cycle
  const at = dates.nextAt ? (dates.bookedAt ?? start) : now;
  const cycle = Math.max(0, Math.floor((at.getTime() - start.getTime()) / len));
  const startedAt = new Date(start.getTime() + cycle * len);
  return { season, cycle, startedAt, endsAt: dates.nextAt ?? new Date(startedAt.getTime() + len) };
}

/** a pass's key in users.pass; cycle 0 is left out, like passes saved before cycles */
const keyOf = (on: PassCycle): Pick<PassDoc, 'season' | 'cycle'> => (on.cycle > 0 ? { season: on.season, cycle: on.cycle } : { season: on.season });

/** the stored pass when it's this one; another season or cycle (or none) counts as a fresh one */
export const passIn = (doc: PassDoc | undefined, on: PassCycle): PassDoc =>
  doc && doc.season === on.season && (doc.cycle ?? 0) === on.cycle ? doc : { ...keyOf(on), xp: 0, claimed: [] };

/** what the app gets: the pass's dates, XP, and every tier with reached and claimed */
export function passViewOf(doc: PassDoc | undefined, on: PassCycle): PassResponse {
  const p = passIn(doc, on);
  const tier = passTierOf(p.xp);
  const tiers = PASS_TIERS.map((reward, i) => ({ tier: i + 1, reward: { ...reward }, reached: i + 1 <= tier, claimed: p.claimed.includes(i + 1) }));
  return {
    season: on.season,
    cycle: on.cycle,
    startedAt: on.startedAt.toISOString(),
    endsAt: on.endsAt.toISOString(),
    xp: Math.min(p.xp, PASS_TIERS.length * PASS_TIER_XP),
    tier,
    tiers,
    claimable: tiers.filter((t) => t.reached && !t.claimed).length,
  };
}

/** the free season pass: XP from games that count, tiers claimed by tapping, started again by each new ranked season or pass cycle */
export class SeasonPassService {
  constructor(
    private readonly cols: Collections,
    private readonly settings: SettingsService,
  ) {}

  /** loaded: the account the request's login check just read, so the screen needs no read of its own */
  async get(userId: ObjectId, now = new Date(), loaded?: Pick<UserDoc, 'pass'>): Promise<PassResponse> {
    const user = loaded ?? (await this.cols.users.findOne({ _id: userId }, { projection: { pass: 1 } }));
    if (!user) throw new ApiError(404, 'User not found');
    return passViewOf(user.pass, this.on(now));
  }

  /** adds pass XP in one atomic write; a pass from another season or cycle starts again from this XP */
  async addXp(userId: ObjectId, xp: number, now = new Date()): Promise<void> {
    if (!(xp > 0)) return;
    await this.cols.users.updateOne({ _id: userId }, [{ $set: { pass: this.passWith(xp, now) } }]);
  }

  /** addXp as a part of the account's one write when a game is saved; atomic like addXp */
  addXpInto(into: AccountChange, xp: number, now = new Date()): void {
    if (xp > 0) into.expr('pass', this.passWith(xp, now));
  }

  /** the pass with this XP added, worked out by the database from the pass stored at the write */
  private passWith(xp: number, now: Date): Document {
    const on = this.on(now);
    const key = keyOf(on);
    const same = { $and: [{ $eq: [{ $ifNull: ['$pass.season', null] }, on.season] }, { $eq: [{ $ifNull: ['$pass.cycle', 0] }, on.cycle] }] };
    return { $cond: [same, { ...key, xp: { $add: [{ $ifNull: ['$pass.xp', 0] }, xp] }, claimed: { $ifNull: ['$pass.claimed', []] } }, { ...key, xp, claimed: [] }] };
  }

  /** pays one reached, unclaimed tier; the checks are in the write itself, so two taps can't claim it twice */
  async claim(userId: ObjectId, tier: number, now = new Date()): Promise<PassClaimResponse> {
    const reward = Number.isInteger(tier) ? PASS_TIERS[tier - 1] : undefined;
    if (!reward) throw new ApiError(400, 'That tier is not on the pass');
    const on = this.on(now);
    const base: Filter<UserDoc> = {
      _id: userId,
      'pass.season': on.season,
      // cycle 0 is stored without one
      'pass.cycle': on.cycle > 0 ? on.cycle : { $in: [0, null] },
      'pass.xp': { $gte: tier * PASS_TIER_XP },
      'pass.claimed': { $ne: tier },
    };
    const write = (filter: Filter<UserDoc>, inc: Record<string, number>) =>
      this.cols.users.findOneAndUpdate(filter, { $push: { 'pass.claimed': tier }, $inc: inc } as UpdateFilter<UserDoc>, { returnDocument: 'after' });

    let got: PassReward = { ...reward };
    let shieldSwapped = false;
    let saved: WithId<UserDoc> | null;
    if (reward.kind === 'shield') {
      // a shield only while they hold fewer than MAX_SHIELDS; rev goes up so a shop buy read before this retries
      saved = await write(
        { ...base, $or: [{ 'shop.shields': { $lt: MAX_SHIELDS } }, { 'shop.shields': { $exists: false } }] },
        { 'shop.shields': 1, 'shop.rev': 1 },
      );
      if (!saved) {
        saved = await write(base, { coins: PASS_SHIELD_COINS });
        if (saved) {
          got = { kind: 'coins', amount: PASS_SHIELD_COINS };
          shieldSwapped = true;
        }
      }
    } else {
      saved = await write(base, reward.kind === 'coins' ? { coins: reward.amount } : { 'stats.bonusXp': reward.amount });
    }
    if (!saved) throw await this.whyNot(userId, tier, on);
    if (got.kind === 'coins') coinLedger.add('pass', got.amount);

    return { pass: passViewOf(saved.pass, on), got, shieldSwapped, user: toPublicUser(saved) };
  }

  /** pays every reached, unclaimed tier in one write, all or none; if a tap or a shield change came in between, it's worked out again */
  async claimAll(userId: ObjectId, now = new Date()): Promise<PassClaimAllResponse> {
    const on = this.on(now);
    for (let tries = 0; tries < CLAIM_ALL_TRIES; tries++) {
      const user = await this.cols.users.findOne({ _id: userId }, { projection: { pass: 1, 'shop.shields': 1 } });
      if (!user) throw new ApiError(404, 'User not found');
      const tiers = passViewOf(user.pass, on).tiers.flatMap((t) => (t.reached && !t.claimed ? [t.tier] : []));
      if (tiers.length === 0) throw new ApiError(409, 'Nothing to claim right now');

      const held = user.shop?.shields ?? 0;
      const got = { coins: 0, xp: 0, shields: 0, shieldsSwapped: 0 };
      for (const tier of tiers) {
        const { kind, amount } = PASS_TIERS[tier - 1];
        if (kind === 'coins') got.coins += amount;
        else if (kind === 'xp') got.xp += amount;
        else if (held + got.shields < MAX_SHIELDS) got.shields += 1;
        else {
          got.shieldsSwapped += 1;
          got.coins += PASS_SHIELD_COINS;
        }
      }

      const saved = await this.cols.users.findOneAndUpdate(
        {
          _id: userId,
          'pass.season': on.season,
          // cycle 0 is stored without one
          'pass.cycle': on.cycle > 0 ? on.cycle : { $in: [0, null] },
          'pass.xp': { $gte: tiers[tiers.length - 1] * PASS_TIER_XP },
          'pass.claimed': { $nin: tiers },
          'shop.shields': held > 0 ? held : { $in: [0, null] },
        } as Filter<UserDoc>,
        {
          $push: { 'pass.claimed': { $each: tiers } },
          // rev goes up with the shields so a shop buy read before this retries
          $inc: { coins: got.coins, 'stats.bonusXp': got.xp, ...(got.shields > 0 && { 'shop.shields': got.shields, 'shop.rev': 1 }) },
        } as UpdateFilter<UserDoc>,
        { returnDocument: 'after' },
      );
      if (!saved) continue;
      coinLedger.add('pass', got.coins);
      return { pass: passViewOf(saved.pass, on), tiers, ...got, user: toPublicUser(saved) };
    }
    throw new ApiError(409, 'The pass is busy right now, try again');
  }

  /** the pass on at `now` */
  private on(now: Date): PassCycle {
    return passCycleOf(this.settings.rankedSeason, rankedSeasonDates(), now);
  }

  /** the reason a claim didn't go through */
  private async whyNot(userId: ObjectId, tier: number, on: PassCycle): Promise<ApiError> {
    const user = await this.cols.users.findOne({ _id: userId }, { projection: { pass: 1 } });
    if (!user) return new ApiError(404, 'User not found');
    const p = passIn(user.pass, on);
    if (p.claimed.includes(tier)) return new ApiError(409, 'You already claimed that tier');
    if (passTierOf(p.xp) < tier) return new ApiError(400, `Reach tier ${tier} first`);
    return new ApiError(409, 'The pass is busy right now, try again');
  }
}
