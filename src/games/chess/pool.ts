import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { ThinkJob } from './think.js';
import { THINK_RULES, thinkQueue } from '../thinkQueue.js';

interface Pending {
  id: number;
  job: ThinkJob;
  /** the game it thinks for: one think waits per owner */
  owner?: object;
  resolve(uci: string): void;
  reject(err: Error): void;
}

interface Slot {
  worker: Worker;
  busy: Pending | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** stops this worker once it has had no think for the idle time */
  idle: ReturnType<typeof setTimeout> | null;
}

/** a think may overrun its own limit by this much before its worker is replaced */
const OVERRUN_MS = 5_000;
/** each bot worker's heap cap */
const WORKER_HEAP_MB = 96;
/** an idle worker stops after this long without a think (CHESS_BOT_IDLE_MS) and starts again on the next one */
const IDLE_MS = Number(process.env.CHESS_BOT_IDLE_MS) > 0 ? Number(process.env.CHESS_BOT_IDLE_MS) : 120_000;

// under tsx/vitest the source is TypeScript: a small .mjs loads tsx in the worker first; the built server runs botWorker.js
const WORKER_URL = new URL(import.meta.url.endsWith('.ts') ? './botWorker.dev.mjs' : './botWorker.js', import.meta.url);

/**
 * Chess bots think in worker threads so the event loop never blocks. Jobs queue for the next free worker;
 * a worker that overruns is replaced. If workers can't start, moves are worked out in-process (shallow and rare).
 */
export class ChessBotPool {
  private slots: Slot[] = [];
  private queue: Pending[] = [];
  private seq = 0;
  private broken = false;
  private closed = false;

  // one worker by default: the free plan has 512 MB; CHESS_BOT_WORKERS raises it (at most the cores, and 4)
  constructor(
    private readonly size = Math.max(1, Math.min(4, availableParallelism(), Number(process.env.CHESS_BOT_WORKERS) || 1)),
    private readonly idleMs = IDLE_MS,
  ) {}

  /** workers running now (tests) */
  get workers(): number {
    return this.slots.length;
  }

  /** thinks waiting for a free worker (tests) */
  get waiting(): number {
    return this.queue.length;
  }

  /** the bot's move in UCI; owner (the game): its newer think replaces the one still waiting, which fails */
  think(job: ThinkJob, owner?: object): Promise<string> {
    if (this.closed) return Promise.reject(new Error('chess bots stopped'));
    // no workers: on the server's thread, so in the shared think queue and within the time it allows
    if (this.broken) return import('./think.js').then((t) => thinkQueue.run(owner ?? job, (capMs) => t.thinkMove({ ...job, maxMs: Math.min(job.maxMs, capMs, THINK_RULES.fullMs) })));
    return new Promise((resolve, reject) => {
      const next: Pending = { id: ++this.seq, job, owner, resolve, reject };
      const i = owner ? this.queue.findIndex((p) => p.owner === owner) : -1;
      if (i < 0) this.queue.push(next);
      else {
        // same place in line: toggling an offer or a takeback never adds to the queue
        const [old] = this.queue.splice(i, 1, next);
        old.reject(new Error('chess think replaced'));
      }
      this.pump();
    });
  }

  /** stops every worker (server close, tests) */
  async close(): Promise<void> {
    this.closed = true;
    for (const p of this.queue) p.reject(new Error('chess bots stopped'));
    this.queue = [];
    const slots = this.slots;
    this.slots = [];
    for (const s of slots) {
      if (s.timer) clearTimeout(s.timer);
      if (s.idle) clearTimeout(s.idle);
      s.busy?.reject(new Error('chess bots stopped'));
    }
    await Promise.all(slots.map((s) => s.worker.terminate()));
  }

  private pump(): void {
    while (this.queue.length > 0) {
      let slot = this.slots.find((s) => !s.busy);
      if (!slot && this.slots.length < this.size) slot = this.spawn() ?? undefined;
      if (!slot) return;
      const p = this.queue.shift()!;
      slot.busy = p;
      if (slot.idle) clearTimeout(slot.idle);
      slot.idle = null;
      slot.worker.ref();
      slot.timer = setTimeout(() => this.replace(slot!, new Error('chess bot took too long')), (p.job.maxMs ?? 2_000) + OVERRUN_MS);
      slot.worker.postMessage({ id: p.id, job: p.job });
    }
  }

  private spawn(): Slot | null {
    let worker: Worker;
    try {
      // a runaway search can't take the server's memory with it
      worker = new Worker(WORKER_URL, { resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
    } catch (err) {
      console.error('[chess] bot workers unavailable, thinking in-process:', (err as Error).message);
      this.broken = true;
      const waiting = this.queue;
      this.queue = [];
      for (const p of waiting) this.think(p.job, p.owner).then(p.resolve, p.reject);
      return null;
    }
    const slot: Slot = { worker, busy: null, timer: null, idle: null };
    worker.on('message', (msg: { id: number; uci?: string; error?: string }) => {
      const p = slot.busy;
      if (!p || p.id !== msg.id) return;
      if (slot.timer) clearTimeout(slot.timer);
      slot.busy = null;
      slot.timer = null;
      worker.unref();
      if (msg.uci) p.resolve(msg.uci);
      else p.reject(new Error(msg.error ?? 'no move'));
      this.pump();
      if (!slot.busy) this.idleLater(slot);
    });
    worker.on('error', (err) => this.replace(slot, err));
    worker.on('exit', () => {
      if (this.slots.includes(slot)) this.replace(slot, new Error('chess bot worker stopped'));
    });
    worker.unref();
    this.slots.push(slot);
    return slot;
  }

  /** arms the idle stop: the slot leaves the pool first, so a new think spawns a fresh worker and none is lost */
  private idleLater(slot: Slot): void {
    if (slot.idle) clearTimeout(slot.idle);
    slot.idle = setTimeout(() => {
      slot.idle = null;
      if (slot.busy || !this.slots.includes(slot)) return;
      this.slots = this.slots.filter((s) => s !== slot);
      void slot.worker.terminate();
    }, this.idleMs);
    slot.idle.unref();
  }

  private replace(slot: Slot, err: Error): void {
    if (slot.timer) clearTimeout(slot.timer);
    if (slot.idle) clearTimeout(slot.idle);
    this.slots = this.slots.filter((s) => s !== slot);
    slot.busy?.reject(err);
    slot.busy = null;
    void slot.worker.terminate();
    if (!this.closed) this.pump();
  }
}

/** the server's one pool, started on first use */
let shared: ChessBotPool | null = null;
export const chessBots = (): ChessBotPool => (shared ??= new ChessBotPool());
export async function stopChessBots(): Promise<void> {
  const p = shared;
  shared = null;
  await p?.close();
}
