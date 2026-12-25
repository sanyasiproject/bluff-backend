import { istDay } from '../days.js';
import type { Collections } from '../db/documents.js';
import { GAME_HISTORY_DAYS, type CoinDay, type CoinReason, type EconomyGameRow, type EconomyReport, type EconomyWarning, type GameKind } from '../types.js';
import { coinLedger } from './coinLedger.js';

/** balances are read again after this long */
export const HELD_CACHE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** warning lines: coins in vs out, top-1% share, missions and spin shares of coins in */
export const ECONOMY_LIMITS = { inOutWarn: 1.5, inOutLow: 0.67, top1Share: 0.5, missionsShare: 0.4, spinShare: 0.25, faucetShare: 0.6 } as const;

/** coins that are new money (not moved between players) */
const FAUCETS: CoinReason[] = ['start', 'login', 'daily_games', 'missions', 'spin', 'pass', 'admin_gift', 'cup_prize', 'cup_finish', 'invite', 'rescue', 'game_give'];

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
    // saved games are kept GAME_HISTORY_DAYS, so the per-game part may start later than the window
    const kept = istDay(new Date(now.getTime() - (GAME_HISTORY_DAYS - 1) * DAY_MS));
    const byGameFrom = window[0] > kept ? window[0] : kept;
    const [held, byGame] = await Promise.all([this.heldNow(now), this.byGame(new Date(`${byGameFrom}T00:00:00+05:30`))]);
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
      byGame,
      byGameFrom,
    };
  }

  /** coins won, lost, bet and rewarded per game in saved games that ended since `from` (accounts only), most coins into accounts first */
  async byGame(from: Date): Promise<EconomyGameRow[]> {
    const games = this.cols.games;
    const match = { $match: { status: { $in: ['finished', 'ended_early'] }, endedAt: { $gte: from } } };
    // older Bluff games were saved without a game kind
    const kind = { $ifNull: ['$config.game', 'bluff'] };
    const accounts = [match, { $unwind: '$players' }, { $match: { 'players.userId': { $ne: null } } }];
    type Count = { _id: GameKind; games: number; staked: number };
    type Money = { _id: GameKind; won: number; lost: number; bets: number; rewards: number; top: { userId: unknown; name: string; net: number; games: number } };
    type Big = { _id: GameKind; userId: unknown; name: string; coins: number; at: Date };
    const [counts, money, big] = await Promise.all([
      games.aggregate<Count>([match, { $group: { _id: kind, games: { $sum: 1 }, staked: { $sum: { $cond: [{ $gt: ['$stake', 0] }, 1, 0] } } } }]).toArray(),
      games
        .aggregate<Money>([
          ...accounts,
          {
            $group: {
              _id: { kind, user: '$players.userId' },
              name: { $last: '$players.name' },
              games: { $sum: 1 },
              won: { $sum: { $max: ['$players.coinChange', 0] } },
              lost: { $sum: { $max: [{ $multiply: ['$players.coinChange', -1] }, 0] } },
              bets: { $sum: { $ifNull: ['$players.betChange', 0] } },
              rewards: { $sum: { $add: [{ $ifNull: ['$players.bonus', 0] }, { $ifNull: ['$players.give', 0] }] } },
            },
          },
          { $addFields: { net: { $add: [{ $subtract: ['$won', '$lost'] }, '$bets', '$rewards'] } } },
          { $sort: { net: -1 } },
          {
            $group: {
              _id: '$_id.kind',
              won: { $sum: '$won' },
              lost: { $sum: '$lost' },
              bets: { $sum: '$bets' },
              rewards: { $sum: '$rewards' },
              top: { $first: { userId: '$_id.user', name: '$name', net: '$net', games: '$games' } },
            },
          },
        ])
        .toArray(),
      games
        .aggregate<Big>([
          ...accounts,
          { $match: { 'players.coinChange': { $gt: 0 } } },
          { $sort: { 'players.coinChange': -1 } },
          { $group: { _id: kind, userId: { $first: '$players.userId' }, name: { $first: '$players.name' }, coins: { $first: '$players.coinChange' }, at: { $first: '$endedAt' } } },
        ])
        .toArray(),
    ]);
    const moneyOf = new Map(money.map((m) => [m._id, m]));
    const bigOf = new Map(big.map((b) => [b._id, b]));
    const rows: EconomyGameRow[] = counts.map((c) => {
      const m = moneyOf.get(c._id);
      const b = bigOf.get(c._id);
      const won = m?.won ?? 0;
      const lost = m?.lost ?? 0;
      const bets = m?.bets ?? 0;
      const rewards = m?.rewards ?? 0;
      return {
        kind: c._id,
        games: c.games,
        staked: c.staked,
        won,
        lost,
        bets,
        rewards,
        net: won - lost + bets + rewards,
        top: m && m.top.net > 0 ? { userId: String(m.top.userId), name: m.top.name, net: m.top.net, games: m.top.games } : null,
        biggest: b ? { userId: String(b.userId), name: b.name, coins: b.coins, at: b.at.toISOString() } : null,
      };
    });
    return rows.sort((a, b) => b.net - a.net || b.won + b.lost - (a.won + a.lost) || b.games - a.games);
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
