// Fixes a restored room up for this server, and resumes its clocks once someone is back.
import { BombGame } from '../games/bomb/game.js';
import { FruitGame } from '../games/fruit/game.js';
import { SPIKES_FIRST_WARN_MS, SPIKES_SHIFT_FROM, SPIKES_SHIFT_MS, SpikesGame } from '../games/spikes/game.js';
import { SprintGame } from '../games/sprint/game.js';
import type { Room } from '../rooms.js';
import { shiftTimes } from './shift.js';

export { shiftTimes } from './shift.js';

/** right after decode: nobody is connected, nothing is pending, and seats are held afresh */
export function prepareRestored(room: Room, now = Date.now()): void {
  for (const m of room.members) {
    m.socketId = null;
    m.lastSeen = now;
    // rooms saved before game looks: none picked yet
    m.gameLooks ??= {};
    // rooms saved before shared seats: no side yet
    m.side ??= null;
  }
  // rooms saved before hidden admins: none; a saved one waits offline for its admin like any seat
  room.unseen ??= [];
  for (const m of room.unseen) {
    m.socketId = null;
    m.lastSeen = now;
  }
  const r = room as unknown as Record<string, unknown>;
  // rooms saved before the limit on small actions
  r.cheapTaps ??= new Map();
  room.starting = false;
  room.saving = null;
  room.turnClock = null;
  room.seatHeld?.clear();
  // live voice and watch requests belonged to connections that are gone
  (r.live as Set<string> | undefined)?.clear();
  (r.mics as Set<string> | undefined)?.clear();
  if (Array.isArray(r.watchRequests)) r.watchRequests = [];
  // a remove vote's timer is gone with the old server
  room.vote = null;
  // rooms saved before escrow: no game id, nothing held
  room.gameId ??= '';
  room.held ??= new Map();
  // rooms saved before games cost coins: nothing was paid
  room.feePaid ??= new Map();
  room.feeBack ??= null;
  room.give ??= 0;
  // rooms saved before the chat and seat-move limits
  room.activeAt ??= now;
  r.chatTimes ??= new Map();
  r.seatMoves ??= new Map();
  // rooms saved before cups: not a cup match
  room.cupMatch ??= null;
  // rooms saved before shared seats: nobody shares a seat
  room.seatTeams ??= new Map();
  room.seatLeft ??= new Map();
  // rooms saved before the co-host: nobody has the role, and the settings start at version 0
  room.coHostId ??= null;
  room.configRev ??= 0;
  r.configBy ??= null;
  // the wait for a move starts again with this server
  room.movedAt = new Date(now);
}


/** the game clocks resume: paused for the downtime, then real-time games start their round again at resumeAt */
export function resumeRoom(room: Room, savedAt: number, now: number, graceMs: number): void {
  const g = room.table;
  if (!g || g.over) return;
  shiftTimes(g, savedAt, now - savedAt);
  restartRealtime(g, now + graceMs);
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** Fruit, Spikes, Bomb and Sprint never resume mid-motion: the item, the walls, the round or the race start again */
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
  if (g instanceof SprintGame) {
    // the phones' own cars ran on through the downtime: everyone goes back to the line of the same road
    g.restart(at);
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
