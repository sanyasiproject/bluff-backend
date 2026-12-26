// Saves live rooms to Mongo as they change and brings them back after a restart.
import type { Room, RoomManager } from '../rooms.js';
import { isPlugged } from '../types.js';
import { roomCodec } from './classes.js';
import { prepareRestored, resumeRoom } from './resume.js';
import type { LiveRoomDoc, LiveRoomsCollection, PersistTimes } from './types.js';

export const PERSIST_TIMES: PersistTimes = {
  debounceMs: 1_000,
  playMs: 5_000,
  abandonMs: 10 * 60_000,
  maxAgeMs: 60 * 60_000,
  sweepMs: 30_000,
  resumeGraceMs: 3_000,
};

const STATE_VERSION = 1;
/** chat lines kept in a saved room */
const CHAT_KEPT = 100;
/** above this the replay is left out of the save (the game still finishes, without a replay) */
const REPLAY_DROP_BYTES = 256 * 1024;
/** a room bigger than this is not saved at all */
const MAX_STATE_BYTES = 4 * 1024 * 1024;

/** a restored room that hasn't resumed yet: its saved time, and when it came back on this server */
interface Paused {
  savedAt: number;
  restoredAt: number;
}

/** the room as a document; null when it can't or shouldn't be saved */
export function roomDoc(room: Room, savedAt: number): LiveRoomDoc | null {
  const enc = roomCodec.encode(room) as { $f?: Record<string, unknown> };
  const f = enc.$f;
  if (f && Array.isArray(f.messages)) f.messages = f.messages.slice(-CHAT_KEPT);
  let state = JSON.stringify(enc);
  if (state.length > REPLAY_DROP_BYTES && f && f.replay !== null) {
    f.replay = null;
    state = JSON.stringify(enc);
  }
  if (state.length > MAX_STATE_BYTES) {
    console.error(`[persist] room ${room.code} is too big to save (${Math.round(state.length / 1024)} KB)`);
    return null;
  }
  return {
    _id: room.code,
    savedAt: new Date(savedAt),
    phase: room.phase,
    game: room.config.game ?? 'bluff',
    people: room.members.filter((m) => !m.bot).length,
    v: STATE_VERSION,
    state,
  };
}

/** a document back to a room fixed up for this server (nobody connected); throws if it can't be read */
export function roomFromDoc(doc: LiveRoomDoc, now = Date.now()): Room {
  if (doc.v !== STATE_VERSION) throw new Error(`unknown state version ${doc.v}`);
  const room = roomCodec.decode(JSON.parse(doc.state)) as Room;
  if (!room || room.code !== doc._id || !Array.isArray(room.members)) throw new Error('not a room');
  const kind = room.plugged?.config.game;
  if (room.plugged && !isPlugged(kind)) throw new Error(`unknown game ${String(kind)}`);
  prepareRestored(room, now);
  return room;
}

/** people in the room, bots apart */
const peopleOf = (room: Room): number => room.members.filter((m) => !m.bot).length;

export class LivePersist {
  /** rooms this server saves, by code */
  private rooms = new Map<string, Room>();
  private dirty = new Map<Room, { timer: ReturnType<typeof setTimeout>; due: number }>();
  /** what each room looked like when it was last saved, to tell a move from a change that matters */
  private last = new WeakMap<Room, { at: number; phase: Room['phase']; people: number; gameId: string | null }>();
  /** codes with a document written by this server */
  private saved = new Set<string>();
  private paused = new Map<Room, Paused>();
  /** writes and deletes still running, by code, so they land in order */
  private chains = new Map<string, Promise<void>>();
  private loading = new Map<string, Promise<void>>();
  private sweepTimer: ReturnType<typeof setInterval>;
  private stopped = false;
  /** rooms brought back from a save since start */
  restoredCount = 0;

  constructor(
    private readonly manager: RoomManager,
    private readonly col: LiveRoomsCollection,
    private readonly times: PersistTimes = PERSIST_TIMES,
  ) {
    this.sweepTimer = setInterval(() => this.sweep(), times.sweepMs);
    this.sweepTimer.unref?.();
  }

