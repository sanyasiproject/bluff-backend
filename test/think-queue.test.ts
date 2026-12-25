import { afterEach, describe, expect, it, vi } from 'vitest';
import { setThinkCap, thinkMs } from '../src/games/thinkBudget.js';
import { PluggedDriver } from '../src/games/driver.js';
import type { SikkaGame } from '../src/games/sikka/game.js';
import { sikkaModule } from '../src/games/sikka/module.js';
import { THINK_RULES, ThinkDropped, ThinkQueue } from '../src/games/thinkQueue.js';
import { Room } from '../src/rooms.js';
import { parseConfig } from '../src/validate.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BUDGET = THINK_RULES.share * THINK_RULES.windowMs;

/** a queue on a clock the test moves: a think "takes" time by moving it, waits pass with pass() */
function timed() {
  vi.useFakeTimers();
  let t = 1_000_000;
  const q = new ThinkQueue(THINK_RULES, () => t);
  const runs: { who: number; from: number; to: number; cap: number }[] = [];
  /** a brain that wants `want` ms and takes what it may */
  const brain = (who: number, want = 250) => (cap: number) => {
    const ms = thinkMs(want);
    runs.push({ who, from: t, to: t + ms, cap });
    t += ms;
    return who;
  };
  const pass = async (ms: number) => {
    for (let i = 0; i < ms; i++) {
      t += 1;
      await vi.advanceTimersByTimeAsync(1);
    }
  };
  /** the most bots thought in any one window */
  const worstWindow = () => {
    let worst = 0;
    for (const r of runs) {
      const end = r.to;
      const from = end - THINK_RULES.windowMs;
      worst = Math.max(worst, runs.reduce((s, x) => s + Math.max(0, Math.min(x.to, end) - Math.max(x.from, from)), 0));
    }
    return worst;
  };
  /** time that goes by inside a piece of work */
  const spend = (ms: number) => void (t += ms);
  return { q, runs, brain, pass, spend, worstWindow, now: () => t };
}

afterEach(() => {
  vi.useRealTimers();
  setThinkCap(Infinity);
});

