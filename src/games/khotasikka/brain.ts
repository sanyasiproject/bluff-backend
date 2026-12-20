import { KHOTA_PAN_MAX, type BotLevel, type KhotaForgery, type KhotaSikkaMoveInput, type KhotaSikkaView } from '../../types.js';

/** what a bot reads: its own view, plus which weighing its own Jugaad flipped (its own secret) */
export interface KhotaInfo {
  view: KhotaSikkaView;
  me: string;
  myFlip: number | null;
  /** 2v2: the weighing my partner's Jugaad flipped (null: none yet, or no partner) */
  mateFlip?: number | null;
}

/** 2v2: my partner's id from the view's teams; null otherwise */
export const mateIn = (v: KhotaSikkaView, me: string): string | null => v.teams?.find((t) => t.includes(me))?.find((id) => id !== me) ?? null;

/** by level: claim when the best guess is at least this likely; weighings tried; whether rival Jugaad flips are modelled */
export const KHOTA_BOT = {
  normal: { claimAt: 0.8, claimOdds: 0.6, tilts: 0, threes: 0, flips: false },
  hard: { claimAt: 0.7, claimOdds: 1, tilts: 40, threes: 16, flips: true },
  expert: { claimAt: 0.42, claimOdds: 1, tilts: 120, threes: 50, flips: true },
} as const;

/** one possible set of hidden rival forgeries (coins with dirs) and how likely it is */
export interface KhotaHyp {
  coins: number[];
  dirs: number[];
  w: number;
}

export interface KhotaBelief {
  /** a sample of consistent hypotheses (for weighing choice) */
  hyps: KhotaHyp[];
  total: number;
  /** weight per coin * 2 + (heavy ? 1 : 0) */
  marg: Map<number, number>;
  /** coins that may hide a rival forgery */
  cands: number[];
}

const SAMPLE = 3000;
const BUDGET = 400_000;
/** chance a rival with an on-pan weighing never flipped it */
const NO_FLIP = 0.6;

const sideOf = (pans: number[][], c: number) => (pans[0].includes(c) ? 1 : pans[1].includes(c) ? -1 : 0);
const panOf = (pans: number[][], c: number) => pans.findIndex((p) => p.includes(c));

