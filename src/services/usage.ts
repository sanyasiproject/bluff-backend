import type { Collection } from 'mongodb';
import { istDay } from '../days.js';
import { USAGE_BUILD, USAGE_LIMITS, type AdminDbSpace, type AdminUsage, type UsageBar, type UsageLimits } from '../types.js';
import { readRenderUsage, type RenderKey } from './renderUsage.js';
import type { UsageCount, UsageMeter, UsagePeak } from './usageMeter.js';

/** one UTC day (the months of Render and Vercel are not India's) */
export interface UsageDailyDoc extends Partial<UsageCount>, Partial<UsagePeak> {
  _id: string;
  /** when counting began that day */
  from?: Date;
  /** bytes sent by hour of the day in India */
  hours?: Record<string, number>;
  /** Render's own number of bytes */
  render?: number;
  /** only on the document "limits" */
  limits?: Partial<UsageLimits>;
}

const DAY_MS = 86_400_000;
const FLUSH_MS = 60_000;
const RENDER_MS = 15 * 60_000;
const SPACE_MS = 5 * 60_000;
/** no guess for the month before this much counting */
const GUESS_AFTER_MS = 6 * 3_600_000;
const LIMITS_ID = 'limits';
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/** at the speed since `from`: the total at the month's end, and the day the limit is reached */
export function guess(used: number, limit: number, from: number, now: number, monthEnd: number): Pick<UsageBar, 'expect' | 'fullOn'> {
  if (used >= limit) return { expect: used, fullOn: istDay(new Date(now)) };
  if (now - from < GUESS_AFTER_MS || used <= 0) return { expect: null, fullOn: null };
  const speed = used / (now - from);
  const full = now + (limit - used) / speed;
  return { expect: used + speed * (monthEnd - now), fullOn: full < monthEnd ? istDay(new Date(full)) : null };
}

/** how close hosting is to its limits: counted here, saved per day, with Render's own numbers when there is a key */
export class UsageService {
  private timers: ReturnType<typeof setInterval>[] = [];
  private renderState: AdminUsage['render'] = 'missing';
  private space: { at: number; bytes: number | null } | null = null;

  constructor(
    private readonly col: Collection<UsageDailyDoc>,
    readonly meter: UsageMeter,
    private readonly key: RenderKey | null,
    private readonly readSpace: () => Promise<AdminDbSpace>,
    private readonly clock: () => number = Date.now,
    private readonly get: typeof fetch = fetch,
  ) {}

  start(): void {
    const quiet = (what: string, job: () => Promise<void>) => () => void job().catch((err: Error) => console.error(`[usage] ${what} failed:`, err.message));
    this.timers = [setInterval(quiet('saving', () => this.flush()), FLUSH_MS), setInterval(quiet('Render', () => this.pullRender()), RENDER_MS)];
    for (const t of this.timers) t.unref();
    quiet('Render', () => this.pullRender())();
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.meter.stop();
    await this.flush();
  }

  /** adds what was counted since the last time to today */
  async flush(): Promise<void> {
    const now = this.clock();
    const { count, peak } = this.meter.take();
    const hour = new Date(now + 330 * 60_000).getUTCHours();
    const $inc = Object.fromEntries(Object.entries({ ...count, [`hours.${hour}`]: count.api + count.live + count.db }).filter(([, n]) => n > 0));
    await this.col.updateOne(
      { _id: utcDay(now) },
      { $setOnInsert: { from: new Date(now - count.awakeSec * 1000) }, $max: peak, ...(Object.keys($inc).length > 0 && { $inc }) },
      { upsert: true },
    );
  }

  /** Render's numbers for the last days; a day's number only grows */
  async pullRender(): Promise<void> {
    const { state, days } = await readRenderUsage(this.key, this.clock(), this.get);
    this.renderState = state;
    for (const [day, bytes] of days) await this.col.updateOne({ _id: day }, { $max: { render: bytes } }, { upsert: true });
  }

