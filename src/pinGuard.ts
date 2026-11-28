// Wrong room PINs per network: PIN_GUESSES.max misses, then a lock of PIN_GUESSES.lockMs.
import { GameError } from './game.js';
import { PIN_GUESSES, PIN_TEXT } from './types.js';

export class PinGuard {
  /** by network: misses in a row, when the last one was, and when the lock ends (0: not locked) */
  private misses = new Map<string, { count: number; at: number; lockedUntil: number }>();

  constructor(private readonly limits: { max: number; lockMs: number } = PIN_GUESSES) {}

  /** checks a PIN typed for a locked room; throws needed, wrong or locked */
  check(ip: string, pin: string | null, wanted: string, now = Date.now()): void {
    const m = this.misses.get(ip);
    if (m && now < m.lockedUntil) throw new GameError(PIN_TEXT.locked);
    if (pin === null) throw new GameError(PIN_TEXT.needed);
    if (pin === wanted) {
      this.misses.delete(ip);
      return;
    }
    // misses older than a lock's length are forgotten
    const fresh = m && m.lockedUntil === 0 && now - m.at < this.limits.lockMs;
    const count = (fresh ? m.count : 0) + 1;
    const locked = count >= this.limits.max;
    this.misses.set(ip, { count: locked ? 0 : count, at: now, lockedUntil: locked ? now + this.limits.lockMs : 0 });
    throw new GameError(locked ? PIN_TEXT.locked : PIN_TEXT.wrong);
  }

  /** drops networks whose lock ran out or whose misses are old */
  sweep(now = Date.now()): void {
    for (const [ip, m] of this.misses) if (Math.max(m.lockedUntil, m.at + this.limits.lockMs) <= now) this.misses.delete(ip);
  }
}
