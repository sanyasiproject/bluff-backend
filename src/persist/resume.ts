// Fixes a restored room up for this server, and resumes its clocks once someone is back.
import { BombGame } from '../games/bomb/game.js';
import { FruitGame } from '../games/fruit/game.js';
import { SPIKES_FIRST_WARN_MS, SPIKES_SHIFT_FROM, SPIKES_SHIFT_MS, SpikesGame } from '../games/spikes/game.js';
import type { Room } from '../rooms.js';

/** numbers this close to the save time are clock times (ms since 1970); seeds and scores are far smaller */
const TIME_WINDOW_MS = 30 * 24 * 60 * 60_000;

/** right after decode: nobody is connected, nothing is pending, and seats are held afresh */
export function prepareRestored(room: Room, now = Date.now()): void {
  for (const m of room.members) {
    m.socketId = null;
    m.lastSeen = now;
  }
  const r = room as unknown as Record<string, unknown>;
  room.starting = false;
  room.saving = null;
  room.turnClock = null;
  room.seatHeld?.clear();
  // live voice and watch requests belonged to connections that are gone
  (r.live as Set<string> | undefined)?.clear();
  (r.mics as Set<string> | undefined)?.clear();
  if (Array.isArray(r.watchRequests)) r.watchRequests = [];
}

/** moves every clock time in the running game on by `delta`, as if the server had never stopped */
export function shiftTimes(root: unknown, savedAt: number, delta: number): number {
  const lo = savedAt - TIME_WINDOW_MS;
  const hi = savedAt + TIME_WINDOW_MS;
  const seen = new Set<object>();
  let moved = 0;
  const fix = (x: unknown): unknown => {
    if (typeof x === 'number' && x >= lo && x <= hi) {
      moved++;
      return x + delta;
    }
    walk(x);
    return x;
  };
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== 'object' || seen.has(v) || ArrayBuffer.isView(v) || v instanceof Date) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = fix(v[i]);
    } else if (v instanceof Map) {
      for (const [k, x] of v) v.set(k, fix(x));
    } else if (v instanceof Set) {
      for (const x of v) walk(x);
    } else {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) {
        const x = o[k];
        const y = fix(x);
        if (y !== x) Object.defineProperty(o, k, { value: y, writable: true, enumerable: true, configurable: true });
      }
    }
  };
  walk(root);
  return moved;
}

/** the game clocks resume: paused for the downtime, then real-time games start their round again at resumeAt */
export function resumeRoom(room: Room, savedAt: number, now: number, graceMs: number): void {
  const g = room.table;
  if (!g || g.over) return;
  shiftTimes(g, savedAt, now - savedAt);
  restartRealtime(g, now + graceMs);
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** Fruit, Spikes and Bomb never resume mid-motion: the item, the walls or the round start again */
export function restartRealtime(g: object, at: number): void {
  if (g instanceof FruitGame) {
    // the item on show is shown again; the countdown and the wait between items just carry on
    if (g.phase === 'play' && g.item) {
      g.round--;
      g.item = null;
      g.strikes.clear();
      g.botPlan = [];
      g.firstStrikeAt = null;
      g.nextItemAt = at;
      g.stepSeq++;
    }
    return;
  }
  if (g instanceof SpikesGame) {
    if (g.phase !== 'play') return;
    // warned walls never land; the next one is warned afresh, and a crate shift on the way is called off
    g.warnings = [];
    g.nextWarnAt = at + SPIKES_FIRST_WARN_MS;
    if (g.boxesNext) {
      g.boxesNext = null;
      g.boxesAt = 0;
      g.nextShiftAt = g.size >= SPIKES_SHIFT_FROM ? at + SPIKES_SHIFT_MS : Infinity;
    }
    g.stepSeq++;
    return;
  }
  if (g instanceof BombGame) {
    if (g.phase !== 'play' || !g.holder) return;
    // the same holder starts the round again with a fresh fuse and task
    const b = g as unknown as Writable<BombGame> & { startRound(holder: string, first: boolean): unknown };
    const now = b.now;
    b.now = () => at;
    try {
      b.round--;
      b.startRound(g.holder, false);
    } finally {
      b.now = now;
    }
  }
}
