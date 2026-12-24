import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';

type Way = 'api' | 'live' | 'db';
export interface UsageCount {
  api: number;
  live: number;
  db: number;
  dbOps: number;
  awakeSec: number;
  wide: number;
  upright: number;
}
export interface UsagePeak {
  dbOpsMax: number;
  rssMax: number;
  cpuMax: number;
}
const zero = (): UsageCount => ({ api: 0, live: 0, db: 0, dbOps: 0, awakeSec: 0, wide: 0, upright: 0 });
const low = (): UsagePeak => ({ dbOpsMax: 0, rssMax: 0, cpuMax: 0 });
/** processor use is averaged over this long, so one busy moment doesn't look like a full server */
const CPU_WINDOW_MS = 5 * 60_000;

/** counts what this server sends (every connection's bytes), its database calls, processor and memory; all in memory */
export class UsageMeter {
  private readonly open = new Map<Socket, { way: Way; seen: number }>();
  private count = zero();
  private peak = low();
  private second = { at: 0, n: 0 };
  private last = performance.now();
  private cpu = { at: performance.now(), used: process.cpuUsage() };

  start(): void {
    subscribe('net.server.socket', this.onServer);
    subscribe('net.client.socket', this.onClient);
  }

  stop(): void {
    unsubscribe('net.server.socket', this.onServer);
    unsubscribe('net.client.socket', this.onClient);
    this.open.clear();
  }

  private readonly onServer = (m: unknown) => this.watch((m as { socket: Socket }).socket, 'api');
  private readonly onClient = (m: unknown) => this.watch((m as { socket: Socket }).socket, 'db');

  private watch(socket: Socket, way: Way): void {
    this.open.set(socket, { way, seen: 0 });
    socket.once('close', () => {
      this.read(socket);
      this.open.delete(socket);
    });
  }

  private read(socket: Socket): void {
    const o = this.open.get(socket);
    if (!o) return;
    const now = socket.bytesWritten ?? 0;
    if (now > o.seen) this.count[o.way] += now - o.seen;
    o.seen = Math.max(o.seen, now);
  }

  /** this connection turned into a live game connection */
  live(socket: unknown): void {
    this.read(socket as Socket);
    const o = this.open.get(socket as Socket);
    if (o) o.way = 'live';
  }

  /** one database call */
  op(now = Date.now()): void {
    this.count.dbOps++;
    const at = Math.floor(now / 1000);
    if (this.second.at !== at) this.second = { at, n: 0 };
    this.peak.dbOpsMax = Math.max(this.peak.dbOpsMax, ++this.second.n);
  }

  /** a phone got a new version of an app from Vercel */
  build(app: 'wide' | 'upright'): void {
    this.count[app]++;
  }

  /** everything since the last take */
  take(): { count: UsageCount; peak: UsagePeak } {
    for (const s of this.open.keys()) this.read(s);
    const now = performance.now();
    this.count.awakeSec = (now - this.last) / 1000;
    this.last = now;
    this.peak.rssMax = process.memoryUsage.rss();
    if (now - this.cpu.at >= CPU_WINDOW_MS) {
      const d = process.cpuUsage(this.cpu.used);
      this.peak.cpuMax = ((d.user + d.system) / 1000 / (now - this.cpu.at)) * 100;
      this.cpu = { at: now, used: process.cpuUsage() };
    }
    const out = { count: this.count, peak: this.peak };
    this.count = zero();
    this.peak = low();
    return out;
  }
}
