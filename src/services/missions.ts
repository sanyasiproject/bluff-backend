import { coinLedger } from './coinLedger.js';
import { createHash } from 'node:crypto';
import type { Filter, ObjectId, UpdateFilter } from 'mongodb';
import { istDay, istWeek, nextIstDay, nextIstWeek } from '../days.js';
import type { Collections, HardMissionDoc, MissionDoc, MissionsDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import type { MissionCounts } from '../tableTypes.js';
import {
  COIN_TEXT,
  extraPrice,
  HARD_MISSION_DAYS,
  HARD_MISSIONS,
  MISSIONS,
  MISSIONS_PER_SET,
  missionOf,
  type HardMissionResponse,
  type HardMissionView,
  type MissionCounter,
  type MissionDef,
  type MissionPeriod,
  type MissionsResponse,
  type MissionView,
} from '../types.js';
import { mulberry32 } from '../rand.js';
import type { AccountChange } from './accountChange.js';
import { STAKED_GAME_TEXT } from './escrow.js';
import type { SettingsService } from './settings.js';

/** a write that lost to another one is tried again, up to this many tries in all */
const MAX_TRIES = 5;

const DAY_MS = 86_400_000;

/** a second hard mission while the first one's days still run */
export const HARD_RUNNING_TEXT = `You already have a hard mission. You can buy the next one ${HARD_MISSION_DAYS} days after you bought it`;

/** one game's numbers for the mission counters (defined in tableTypes.ts) */
export type { MissionCounts };

/** a mission a game finished, with what it paid */
export interface MissionDone {
  id: string;
  coins: number;
  xp: number;
}


/** n different items, picked at random */
function pickSome<T>(items: readonly T[], n: number, rand: () => number): T[] {
  const pool = [...items];
  const out: T[] = [];
  while (out.length < n && pool.length > 0) out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  return out;
}

/** an account's set for one IST day or week: one social mission plus others, the same every time for that day or week */
export function dealMissions(userId: string, period: MissionPeriod, key: string): MissionDoc[] {
  const rand = mulberry32(createHash('sha256').update(`${userId}:${period}:${key}`).digest().readUInt32LE(0));
  const pool = MISSIONS.filter((m) => m.period === period);
  const social = pickSome(pool.filter((m) => m.social), 1, rand);
  const others = pickSome(pool.filter((m) => !m.social), MISSIONS_PER_SET - social.length, rand);
  return [...others, ...social].map((m) => ({ id: m.id, progress: 0, done: false }));
}

/** a stored day or week that's missing or before the current one */
const isOld = (stored: string | undefined, current: string) => !stored || stored < current;

/** the stored missions with a set from an earlier IST day or week dealt afresh; the same object when nothing changed */
export function freshMissions(stored: MissionsDoc | undefined, userId: string, now = new Date()): MissionsDoc {
  const day = istDay(now);
  const week = istWeek(now);
  let m: MissionsDoc = stored ?? { rev: 0, day: '', daily: [], week: '', weekly: [] };
  if (isOld(m.day, day)) m = { ...m, day, daily: dealMissions(userId, 'daily', day) };
  if (isOld(m.week, week)) m = { ...m, week, weekly: dealMissions(userId, 'weekly', week) };
  return m;
}

/** the hard mission on offer this IST week, the same for everyone */
export function hardOffer(now = new Date()): MissionDef {
  const week = Math.floor(Date.parse(`${istWeek(now)}T00:00:00Z`) / (7 * DAY_MS));
  return HARD_MISSIONS[week % HARD_MISSIONS.length];
}

/** the bought hard mission while its days run (done or not), else null */
const runningHard = (m: MissionsDoc, now: Date): HardMissionDoc | null => (m.hard && m.hard.endsAt.getTime() > now.getTime() ? m.hard : null);

/** the one bought, else this week's offer while it's on sale */
function hardViewOf(m: MissionsDoc, price: number, now: Date): HardMissionView | null {
  const mine = runningHard(m, now);
  if (mine) return { id: mine.id, price, endsAt: mine.endsAt.toISOString(), progress: mine.progress, done: mine.done };
  return price > 0 ? { id: hardOffer(now).id, price, endsAt: null, progress: 0, done: false } : null;
}

const viewOf = (set: MissionDoc[]): MissionView[] => set.map(({ id, progress, done }) => ({ id, progress, done }));

/** what the app gets: both sets, the swap, when each set starts again, and the hard mission */
function responseOf(m: MissionsDoc, hardPrice: number, now: Date): MissionsResponse {
  const hard = hardViewOf(m, hardPrice, now);
  return {
    daily: viewOf(m.daily),
    weekly: viewOf(m.weekly),
    rerollLeft: isOld(m.swapDay, istDay(now)),
    dailyResetAt: nextIstDay(now).toISOString(),
    weeklyResetAt: nextIstWeek(now).toISOString(),
    ...(hard && { hard }),
  };
}

/** what one change to an account's missions saves, pays and gives back */
interface Change<T> {
  /** the missions it was given, unchanged, when there's nothing to save */
  missions: MissionsDoc;
  /** paid in the same write */
  coins?: number;
  xp?: number;
  /** hard missions it finished, for the mark on the profile */
  hardDone?: number;
  /** taken in the same write, only while the account still has it */
  cost?: number;
  result: T;
}

/** one game's numbers added to a set of missions: a mission that reaches its goal is done, with what it pays */
function countStep(m: MissionsDoc, counts: MissionCounts, now: Date, coinBoost: number): Change<MissionDone[]> {
  const done: MissionDone[] = [];
  let moved = false;
  const bump = <M extends MissionDoc>(x: M): M => {
    const def = missionOf(x.id);
    const n = def ? (counts[def.counter] ?? 0) : 0;
    if (!def || x.done || !(n > 0)) return x;
    moved = true;
    const progress = Math.min(def.goal, x.progress + n);
    if (progress < def.goal) return { ...x, progress };
    // a shop coin boost raises the coins paid
    done.push({ id: def.id, coins: Math.floor(def.coins * coinBoost), xp: def.xp });
    return { ...x, progress, done: true };
  };
  const next: MissionsDoc = { ...m, daily: m.daily.map(bump), weekly: m.weekly.map(bump) };
  const hard = runningHard(m, now);
  if (hard) next.hard = bump(hard);
  return {
    missions: moved ? next : m,
    coins: done.reduce((sum, d) => sum + d.coins, 0),
    xp: done.reduce((sum, d) => sum + d.xp, 0),
    hardDone: hard && !hard.done && next.hard?.done ? 1 : 0,
    result: done,
  };
}

/** an unfinished mission of the account (a set from an earlier day or week dealt afresh) counts one of these */
export function missionsWaitFor(stored: MissionsDoc | undefined, userId: string, counters: readonly MissionCounter[], now = new Date()): boolean {
  const m = freshMissions(stored, userId, now);
  const hard = runningHard(m, now);
  return [...m.daily, ...m.weekly, ...(hard ? [hard] : [])].some((x) => {
    const def = missionOf(x.id);
    return !x.done && !!def && counters.includes(def.counter);
  });
}

/** daily and weekly missions: dealt per account, counted from games, paid the moment they're done; one free swap a day. And the week's hard mission, bought with coins */
export class MissionService {
  constructor(
    private readonly cols: Collections,
    private readonly settings: SettingsService,
  ) {}

  /** coins the hard mission costs now; 0: switched off */
  private hardPrice(): number {
    return extraPrice(this.settings.switches.prices(), 'hardMission');
  }

  /** today's and this week's missions; a new day or week deals a fresh set */
  /** loaded: the account the request's login check just read, so the screen needs no read of its own (a new set is still written under its guard) */
  async get(userId: ObjectId, now = new Date(), loaded?: Pick<UserDoc, 'missions' | 'coins' | 'held'>): Promise<MissionsResponse> {
    const out = await this.change(userId, now, (m) => ({ missions: m, result: null }), loaded);
    if (!out) throw new ApiError(404, 'User not found');
    return responseOf(out.missions, this.hardPrice(), now);
  }

  /** adds one game's numbers; a mission that reaches its goal is done and pays its coins and XP in the same write */
  async count(userId: ObjectId, counts: MissionCounts, now = new Date(), coinBoost = 1): Promise<MissionDone[]> {
    const out = await this.change(userId, now, (m) => countStep(m, counts, now, coinBoost));
    return out?.result ?? [];
  }

  /** count as a part of the account's one write when a game is saved: guarded by rev like every missions write, so nothing pays twice; returns what the game finishes */
  countInto(into: AccountChange, counts: MissionCounts, now = new Date(), coinBoost = 1): MissionDone[] {
    const user = into.user;
    const { missions, coins = 0, xp = 0, hardDone = 0, result } = countStep(freshMissions(user.missions, user._id.toHexString(), now), counts, now, coinBoost);
    if (missions === user.missions) return result;
    const rev = user.missions?.rev ?? 0;
    // only when nobody wrote since the read; coins and XP ride in the same update, so they're paid exactly once
    into.need(user.missions ? { 'missions.rev': rev } : { missions: { $exists: false } });
    into.set('missions', { ...missions, rev: rev + 1 } satisfies MissionsDoc);
    if (coins > 0 || xp > 0) {
      into.inc('coins', coins);
      into.inc('stats.bonusXp', xp);
      if (hardDone > 0) into.inc('stats.hardMissions', hardDone);
    }
    into.onSaved(() => coinLedger.add('missions', coins));
    return result;
  }

  /** today's free swap: an unfinished mission for another of the same period not in that set, starting at 0; never a social one, so it's a way out of playing with friends */
  async swap(userId: ObjectId, id: string, now = new Date()): Promise<MissionsResponse> {
    const today = istDay(now);
    const out = await this.change(userId, now, (m) => {
      if (!isOld(m.swapDay, today)) throw new ApiError(400, 'You already swapped a mission today');
      const period: MissionPeriod | null = m.daily.some((x) => x.id === id) ? 'daily' : m.weekly.some((x) => x.id === id) ? 'weekly' : null;
      if (!period) throw new ApiError(400, "That isn't one of your missions");
      const set = period === 'daily' ? m.daily : m.weekly;
      if (set.find((x) => x.id === id)!.done) throw new ApiError(400, 'That mission is done');
      const choices = MISSIONS.filter((d) => d.period === period && !d.social && !set.some((x) => x.id === d.id));
      if (choices.length === 0) throw new ApiError(400, 'There are no other missions to swap in');
      const pick = choices[Math.floor(Math.random() * choices.length)];
      const swapped = set.map((x) => (x.id === id ? { id: pick.id, progress: 0, done: false } : x));
      const missions: MissionsDoc = period === 'daily' ? { ...m, daily: swapped, swapDay: today } : { ...m, weekly: swapped, swapDay: today };
      return { missions, result: null };
    });
    if (!out) throw new ApiError(404, 'User not found');
    return responseOf(out.missions, this.hardPrice(), now);
  }

  /** buys this week's hard mission: the coins leave and its days start in one write. shown: the price their app showed */
  async buyHard(userId: ObjectId, shown: unknown, now = new Date()): Promise<HardMissionResponse> {
    const price = this.hardPrice();
    const out = await this.change(userId, now, (m, coins, staked) => {
      if (price <= 0) throw new ApiError(400, COIN_TEXT.extraOff);
      if (runningHard(m, now)) throw new ApiError(400, HARD_RUNNING_TEXT);
      // like the shop: coins may be lost in the game's bets already, and their winner gets them at its end
      if (staked) throw new ApiError(400, STAKED_GAME_TEXT);
      if (price > (Number.isFinite(shown) ? (shown as number) : 0)) throw new ApiError(400, COIN_TEXT.extraUp(price));
      if (coins < price) throw new ApiError(400, COIN_TEXT.extraShort(price));
      const hard: HardMissionDoc = { id: hardOffer(now).id, progress: 0, done: false, endsAt: new Date(now.getTime() + HARD_MISSION_DAYS * DAY_MS) };
      return { missions: { ...m, hard }, cost: price, result: null };
    });
    if (!out) throw new ApiError(404, 'User not found');
    return { ...responseOf(out.missions, price, now), coins: out.coins };
  }

  /** reads, refreshes and changes an account's missions, then saves them guarded by rev, trying again when another write got in first; null: no such account */
  private async change<T>(
    userId: ObjectId,
    now: Date,
    step: (m: MissionsDoc, coins: number, staked: boolean) => Change<T>,
    loaded?: Pick<UserDoc, 'missions' | 'coins' | 'held'>,
  ): Promise<{ missions: MissionsDoc; coins: number; result: T } | null> {
    for (let i = 0; i < MAX_TRIES; i++) {
      // the first try may use an account read a moment ago: the rev guard below refuses a write made on an old one
      const user = i === 0 && loaded ? loaded : await this.cols.users.findOne({ _id: userId }, { projection: { missions: 1, coins: 1, held: 1 } });
      if (!user) return null;
      const { missions, coins = 0, xp = 0, hardDone = 0, cost = 0, result } = step(freshMissions(user.missions, userId.toHexString(), now), user.coins, !!user.held);
      if (missions === user.missions) return { missions, coins: user.coins, result };
      const rev = user.missions?.rev ?? 0;
      const saved: MissionsDoc = { ...missions, rev: rev + 1 };
      // only when nobody wrote since the read; coins and XP ride in the same update, so they're paid exactly once
      const guard: Filter<UserDoc> = user.missions ? { _id: userId, 'missions.rev': rev } : { _id: userId, missions: { $exists: false } };
      if (cost > 0) {
        guard.coins = { $gte: cost };
        // a staked game that started since the read
        guard.held = { $exists: false };
      }
      const update: UpdateFilter<UserDoc> = { $set: { missions: saved } };
      if (coins > 0 || xp > 0 || cost > 0) update.$inc = { coins: coins - cost, 'stats.bonusXp': xp, ...(hardDone > 0 && { 'stats.hardMissions': hardDone }) };
      const after = await this.cols.users.findOneAndUpdate(guard, update, { returnDocument: 'after', projection: { coins: 1 } });
      if (after) {
        coinLedger.add('missions', coins);
        coinLedger.add('extras', -cost);
        return { missions: saved, coins: after.coins, result };
      }
    }
    throw new ApiError(409, 'Missions are busy right now, try again');
  }
}
