import type { AnyBulkWriteOperation, Collection } from 'mongodb';
import { istDay } from '../days.js';
import type { GameDailyDoc } from '../db/documents.js';
import { hllAdd, hllCount, hllMerge, type HllRegisters } from '../hll.js';
import { GAME_CATALOG, LOW_PLAY, POPULAR_DAYS, type AnalyticsDays, type ForfeitReason, type GameAnalytics, type GameAnalyticsRow, type GameKind } from '../types.js';

/** how often counters go to the database */
export const GAME_STATS_FLUSH_MS = 30_000;
const DAY_MS = 86_400_000;
const FORFEITS: ForfeitReason[] = ['left', 'offline', 'stopped', 'removed'];

/** one game starting: seats and accounts at the table (accounts are only hashed into registers) */
export interface GameStart {
  kind: GameKind;
  seats: number;
  bots: number;
  /** account IDs of the people seated; never stored */
  accounts: string[];
  /** the same people started again within 10 minutes */
  rematch: boolean;
  at?: Date;
}

interface Pending {
  day: string;
  kind: GameKind;
  inc: Record<string, number>;
  hll: HllRegisters;
}

/** the IST hour of a time, 0..23 */
const istHour = (at: Date) => new Date(at.getTime() + 330 * 60_000).getUTCHours();

