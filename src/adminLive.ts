import type { Server } from 'socket.io';
import type { Presence } from './presence.js';
import type { RoomManager } from './rooms.js';
import { caughtErrors } from './safe.js';
import { GAME_CATALOG, type AdminNowStats, type AdminRoomsOfGame, type AdminStats, type GameKind } from './types.js';

/** admin Stats read from memory: everything except what needs the database */
export interface AdminLive {
  now: Omit<AdminNowStats, 'savedRoomsWaiting'>;
  server: AdminStats['server'];
  /** rooms open here, so saved rooms not yet rejoined can be counted */
  openCodes: string[];
}

export interface AdminLiveSources {
  io: Server;
  rooms: RoomManager;
  presence: Presence;
  maxSocketsPerIp: () => number;
  roomsRestored: () => number;
}

const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;

/** counts only: no names, ids or addresses */
export function adminLiveOf(src: AdminLiveSources, nowMs = Date.now()): AdminLive {
  let sockets = 0;
  let guests = 0;
  for (const s of src.io.sockets.sockets.values()) {
    sockets++;
    if (!s.data.user) guests++;
  }
  const byGame = new Map<GameKind, AdminRoomsOfGame>();
  let playing = 0;
  let players = 0;
  let watchers = 0;
  let bots = 0;
  const rooms = src.rooms.all();
  for (const room of rooms) {
    const kind: GameKind = room.config.game ?? 'bluff';
    const row = byGame.get(kind) ?? { kind, playing: 0, lobby: 0 };
    if (room.phase === 'playing') {
      row.playing++;
      playing++;
    } else row.lobby++;
    byGame.set(kind, row);
    for (const m of room.members) {
      if (m.watching) watchers++;
      else if (m.bot) bots++;
      else players++;
    }
  }
  // catalog order, so the table reads the same every time
  const order = (k: GameKind) => GAME_CATALOG.findIndex((g) => g.kind === k);
  const uptimeSec = Math.round(process.uptime());
  const mem = process.memoryUsage();
  const commit = process.env.RENDER_GIT_COMMIT?.trim();
  return {
    now: {
      sockets,
      users: src.presence.count,
      guests,
      rooms: { total: rooms.length, playing, lobby: rooms.length - playing, byGame: [...byGame.values()].sort((a, b) => order(a.kind) - order(b.kind)) },
      players,
      watchers,
      bots,
    },
    server: {
      startedAt: new Date(nowMs - uptimeSec * 1000).toISOString(),
      uptimeSec,
      rssMb: mb(mem.rss),
      heapUsedMb: mb(mem.heapUsed),
      heapTotalMb: mb(mem.heapTotal),
      node: process.version,
      commit: commit ? commit.slice(0, 7) : null,
      roomsRestored: src.roomsRestored(),
      caughtErrors: caughtErrors(),
      maxSocketsPerIp: src.maxSocketsPerIp(),
    },
    openCodes: rooms.map((r) => r.code),
  };
}
