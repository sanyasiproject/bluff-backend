import type { ObjectId } from 'mongodb';
import type { Collections } from '../db/documents.js';
import { istDay, istDayStartAt } from '../days.js';
import type { LiveRoomsCollection } from '../persist/types.js';
import { ADMIN_STATS_CACHE_SEC, ADMIN_STATS_DAYS, type AdminDayStats, type AdminDbSpace, type AdminStats, type GameKind } from '../types.js';
import { readDbSpace, type SpaceDb } from './dbSpace.js';

const DAY_MS = 86_400_000;
const TZ = 'Asia/Kolkata';

/** the database part of admin Stats */
export type AdminDbStats = Pick<AdminStats, 'dbAt' | 'today' | 'days' | 'topKinds' | 'totals'> & { savedRoomsWaiting: number; space: AdminDbSpace };

interface GameFacets {
  perDay: { _id: { day: string; kind: GameKind; status: string }; n: number }[];
  activeDays: { _id: string; n: number }[];
  playedToday: { _id: null; ids: ObjectId[] }[];
  coinsToday: { _id: null; won: number; lost: number }[];
}

/** admin Stats from the database: indexed date ranges only, kept for ADMIN_STATS_CACHE_SEC */
export class AdminStatsService {
  private cached: { at: number; stats: AdminDbStats } | null = null;
  private running: Promise<AdminDbStats> | null = null;

  constructor(
    private readonly cols: Collections,
    private readonly liveRooms: LiveRoomsCollection,
    private readonly clock: () => number = Date.now,
    /** the database itself, for how full it is; missing: unknown */
    private readonly db: SpaceDb | null = null,
  ) {}

  /** cached for ADMIN_STATS_CACHE_SEC; one read at a time */
  async get(openCodes: string[] = []): Promise<AdminDbStats> {
    const now = this.clock();
    if (this.cached && now - this.cached.at < ADMIN_STATS_CACHE_SEC * 1000) return this.cached.stats;
    if (this.running) return this.running;
    this.running = this.read(new Date(now), openCodes)
      .then((stats) => {
        this.cached = { at: now, stats };
        return stats;
      })
      .finally(() => (this.running = null));
    return this.running;
  }

