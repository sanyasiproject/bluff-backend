import { setThinkCap } from './thinkBudget.js';

/** how much of the server's one thread bots may use, and how their thinks wait for it */
export const THINK_RULES = {
  /** bots think for at most this share of any `windowMs` */
  share: 0.4,
  windowMs: 1_000,
  /** the longest budget a brain asks for: a think waits (a little) until this much is free */
  fullMs: 250,
  /** a think that has waited this long takes whatever is free (bots pause longer than this before they move) */
  patienceMs: 600,
  /** the least a think gets, however many wait */
  floorMs: 12,
  /** how often a waiting think looks again */
  pollMs: 20,
  /** a think in slices that has not settled by now gives its turn up */
  stuckMs: 5_000,
} as const;

export type ThinkRules = { [K in keyof typeof THINK_RULES]: number };

/** a waiting think that will never run: a newer one of the same owner took its place, or its owner let go */
export class ThinkDropped extends Error {
  constructor() {
    super('think dropped');
  }
}

interface Job {
  owner: object;
  /** when it (or the think it replaced) joined the queue */
  at: number;
  wantMs: number;
  run(capMs: number): unknown;
  done(value: unknown): void;
  fail(err: unknown): void;
}

type Timer = ReturnType<typeof setTimeout>;

const isThenable = (x: unknown): x is PromiseLike<unknown> => !!x && typeof (x as { then?: unknown }).then === 'function';

/**
 * Every bot think of every room, one at a time, with the event loop free between two thinks. Bots get at most
 * `share` of any second: a think rests the thread after itself, and when thinks pile up each gets less time
 * (thinkMs in the brains), so a person's move waits for one short think at most, never for the queue.
 */
export class ThinkQueue {
  private jobs: Job[] = [];
  private busy = false;
  /** a think is on the stack right now */
  private inside = false;
  private timer: Timer | null = null;
  /** thinking done in the last window */
  private spans: { from: number; to: number }[] = [];
  /** no think before this: the rest after the last one */
  private restUntil = 0;

  constructor(
    private readonly rules: ThinkRules = THINK_RULES,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  /** thinks waiting for their turn (not the one running) */
  get waiting(): number {
    return this.jobs.length;
  }

  /** ms bots thought in the window ending now */
  used(now = this.clock()): number {
    const from = now - this.rules.windowMs;
    this.spans = this.spans.filter((s) => s.to > from);
    return this.spans.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, now) - Math.max(s.from, from)), 0);
  }

  /**
   * Runs `think` when its turn comes, with the most ms it may take. One think waits per owner (a room, a seat):
   * a newer one takes the waiting one's place, which fails with ThinkDropped. wantMs: the brain's usual budget.
   */
  run<T>(owner: object, think: (capMs: number) => T | PromiseLike<T>, wantMs: number = this.rules.fullMs): Promise<T> {
    return new Promise<T>((done, fail) => {
      const job: Job = { owner, at: this.clock(), wantMs, run: think, done: done as (v: unknown) => void, fail };
      const i = this.jobs.findIndex((j) => j.owner === owner);
      if (i < 0) this.jobs.push(job);
      else {
        // same place in line, and as old as the think it replaces
        const old = this.jobs[i];
        job.at = old.at;
        this.jobs[i] = job;
        old.fail(new ThinkDropped());
      }
      this.arm(0);
    });
  }

  /** run() for callers that need no answer: a dropped think is not an error */
  post(owner: object, think: (capMs: number) => unknown, wantMs?: number): void {
    this.run(owner, think, wantMs).catch((err) => {
      if (!(err instanceof ThinkDropped)) console.error('[bots] think failed:', err);
    });
  }

  /** forgets this owner's waiting think (its room closed, its turn passed) */
  drop(owner: object): void {
    const i = this.jobs.findIndex((j) => j.owner === owner);
    if (i < 0) return;
    const [old] = this.jobs.splice(i, 1);
    old.fail(new ThinkDropped());
  }

  /** work that can't wait (a timed step, a stand-in move): runs at once, and its time counts against the bots' share */
  now<T>(run: () => T): T {
    if (this.inside) return run();
    const from = this.clock();
    try {
      return run();
    } finally {
      this.spent(from);
    }
  }

  /** drops every waiting think (server close, tests) */
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const waiting = this.jobs;
    this.jobs = [];
    for (const j of waiting) j.fail(new ThinkDropped());
  }

  /** books a think that ran from `from` until now, and the rest it earns the thread */
  private spent(from: number): void {
    const to = Math.max(from, this.clock());
    if (to > from) this.spans.push({ from, to });
    // timed steps book here all day: old spans go even when no think asks
    if (this.spans.length > 32) this.used(to);
    this.restUntil = Math.max(this.restUntil, to + (to - from) * (1 / this.rules.share - 1));
  }

  private arm(ms: number): void {
    if (this.busy || this.timer || this.jobs.length === 0) return;
    // always from a timer, never inside the caller: the event loop gets its turn before every think
    this.timer = setTimeout(() => {
      this.timer = null;
      this.step();
    }, ms);
  }

  private step(): void {
    const job = this.jobs[0];
    if (this.busy || !job) return;
    const r = this.rules;
    const now = this.clock();
    if (now < this.restUntil) return this.arm(this.restUntil - now);
    const free = r.share * r.windowMs - this.used(now);
    // everyone waiting shares one window: the more wait, the less each gets
    const fair = Math.max(r.floorMs, (r.share * r.windowMs) / this.jobs.length);
    const late = now - job.at >= r.patienceMs;
    // not late yet: wait until its budget is free, so a quiet server's bots play as strong as ever
    if (free < (late ? r.floorMs : Math.min(fair, job.wantMs))) return this.arm(r.pollMs);
    this.jobs.shift();
    this.busy = true;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      this.busy = false;
      this.spent(now);
      this.arm(0);
    };
    let out: unknown;
    setThinkCap(Math.min(fair, free));
    this.inside = true;
    try {
      out = job.run(Math.min(fair, free));
    } catch (err) {
      end();
      return job.fail(err);
    } finally {
      this.inside = false;
      setThinkCap(Infinity);
    }
    // a think in slices (carrom) holds its turn until it settles
    if (isThenable(out)) {
      // one that never settles must not stop every other bot
      const guard = setTimeout(end, r.stuckMs);
      out.then(
        (value) => (clearTimeout(guard), end(), job.done(value)),
        (err) => (clearTimeout(guard), end(), job.fail(err)),
      );
      return;
    }
    end();
    job.done(out);
  }
}

/** the server's one queue: every driver's bots think through it */
export const thinkQueue = new ThinkQueue();
