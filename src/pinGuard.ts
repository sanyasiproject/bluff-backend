// Wrong room PINs per network: PIN_GUESSES.max misses, then a lock of PIN_GUESSES.lockMs.
// Wrong room codes per network (CodeGuard): CODE_GUESSES.max misses, then every code is refused for CODE_GUESSES.lockMs.
import { GameError } from './game.js';
import { PIN_GUESSES, PIN_TEXT } from './types.js';

/** wrong PINs for one room from all networks together: max in windowMs, then nobody new gets in with a PIN for lockMs */
export const PIN_ROOM_GUESSES = { max: 30, windowMs: 10 * 60_000, lockMs: 10 * 60_000 } as const;
/** a locked room that took too many wrong PINs; min: minutes left */
export const PIN_ROOM_TEXT = (min: number) => `Too many wrong PINs for this room. Try again in ${min} min`;

/** wrong room codes per network: max misses in windowMs, then every room code is refused for lockMs */
export const CODE_GUESSES = { max: 10, windowMs: 10 * 60_000, lockMs: 10 * 60_000 } as const;
/** a network that guessed too many room codes; min: minutes left */
export const CODE_LOCK_TEXT = (min: number) => `Too many wrong room codes. Try again in ${min} min`;

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export class PinGuard {
  /** by network: misses in a row, when the last one was, and when the lock ends (0: not locked) */
  // the key is now the room and the network together
  private misses = new Map<string, { count: number; at: number; lockedUntil: number }>();
  /** by room: when wrong PINs came in from any network, and when the room's lock ends (0: not locked) */
  private rooms = new Map<string, { times: number[]; lockedUntil: number }>();

  constructor(
    private readonly limits: { max: number; lockMs: number } = PIN_GUESSES,
    private readonly roomLimits: { max: number; windowMs: number; lockMs: number } = PIN_ROOM_GUESSES,
  ) {}

  /** checks a PIN typed for a locked room; throws needed, wrong or locked */
  // room: its code, so misses and a right PIN count for that room only
  check(ip: string, pin: string | null, wanted: string, now = Date.now(), room = ''): void {
    const key = `${room} ${ip}`;
    const m = this.misses.get(key);
    if (m && now < m.lockedUntil) throw new GameError(PIN_TEXT.locked);
    // the room's own ceiling: too many wrong PINs from everyone together
    const all = this.rooms.get(room);
    if (all && now < all.lockedUntil) throw new GameError(PIN_ROOM_TEXT(minutes(all.lockedUntil - now)));
    if (pin === null) throw new GameError(PIN_TEXT.needed);
    if (pin === wanted) {
      this.misses.delete(key);
      return;
    }
    // misses older than a lock's length are forgotten
    const fresh = m && m.lockedUntil === 0 && now - m.at < this.limits.lockMs;
    const count = (fresh ? m.count : 0) + 1;
    const locked = count >= this.limits.max;
    this.misses.set(key, { count: locked ? 0 : count, at: now, lockedUntil: locked ? now + this.limits.lockMs : 0 });
    const times = (all?.times ?? []).filter((t) => now - t < this.roomLimits.windowMs);
    times.push(now);
    const full = times.length >= this.roomLimits.max;
    this.rooms.set(room, { times: full ? [] : times, lockedUntil: full ? now + this.roomLimits.lockMs : 0 });
    throw new GameError(locked ? PIN_TEXT.locked : PIN_TEXT.wrong);
  }

  /** drops networks whose lock ran out or whose misses are old */
  sweep(now = Date.now()): void {
    for (const [ip, m] of this.misses) if (Math.max(m.lockedUntil, m.at + this.limits.lockMs) <= now) this.misses.delete(ip);
    for (const [room, r] of this.rooms) if (r.lockedUntil <= now && r.times.every((t) => now - t >= this.roomLimits.windowMs)) this.rooms.delete(room);
  }
}

export class CodeGuard {
  /** by network: when its wrong codes came in, and when its lock ends (0: not locked) */
  private misses = new Map<string, { times: number[]; lockedUntil: number }>();
  /** by network: its lookup that is running, so the next one waits for it */
  private turns = new Map<string, Promise<void>>();

  constructor(private readonly limits: { max: number; windowMs: number; lockMs: number } = CODE_GUESSES) {}

  /** throws while this network is locked */
  assertOpen(ip: string, now = Date.now()): void {
    const until = this.misses.get(ip)?.lockedUntil ?? 0;
    if (now < until) throw new GameError(CODE_LOCK_TEXT(minutes(until - now)));
  }

  /** a code that was no room, or a seat token that wasn't there */
  miss(ip: string, now = Date.now()): void {
    const m = this.misses.get(ip);
    if (m && now < m.lockedUntil) return;
    const times = (m?.times ?? []).filter((t) => now - t < this.limits.windowMs);
    times.push(now);
    const locked = times.length >= this.limits.max;
    this.misses.set(ip, { times: locked ? [] : times, lockedUntil: locked ? now + this.limits.lockMs : 0 });
  }

  /** one lookup at a time per network, so many at once can't slip past the count: refused while locked, a miss when found says no */
  async look(ip: string, found: () => Promise<boolean>): Promise<void> {
    this.assertOpen(ip);
    const run = (this.turns.get(ip) ?? Promise.resolve()).then(async () => {
      this.assertOpen(ip);
      if (!(await found())) this.miss(ip);
    });
    const done = run.catch(() => undefined);
    this.turns.set(ip, done);
    void done.then(() => this.turns.get(ip) === done && this.turns.delete(ip));
    return run;
  }

  /** drops networks whose lock ran out and whose misses are old */
  sweep(now = Date.now()): void {
    for (const [ip, m] of this.misses) if (m.lockedUntil <= now && m.times.every((t) => now - t >= this.limits.windowMs)) this.misses.delete(ip);
  }
}
