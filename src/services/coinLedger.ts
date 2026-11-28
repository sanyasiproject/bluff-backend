import type { AnyBulkWriteOperation, Collection } from 'mongodb';
import { istDay } from '../days.js';
import type { CoinDailyDoc } from '../db/documents.js';
import type { CoinReason } from '../types.js';

/** how often the ledger goes to the database */
export const COIN_LEDGER_FLUSH_MS = 30_000;

type DayTotals = { in: Partial<Record<CoinReason, number>>; out: Partial<Record<CoinReason, number>> };

/** coins in and out by IST day and reason: counted in memory wherever a balance changes, written with $inc every 30 s and at shutdown */
export class CoinLedger {
  private pending = new Map<string, DayTotals>();
  private col: Collection<CoinDailyDoc> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** where flushes go; starts the timer (0: no timer, for tests) */
  attach(col: Collection<CoinDailyDoc>, ms = COIN_LEDGER_FLUSH_MS): void {
    this.col = col;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (ms > 0) {
      this.timer = setInterval(() => void this.flush().catch((err: Error) => console.error('[coins] ledger flush failed:', err.message)), ms);
      this.timer.unref();
    }
  }

  /** stops the timer and writes what is left */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  /** coins that came in (positive) or went out (negative) of accounts, for one reason */
  add(reason: CoinReason, delta: number, at = new Date()): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    const day = istDay(at);
    let t = this.pending.get(day);
    if (!t) {
      t = { in: {}, out: {} };
      this.pending.set(day, t);
    }
    const side = delta > 0 ? t.in : t.out;
    side[reason] = (side[reason] ?? 0) + Math.abs(delta);
  }

  /** what is counted but not written yet (tests) */
  unflushed(): Map<string, DayTotals> {
    return new Map([...this.pending].map(([d, t]) => [d, { in: { ...t.in }, out: { ...t.out } }]));
  }

  /** drops what is counted but not written (tests) */
  clear(): void {
    this.pending.clear();
  }

  async flush(): Promise<void> {
    if (!this.col || this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending = new Map();
    const ops: AnyBulkWriteOperation<CoinDailyDoc>[] = batch.map(([day, t]) => {
      const inc: Record<string, number> = {};
      for (const [r, n] of Object.entries(t.in)) inc[`in.${r}`] = n;
      for (const [r, n] of Object.entries(t.out)) inc[`out.${r}`] = n;
      return { updateOne: { filter: { _id: day }, update: { $inc: inc }, upsert: true } } as AnyBulkWriteOperation<CoinDailyDoc>;
    });
    try {
      await this.col.bulkWrite(ops, { ordered: false });
    } catch (err) {
      // put them back so nothing is lost
      for (const [day, t] of batch) {
        for (const [r, n] of Object.entries(t.in)) this.add(r as CoinReason, n, dayAt(day));
        for (const [r, n] of Object.entries(t.out)) this.add(r as CoinReason, -n, dayAt(day));
      }
      throw err;
    }
  }
}

/** noon IST of a day, so istDay gives that day back */
const dayAt = (day: string) => new Date(`${day}T06:30:00.000Z`);

/** the one ledger every coin change writes to */
export const coinLedger = new CoinLedger();