/** every rival forgery set consistent with the public weighings, my own coin and my flip taken out (2v2: my partner's too) */
export function believe(info: KhotaInfo, flips: boolean, rand: () => number): KhotaBelief {
  const v = info.view;
  const mine = v.myForgery;
  const hist = v.history;
  const jug = flips && (v.expert === 'jugaad' || v.expert === 'both');
  const caughtCoins = new Set(v.caught.map((c) => c.coin));
  // 2v2: my partner's forgery is known, so it is no rival's
  const mateId = mateIn(v, info.me);
  const mateF = mateId ? (v.partnerForgery ?? null) : null;
  const ours = new Set(mateF && mateId ? [info.me, mateId] : [info.me]);
  const cands: number[] = [];
  for (let c = 1; c <= v.coins; c++) if (!caughtCoins.has(c) && !v.myDealt.includes(c) && c !== mateF?.coin) cands.push(c);
  const rivalsCaught = v.caught.filter((c) => !ours.has(c.owner));
  const k = v.seats.filter((id) => !ours.has(id)).length - rivalsCaught.length;
  const H = hist.length;
  const tilt = hist.map((h) => h.ask === 'tilt');
  // residual readings after my own coin
  const res = hist.map((h) => h.reading);
  const pan3 = hist.map(() => [0, 0, 0]);
  const add = (c: number, dir: number, flip: number, sign: number) => {
    for (let h = 0; h < H; h++) {
      const d = dir * (flip === h ? -1 : 1) * sign;
      if (tilt[h]) res[h] -= d * sideOf(hist[h].pans, c);
      else {
        const p = panOf(hist[h].pans, c);
        if (p >= 0) pan3[h][p] += d;
      }
    }
  };
  if (mine) add(mine.coin, mine.dir, info.myFlip ?? -1, 1);
  if (mateF) add(mateF.coin, mateF.dir, info.mateFlip ?? -1, 1);
  const onPans = (c: number) => hist.flatMap((h, i) => (h.pans.some((p) => p.includes(c)) ? [i] : []));
  const flipOpts = (c: number): [number, number][] => {
    const on = jug ? onPans(c) : [];
    return on.length === 0 ? [[-1, 1]] : [[-1, NO_FLIP], ...on.map((h): [number, number] => [h, (1 - NO_FLIP) / on.length])];
  };
  const candOpts = cands.map(flipOpts);
  const marg = new Map<number, number>();
  const hyps: KhotaHyp[] = [];
  let total = 0;
  let seen = 0;
  let nodes = 0;
  const coins: number[] = [];
  const dirs: number[] = [];
  const fits = (left: number) => {
    for (let h = 0; h < H; h++) if (tilt[h] && Math.abs(res[h]) > left) return false;
    return true;
  };
  const leafOk = () => {
    for (let h = 0; h < H; h++) {
      if (tilt[h]) {
        if (res[h] !== 0) return false;
        continue;
      }
      const w = pan3[h];
      const sorted = [...w].sort((a, b) => a - b);
      const target = hist[h].ask === 'heaviest' ? sorted[2] : sorted[1];
      const got = w.flatMap((x, i) => (x === target ? [i] : []));
      if (got.join() !== hist[h].result.join()) return false;
    }
    return true;
  };
  const leaf = (w: number) => {
    if (!leafOk()) return;
    total += w;
    for (let i = 0; i < coins.length; i++) {
      const key = coins[i] * 2 + (dirs[i] > 0 ? 1 : 0);
      marg.set(key, (marg.get(key) ?? 0) + w);
    }
    seen++;
    const hyp = { coins: [...coins], dirs: [...dirs], w };
    if (hyps.length < SAMPLE) hyps.push(hyp);
    else {
      const j = Math.floor(rand() * seen);
      if (j < SAMPLE) hyps[j] = hyp;
    }
  };
  const hidden = (start: number, left: number, w: number) => {
    if (++nodes > BUDGET) return;
    if (left === 0) return leaf(w);
    for (let i = start; i <= cands.length - left; i++) {
      for (const dir of [1, -1]) {
        for (const [flip, fw] of candOpts[i]) {
          add(cands[i], dir, flip, 1);
          if (fits(left - 1)) {
            coins.push(cands[i]);
            dirs.push(dir);
            hidden(i + 1, left - 1, w * fw);
            coins.pop();
            dirs.pop();
          }
          add(cands[i], dir, flip, -1);
        }
      }
    }
  };
  // caught rival forgeries are known; only their flips are not
  const known = (i: number, w: number) => {
    if (i === rivalsCaught.length) {
      if (fits(k)) hidden(0, k, w);
      return;
    }
    const f = rivalsCaught[i];
    for (const [flip, fw] of flipOpts(f.coin)) {
      add(f.coin, f.dir, flip, 1);
      known(i + 1, w * fw);
      add(f.coin, f.dir, flip, -1);
    }
  };
  if (k >= 0) known(0, 1);
  return { hyps, total, marg, cands };
}

/** the likeliest single forgery and its chance, null when nothing fits */
export function bestGuess(b: KhotaBelief): (KhotaForgery & { p: number }) | null {
  if (b.total <= 0) return null;
  let best = -1;
  let bw = 0;
  for (const [key, w] of b.marg) {
    if (w > bw) {
      bw = w;
      best = key;
    }
  }
  if (best < 0) return null;
  return { coin: Math.floor(best / 2), dir: best % 2 ? 1 : -1, p: bw / b.total };
}

/** outcome spread of a weighing over the hypotheses, in bits */
function entropy(b: KhotaBelief, outcome: (h: KhotaHyp) => string | number): number {
  const by = new Map<string | number, number>();
  let tot = 0;
  for (const h of b.hyps) {
    const o = outcome(h);
    by.set(o, (by.get(o) ?? 0) + h.w);
    tot += h.w;
  }
  if (tot <= 0) return 0;
  let e = 0;
  for (const w of by.values()) {
    const p = w / tot;
    if (p > 0) e -= p * Math.log2(p);
  }
  return e;
}

const shuffle = <T>(xs: T[], rand: () => number): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

type Weighing = { type: 'weigh'; left: number[]; right: number[] } | { type: 'scales'; pans: number[][]; ask: 'heaviest' | 'middle' };

/** coins that may go on the pans (none caught) */
const free = (v: KhotaSikkaView) => {
  const caught = new Set(v.caught.map((c) => c.coin));
  return Array.from({ length: v.coins }, (_, i) => i + 1).filter((c) => !caught.has(c));
};

/** a random load of `pans` pans, `size` coins each */
function randomLoad(coins: number[], pans: number, size: number, rand: () => number): number[][] {
  const pick = shuffle(coins, rand).slice(0, pans * size);
  return Array.from({ length: pans }, (_, p) => pick.slice(p * size, (p + 1) * size).sort((a, b) => a - b));
}

