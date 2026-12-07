import { GameError } from './game.js';
import type { Room } from './rooms.js';

/** a server that can stop one room's game after an unexpected error (registered by the socket layer) */
export interface CrashHandler {
  owns(room: Room): boolean;
  crash(room: Room, err: unknown, where: string): void;
}

const handlers = new Set<CrashHandler>();

/** rooms frozen for a shutdown: their timers and callbacks do nothing more, so the last save is the final state */
const frozen = new WeakSet<Room>();
export const freezeRoom = (room: Room): void => void frozen.add(room);
export const isFrozen = (room: Room): boolean => frozen.has(room);

/** unexpected errors caught since start (admin Stats) */
let caught = 0;
export const caughtErrors = (): number => caught;

export function onRoomCrash(handler: CrashHandler): () => void {
  handlers.add(handler);
  return () => void handlers.delete(handler);
}

/** what the log says about a failed room */
function describe(room: Room, err: unknown, where: string): string {
  const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
  return `[crash] room ${room.code} (${room.config.game ?? 'bluff'}) in ${where}: ${stack}`;
}

/** runs game code from a timer or callback: an unexpected error stops only this room's game and never escapes */
export function safe(room: Room, where: string, fn: () => void): void {
  if (frozen.has(room)) return;
  try {
    fn();
  } catch (err) {
    // a rule refusal planned for a moment that passed is not a crash
    if (err instanceof GameError) return;
    caught++;
    console.error(describe(room, err, where));
    try {
      for (const h of handlers) if (h.owns(room)) h.crash(room, err, where);
    } catch (again) {
      console.error(`[crash] room ${room.code}: could not stop the game cleanly:`, again);
    }
  }
}
