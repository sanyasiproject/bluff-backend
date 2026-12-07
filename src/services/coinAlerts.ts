import { ObjectId } from 'mongodb';
import type { Collections } from '../db/documents.js';
import { DAILY_GIFT_LIMIT, type CoinAlert, type CoinAlertPerson, type CoinAlertRules, type CoinAlertsReport } from '../types.js';

/** thresholds for the admin Economy tab's coin farming alerts */
export const COIN_ALERT_RULES: CoinAlertRules = {
  days: 7,
  // pair farming: 8+ staked games together, 80%+ of their coin flow one way, 5,000+ net
  pairGames: 8,
  pairOneWay: 0.8,
  pairNet: 5_000,
  // gift funnelling: friends give at most DAILY_GIFT_LIMIT a day each, so 10 days' worth in a week needs several givers
  funnelCoins: DAILY_GIFT_LIMIT * 10,
  funnelOneWay: 0.8,
  funnelGivers: 2,
  // unusual gains: 20,000+ net and 5× the typical active player's weekly swing
  gainMin: 20_000,
  gainTimes: 5,
  // stake funnelling: 3+ accounts at most 7 days old each lose 80%+ of their stakes to one account, 2,000+ in all
  stakesYoungDays: 7,
  stakesOneWay: 0.8,
  stakesGivers: 3,
  stakesCoins: 2_000,
};
/** alerts are read again after this long */
export const COIN_ALERTS_CACHE_MS = 5 * 60_000;
/** most alerts of each kind */
export const COIN_ALERTS_MAX = 20;
const DAY_MS = 86_400_000;

type Pair = { games: number; lo: string; hi: string; loToHi: number; hiToLo: number };
type Funnel = { received: number; givers: Map<string, number> };
/** a young account's staked losses: in all, and to each winner */
type Feeder = { lost: number; to: Map<string, number> };

/** likely coin farming over the last days, from saved games and friend gifts; read only, never acts */
export class CoinAlertService {
  private cache: { at: number; value: CoinAlertsReport } | null = null;

  constructor(
    private readonly cols: Collections,
    private readonly rules: CoinAlertRules = COIN_ALERT_RULES,
  ) {}

  /** friend gifts by time: a small partial index over the audit log's player gifts only */
  async ensureIndexes(): Promise<void> {
    await this.cols.audit.createIndex({ createdAt: 1 }, { partialFilterExpression: { action: 'gift', via: 'player' }, name: 'player_gifts_by_time' });
  }

  /** the alerts, cached COIN_ALERTS_CACHE_MS */
  async report(now = new Date()): Promise<CoinAlertsReport> {
    const t = now.getTime();
    if (this.cache && t >= this.cache.at && t - this.cache.at < COIN_ALERTS_CACHE_MS) return this.cache.value;
    const value = await this.compute(now);
    this.cache = { at: t, value };
    return value;
  }

