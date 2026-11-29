import { istDay } from '../days.js';
import type { Collections } from '../db/documents.js';
import type { CoinDay, CoinReason, EconomyReport, EconomyWarning } from '../types.js';
import { coinLedger } from './coinLedger.js';

/** balances are read again after this long */
export const HELD_CACHE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** warning lines: coins in vs out, top-1% share, missions and spin shares of coins in */
export const ECONOMY_LIMITS = { inOutWarn: 1.5, inOutLow: 0.67, top1Share: 0.5, missionsShare: 0.4, spinShare: 0.25, faucetShare: 0.6 } as const;

/** coins that are new money (not moved between players) */
const FAUCETS: CoinReason[] = ['start', 'login', 'daily_games', 'missions', 'spin', 'pass', 'admin_gift'];

type Held = EconomyReport['held'];

/** coin ledger by day and reason, balances across accounts and simple warnings for the admin Economy tab */
export class EconomyService {
  private held: { at: number; value: Held } | null = null;

  constructor(private readonly cols: Collections) {}

  async report(days: number, now = new Date()): Promise<EconomyReport> {
    await coinLedger.flush().catch((err: Error) => console.error('[coins] ledger flush failed:', err.message));
    const window = Array.from({ length: days }, (_, i) => istDay(new Date(now.getTime() - (days - 1 - i) * DAY_MS)));
    const docs = await this.cols.coinDaily.find({ _id: { $gte: window[0], $lte: window[window.length - 1] } }).toArray();
    const byDay = new Map(docs.map((d) => [d._id, d]));
    const totIn: Partial<Record<CoinReason, number>> = {};
    const totOut: Partial<Record<CoinReason, number>> = {};
    const daily: CoinDay[] = window.map((day) => {
      const d = byDay.get(day);
      const inn = { ...(d?.in ?? {}) };
      const out = { ...(d?.out ?? {}) };
      for (const [r, n] of Object.entries(inn) as [CoinReason, number][]) totIn[r] = (totIn[r] ?? 0) + n;
      for (const [r, n] of Object.entries(out) as [CoinReason, number][]) totOut[r] = (totOut[r] ?? 0) + n;
      return { day, in: inn, out, net: sum(inn) - sum(out) };
    });
    const held = await this.heldNow(now);
    const totals = { in: totIn, out: totOut, net: sum(totIn) - sum(totOut) };
    return {
      at: now.toISOString(),
      days,
      from: window[0],
      to: window[window.length - 1],
      daily,
      totals,
      held,
      warnings: warningsOf(totals, held),
    };
  }

  /** total, median and top-1% balances along the coins index; cached 10 minutes */
  async heldNow(now = new Date()): Promise<Held> {
    if (this.held && now.getTime() - this.held.at < HELD_CACHE_MS) return this.held.value;
    const users = this.cols.users;
    const accounts = await users.estimatedDocumentCount();
    const k = Math.max(1, Math.ceil(accounts * 0.01));
    const [all, top, mid] = await Promise.all([
      users.aggregate<{ total: number; n: number }>([{ $group: { _id: null, total: { $sum: '$coins' }, n: { $sum: 1 } } }]).toArray(),
      users.aggregate<{ total: number; min: number }>([{ $sort: { coins: -1 } }, { $limit: k }, { $project: { _id: 0, coins: 1 } }, { $group: { _id: null, total: { $sum: '$coins' }, min: { $min: '$coins' } } }]).toArray(),
      users.find({}, { projection: { _id: 0, coins: 1 } }).sort({ coins: 1 }).skip(Math.floor(Math.max(0, accounts - 1) / 2)).limit(1).toArray(),
    ]);
    const total = all[0]?.total ?? 0;
    const value: Held = {
      accounts: all[0]?.n ?? accounts,
      total,
      median: mid[0]?.coins ?? 0,
      top1Min: top[0]?.min ?? 0,
      top1Total: top[0]?.total ?? 0,
      top1Share: total > 0 ? round3((top[0]?.total ?? 0) / total) : 0,
      heldAt: now.toISOString(),
    };
    this.held = { at: now.getTime(), value };
    return value;
  }
}

const sum = (o: Partial<Record<string, number>>) => Object.values(o).reduce((s: number, n) => s + (n ?? 0), 0);
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const pct = (n: number) => `${Math.round(n * 100)}%`;

/** the warnings for one window of the ledger and the balances now */
export function warningsOf(totals: EconomyReport['totals'], held: Held): EconomyWarning[] {
  const out: EconomyWarning[] = [];
  const inn = sum(totals.in);
  const gone = sum(totals.out);
  if (inn > 0 || gone > 0) {
    const r = gone > 0 ? round3(inn / gone) : inn;
    if (gone === 0 || r > ECONOMY_LIMITS.inOutWarn) {
      out.push({ id: 'inflation', level: 'warn', value: r, text: gone === 0 ? `Coins came in (${inn}) but none went out: balances only grow` : `${r}× more coins came in than went out: balances are inflating` });
    } else if (r < ECONOMY_LIMITS.inOutLow) {
      out.push({ id: 'deflation', level: 'info', value: r, text: `Only ${r}× as many coins came in as went out: players are running low` });
    }
    const faucet = FAUCETS.reduce((s, k) => s + (totals.in[k] ?? 0), 0);
    if (inn > 0 && faucet / inn > ECONOMY_LIMITS.faucetShare) {
      out.push({ id: 'faucet', level: 'info', value: round3(faucet / inn), text: `${pct(faucet / inn)} of coins in are free rewards, not won from other players` });
    }
    const missions = (totals.in.missions ?? 0) / (inn || 1);
    if (missions > ECONOMY_LIMITS.missionsShare) out.push({ id: 'missions', level: 'warn', value: round3(missions), text: `Missions give ${pct(missions)} of all coins in` });
    const spin = (totals.in.spin ?? 0) / (inn || 1);
    if (spin > ECONOMY_LIMITS.spinShare) out.push({ id: 'spin', level: 'warn', value: round3(spin), text: `The daily spin gives ${pct(spin)} of all coins in` });
  }
  if (held.accounts >= 100 && held.top1Share > ECONOMY_LIMITS.top1Share) {
    out.push({ id: 'top1', level: 'warn', value: held.top1Share, text: `The richest 1% hold ${pct(held.top1Share)} of all coins` });
  }
  return out;
}
