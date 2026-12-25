// How long one bot decision holds the server's thread, per game and level: `npx tsx tools/think-times.ts [game ...]`
// Plays tables of bots only with the real brains and prints each game's slowest single call.
// `npx tsx tools/think-times.ts --busy [tables]`: several tables of Expert bots at once, with and without the think queue.
import { performance } from 'node:perf_hooks';
import { moduleOf } from '../src/games/registry.js';
import { ThinkQueue } from '../src/games/thinkQueue.js';
import { mulberry32 } from '../src/rand.js';
import { GAME_CATALOG, PLUGGED_GAMES, type BotLevel, type PluggedKind } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const LEVELS: BotLevel[] = ['normal', 'hard', 'expert'];
/** real time spent on one table size and level */
const WALL_MS = Number(process.env.THINK_WALL_MS) || 2_500;
/** games per table size and level */
const GAMES = Number(process.env.THINK_GAMES) || 3;
// chess thinks in a worker thread, carrom in 8 ms slices: neither holds the thread in one piece
const SKIP = new Set<PluggedKind>(['chess', 'carrom']);

interface Row {
  game: string;
  /** a setting away from the game's defaults, '' for the defaults */
  opt: string;
  level: BotLevel;
  players: number;
  calls: number;
  worst: number;
  mean: number;
  what: string;
}

// the games' own clocks jump over every wait; the brains still see real time pass
const realNow = Date.now.bind(Date);
let skipped = 0;
Date.now = () => realNow() + skipped;

function measure(kind: PluggedKind, level: BotLevel, players: number, opts: Record<string, string | number | boolean> = {}): Row {
  const mod = moduleOf(kind);
  const opt = Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(' ');
  const row: Row = { game: kind, opt, level, players, calls: 0, worst: 0, mean: 0, what: '' };
  let total = 0;
  const timed = <T>(what: string, run: () => T): T => {
    const t0 = performance.now();
    try {
      return run();
    } finally {
      const ms = performance.now() - t0;
      row.calls++;
      total += ms;
      if (ms > row.worst) {
        row.worst = ms;
        row.what = what;
      }
    }
  };
  const until = performance.now() + WALL_MS;
  for (let game = 0; game < GAMES && performance.now() < until; game++) {
    const rand = mulberry32(1 + game * 7 + players);
    const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].slice(0, players);
    const config = parseConfig({ decks: 1, bluffRule: 'one', game: kind, botLevel: level, opts });
    const g = mod.create(ids, config, (m: number) => Math.floor(rand() * m), ids);
    mod.onStart?.(g, ids.map((id, i) => ({ id, userId: null, name: id, bot: true, host: i === 0 })));
    for (let step = 0; step < 20_000 && !g.over && performance.now() < until; step++) {
      const auto = timed('auto()', () => mod.auto(g));
      if (auto) {
        skipped += Math.max(1, auto.delayMs);
        timed('auto step', () => auto.run());
        continue;
      }
      const id = g.turnId;
      if (!id) break;
      const move = timed('botMove', () => mod.botMove(g, id, level, rand));
      mod.move(g, id, move);
    }
  }
  row.mean = row.calls ? total / row.calls : 0;
  return row;
}

