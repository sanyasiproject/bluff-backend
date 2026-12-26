// Shapes for saved live rooms.
import type { GameKind, Phase } from '../types.js';

/** one live room in Mongo (collection live_rooms), saved after changes and at shutdown */
export interface LiveRoomDoc {
  /** the room code */
  _id: string;
  /** when the state was taken; clocks resume from here */
  savedAt: Date;
  phase: Phase;
  game: GameKind;
  /** people (not bots) in the room */
  people: number;
  /** format version of `state` */
  v: number;
  /** the room, encoded by the codec, as JSON text */
  state: string;
}

/** filters the persister uses: a document by code, only if its save is not newer, or stale ones */
export type LiveRoomFilter = { _id: string; savedAt?: { $lte: Date } } | { savedAt: { $lt: Date }; _id?: { $nin: string[] } } | Record<string, never>;

/** the part of a Mongo collection the persister uses, so tests can pass a stand-in */
export interface LiveRoomsCollection {
  /** with upsert and a savedAt guard: a newer document makes the insert fail with a duplicate key (code 11000) */
  replaceOne(filter: LiveRoomFilter, doc: LiveRoomDoc, opts: { upsert: boolean }): Promise<unknown>;
  deleteOne(filter: LiveRoomFilter): Promise<unknown>;
  deleteMany(filter: LiveRoomFilter): Promise<{ deletedCount?: number }>;
  findOne(filter: LiveRoomFilter): Promise<LiveRoomDoc | null>;
  countDocuments(filter: LiveRoomFilter): Promise<number>;
}

/** timings; defaults suit production */
export interface PersistTimes {
  /** saves after a change wait this long, so a burst of moves is one write */
  debounceMs: number;
  /** while a game runs, a room is saved at most this often: half of all database writes were one save per move (2026-12-26) */
  playMs: number;
  /** a saved room nobody comes back to (or a loaded one nobody reconnects to) is deleted after this long */
  abandonMs: number;
  /** saved rooms older than this are never loaded */
  maxAgeMs: number;
  /** how often closed rooms' documents and abandoned rooms are cleared */
  sweepMs: number;
  /** real-time games restart their round this long after the first person is back */
  resumeGraceMs: number;
}
