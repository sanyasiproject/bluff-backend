import { istDay } from './days.js';
import { LOGIN_GUARD } from './types.js';

/** usernames remembered at most, so made-up ones can't fill memory */
const MAX_NAMES = 20_000;
/** longest username text kept as a key (real ones are far shorter) */
const KEY_LENGTH = 64;
const WINDOW_MS = LOGIN_GUARD.windowMin * 60_000;

interface Tries {
  /** when each try of the last LOGIN_GUARD.windowMin minutes was taken, oldest first (never more than LOGIN_GUARD.tries) */
  times: number[];
  /** tries that didn't log in on this IST day, and whether the alert was asked for */
  day: string;
  missed: number;
  alerted: boolean;
}

/**
 * login tries per username (the lower-cased text typed, whether or not such an account exists), in memory on this server:
 * LOGIN_GUARD.tries wrong ones in any LOGIN_GUARD.windowMin minutes lock it until the oldest is that old, and each day's count says when the account gets its alert
 */
export class LoginGuard {
  private names = new Map<string, Tries>();

  constructor(private readonly max = MAX_NAMES) {}

  /** names remembered now */
  get size(): number {
    return this.names.size;
  }

  /** takes one try: 0 when the password may be checked, else the minutes to wait. Counted before the check, so tries sent at once can't pass the limit */
  take(username: string, now = Date.now()): number {
    const e = this.entry(username, now);
    e.times = e.times.filter((t) => t > now - WINDOW_MS);
    // full: free again when the oldest of them is a whole window old
    if (e.times.length >= LOGIN_GUARD.tries) return Math.max(1, Math.ceil((e.times[0] + WINDOW_MS - now) / 60_000));
    e.times.push(now);
    return 0;
  }

  /** logged in: the count starts again */
  clear(username: string): void {
    const e = this.names.get(keyOf(username));
    if (e) e.times = [];
  }

  /** the try taken wasn't a wrong password after all (a blocked account, or the server failed) */
  undo(username: string): void {
    this.names.get(keyOf(username))?.times.pop();
  }

  /** a try that didn't log in, wrong or refused: true once an IST day, when that day's count reaches LOGIN_GUARD.alertAt */
  missed(username: string, now = Date.now()): boolean {
    const e = this.entry(username, now);
    const today = istDay(new Date(now));
    if (e.day !== today) {
      e.day = today;
      e.missed = 0;
      e.alerted = false;
    }
    e.missed++;
    if (e.alerted || e.missed < LOGIN_GUARD.alertAt) return false;
    e.alerted = true;
    return true;
  }

  /** the alert couldn't be sent: the next missed try asks for it again */
  retry(username: string): void {
    const e = this.names.get(keyOf(username));
    if (e) e.alerted = false;
  }

  private entry(username: string, now: number): Tries {
    const key = keyOf(username);
    let e = this.names.get(key);
    if (!e) {
      this.sweep(now);
      e = { times: [], day: '', missed: 0, alerted: false };
      this.names.set(key, e);
    }
    return e;
  }

  /** room for one more name: finished ones go first, then names that aren't locked (oldest first), then the oldest */
  private sweep(now: number): void {
    if (this.names.size < this.max) return;
    const today = istDay(new Date(now));
    /** tries of this name that still count */
    const live = (e: Tries) => e.times.filter((t) => t > now - WINDOW_MS).length;
    for (const [k, e] of this.names) if (live(e) === 0 && e.day !== today) this.names.delete(k);
    const keep = Math.floor(this.max * 0.9);
    for (const [k, e] of this.names) {
      if (this.names.size <= keep) return;
      if (live(e) < LOGIN_GUARD.tries) this.names.delete(k);
    }
    for (const k of this.names.keys()) {
      if (this.names.size <= keep) return;
      this.names.delete(k);
    }
  }
}

const keyOf = (username: string) => username.slice(0, KEY_LENGTH);
