// Server-only shapes for cups: timings, what the socket layer lets the runner do with match rooms, and the hooks it calls.
import type { Server, Socket } from 'socket.io';
import type { CupDoc } from '../db/documents.js';
import type { GameRecord, Member, MemberAccount, SocketUser } from '../models.js';
import type { Presence } from '../presence.js';
import type { Room, RoomManager } from '../rooms.js';
import type { Switches } from '../switches.js';
import type { Announcement, GameKind } from '../types.js';
import type { Payload } from '../validate.js';
import type { CupRunner } from './runner.js';
import type { CupStore } from './store.js';
import type { CupVoice } from './voice.js';

/** cup timings (ServerDeps.cupTimes; tests shorten them) */
export interface CupTimes {
  /** everyone is in the match room: the game starts this long after */
  autoStartMs: number;
  /** the next game of a match (series, replay, decider) starts in the same room this long after */
  nextGameMs: number;
  /** a live table whose room is gone (or not playing) this long goes back to waiting */
  liveGraceMs: number;
  /** how often live tables and paused matches are checked */
  checkMs: number;
  /** a cup nobody started ends after this long */
  lobbyMs: number;
  /** a running cup with no finished game for this long ends */
  idleMs: number;
  /** one minute of the time to join and of the reminder (tests shorten it) */
  minuteMs: number;
  /** a scheduled lobby whose time came without enough players starts this long after enough have joined */
  startSoonMs: number;
  /** ... and only within this long after its time; later the host starts it */
  startLateMs: number;
  /** open cups: people waiting get a table that isn't full after this long */
  openWaitMs: number;
  /** open cups: someone waiting for a game who is offline this long loses their place */
  openAwayMs: number;
  /** open cups: games still on this long after closing time don't count */
  openOverMs: number;
}

/** what the socket layer lets the cups runner do with match rooms */
export interface CupRoomOps {
  /** starts the room's game now (seats already arranged and ready) */
  start(room: Room, label: string): Promise<void>;
  publish(room: Room, notes: Announcement[]): void;
  /** ends the running game without counting it for the cup, back to the lobby, with a note */
  stop(room: Room, note: string): void;
  /** everyone gets room:kicked with the cup's reason and the room closes */
  close(room: Room, reason: string): void;
  /** a player gives up the running game (they left the cup) */
  forfeit(room: Room, memberId: string): void;
}

/** how a cup room's game ended, as saveGame counts it */
export type CupGameEnd = 'finished' | 'stopped' | 'abandoned';

/** the socket layer's cup hooks (SocketHooks.cups) */
export interface CupHooks {
  /** the runner once built; null on a server without accounts */
  runner(): CupRunner | null;
  /** a cup match room was broadcast */
  onRoom(room: Room): void;
  /** a cup match room's game ended (before the game is saved) */
  onGame(room: Room, record: GameRecord, how: CupGameEnd): void;
}

/** an account as a cup sees it */
export interface CupUser {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  level: number | null;
}

/** an entry taken from an account: its id there and its coins */
export type CupPaid = NonNullable<CupDoc['paid']>[string];

/** what an app can play: the registry games it has, and Rang */
export interface CupApp {
  games: string[];
  hasRang: boolean;
}

/** what the runner needs from the server */
export interface CupRunnerDeps {
  io: Server;
  rooms: RoomManager;
  presence: Presence;
  switches: Switches;
  store: CupStore;
  ops: CupRoomOps;
  /** a notice to an account's phones when push is on; resolves with how many took it */
  push: (userId: string, notice: { title: string; body: string; url: string; tag: string }, ttlSec: number) => Promise<number>;
  /** push is set up and switched on */
  pushOn: () => boolean;
  areFriends: (a: string, b: string) => Promise<boolean>;
  /** an account's friends (their cups on my Home) */
  friendIdsOf: (userId: string) => Promise<string[]>;
  /** loads a room saved before a restart */
  freshRoom: (code: string) => Promise<void>;
  times?: Partial<CupTimes>;
}

/** what a connection gives the cup events (src/cups/socket.ts) */
export interface CupSocketCtx {
  socket: Socket;
  /** null: a guest */
  user: SocketUser | undefined;
  on: (event: string, handler: (p: Payload) => object | void | Promise<object | void>) => void;
  runner: () => CupRunner | null;
  rooms: RoomManager;
  switches: Switches;
  accountOf: (u: SocketUser | undefined) => Promise<MemberAccount | null>;
  /** this connection takes a seat (its old one let go) */
  attach: (seat: { room: Room; member: Member }) => void;
  /** one room at a time: other seats are given up first (refused while playing elsewhere) */
  releaseOthers: (target: Room | null) => void;
  publish: (room: Room, notes: Announcement[]) => void;
  freshRoom: (code: string) => Promise<void>;
  /** game analytics: a room was opened for this game */
  created: (kind: GameKind) => void;
  /** cup voice channels (one per cup, shared by every connection) */
  voice: CupVoice;
  /** sends these cups' voice state to everyone in their voice */
  voiceSync: (cupIds: string[]) => void;
  /** one event to one connection */
  toSocket: (socketId: string, event: string, payload: object) => void;
  /** wrong codes of this connection's network count here: refused while it is locked (the same count as room codes) */
  codes?: { open: () => void; miss: () => void };
  /** the room this connection watches as a hidden admin (ADMIN_WATCH), or null; missing: never */
  unseenIn?: () => Room | null;
}
