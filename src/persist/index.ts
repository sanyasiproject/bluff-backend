// Live-room persistence: save rooms to Mongo and bring them back after a restart.
import type { Room, RoomManager } from '../rooms.js';
import { LivePersist, PERSIST_TIMES } from './live.js';
import type { LiveRoomsCollection, PersistTimes } from './types.js';

export { LivePersist, PERSIST_TIMES, roomDoc, roomFromDoc } from './live.js';
export type { LiveRoomDoc, LiveRoomsCollection, PersistTimes } from './types.js';

/** persisters of the servers running in this process (one in production) */
const active = new Set<LivePersist>();

/** starts saving a server's rooms; stop() ends it */
export function startLivePersist(manager: RoomManager, col: LiveRoomsCollection, times: Partial<PersistTimes> = {}): LivePersist {
  const p = new LivePersist(manager, col, { ...PERSIST_TIMES, ...times });
  active.add(p);
  const stop = p.stop.bind(p);
  p.stop = () => {
    stop();
    active.delete(p);
  };
  return p;
}

/** a room changed: it's saved soon (and resumes if it was restored) */
export function roomChanged(room: Room): void {
  for (const p of active) p.changed(room);
}

/** before a rejoin or join: the latest saved copy of that room is loaded if this server doesn't have it live */
export async function freshRoom(code: string): Promise<void> {
  await Promise.all([...active].map((p) => p.fresh(code)));
}

/** on boot: counts saved rooms; they load on demand when someone rejoins (freshRoom) */
export async function restoreRooms(): Promise<number> {
  let n = 0;
  for (const p of active) n += await p.restore();
  return n;
}

/** saves every live room now (shutdown) */
export async function snapshotAll(): Promise<void> {
  await Promise.all([...active].map((p) => p.snapshotAll()));
}