  private async compute(now: Date): Promise<CoinAlertsReport> {
    const r = this.rules;
    const since = new Date(now.getTime() - r.days * DAY_MS);
    const net = new Map<string, number>();
    const played = new Map<string, number>();
    const pairs = new Map<string, Pair>();
    const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
    const youngMs = (r.stakesYoungDays ?? 7) * DAY_MS;
    // accounts young enough at some game in the window, along the createdAt index
    const young = new Map<string, number>();
    const fresh = this.cols.users.find({ createdAt: { $gte: new Date(since.getTime() - youngMs) } }, { projection: { createdAt: 1 } });
    for await (const u of fresh) young.set(u._id.toHexString(), u.createdAt.getTime());
    const feeders = new Map<string, Feeder>();

    // finished games along the status + endedAt index; people with accounts only (no bots or guests)
    let games = 0;
    const cursor = this.cols.games.find(
      { status: 'finished', endedAt: { $gte: since, $lte: now } },
      { projection: { stake: 1, endedAt: 1, 'players.userId': 1, 'players.coinChange': 1, 'players.betChange': 1, 'players.bonus': 1, 'players.bot': 1, 'players.guest': 1 } },
    );
    for await (const g of cursor) {
      games++;
      const seats = (g.players ?? []).map((p) => ({ id: p.userId && !p.bot && !p.guest ? p.userId.toHexString() : null, d: (p.coinChange ?? 0) + (p.betChange ?? 0), bonus: p.bonus ?? 0 }));
      const people = seats.filter((s): s is { id: string; d: number; bonus: number } => s.id !== null);
      for (const p of people) {
        add(net, p.id, p.d + p.bonus);
        add(played, p.id, 1);
      }
      if (!(g.stake > 0) || people.length < 2) continue;
      // a loser's coins go to the winners in proportion to what each won (bots' wins included)
      const won = seats.reduce((s, x) => s + Math.max(0, x.d), 0);
      // young accounts' losses and where they went
      const endedAt = g.endedAt?.getTime() ?? now.getTime();
      for (const l of people) {
        const born = young.get(l.id);
        if (l.d >= 0 || born === undefined || endedAt - born > youngMs || won <= 0) continue;
        const f = feeders.get(l.id) ?? { lost: 0, to: new Map<string, number>() };
        f.lost += -l.d;
        for (const w of people) if (w.id !== l.id && w.d > 0) add(f.to, w.id, (-l.d * w.d) / won);
        feeders.set(l.id, f);
      }
      for (let i = 0; i < people.length; i++) {
        for (let j = i + 1; j < people.length; j++) {
          const [x, y] = people[i].id < people[j].id ? [people[i], people[j]] : [people[j], people[i]];
          if (x.id === y.id) continue;
          const key = `${x.id}|${y.id}`;
          const pair = pairs.get(key) ?? { games: 0, lo: x.id, hi: y.id, loToHi: 0, hiToLo: 0 };
          pair.games++;
          if (won > 0 && x.d < 0 && y.d > 0) pair.loToHi += (-x.d * y.d) / won;
          if (won > 0 && y.d < 0 && x.d > 0) pair.hiToLo += (-y.d * x.d) / won;
          pairs.set(key, pair);
        }
      }
    }

    // friend gifts: the receiver's audit line (amount > 0) names the giver in byUserId
    let gifts = 0;
    const funnels = new Map<string, Funnel>();
    const given = new Map<string, number>();
    const giftCursor = this.cols.audit.find(
      { action: 'gift', via: 'player', createdAt: { $gte: since, $lte: now }, amount: { $gt: 0 } },
      { projection: { targetUserId: 1, byUserId: 1, amount: 1 } },
    );
    for await (const a of giftCursor) {
      if (!a.byUserId || !a.amount) continue;
      gifts++;
      const to = a.targetUserId.toHexString();
      const from = a.byUserId.toHexString();
      const f = funnels.get(to) ?? { received: 0, givers: new Map<string, number>() };
      f.received += a.amount;
      add(f.givers, from, a.amount);
      funnels.set(to, f);
      add(given, from, a.amount);
      add(net, to, a.amount);
      add(net, from, -a.amount);
    }

    type Draft = { kind: 'pair'; from: string; to: string; games: number; net: number; oneWay: number } | { kind: 'funnel'; to: string; from: string[]; received: number; given: number; givers: number; oneWay: number; via?: 'stakes' } | { kind: 'gain'; who: string; net: number; games: number; typical: number };
    const pairAlerts: Draft[] = [];
    for (const p of pairs.values()) {
      const flow = p.loToHi + p.hiToLo;
      const moved = Math.round(Math.abs(p.loToHi - p.hiToLo));
      const oneWay = flow > 0 ? Math.max(p.loToHi, p.hiToLo) / flow : 0;
      if (p.games < r.pairGames || moved < r.pairNet || oneWay < r.pairOneWay) continue;
      const [from, to] = p.loToHi >= p.hiToLo ? [p.lo, p.hi] : [p.hi, p.lo];
      pairAlerts.push({ kind: 'pair', from, to, games: p.games, net: moved, oneWay: round3(oneWay) });
    }
    const funnelAlerts: Draft[] = [];
    for (const [to, f] of funnels) {
      const out = given.get(to) ?? 0;
      const oneWay = f.received / (f.received + out);
      if (f.received < r.funnelCoins || f.givers.size < r.funnelGivers || oneWay < r.funnelOneWay) continue;
      const from = [...f.givers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id]) => id);
      funnelAlerts.push({ kind: 'funnel', to, from, received: f.received, given: out, givers: f.givers.size, oneWay: round3(oneWay) });
    }
    // stake funnelling: young accounts that lose mostly to one account, many of them
    const fed = new Map<string, Map<string, number>>();
    for (const [from, f] of feeders) {
      for (const [to, coins] of f.to) {
        if (coins < (r.stakesOneWay ?? 0.8) * f.lost) continue;
        const m = fed.get(to) ?? new Map<string, number>();
        m.set(from, coins);
        fed.set(to, m);
      }
    }
    for (const [to, givers] of fed) {
      const received = Math.round([...givers.values()].reduce((a, b) => a + b, 0));
      if (givers.size < (r.stakesGivers ?? 3) || received < (r.stakesCoins ?? 2_000)) continue;
      // what this account lost back to those same young accounts
      const lostTo = (id: string) => {
        const p = pairs.get(to < id ? `${to}|${id}` : `${id}|${to}`);
        return p ? (to < id ? p.loToHi : p.hiToLo) : 0;
      };
      const back = Math.round([...givers.keys()].reduce((s, id) => s + lostTo(id), 0));
      const from = [...givers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id]) => id);
      funnelAlerts.push({ kind: 'funnel', to, from, received, given: back, givers: givers.size, oneWay: round3(received / (received + back)), via: 'stakes' });
    }
    // the typical active player's swing: the median size of everyone's net who finished a game
    const typical = median([...played.keys()].map((id) => Math.abs(net.get(id) ?? 0)));
    const gainAlerts: Draft[] = [];
    for (const [who, n] of net) {
      if (n < r.gainMin || n < r.gainTimes * typical) continue;
      gainAlerts.push({ kind: 'gain', who, net: Math.round(n), games: played.get(who) ?? 0, typical: Math.round(typical) });
    }
    const top = (list: Draft[], by: (d: Draft) => number) => list.sort((a, b) => by(b) - by(a)).slice(0, COIN_ALERTS_MAX);
    const drafts = [
      ...top(pairAlerts, (d) => (d.kind === 'pair' ? d.net : 0)),
      ...top(funnelAlerts, (d) => (d.kind === 'funnel' ? d.received : 0)),
      ...top(gainAlerts, (d) => (d.kind === 'gain' ? d.net : 0)),
    ];

    // names for the accounts named in alerts only
    const ids = new Set<string>();
    for (const d of drafts) {
      if (d.kind === 'pair') ids.add(d.from).add(d.to);
      else if (d.kind === 'funnel') [d.to, ...d.from].forEach((id) => ids.add(id));
      else ids.add(d.who);
    }
    const users = ids.size
      ? await this.cols.users.find({ _id: { $in: [...ids].map((id) => new ObjectId(id)) } }, { projection: { displayName: 1, username: 1 } }).toArray()
      : [];
    const byId = new Map(users.map((u) => [u._id.toHexString(), u]));
    const person = (id: string): CoinAlertPerson => {
      const u = byId.get(id);
      return { id, name: u?.displayName ?? 'Deleted account', username: u?.username ?? '' };
    };
    const alerts: CoinAlert[] = drafts.map((d) =>
      d.kind === 'pair'
        ? { ...d, from: person(d.from), to: person(d.to) }
        : d.kind === 'funnel'
          ? { ...d, to: person(d.to), from: d.from.map(person) }
          : { ...d, who: person(d.who) },
    );
    return { at: now.toISOString(), since: since.toISOString(), rules: r, alerts, scanned: { games, gifts, players: played.size } };
  }
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
