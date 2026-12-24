import type { Room } from './rooms.js';
import { safe } from './safe.js';
import { SEAT_GRACE } from './types.js';

type Timer = ReturnType<typeof setTimeout>;
/** a game seat as the table names it (a shared seat: its id and side name) */
export type GuardedSeat = { id: string; name: string };

export interface SeatGrace {
  ms: number;
  strictMs: number;
}

/**
 * Holds the seat of a player whose phone dropped mid-game: once the grace runs out (shorter on staked tables and in cups)
 * they forfeit as if they had left. Seats are held only while another person is connected to the table; a shared seat is offline
 * only when every person playing it is.
 */
export class SeatGuard {
  private timers = new Map<Room, Timer>();
  /** seats already forfeited by this guard, per game, so a seat still shown in play is never forfeited twice */
  private done = new WeakMap<object, Set<string>>();

  constructor(
    private readonly onForfeit: (room: Room, seat: GuardedSeat) => void,
    private readonly isOpen: (room: Room) => boolean,
    private readonly grace: SeatGrace = SEAT_GRACE,
  ) {}

  /** after any change, before views go out: hold new offline seats, let go of seats that came back, arm the earliest */
  wake(room: Room): void {
    const now = Date.now();
    const held = new Map<string, number>();
    for (const m of this.dueSeats(room)) held.set(m.id, room.seatHeld.get(m.id) ?? now + (room.strict ? this.grace.strictMs : this.grace.ms));
    room.seatHeld = held;
    this.clearTimer(room);
    if (held.size === 0) return;
    const at = Math.min(...held.values());
    const timer = setTimeout(() => safe(room, 'seat guard', () => this.fire(room)), Math.max(0, at - now));
    timer.unref?.();
    this.timers.set(room, timer);
  }

  forget(room: Room): void {
    this.clearTimer(room);
    room.seatHeld.clear();
  }

  prune(): void {
    for (const room of [...this.timers.keys()]) if (!this.isOpen(room)) this.forget(room);
  }

  stop(): void {
    for (const room of [...this.timers.keys()]) this.forget(room);
  }

  /** people's seats in the running game, still in it, with everyone playing them offline, while someone else is at the table */
  private dueSeats(room: Room): GuardedSeat[] {
    const g = room.table;
    if (!this.isOpen(room) || room.phase !== 'playing' || !g || g.over) return [];
    if (!room.members.some((m) => !m.bot && m.socketId !== null)) return [];
    const done = this.done.get(g);
    return g.order.flatMap((id) => {
      const people = room.seatPeople(id);
      const offline = people.length > 0 && people.every((m) => m.socketId === null);
      return offline && room.inPlay(id) && !done?.has(id) ? [{ id, name: room.nameOf(id) }] : [];
    });
  }

  private fire(room: Room): void {
    this.timers.delete(room);
    const g = room.table;
    const now = Date.now();
    const due = this.dueSeats(room).filter((m) => (room.seatHeld.get(m.id) ?? Infinity) <= now);
    if (g && due.length > 0) {
      const done = this.done.get(g) ?? new Set<string>();
      this.done.set(g, done);
      for (const m of due) {
        done.add(m.id);
        room.seatHeld.delete(m.id);
      }
      // each forfeit runs the usual after-move path, which wakes the guard again
      for (const m of due) if (room.table === g && !g.over) this.onForfeit(room, m);
    }
    if (!this.timers.has(room)) this.wake(room);
  }

  private clearTimer(room: Room): void {
    const t = this.timers.get(room);
    if (t) clearTimeout(t);
    this.timers.delete(room);
  }
}