  async limits(): Promise<UsageLimits> {
    return { ...USAGE_LIMITS, ...(await this.col.findOne({ _id: LIMITS_ID }))?.limits };
  }

  async setLimits(change: Partial<UsageLimits>): Promise<void> {
    const $set = Object.fromEntries(Object.entries(change).map(([k, v]) => [`limits.${k}`, v]));
    await this.col.updateOne({ _id: LIMITS_ID }, { $set }, { upsert: true });
  }

  private async spaceBytes(now: number): Promise<number | null> {
    if (!this.space || now - this.space.at > SPACE_MS) this.space = { at: now, bytes: (await this.readSpace()).stats?.usedBytes ?? null };
    return this.space.bytes;
  }

  async report(): Promise<AdminUsage> {
    await this.flush();
    const now = this.clock();
    const d = new Date(now);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    const first = utcDay(Math.min(monthStart, now - 13 * DAY_MS));
    const [docs, limits, space] = await Promise.all([this.col.find({ _id: { $gte: first, $lte: utcDay(now) } }).sort({ _id: 1 }).toArray(), this.limits(), this.spaceBytes(now)]);
    const month = docs.filter((x) => x._id >= utcDay(monthStart));
    const week = docs.filter((x) => x._id >= utcDay(now - 6 * DAY_MS));
    const own = (x: UsageDailyDoc) => (x.api ?? 0) + (x.live ?? 0) + (x.db ?? 0);
    const sum = (f: (x: UsageDailyDoc) => number | undefined) => month.reduce((n, x) => n + (f(x) ?? 0), 0);
    const top = (f: (x: UsageDailyDoc) => number | undefined) => Math.max(0, ...week.map((x) => f(x) ?? 0));

    // the month's speed: from the first counted moment, or the first day Render told us about
    const counted = month.find((x) => x.from)?.from?.getTime() ?? now;
    const told = month.find((x) => x.render !== undefined);
    const dataFrom = Math.min(counted, told ? Date.parse(told._id) : now);
    const monthly = (id: keyof UsageLimits, used: number, from: number, estimate: boolean): UsageBar => ({ id, used, limit: limits[id], kind: 'month', estimate, ...guess(used, limits[id], from, now, monthEnd) });
    const other = (id: keyof UsageLimits, used: number | null, kind: 'peak' | 'now'): UsageBar => ({ id, used, limit: limits[id], kind, estimate: false, expect: null, fullOn: null });
    const vercel = (what: 'files' | 'kb') => sum((x) => (x.wide ?? 0) * USAGE_BUILD.wide[what] + (x.upright ?? 0) * USAGE_BUILD.upright[what]);

    return {
      at: d.toISOString(),
      since: month.some((x) => x.from || x.render !== undefined) ? new Date(Math.max(dataFrom, monthStart)).toISOString() : null,
      limits,
      bars: [
        // Render's number is up to an hour late, so a day counts whichever is known
        monthly('renderGb', sum((x) => x.render ?? own(x)) / 1e9, dataFrom, this.renderState !== 'ok'),
        monthly('renderHours', sum((x) => x.awakeSec) / 3600, counted, true),
        other('cpuPct', top((x) => x.cpuMax), 'peak'),
        other('memoryMb', top((x) => x.rssMax) / 1_048_576, 'peak'),
        other('dbOps', top((x) => x.dbOpsMax), 'peak'),
        other('dbMb', space === null ? null : space / 1_048_576, 'now'),
        monthly('vercelFiles', vercel('files'), counted, true),
        monthly('vercelGb', vercel('kb') / 1e6, counted, true),
      ],
      render: this.renderState,
      split: { api: sum((x) => x.api), live: sum((x) => x.live), db: sum((x) => x.db) },
      hours: Array.from({ length: 24 }, (_, h) => sum((x) => x.hours?.[h])),
      days: docs.slice(-14).map((x) => ({ day: x._id, api: x.api ?? 0, live: x.live ?? 0, db: x.db ?? 0, render: x.render ?? null, dbOps: x.dbOps ?? 0 })),
    };
  }
}