describe('the shared think queue', () => {
  it('runs thinks one at a time, in order, never inside the caller, with the event loop free between two', async () => {
    const q = new ThinkQueue();
    const order: number[] = [];
    const turnsSeen: number[] = [];
    let loopTurns = 0;
    let running = 0;
    const all = [0, 1, 2, 3, 4].map((i) =>
      q.run({}, () => {
        expect(++running).toBe(1);
        order.push(i);
        turnsSeen.push(loopTurns);
        // stands for anything else waiting on the event loop
        setImmediate(() => loopTurns++);
        running--;
        return i * 2;
      }),
    );
    expect(order).toEqual([]);
    expect(q.waiting).toBe(5);
    expect(await Promise.all(all)).toEqual([0, 2, 4, 6, 8]);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    for (let i = 1; i < turnsSeen.length; i++) expect(turnsSeen[i]).toBeGreaterThan(turnsSeen[i - 1]);
    expect(q.waiting).toBe(0);
  });

  it('a think in slices holds its turn until it is done, and a failing think fails only itself', async () => {
    const q = new ThinkQueue();
    const seen: string[] = [];
    const slow = q.run({}, async () => {
      seen.push('slow starts');
      await sleep(40);
      seen.push('slow ends');
    });
    const bad = q.run({}, () => {
      seen.push('bad');
      throw new Error('boom');
    });
    const next = q.run({}, () => void seen.push('next'));
    await expect(bad).rejects.toThrow('boom');
    await Promise.all([slow, next]);
    expect(seen).toEqual(['slow starts', 'slow ends', 'bad', 'next']);
  });

  it('a think in slices that never settles gives its turn up', async () => {
    const q = new ThinkQueue({ ...THINK_RULES, stuckMs: 60 });
    void q.run({}, () => new Promise<void>(() => undefined));
    const started = Date.now();
    await q.run({}, () => undefined);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  it('a quiet server: one think gets its whole budget at once', async () => {
    const { q, runs, brain, pass, now } = timed();
    const asked = now();
    void q.run({}, brain(1));
    await pass(3);
    expect(runs).toHaveLength(1);
    expect(runs[0].cap).toBeGreaterThanOrEqual(THINK_RULES.fullMs);
    expect(runs[0].to - runs[0].from).toBe(250);
    expect(runs[0].from - asked).toBeLessThanOrEqual(2);
    // the cap is lifted again outside the think
    expect(thinkMs(250)).toBe(250);
  });

  it('thinks pile up: each gets less time, and bots never take more than their share of any second', async () => {
    const { q, runs, brain, pass, worstWindow } = timed();
    for (let i = 0; i < 20; i++) void q.run({}, brain(i));
    await pass(3_000);
    expect(runs).toHaveLength(20);
    // 20 waiting share one window: 20 ms each, not 250
    expect(runs[0].cap).toBeCloseTo(BUDGET / 20, 5);
    for (const r of runs) {
      expect(r.cap).toBeLessThan(THINK_RULES.fullMs);
      expect(r.cap).toBeGreaterThanOrEqual(THINK_RULES.floorMs);
    }
    expect(worstWindow()).toBeLessThanOrEqual(BUDGET + 1);
    // between two thinks the thread rests
    for (let i = 1; i < runs.length; i++) expect(runs[i].from).toBeGreaterThan(runs[i - 1].to);
  });

  it('five tables of bots thinking without a break stay within the share, and strength comes back when it is quiet', async () => {
    const { q, runs, brain, pass, worstWindow, now } = timed();
    const stopAt = now() + 5_000;
    // each table asks for its next think as soon as the last one is done
    const table = (who: number): void => void q.run({}, brain(who)).then(() => (now() < stopAt ? table(who) : undefined));
    for (let i = 0; i < 5; i++) table(i);
    await pass(6_000);
    const busy = runs.reduce((s, r) => s + (r.to - r.from), 0);
    expect(worstWindow()).toBeLessThanOrEqual(BUDGET + 1);
    expect(busy).toBeLessThanOrEqual(THINK_RULES.share * 5_000 + 250);
    // nobody starves: every table kept getting turns
    for (let i = 0; i < 5; i++) expect(runs.filter((r) => r.who === i).length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...runs.map((r) => r.to - r.from))).toBeLessThan(250);
    await pass(1_200);
    const before = runs.length;
    void q.run({}, brain(9));
    await pass(3);
    expect(runs).toHaveLength(before + 1);
    expect(runs[before].to - runs[before].from).toBe(250);
  });

  it('one think waits per owner: a newer one takes its place, and drop() forgets it', async () => {
    const { q, runs, brain, pass } = timed();
    const room = {};
    const other = {};
    const first = q.run(room, brain(1));
    const dropped = expect(first).rejects.toBeInstanceOf(ThinkDropped);
    void q.run(other, brain(2));
    // toggled many times: still one think waiting for this room, in its old place
    const again = Array.from({ length: 50 }, (_, i) => q.run(room, brain(100 + i)));
    for (const p of again.slice(0, -1)) p.catch(() => undefined);
    expect(q.waiting).toBe(2);
    await dropped;
    const gone = q.run({}, brain(3));
    const goneOwner = {};
    const late = q.run(goneOwner, brain(4));
    q.drop(goneOwner);
    await expect(late).rejects.toBeInstanceOf(ThinkDropped);
    await pass(2_000);
    await gone;
    expect(runs.map((r) => r.who)).toEqual([149, 2, 3]);
  });

  it("work that can't wait runs at once and counts: the next think makes room for it", async () => {
    const { q, runs, brain, pass, spend, now } = timed();
    for (let i = 0; i < 30; i++) void q.run({}, brain(i));
    // a person's stand-in move with 30 thinks waiting: not behind them
    let ran = false;
    expect(q.now(() => (ran = true))).toBe(true);
    expect(ran).toBe(true);
    expect(runs).toHaveLength(0);
    await pass(3_000);
    expect(runs).toHaveLength(30);
    // 300 ms of urgent work leave 100 ms in the window
    await pass(1_200);
    q.now(() => spend(300));
    expect(q.used()).toBe(300);
    const asked = now();
    const p = q.run({}, (cap) => [cap, now() - asked]);
    await pass(700);
    // it waited for a full budget, then took what was free
    const [cap, waited] = await p;
    expect(cap).toBe(BUDGET - 300);
    expect(waited).toBeGreaterThanOrEqual(THINK_RULES.patienceMs);
  });

  it('a person is not starved: with a dozen busy brains the event loop never waits long', async () => {
    const q = new ThinkQueue();
    let worstGap = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      const t = performance.now();
      worstGap = Math.max(worstGap, t - last);
      last = t;
    }, 5);
    let thought = 0;
    // brains that would each hold the thread for 250 ms if they could
    const brains = Array.from({ length: 12 }, () =>
      q.run({}, () => {
        const ms = thinkMs(250);
        const until = performance.now() + ms;
        while (performance.now() < until);
        thought += ms;
      }),
    );
    await Promise.all(brains);
    clearInterval(tick);
    // together they wanted 3 s of the thread; each got its small share (12 share one window) and nothing waited behind the queue
    expect(thought).toBeLessThan(12 * 100);
    expect(worstGap).toBeLessThan(200);
  }, 30_000);
});

describe('bot drivers think through the queue', () => {
  it("a registry game's bot brain never runs inside the move that woke it, and the bot still moves after its pause", async () => {
    const room = new Room('THINK');
    const asha = room.addMember('Asha');
    asha.socketId = 's-asha';
    asha.games = ['sikka'];
    room.setConfig(asha.id, parseConfig({ decks: 1, bluffRule: 'one', game: 'sikka', botLevel: 'expert' }));
    const { bot } = room.addBot(asha.id, 'Bot');
    room.start(asha.id);
    const g = room.plugged as unknown as SikkaGame;
    const brain = vi.spyOn(sikkaModule, 'botMove');
    const moved: string[] = [];
    const driver: PluggedDriver = new PluggedDriver(
      {
        onMove: (r, events) => {
          moved.push(...events.flatMap((e) => (e.kind === 'sikka' && e.ev.type === 'drop' ? [e.ev.playerId] : [])));
          driver.wake(r);
        },
        onChat: () => undefined,
      },
      () => true,
      0.01,
    );
    // Asha's own move first when she starts: what the socket layer does after it is one wake
    if (g.turnId === asha.id) sikkaModule.move(g, asha.id, { type: 'drop', col: 3 });
    expect(g.turnId).toBe(bot.id);
    const before = performance.now();
    driver.wake(room);
    // back at once: the Expert search (150 ms) has not started
    expect(performance.now() - before).toBeLessThan(50);
    expect(brain).not.toHaveBeenCalled();
    for (let i = 0; i < 200 && moved.length === 0; i++) await sleep(10);
    expect(brain).toHaveBeenCalledTimes(1);
    expect(moved).toEqual([bot.id]);
    expect(g.turnId).toBe(asha.id);
    driver.stop();
    brain.mockRestore();
  }, 30_000);
});
