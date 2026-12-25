import type { Server } from 'socket.io';
import type { GameEvent, GameRecord, Member } from './models.js';
import { roomChanged } from './persist/index.js';
import type { Room, RoomManager } from './rooms.js';
import { ADMIN_ROOM_TEXT, type AdminRoomRow, type AdminRoomSeat, type AdminRoomWatcher, type Announcement, type GameKind, type Phase, type RoomKickedEvent } from './types.js';

/** a room an admin closed, for the audit line */
export interface AdminRoomClosed {
  code: string;
  game: GameKind;
  phase: Phase;
  stake: number;
  /** people in it (not bots), watchers too */
  people: number;
}

/** a person an admin removed, for the audit line */
export interface AdminRoomRemoved {
  code: string;
  name: string;
  accountId: string | null;
  bot: boolean;
  /** was watching, not seated */
  watcher: boolean;
}

/** admin Rooms: what the routes ask of the live server */
export interface AdminRoomOps {
  list: () => AdminRoomRow[];
  /** null: no such room open */
  close: (code: string) => AdminRoomClosed | null;
  /** null: no such room, or nobody with that id in it */
  remove: (code: string, memberId: string) => AdminRoomRemoved | null;
}

/** the socket layer's own steps the ops reuse */
export interface AdminRoomDeps {
  io: Server;
  rooms: RoomManager;
  /** stops every timer of the room's game */
  forgetGame: (room: Room) => void;
  /** saves a game record (a stopped one moves no coins) */
  saveGame: (room: Room, record: GameRecord | null) => void;
  /** a removed player's price goes back at once */
  refundRemoved: (room: Room, m: Member) => void;
  /** after someone leaves: views out, or the game ends if no person is left */
  afterExit: (room: Room, events: GameEvent[], notes: Announcement[]) => void;
}

const iso = (ms: number | undefined | null) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);

/** one room as the admin list shows it: no tokens, PINs or addresses */
export function adminRoomRowOf(room: Room): AdminRoomRow {
  const seats: AdminRoomSeat[] = room.players().map((m) => ({
    id: m.id,
    name: m.name,
    accountId: m.userId,
    bot: m.bot,
    host: m.id === room.hostId,
    connected: m.bot || !!m.socketId,
    away: room.isAway(m.id),
  }));
  // admins see hidden admins too (room.unseen), listed with the watchers
  const watcherList: AdminRoomWatcher[] = [...room.members.filter((m) => m.watching), ...room.unseen]
    .map((m) => ({ id: m.id, name: m.name, accountId: m.userId, connected: !!m.socketId, byChoice: !!m.watchByChoice }));
  return {
    code: room.code,
    game: room.config.game ?? 'bluff',
    phase: room.phase,
    stake: room.config.stake,
    ranked: room.ranked,
    locked: !!room.pin,
    openedAt: iso(room.openedAt),
    startedAt: room.startedAt ? room.startedAt.toISOString() : null,
    watchers: watcherList.length,
    seats,
    watcherList,
  };
}

/** playing first, then the rest; newest first (game start while playing, else when the room opened) */
export function adminRoomsOf(rooms: Room[]): AdminRoomRow[] {
  const at = (r: AdminRoomRow) => Date.parse((r.phase === 'playing' ? r.startedAt : null) ?? r.openedAt ?? '') || 0;
  return rooms.map(adminRoomRowOf).sort((a, b) => Number(b.phase === 'playing') - Number(a.phase === 'playing') || at(b) - at(a));
}

export function adminRoomOps(deps: AdminRoomDeps): AdminRoomOps {
  const { io, rooms } = deps;
  const openRoom = (code: string) => rooms.all().find((r) => r.code === code) ?? null;
  const tell = (socketId: string | null, code: string, admin: RoomKickedEvent['admin']) => {
    const sock = socketId ? io.sockets.sockets.get(socketId) : undefined;
    sock?.leave(code);
    const event: RoomKickedEvent = { code, admin };
    sock?.emit('room:kicked', event);
  };

  return {
    list: () => adminRoomsOf(rooms.all()),

    // ends the room for everyone; a running game is saved as stopped, so no coins, stats or rank points move
    close: (code) => {
      const room = openRoom(code);
      if (!room) return null;
      const closed: AdminRoomClosed = {
        code,
        game: room.config.game ?? 'bluff',
        phase: room.phase,
        stake: room.config.stake,
        people: room.members.filter((m) => !m.bot).length + room.unseen.length,
      };
      let record: GameRecord | null = null;
      if (room.phase === 'playing') {
        room.recordStep(['An admin closed the room'], []);
        // what the game cost goes back, however long it ran
        room.stopFees(true);
        record = room.snapshot('ended_early');
      }
      deps.forgetGame(room);
      for (const m of [...room.members, ...room.unseen]) tell(m.socketId, code, 'closed');
      room.unseen = [];
      for (const req of room.takeAllWatchRequests()) io.to(req.socketId).emit('watch:denied', { code, reason: ADMIN_ROOM_TEXT.closed });
      // a save is queued now; it finds the room closed and deletes its saved copy, so a rejoin can't bring it back
      roomChanged(room);
      room.members = [];
      room.hostId = '';
      rooms.remove(room);
      deps.saveGame(room, record);
      return closed;
    },

    // the host's kick: mid-game their seat leaves the game and they pay nothing
    remove: (code, memberId) => {
      const room = openRoom(code);
      // a hidden admin just goes: nobody in the room is told
      const ghost = room?.unseen.find((m) => m.id === memberId);
      if (room && ghost) {
        room.dropUnseen(ghost.id);
        tell(ghost.socketId, code, 'removed');
        return { code, name: ghost.name, accountId: ghost.userId, bot: false, watcher: true };
      }
      const target = room?.members.find((m) => m.id === memberId);
      if (!room || !target) return null;
      const watcher = target.watching;
      const { kicked, events } = room.adminRemove(memberId);
      // a removal that ends the game is an admin's stop too
      if (room.table?.aborted) room.stopFees(true);
      tell(kicked.socketId, code, 'removed');
      deps.refundRemoved(room, kicked);
      deps.afterExit(room, events, [room.note('room', `${kicked.name} was removed by an admin`)]);
      return { code, name: kicked.name, accountId: kicked.userId, bot: kicked.bot, watcher };
    },
  };
}