  /** a room changed (its views are about to go out): resume it if it was restored, and save it soon */
  changed(room: Room): void {
    if (this.stopped || !this.manager.isOpen(room)) return;
    this.rooms.set(room.code, room);
    const p = this.paused.get(room);
    if (p) {
      this.paused.delete(room);
      try {
        resumeRoom(room, p.savedAt, Date.now(), this.times.resumeGraceMs);
      } catch (err) {
        console.error(`[persist] room ${room.code} could not resume its clocks:`, err);
      }
    }
    // a move in a running game waits for the room's turn (playMs since its last save); a start, an end, a lobby change
    // or someone coming or going is saved soon, as before. A shutdown saves everything at once (snapshotAll)
    const now = Date.now();
    const was = this.last.get(room);
    const matters = !was || room.phase !== 'playing' || was.phase !== room.phase || was.people !== peopleOf(room) || was.gameId !== (room.gameId ?? null);
    const due = matters ? now + this.times.debounceMs : Math.max(now + this.times.debounceMs, was.at + this.times.playMs);
    const waiting = this.dirty.get(room);
    if (waiting && waiting.due <= due) return;
    if (waiting) clearTimeout(waiting.timer);
    const timer = setTimeout(() => {
      this.dirty.delete(room);
      this.save(room);
    }, due - now);
    timer.unref?.();
    this.dirty.set(room, { timer, due });
  }

  /** every saved room now (shutdown): waits for the writes */
  async snapshotAll(): Promise<void> {
    for (const t of this.dirty.values()) clearTimeout(t.timer);
    this.dirty.clear();
    for (const room of this.rooms.values()) this.save(room);
    for (const code of this.saved) if (!this.rooms.has(code)) this.drop(code);
    await this.settled();
  }

  /**
   * On boot: nothing is loaded yet, because during a deploy the old server is still playing and saves last on its way out.
   * Rooms come in on demand (fresh) when someone rejoins or joins. Returns how many saved rooms are waiting.
   */
  async restore(): Promise<number> {
    try {
      const n = await this.col.countDocuments({});
      if (n > 0) console.log(`[persist] ${n} saved rooms wait for their players (loaded on rejoin)`);
      return n;
    } catch (err) {
      console.error('[persist] could not read saved rooms:', (err as Error).message);
      return 0;
    }
  }