/** cheap per-day game counters: added in memory, written with $inc every 30 s and at shutdown */
export class GameStatsService {
  private pending = new Map<string, Pending>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly col: Collection<GameDailyDoc>) {}

  /** starts the flush timer */
  start(ms = GAME_STATS_FLUSH_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush().catch((err: Error) => console.error('[analytics] flush failed:', err.message)), ms);
    this.timer.unref();
  }

  /** stops the timer and writes what is left */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  private bucket(kind: GameKind, at: Date): Pending {
    const day = istDay(at);
    const id = `${day}:${kind}`;
    let p = this.pending.get(id);
    if (!p) {
      p = { day, kind, inc: {}, hll: {} };
      this.pending.set(id, p);
    }
    return p;
  }

  private add(kind: GameKind, at: Date, fields: Record<string, number>): void {
    const p = this.bucket(kind, at);
    for (const [k, n] of Object.entries(fields)) if (n) p.inc[k] = (p.inc[k] ?? 0) + n;
  }

  created(kind: GameKind, at = new Date()): void {
    this.add(kind, at, { created: 1 });
  }

  started(s: GameStart): void {
    const at = s.at ?? new Date();
    this.add(s.kind, at, {
      started: 1,
      seats: s.seats,
      botSeats: s.bots,
      rematches: s.rematch ? 1 : 0,
      [`players.${s.seats}`]: 1,
      [`hours.${istHour(at)}`]: 1,
    });
    const p = this.bucket(s.kind, at);
    for (const id of s.accounts) hllAdd(p.hll, id);
  }

  /** a game over: finished, stopped early, or abandoned (every person left) */
  ended(kind: GameKind, how: 'finished' | 'stopped' | 'abandoned', minutes: number, at = new Date()): void {
    this.add(kind, at, { [how]: 1, minutes: how === 'finished' ? Math.round(minutes * 100) / 100 : 0 });
  }

  forfeit(kind: GameKind, reason: ForfeitReason, at = new Date()): void {
    this.add(kind, at, { [`forfeits.${reason}`]: 1 });
  }

  /** games by how many started in the last `days` IST days (today too), most first; games never started are left out */
  async popular(days = POPULAR_DAYS, now = new Date()): Promise<GameKind[]> {
    const since = istDay(new Date(now.getTime() - (days - 1) * DAY_MS));
    const rows = await this.col.find({ day: { $gte: since } }, { projection: { kind: 1, started: 1 } }).toArray();
    const plays = new Map<GameKind, number>();
    for (const r of rows) plays.set(r.kind, (plays.get(r.kind) ?? 0) + (r.started ?? 0));
    const order = GAME_CATALOG.map((g) => g.kind);
    return order.filter((k) => (plays.get(k) ?? 0) > 0).sort((a, b) => (plays.get(b) ?? 0) - (plays.get(a) ?? 0) || order.indexOf(a) - order.indexOf(b));
  }

  /** writes the counters so far in one bulk write; on failure they are kept for the next try */
  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending = new Map();
    const ops: AnyBulkWriteOperation<GameDailyDoc>[] = batch.map(([id, p]) => {
      const max = Object.fromEntries(Object.entries(p.hll).map(([k, v]) => [`hll.${k}`, v]));
      return {
        updateOne: {
          filter: { _id: id },
          update: {
            $setOnInsert: { day: p.day, kind: p.kind },
            ...(Object.keys(p.inc).length > 0 ? { $inc: p.inc } : {}),
            ...(Object.keys(max).length > 0 ? { $max: max } : {}),
          },
          upsert: true,
        },
      } as AnyBulkWriteOperation<GameDailyDoc>;
    });
    try {
      await this.col.bulkWrite(ops, { ordered: false });
    } catch (err) {
      // put the counts back so nothing is lost
      for (const [id, p] of batch) {
        const now = this.pending.get(id);
        if (!now) this.pending.set(id, p);
        else {
          for (const [k, n] of Object.entries(p.inc)) now.inc[k] = (now.inc[k] ?? 0) + n;
          now.hll = hllMerge([now.hll, p.hll]);
        }
      }
      throw err;
    }
  }

  /** per-game totals, trends, busy hours and the low-play list; hiddenOf says which games are hidden now */
  async report(days: AnalyticsDays, hiddenOf: (kind: GameKind) => boolean = () => false, now = new Date()): Promise<GameAnalytics> {
    await this.flush().catch((err: Error) => console.error('[analytics] flush failed:', err.message));
    const dayList = (n: number) => Array.from({ length: n }, (_, i) => istDay(new Date(now.getTime() - (n - 1 - i) * DAY_MS)));
    const window = dayList(days);
    const low = dayList(LOW_PLAY.days);
    const first = window[0] < low[0] ? window[0] : low[0];
    const docs = await this.col.find({ day: { $gte: first, $lte: window[window.length - 1] } }).toArray();
    const inWindow = new Set(window);
    const kinds = GAME_CATALOG.map((g) => g.kind);
    const num = (v: number | undefined) => v ?? 0;
    const sumOf = (rows: GameDailyDoc[], f: (d: GameDailyDoc) => number | undefined) => rows.reduce((s, d) => s + num(f(d)), 0);

    const winDocs = docs.filter((d) => inWindow.has(d.day));
    const allStarted = sumOf(winDocs, (d) => d.started);
    const games: GameAnalyticsRow[] = kinds.map((kind) => {
      const rows = winDocs.filter((d) => d.kind === kind);
      const started = sumOf(rows, (d) => d.started);
      const finished = sumOf(rows, (d) => d.finished);
      const minutes = Math.round(sumOf(rows, (d) => d.minutes) * 10) / 10;
      const seats = sumOf(rows, (d) => d.seats);
      const rematches = sumOf(rows, (d) => d.rematches);
      const players: Record<string, number> = {};
      for (const d of rows) for (const [k, n] of Object.entries(d.players ?? {})) players[k] = (players[k] ?? 0) + n;
      const forfeits = Object.fromEntries(FORFEITS.map((r) => [r, sumOf(rows, (d) => d.forfeits?.[r])])) as Record<ForfeitReason, number>;
      const byDay = new Map(rows.map((d) => [d.day, num(d.started)]));
      return {
        kind,
        created: sumOf(rows, (d) => d.created),
        started,
        finished,
        stopped: sumOf(rows, (d) => d.stopped),
        abandoned: sumOf(rows, (d) => d.abandoned),
        forfeits,
        finishRate: ratio(finished, started),
        minutes,
        avgMinutes: finished > 0 ? Math.round((minutes / finished) * 10) / 10 : 0,
        rematches,
        rematchRate: ratio(rematches, started),
        players,
        botShare: ratio(sumOf(rows, (d) => d.botSeats), seats),
        uniquePlayers: hllCount(hllMerge(rows.map((d) => d.hll))),
        share: ratio(started, allStarted),
        trend: window.map((day) => byDay.get(day) ?? 0),
      };
    });
    games.sort((a, b) => b.started - a.started || a.kind.localeCompare(b.kind));

    const hours = Array.from({ length: 24 }, (_, h) => sumOf(winDocs, (d) => d.hours?.[String(h)]));
    const daily = window.map((day) => {
      const rows = winDocs.filter((d) => d.day === day);
      return { day, started: sumOf(rows, (d) => d.started), finished: sumOf(rows, (d) => d.finished) };
    });

    // low play is always judged over the last 30 days
    const lowSet = new Set(low);
    const lowDocs = docs.filter((d) => lowSet.has(d.day));
    const lowTotal = sumOf(lowDocs, (d) => d.started);
    const lowPlay = kinds
      .map((kind) => {
        const started = sumOf(lowDocs.filter((d) => d.kind === kind), (d) => d.started);
        return { kind, started, share: ratio(started, lowTotal), hidden: hiddenOf(kind) };
      })
      .filter((g) => g.share < LOW_PLAY.maxShare && g.started < LOW_PLAY.maxGames)
      .sort((a, b) => a.started - b.started || a.kind.localeCompare(b.kind));

    return {
      at: now.toISOString(),
      days,
      from: window[0],
      to: window[window.length - 1],
      totals: {
        created: sumOf(winDocs, (d) => d.created),
        started: allStarted,
        finished: sumOf(winDocs, (d) => d.finished),
        uniquePlayers: hllCount(hllMerge(winDocs.map((d) => d.hll))),
      },
      games,
      daily,
      hours,
      lowPlay,
      lowPlayRule: LOW_PLAY,
    };
  }
}

/** a/b rounded to 3 places; 0 when b is 0 */
export const ratio = (a: number, b: number): number => (b > 0 ? Math.round((a / b) * 1000) / 1000 : 0);