  private async read(now: Date, openCodes: string[]): Promise<AdminDbStats> {
    const todayStart = istDayStartAt(now);
    const from = new Date(todayStart.getTime() - (ADMIN_STATS_DAYS - 1) * DAY_MS);
    const from7 = new Date(todayStart.getTime() - 6 * DAY_MS);
    const dayKeys = Array.from({ length: ADMIN_STATS_DAYS }, (_, i) => istDay(new Date(from.getTime() + i * DAY_MS)));
    const today = dayKeys[dayKeys.length - 1];
    const dayOf = (field: string) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: TZ } });

    const [facets, newPerDay, accounts, games, chessRated7d, savedRoomsWaiting, space] = await Promise.all([
      this.cols.games
        .aggregate<GameFacets>([
          // the { status, endedAt } index; only the fields counted are kept
          { $match: { status: { $in: ['finished', 'ended_early'] }, endedAt: { $gte: from, $lte: now } } },
          { $project: { endedAt: 1, status: 1, stake: 1, kind: { $ifNull: ['$config.game', 'bluff'] }, 'players.userId': 1, 'players.coinChange': 1 } },
          { $addFields: { day: dayOf('$endedAt') } },
          {
            $facet: {
              perDay: [{ $group: { _id: { day: '$day', kind: '$kind', status: '$status' }, n: { $sum: 1 } } }],
              activeDays: [
                { $unwind: '$players' },
                { $match: { 'players.userId': { $ne: null } } },
                { $group: { _id: { day: '$day', u: '$players.userId' } } },
                { $group: { _id: '$_id.day', n: { $sum: 1 } } },
              ],
              playedToday: [
                { $match: { endedAt: { $gte: todayStart } } },
                { $unwind: '$players' },
                { $match: { 'players.userId': { $ne: null } } },
                { $group: { _id: null, ids: { $addToSet: '$players.userId' } } },
              ],
              coinsToday: [
                { $match: { endedAt: { $gte: todayStart }, status: 'finished', stake: { $gt: 0 } } },
                { $unwind: '$players' },
                {
                  $group: {
                    _id: null,
                    won: { $sum: { $max: [0, '$players.coinChange'] } },
                    lost: { $sum: { $max: [0, { $multiply: [-1, '$players.coinChange'] }] } },
                  },
                },
              ],
            },
          },
        ])
        .next(),
      // the createdAt index
      this.cols.users
        .aggregate<{ _id: string; n: number }>([
          { $match: { createdAt: { $gte: from, $lte: now } } },
          { $group: { _id: dayOf('$createdAt'), n: { $sum: 1 } } },
        ])
        .toArray(),
      this.cols.users.estimatedDocumentCount(),
      this.cols.games.estimatedDocumentCount(),
      // the endedAt index on chess_games
      this.cols.chessGames.countDocuments({ endedAt: { $gte: from7, $lte: now }, rated: true }),
      // live_rooms holds one document per open or saved room: a small collection
      this.liveRooms.countDocuments({ _id: { $nin: openCodes } } as never),
      // dbStats and collection sizes; a refusal leaves them unknown
      readDbSpace(this.db),
    ]);

    const f: GameFacets = facets ?? { perDay: [], activeDays: [], playedToday: [], coinsToday: [] };
    const finished = new Map<string, Partial<Record<GameKind, number>>>();
    const finishedTotal = new Map<string, number>();
    const byKind14 = new Map<GameKind, number>();
    const byKind7 = new Map<GameKind, number>();
    const day7 = istDay(from7);
    let stopped = 0;
    for (const { _id, n } of f.perDay) {
      if (_id.status !== 'finished') {
        if (_id.day === today) stopped += n;
        continue;
      }
      const row = finished.get(_id.day) ?? {};
      row[_id.kind] = (row[_id.kind] ?? 0) + n;
      finished.set(_id.day, row);
      finishedTotal.set(_id.day, (finishedTotal.get(_id.day) ?? 0) + n);
      byKind14.set(_id.kind, (byKind14.get(_id.kind) ?? 0) + n);
      if (_id.day >= day7) byKind7.set(_id.kind, (byKind7.get(_id.kind) ?? 0) + n);
    }
    const top = (m: Map<GameKind, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
    const topKinds = top(byKind14).map(([k]) => k);

    // today: played today, or opened the app today (lastSeenAt index)
    const playedIds = f.playedToday[0]?.ids ?? [];
    const activeToday = await this.cols.users.countDocuments({ $or: [{ lastSeenAt: { $gte: todayStart } }, { _id: { $in: playedIds } }] });

    const newBy = new Map(newPerDay.map((d) => [d._id, d.n]));
    const activeBy = new Map(f.activeDays.map((d) => [d._id, d.n]));
    const days: AdminDayStats[] = dayKeys.map((day) => {
      const all = finished.get(day) ?? {};
      const byGame: Partial<Record<GameKind, number>> = {};
      for (const k of topKinds) if (all[k]) byGame[k] = all[k];
      return {
        day,
        games: finishedTotal.get(day) ?? 0,
        byGame,
        newAccounts: newBy.get(day) ?? 0,
        active: day === today ? activeToday : (activeBy.get(day) ?? 0),
      };
    });
    const coins = f.coinsToday[0];

    return {
      dbAt: now.toISOString(),
      today: {
        day: today,
        finished: finishedTotal.get(today) ?? 0,
        finishedByGame: finished.get(today) ?? {},
        stopped,
        newAccounts: newBy.get(today) ?? 0,
        active: activeToday,
        coinsWon: coins?.won ?? 0,
        coinsLost: coins?.lost ?? 0,
      },
      days,
      topKinds,
      totals: { accounts, games, topGames7d: top(byKind7).map(([kind, games]) => ({ kind, games })), chessRated7d },
      savedRoomsWaiting,
      space,
    };
  }
}