/** `tables` tables of Expert bots moving about once a second for `ms`: the longest think, the busiest second, the longest the event loop waited */
async function busy(kind: PluggedKind, players: number, tables: number, queued: boolean, ms = 4_000): Promise<string> {
  const mod = moduleOf(kind);
  const q = new ThinkQueue();
  const spans: { from: number; to: number }[] = [];
  let lag = 0;
  let last = performance.now();
  const tick = setInterval(() => {
    const t = performance.now();
    lag = Math.max(lag, t - last - 5);
    last = t;
  }, 5);
  const until = performance.now() + ms;
  let moves = 0;
  const table = (n: number): Promise<void> =>
    new Promise((done) => {
      const rand = mulberry32(n + 1);
      const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].slice(0, players);
      const fresh = () => mod.create(ids, parseConfig({ decks: 1, bluffRule: 'one', game: kind, botLevel: 'expert' }), (m: number) => Math.floor(rand() * m), ids);
      let g = fresh();
      const turn = () => {
        if (performance.now() > until) return done();
        if (g.over || !g.turnId) g = fresh();
        const id = g.turnId!;
        const askedAt = performance.now();
        const think = () => {
          const from = performance.now();
          const move = mod.botMove(g, id, 'expert', rand);
          spans.push({ from, to: performance.now() });
          mod.move(g, id, move);
          moves++;
          // the bot's pause, as the driver counts it: from the moment it was asked
          setTimeout(turn, Math.max(0, 700 + rand() * 600 - (performance.now() - askedAt)));
        };
        if (queued) void q.run(g, think);
        else think();
      };
      // tables start a little apart, as people would open them
      setTimeout(turn, n * 37);
    });
  await Promise.all(Array.from({ length: tables }, (_, n) => table(n)));
  clearInterval(tick);
  const longest = Math.max(0, ...spans.map((x) => x.to - x.from));
  let second = 0;
  for (const x of spans) second = Math.max(second, spans.reduce((sum, y) => sum + Math.max(0, Math.min(y.to, x.to) - Math.max(y.from, x.to - 1_000)), 0));
  return `${pad(kind, 13)}${pad(tables, 8)}${pad(queued ? 'queue' : 'direct', 8)}${pad(longest.toFixed(0), 12)}${pad(`${(second / 10).toFixed(0)}%`, 15)}${pad(lag.toFixed(0), 13)}${moves}`;
}

const pad = (s: string | number, n: number) => String(s).padEnd(n);
if (process.argv.includes('--busy')) {
  const tables = Number(process.argv.find((x) => /^\d+$/.test(x))) || 6;
  console.log(`${pad('game', 13)}${pad('tables', 8)}${pad('bots', 8)}${pad('longest ms', 12)}${pad('busiest second', 15)}${pad('loop wait ms', 13)}moves`);
  for (const [kind, players] of [['rasta', 2], ['tapu', 4], ['goti', 2], ['kanche', 4], ['uttt', 2]] as const) {
    for (const n of [1, tables]) for (const queued of [false, true]) console.log(await busy(kind, players, n, queued));
  }
  process.exit(0);
}

const asked = process.argv.slice(2).filter((x) => !x.startsWith('--') && !/^\d+$/.test(x));
const kinds = PLUGGED_GAMES.filter((k) => (asked.length ? asked.includes(k) : !SKIP.has(k)));
const rows: Row[] = [];
for (const kind of kinds) {
  const info = GAME_CATALOG.find((x) => x.kind === kind)!;
  // THINK_OPTIONS=1: every setting's other choices too, one at a time (with the setting it depends on)
  const variants: Record<string, string | number | boolean>[] = [{}];
  if (process.env.THINK_OPTIONS) {
    for (const o of info.options) for (const c of o.choices) if (c.value !== o.default) variants.push({ ...(o.when ? { [o.when.id]: o.when.value } : {}), [o.id]: c.value });
  }
  for (const opts of variants) {
    for (const players of new Set([info.minPlayers, Math.min(3, info.maxPlayers), info.maxPlayers])) {
      for (const level of LEVELS) {
        try {
          rows.push(measure(kind, level, players, opts));
        } catch (err) {
          // a table size or setting this game doesn't play
          if (process.env.THINK_DEBUG) console.error(`${kind} ${level} x${players} failed: ${(err as Error).message}`);
        }
      }
    }
  }
}

rows.sort((a, b) => b.worst - a.worst);
console.log(`${pad('game', 13)}${pad('level', 8)}${pad('seats', 6)}${pad('worst ms', 10)}${pad('mean ms', 9)}${pad('calls', 8)}${pad('slowest in', 11)}setting`);
for (const r of rows) {
  if (r.worst < 5 && !asked.length) continue;
  console.log(`${pad(r.game, 13)}${pad(r.level, 8)}${pad(r.players, 6)}${pad(r.worst.toFixed(1), 10)}${pad(r.mean.toFixed(2), 9)}${pad(r.calls, 8)}${pad(r.what, 11)}${r.opt}`);
}
console.log(`\n${rows.filter((r) => r.worst < 5).length} of ${rows.length} rows stay under 5 ms (not shown unless a game is named)`);