  /** before a rejoin or join: a room this server doesn't have live is loaded from its latest save */
  async fresh(code: string): Promise<void> {
    const cur = this.current(code);
    if (cur && !this.paused.has(cur)) return;
    const busy = this.loading.get(code);
    if (busy) return busy;
    // everyone left it here since its last save: that save goes now, not at the next sweep, so nobody comes back to a room that is over
    if (!cur && this.saved.has(code)) {
      this.rooms.delete(code);
      this.drop(code);
    }
    const run = (async () => {
      let doc: LiveRoomDoc | null;
      try {
        await this.chains.get(code);
        doc = await this.col.findOne({ _id: code });
      } catch (err) {
        console.error(`[persist] could not read room ${code}:`, (err as Error).message);
        return;
      }
      const now = this.current(code);
      if (now && !this.paused.has(now)) return;
      if (!doc) {
        if (now) this.close(now, this.paused.get(now)!.savedAt);
        return;
      }
      if (now && this.paused.get(now)!.savedAt >= doc.savedAt.getTime()) return;
      if (now) this.forgetRoom(now);
      this.adopt(doc);
    })().finally(() => this.loading.delete(code));
    this.loading.set(code, run);
    return run;
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.sweepTimer);
    for (const t of this.dirty.values()) clearTimeout(t.timer);
    this.dirty.clear();
  }

  /** writes still running settle */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.chains.values()]);
  }

  /** restored rooms waiting for their people */
  get pausedCount(): number {
    return this.paused.size;
  }

  private current(code: string): Room | null {
    try {
      return this.manager.get(code);
    } catch {
      return null;
    }
  }

  private adopt(doc: LiveRoomDoc): boolean {
    const now = Date.now();
    try {
      if (now - doc.savedAt.getTime() > this.times.maxAgeMs) throw new Error('saved too long ago');
      if (this.current(doc._id)) throw new Error('a room with that code is already open');
      const room = roomFromDoc(doc, now);
      if (!room.hasPeople) throw new Error('nobody in it');
      this.manager.adopt(room);
      this.rooms.set(room.code, room);
      this.saved.add(room.code);
      this.paused.set(room, { savedAt: doc.savedAt.getTime(), restoredAt: now });
      this.restoredCount++;
      return true;
    } catch (err) {
      console.error(`[persist] dropped saved room ${doc._id}:`, (err as Error).message);
      this.drop(doc._id, doc.savedAt.getTime());
      return false;
    }
  }

  private save(room: Room): void {
    if (!this.manager.isOpen(room)) {
      if (this.rooms.get(room.code) === room) this.rooms.delete(room.code);
      if (!this.rooms.has(room.code)) this.drop(room.code);
      return;
    }
    // a restored room nobody is back in yet: its document already holds it
    const p = this.paused.get(room);
    if (p) return;
    let doc: LiveRoomDoc | null;
    try {
      doc = roomDoc(room, Date.now());
    } catch (err) {
      console.error(`[persist] could not encode room ${room.code}:`, err);
      return;
    }
    if (!doc) return;
    this.last.set(room, { at: Date.now(), phase: room.phase, people: peopleOf(room), gameId: room.gameId ?? null });
    this.saved.add(room.code);
    // a newer save (another server's) is never overwritten: the guarded upsert fails with a duplicate key instead
    this.queue(room.code, () =>
      this.col.replaceOne({ _id: room.code, savedAt: { $lte: doc.savedAt } }, doc, { upsert: true }).catch((err: { code?: number }) => {
        if (err?.code !== 11000) throw err;
        console.warn(`[persist] room ${room.code}: a newer save is already stored, this one is skipped`);
      }),
    );
  }

  /** deletes a room's document; upTo: only if it is not newer than that save */
  private drop(code: string, upTo?: number): void {
    this.saved.delete(code);
    this.queue(code, () => this.col.deleteOne(upTo === undefined ? { _id: code } : { _id: code, savedAt: { $lte: new Date(upTo) } }));
  }

  private queue(code: string, write: () => Promise<unknown>): void {
    const prev = this.chains.get(code) ?? Promise.resolve();
    const next = prev
      .then(write)
      .then(
        () => {},
        (err: Error) => console.error(`[persist] could not write room ${code}:`, err.message),
      );
    this.chains.set(code, next);
    void next.finally(() => {
      if (this.chains.get(code) === next) this.chains.delete(code);
    });
  }

  /** closed rooms lose their document; saved rooms nobody came back to are deleted */
  private sweep(): void {
    const now = Date.now();
    for (const [room, p] of this.paused) if (now - p.restoredAt > this.times.abandonMs) this.close(room, p.savedAt);
    for (const [code, room] of this.rooms) {
      if (this.manager.isOpen(room)) continue;
      this.rooms.delete(code);
      if (!this.current(code)) this.drop(code);
    }
    for (const code of this.saved) if (!this.rooms.has(code) && !this.current(code)) this.drop(code);
    // saves left from before a restart that nobody rejoined: unchanged for abandonMs and not open here
    const open = [...this.rooms.keys()];
    const before = new Date(now - this.times.abandonMs);
    this.col
      .deleteMany({ savedAt: { $lt: before }, _id: { $nin: open } })
      .then((r) => (r.deletedCount ?? 0) > 0 && console.log(`[persist] deleted ${r.deletedCount} saved rooms nobody came back to`))
      .catch((err: Error) => console.error('[persist] could not clear old saved rooms:', err.message));
  }

  /** a restored room nobody came back to: gone, with its document */
  private close(room: Room, savedAt: number): void {
    console.log(`[persist] closing restored room ${room.code}: nobody came back`);
    this.forgetRoom(room);
    this.drop(room.code, savedAt);
  }

  private forgetRoom(room: Room): void {
    this.paused.delete(room);
    const t = this.dirty.get(room);
    if (t) clearTimeout(t.timer);
    this.dirty.delete(room);
    if (this.rooms.get(room.code) === room) this.rooms.delete(room.code);
    this.manager.remove(room);
  }
}