/** what my own forgery on these pans tells the table, in bits (an armed Jugaad turns it into a lie: a small bonus); 2v2: my partner's too */
function leak(info: KhotaInfo, pans: number[][]): number {
  const one = (f: KhotaForgery | null | undefined, jug: string | null | undefined) => {
    if (!f || !pans.some((p) => p.includes(f.coin))) return 0;
    return jug === 'armed' ? -0.4 : 0.6;
  };
  return one(info.view.myForgery, info.view.myJugaad) + one(info.view.partnerForgery, info.view.partnerJugaad);
}

/** my weighing turn: Normal loads at random; Hard picks the most informative of a few; Expert also hides its own coin */
export function chooseWeighing(info: KhotaInfo, level: BotLevel, rand: () => number): Weighing {
  const v = info.view;
  const coins = free(v);
  const maxTilt = Math.min(KHOTA_PAN_MAX, Math.floor(coins.length / 2));
  const maxThree = Math.min(KHOTA_PAN_MAX, Math.floor(coins.length / 3));
  const threesOk = v.scalesLeft[info.me] > 0 && maxThree >= 1;
  const cfg = KHOTA_BOT[level];
  if (cfg.tilts === 0) {
    if (threesOk && rand() < 0.3) return { type: 'scales', pans: randomLoad(coins, 3, 1 + Math.floor(rand() * maxThree), rand), ask: rand() < 0.5 ? 'heaviest' : 'middle' };
    const [left, right] = randomLoad(coins, 2, 1 + Math.floor(rand() * Math.min(3, maxTilt)), rand);
    return { type: 'weigh', left, right };
  }
  const b = believe(info, cfg.flips, rand);
  const lie = level === 'expert';
  let best: Weighing | null = null;
  let bestScore = -Infinity;
  const consider = (w: Weighing, e: number) => {
    const pans = w.type === 'weigh' ? [w.left, w.right] : w.pans;
    const s = e - (lie ? leak(info, pans) : 0) + rand() * 0.01;
    if (s > bestScore) {
      bestScore = s;
      best = w;
    }
  };
  for (let i = 0; i < cfg.tilts; i++) {
    const [left, right] = randomLoad(coins, 2, 1 + Math.floor(rand() * maxTilt), rand);
    const e = entropy(b, (h) => {
      let r = 0;
      for (let j = 0; j < h.coins.length; j++) r += h.dirs[j] * (left.includes(h.coins[j]) ? 1 : right.includes(h.coins[j]) ? -1 : 0);
      return r;
    });
    consider({ type: 'weigh', left, right }, e);
  }
  if (threesOk) {
    for (let i = 0; i < cfg.threes; i++) {
      const pans = randomLoad(coins, 3, 1 + Math.floor(rand() * maxThree), rand);
      for (const ask of ['heaviest', 'middle'] as const) {
        const e = entropy(b, (h) => {
          const w = [0, 0, 0];
          for (let j = 0; j < h.coins.length; j++) {
            const p = panOf(pans, h.coins[j]);
            if (p >= 0) w[p] += h.dirs[j];
          }
          const s = [...w].sort((a, c) => a - c);
          const t = ask === 'heaviest' ? s[2] : s[1];
          return w.map((x) => (x === t ? 1 : 0)).join('');
        });
        // a three-pan weighing is scarce: worth it only when it clearly tells more
        consider({ type: 'scales', pans, ask }, e - 0.15);
      }
    }
  }
  return best ?? { type: 'weigh', left: [coins[0]], right: [coins[1]] };
}

/** a claim window: name the likeliest fake when it is likely enough, else pass */
export function chooseClaim(info: KhotaInfo, level: BotLevel, rand: () => number): KhotaSikkaMoveInput {
  const cfg = KHOTA_BOT[level];
  const g = bestGuess(believe(info, cfg.flips, rand));
  if (!g || g.p < cfg.claimAt || rand() >= cfg.claimOdds) return { type: 'pass' };
  return { type: 'claim', coin: g.coin, dir: g.dir };
}

/** whatever the step asks of this seat */
export function decide(info: KhotaInfo, level: BotLevel, rand: () => number): KhotaSikkaMoveInput {
  const v = info.view;
  if (v.phase === 'forge') {
    const coin = v.myDealt[Math.floor(rand() * v.myDealt.length)];
    return { type: 'forge', coin, dir: rand() < 0.5 ? 1 : -1 };
  }
  if (v.phase === 'claim') return chooseClaim(info, level, rand);
  return chooseWeighing(info, level, rand);
}
