// Runs every unfinished cup: changes queued per cup and saved before they count, match rooms watched, deadlines, notices and the champion.
import { randomInt } from 'node:crypto';
import type { CupDoc } from '../db/documents.js';
import { GameError } from '../game.js';
import { warmDictionary } from '../games/wordhunt/dictionary.js';
import type { GameRecord } from '../models.js';
import type { Room } from '../rooms.js';
import { safe } from '../safe.js';
import { STAKED_GAME_TEXT } from '../services/escrow.js';
import { gameName, SWITCH_TEXT } from '../switches.js';
import {
  CUPS,
  MIN_REWARD_GAME_SEC,
  SERVER_RESTART_TEXT,
  type AdminCupRow,
  type CupCallEvent,
  type CupCard,
  type CupEntryEvent,
  type CupInviteEvent,
  type CupMatchLink,
  type CupMatchView,
  type CupMineEvent,
  type CupPrizeEvent,
  type CupReadyEvent,
  type CupSettings,
  type CupSoonEvent,
  type CupTable,
  type CupTrophy,
  type CupView,
  type GameConfig,
  type GameKind,
  type MyCupsResponse,
} from '../types.js';
import {
  accountSide,
  addGames,
  championWins,
  closeOpen,
  cupFinishers,
  cupKindOf,
  cupOver,
  cupPlayers,
  cupPrizes,
  cupTier,
  cupTimeProblems,
  cupSettingsProblems,
  cupWinners,
  dropGame,
  gameFits,
  giveWalkover,
  liveSides,
  matchSides,
  nextSides,
  noShow,
  openTables,
  pickGame,
  potByPlace,
  replayMatch,
  replayTable,
  reportTable,
  sideLeft,
  sidePlayed,
  standings,
  stopTable,
  tableStarted,
  waitText,
  type CupEvent,
} from './engine/index.js';
import { allBack, entryBack, entryDue, entryIds, playedOpen, sharePot, unplayedBack } from './entry.js';
import { addEntrant, dropEntrant, joinOpenCup, newCupDoc, newCupId, nextHost, nounOf, openDoors, planStart, seatsOf, setPairs, setRules, setSeeds, startCup, startProblem } from './lobby.js';
import type { CupApp, CupGameEnd, CupPaid, CupRunnerDeps, CupTimes, CupUser } from './model.js';
import { absentAccounts, accountPlaces, appHas, arrangeSeats, connectedAt, CUP_SEEN_MS, finishedGame, isDuo, isPairs, linkFor, matchConfig, memberOf, missingApp, missingPairs, presentAt, walkedOut } from './rooms.js';
import { CUP_APPLIED_KEEP, CUP_KEEP_MS } from './store.js';
import { CUP_FEED_TEXT, CUP_PUSH_TEXT, CUP_ROOM_TEXT, CUP_TEXT } from './text.js';
import { activeEntrants, cardOf, coreOf, decidedText, inCup, myCounts, nameOf, openNow, outsideView, peopleOf, playerName, viewOf } from './view.js';
import type { CupVoiceInfo } from './voice.js';

export const DEFAULT_CUP_TIMES: CupTimes = {
  autoStartMs: 3_000,
  nextGameMs: 8_000,
  liveGraceMs: 180_000,
  checkMs: 30_000,
  lobbyMs: 86_400_000,
  idleMs: 5 * 86_400_000,
  minuteMs: 60_000,
  startSoonMs: 30_000,
  startLateMs: 30 * 60_000,
  openWaitMs: 15_000,
  openAwayMs: 60_000,
  openOverMs: 30 * 60_000,
};

/** cup:update goes out at most this often per cup (changes in between are sent together) */
const UPDATE_GAP_MS = 300;
/** changes retried after a clash with another write */
const MAX_TRIES = 5;
/** setTimeout's longest wait */
const MAX_WAIT_MS = 2 ** 31 - 1;
/** finished cups kept in memory for their rooms */
const FINISHED_KEEP = 50;
/** a refused start (an old app, a rule of the game) is tried again after this long */
const REFUSED_WAIT_MS = 30_000;
/** the same friend can be invited to a cup again after this long */
const INVITE_GAP_MS = 30_000;
/** a match's missing players can be nudged once this often */
const NUDGE_GAP_MS = 60_000;
/** GET /api/me/cups: finished cups from this many days back, at most this many cups */
const MY_CUPS_DAYS = 30;
const MY_CUPS_MAX = 30;
/** ... and at most this many of my friends' cups */
const FRIEND_CUPS_MAX = 6;
/** open cups: "Ravi wants a game" reaches the same person this often at most */
const CALL_GAP_MS = 10 * 60_000;
/** a cup's timer that found nothing to do, or failed, looks again after this long at the earliest */
const LOOK_AGAIN_MS = 250;
/** entries whose player never got in are looked for at boot and this often */
const ENTRY_SWEEP_MS = 15 * 60_000;

const isOpenCup = (d: CupDoc): boolean => d.settings.format === 'open';

/** a room's game as the cup counts it */
interface PlayedGame {
  /** a finished game's result by account, best first (null: it ended early) */
  places: string[][] | null;
  /** an early end: who wasn't there */
  absent: string[];
  at: number;
  sec: number;
  /** who walked out of it before its end */
  quit: string[];
}

/** one change to a cup and what to do once it is saved */
export class CupTx {
  /** nothing changed: no write */
  skip = false;
  readonly after: (() => void)[] = [];
  /** notes for match rooms once saved, by room code */
  readonly notes = new Map<string, string>();
}

/** a table's key in the runner's maps */
export const tableKey = (cupId: string, matchId: string, board: number) => `${cupId}:${matchId}:${board}`;

export class CupRunner {
  readonly times: CupTimes;
  /** crypto randomness for draws, coins and surprise games */
  readonly rand = (n: number): number => (n <= 1 ? 0 : randomInt(n));
  /** cups in the lobby or running, as last saved */
  private readonly cups = new Map<string, CupDoc>();
  /** cups that finished lately (their rooms still show the result) */
  private readonly finished = new Map<string, CupDoc>();
  private readonly queues = new Map<string, Promise<unknown>>();
  /** changes queued per cup (room checks wait for them) */
  private readonly pendingOps = new Map<string, number>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private frozen = false;
  private bootAt = Date.now();
  private readonly cupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly roomTimers = new Map<string, { kind: 'auto' | 'next'; timer: ReturnType<typeof setTimeout> }>();
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastFlush = new Map<string, number>();
  private readonly dirty = new Map<string, CupDoc>();
  /** the last cup:mine counts sent to each account */
  private readonly mineSent = new Map<string, string>();
  /** live tables whose room went missing (or stopped playing), since when */
  private readonly lost = new Map<string, number>();
  /** games started at a table that the cup hasn't recorded yet, by table key */
  private readonly starting = new Map<string, string>();
  /** when each room's next game starts (series, replays, deciders) */
  private readonly nextGame = new Map<string, number>();
  private readonly tableLocks = new Map<string, Promise<unknown>>();
  private readonly roomSoon = new Set<string>();
  private roomSoonTimer: ReturnType<typeof setTimeout> | null = null;
  /** players whose app can't play their match's game, by account */
  private readonly noApp = new Set<string>();
  /** cups a room pointed at that the database doesn't have */
  private readonly unknown = new Set<string>();
  /** cups being read from the database */
  private readonly loading = new Map<string, Promise<CupDoc | null>>();
  /** the note a room's game stops with (the host's replay or walkover), by room code */
  private readonly stopNotes = new Map<string, string>();
  /** rooms whose start was refused: the next try waits until then */
  private readonly noStartUntil = new Map<string, number>();
  /** cups whose prizes are being paid right now */
  private readonly paying = new Set<string>();
  /** cups whose entries are being settled right now (their prizes wait for it) */
  private readonly settling = new Map<string, Promise<void>>();
  private sweptAt = 0;
  private readonly nudgedAt = new Map<string, number>();
  private readonly invitedAt = new Map<string, number>();
  /** open cups: when someone last heard "Ravi wants a game", and since when a waiting player is offline (by cup and account) */
  private readonly calledAt = new Map<string, number>();
  private readonly offSince = new Map<string, number>();
  /** create, join and invite per account in the last minute */
  private readonly hits = new Map<string, number[]>();
  private checkTimer: ReturnType<typeof setInterval> | null = null;

  constructor(readonly deps: CupRunnerDeps) {
    this.times = { ...DEFAULT_CUP_TIMES, ...deps.times };
  }

  /** a running cup in memory (null: lobby, finished or unknown) */
  cup(id: string): CupDoc | null {
    return this.cups.get(id) ?? null;
  }

  /** what cup voice needs: the host and the players' accounts (null: not opened on this server) */
  voiceInfo(id: string): CupVoiceInfo | null {
    const d = this.doc(id);
    return d ? { hostId: d.hostId, players: [...d.entrantIds], saved: d.voice ? { watchTalk: d.voice.watchTalk, muted: [...d.voice.muted] } : undefined } : null;
  }

  /** keeps the host's cup voice switches with the cup, so a restart keeps them */
  async saveVoice(id: string, voice: { watchTalk: boolean; muted: string[] }): Promise<void> {
    await this.mutate(id, (d) => {
      d.voice = { watchTalk: voice.watchTalk, muted: [...voice.muted] };
    });
  }

  /** saves and broadcasts still running, for a clean shutdown */
  pending(): Promise<unknown>[] {
    return [...this.inFlight];
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.inFlight.add(p);
    const done = () => void this.inFlight.delete(p);
    p.then(done, done);
    return p;
  }

  /** shutdown: no more changes, timers stop (the next server carries on from what was saved) */
  freeze(): void {
    this.frozen = true;
    for (const t of this.cupTimers.values()) clearTimeout(t);
    for (const t of this.roomTimers.values()) clearTimeout(t.timer);
    for (const t of this.flushTimers.values()) clearTimeout(t);
    if (this.roomSoonTimer) clearTimeout(this.roomSoonTimer);
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.cupTimers.clear();
    this.roomTimers.clear();
    this.flushTimers.clear();
    this.roomSoonTimer = null;
    this.checkTimer = null;
  }

  close(): void {
    this.freeze();
  }

  /** a per-minute allowance for create, join and invite */
  limit(userId: string, max = 20): void {
    const now = Date.now();
    const log = (this.hits.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (log.length >= max) throw new GameError(CUP_TEXT.tooFast);
    log.push(now);
    this.hits.set(userId, log);
    if (this.hits.size > 5_000) for (const [k, v] of this.hits) if (v.every((t) => now - t >= 60_000)) this.hits.delete(k);
  }

  /** runs one cup's changes one at a time */
  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(id) ?? Promise.resolve();
    this.pendingOps.set(id, (this.pendingOps.get(id) ?? 0) + 1);
    const run = before.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(id, tail);
    void tail.then(() => {
      const left = (this.pendingOps.get(id) ?? 1) - 1;
      if (left > 0) this.pendingOps.set(id, left);
      else {
        this.pendingOps.delete(id);
        if (this.queues.get(id) === tail) this.queues.delete(id);
        this.roomsOf(id);
      }
    });
    return run;
  }

  /** changes are queued on this cup */
  busy(id: string): boolean {
    return (this.pendingOps.get(id) ?? 0) > 0;
  }

  /**
   * changes a cup: fn works on a copy (re-run on a fresh read after a clash with another write); the copy counts only once saved,
   * then its after-steps run once, followers get the update and timers follow
   */
  mutate<T>(id: string, fn: (d: CupDoc, tx: CupTx) => T): Promise<T> {
    if (this.frozen) return Promise.reject(new GameError(SERVER_RESTART_TEXT.en));
    return this.queue(id, async () => {
      for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
        if (this.frozen) throw new GameError(SERVER_RESTART_TEXT.en);
        const base = attempt === 0 ? (this.cups.get(id) ?? (await this.deps.store.load(id))) : await this.deps.store.load(id);
        if (!base) throw new GameError(CUP_TEXT.notFound);
        const d = structuredClone(base);
        const tx = new CupTx();
        const out = fn(d, tx);
        if (tx.skip) {
          if (attempt > 0) this.keep(base);
          return out;
        }
        d.updatedAt = new Date();
        d.nextAt = this.dueAt(d);
        if (!(await this.track(this.deps.store.save(d)))) continue;
        d.rev++;
        this.commit(d, base, tx);
        return out;
      }
      throw new GameError(CUP_TEXT.busy);
    });
  }

  /** a fresher copy read after a clash becomes the one in memory (a finished cup is kept a while for its rooms) */
  private keep(d: CupDoc): void {
    if (d.status === 'lobby' || d.status === 'running') {
      this.cups.set(d._id, d);
      return;
    }
    this.cups.delete(d._id);
    this.finished.delete(d._id);
    this.finished.set(d._id, d);
    if (this.finished.size > FINISHED_KEEP) this.finished.delete(this.finished.keys().next().value!);
  }

  /** a cup in memory: unfinished, or finished lately */
  private doc(id: string): CupDoc | null {
    return this.cups.get(id) ?? this.finished.get(id) ?? null;
  }

  /** a saved change counts: kept in memory (unfinished cups only), after-steps run, followers and rooms hear, timers follow */
  private commit(d: CupDoc, base: CupDoc, tx: CupTx): void {
    this.keep(d);
    for (const f of tx.after) {
      try {
        f();
      } catch (err) {
        console.error('[cups] after a change:', err);
      }
    }
    if (d.settle?.length) this.settleSoon(d._id);
    for (const [code, text] of tx.notes) {
      const room = this.deps.rooms.peek(code);
      if (room?.cupMatch?.cupId === d._id) this.deps.ops.publish(room, [room.note('room', text)]);
    }
    this.broadcast(d);
    for (const id of new Set([...base.entrantIds, ...d.entrantIds])) this.sendMine(id);
    this.armCup(d);
    this.roomsOfDoc(d);
  }

  /** the full view for followers (who is online and seated at each table worked out now) */
  viewOf(d: CupDoc): CupView {
    return viewOf(
      d,
      (id) => this.deps.presence.isOnline(id),
      (t) => this.hereAt(d, t),
    );
  }

  /** a table's room while it is open and still this cup's (a closed room's code can come back for another room) */
  private roomOf(d: CupDoc, t: CupTable): Room | null {
    const room = t.room ? this.deps.rooms.peek(t.room) : null;
    return room?.cupMatch?.cupId === d._id ? room : null;
  }

  /** the table's players seated and connected in its room */
  private hereAt(d: CupDoc, t: CupTable): string[] {
    const room = this.roomOf(d, t);
    return room ? t.players.filter((id) => connectedAt(room, id)) : [];
  }

  /**
   * who sits when a waiting table starts now (null: not yet): every player, all connected; a Pair up table, once its first
   * game was played or its time to join ran out, those connected with an app that can play it, when each team has one
   */
  private seatsFor(d: CupDoc, m: CupMatchView, t: CupTable, room: Room): string[] | null {
    const late = isPairs(d, m, t) && (m.games.length > 0 || (m.readyAt !== null && d.settings.turnUpMin > 0 && Date.now() >= m.readyAt + d.settings.turnUpMin * this.times.minuteMs));
    const on = t.players.filter((id) => connectedAt(room, id) && !(late && this.noApp.has(id)));
    if (t.players.length >= 2 && on.length === t.players.length) return on;
    if (!late) return null;
    const core = coreOf(d);
    const sides = [...new Set(t.players.map((a) => accountSide(core, a)))];
    return sides.every((s) => on.some((a) => accountSide(core, a) === s)) ? on : null;
  }

  /** cup:update to everyone following the cup, at most once per UPDATE_GAP_MS (the newest view) */
  private broadcast(d: CupDoc): void {
    this.dirty.set(d._id, d);
    if (this.flushTimers.has(d._id) || this.frozen) return;
    const wait = Math.max(0, (this.lastFlush.get(d._id) ?? 0) + UPDATE_GAP_MS - Date.now());
    const timer = setTimeout(() => this.flush(d._id), wait);
    timer.unref?.();
    this.flushTimers.set(d._id, timer);
  }

  private flush(id: string): void {
    this.flushTimers.delete(id);
    const d = this.dirty.get(id);
    this.dirty.delete(id);
    if (!d) return;
    this.lastFlush.set(id, Date.now());
    if (this.lastFlush.size > 2_000) for (const [k, at] of this.lastFlush) if (Date.now() - at > 60_000) this.lastFlush.delete(k);
    try {
      const view = this.viewOf(d);
      const out = this.outsiders(d);
      if (out.length === 0) this.deps.io.to(`cup:${id}`).emit('cup:update', view);
      else {
        // followers who aren't in the cup don't hear who is online
        this.deps.io.to(`cup:${id}`).except(out).emit('cup:update', view);
        this.deps.io.to(out).emit('cup:update', outsideView(view));
      }
    } catch (err) {
      console.error('[cups] could not send an update:', err);
    }
  }

  /** connections following the cup whose account isn't in it (not its host, not an entrant) */
  private outsiders(d: CupDoc): string[] {
    const sockets = this.deps.io.sockets;
    const out: string[] = [];
    // a runner without a live socket server has no followers
    if (!sockets) return out;
    for (const sid of sockets.adapter.rooms.get(`cup:${d._id}`) ?? []) {
      const user = sockets.sockets.get(sid)?.data.user as { id?: string } | undefined;
      if (!inCup(d, user?.id)) out.push(sid);
    }
    return out;
  }

  /** cup:mine to an account's open apps when its ready matches or lobby cups change */
  private sendMine(userId: string): void {
    const sockets = this.deps.presence.socketsOf(userId);
    if (sockets.length === 0) {
      this.mineSent.delete(userId);
      return;
    }
    const counts: CupMineEvent = { ready: 0, lobby: 0 };
    for (const d of this.cups.values()) {
      if (!d.entrantIds.includes(userId)) continue;
      const c = myCounts(d, userId);
      counts.ready += c.ready;
      counts.lobby += c.lobby;
    }
    const key = `${counts.ready}:${counts.lobby}`;
    if (this.mineSent.get(userId) === key) return;
    this.mineSent.set(userId, key);
    for (const sid of sockets) this.deps.io.to(sid).emit('cup:mine', counts);
  }

  /** a lobby nobody started ends this long after it was made (or after its start time) */
  private lobbyEnd(d: CupDoc): number {
    return Math.max(d.createdAt, d.settings.startAt ?? 0) + this.times.lobbyMs;
  }

  /** when the cup next has work due: the lobby's or a quiet cup's end, its start and reminder, an open cup's closing and next table, a match's time to join */
  private dueAt(d: CupDoc): number | null {
    const at: number[] = [];
    const start = d.settings.startAt ?? null;
    if (start !== null && !d.reminded && (d.status === 'lobby' || openNow(d))) at.push(start - CUPS.remindMin * this.times.minuteMs);
    if (d.status === 'lobby') {
      at.push(this.lobbyEnd(d));
      if (d.goAt) at.push(d.goAt);
    }
    if (d.status === 'running') {
      if (isOpenCup(d)) {
        at.push((d.settings.closeAt ?? d.createdAt) + (d.closing ? this.times.openOverMs : 0));
        if (start !== null && !d.met && !d.closing) at.push(start);
        if (d.seatAt) at.push(d.seatAt);
      } else at.push((d.lastGameAt ?? d.startedAt ?? d.createdAt) + this.times.idleMs);
      for (const m of d.matches) if (this.judged(m)) at.push(m.deadline!);
    }
    return at.length > 0 ? Math.min(...at) : null;
  }

  /** a match whose time to join is judged at its deadline: ready or live with a table still waiting, not paused */
  private judged(m: CupMatchView): boolean {
    return (m.status === 'ready' || m.status === 'live') && m.deadline !== null && !m.hold && m.tables.some((t) => t.status === 'waiting');
  }

  /** the cup's timer for its next due work (least: not before this long) */
  private armCup(d: CupDoc, least = 0): void {
    const old = this.cupTimers.get(d._id);
    if (old) clearTimeout(old);
    this.cupTimers.delete(d._id);
    if (this.frozen || (d.status !== 'lobby' && d.status !== 'running') || d.nextAt === null) return;
    const timer = setTimeout(() => this.tick(d._id), Math.min(MAX_WAIT_MS, Math.max(least, d.nextAt - Date.now())));
    timer.unref?.();
    this.cupTimers.set(d._id, timer);
  }

  /** the cup's due work: re-checked inside the change, so a timer that fires late or twice does nothing wrong */
  private tick(id: string): void {
    this.cupTimers.delete(id);
    if (this.frozen) return;
    this.mutate(id, (d, tx) => this.due(d, tx, Date.now()))
      .catch((err: Error) => {
        if (!(err instanceof GameError)) console.error('[cups] timer:', err);
      })
      .finally(() => {
        const d = this.cups.get(id);
        if (d && !this.cupTimers.has(id)) {
          d.nextAt = this.dueAt(d);
          this.armCup(d, LOOK_AGAIN_MS);
        }
      });
  }

  /** checks the cup's rooms soon (outside the room broadcast that asked) */
  soonRoom(code: string): void {
    if (this.frozen) return;
    this.roomSoon.add(code);
    if (this.roomSoonTimer) return;
    this.roomSoonTimer = setTimeout(() => {
      this.roomSoonTimer = null;
      const codes = [...this.roomSoon];
      this.roomSoon.clear();
      for (const c of codes) this.checkRoom(c);
    }, 0);
    this.roomSoonTimer.unref?.();
  }

  /** every room of a cup is checked soon */
  private roomsOf(id: string): void {
    const d = this.doc(id);
    if (d) this.roomsOfDoc(d);
  }

  private roomsOfDoc(d: CupDoc): void {
    for (const m of d.matches) for (const t of m.tables) if (t.room) this.soonRoom(t.room);
  }

  /** a feed line, newest first */
  feed(d: CupDoc, kind: CupView['feed'][number]['kind'], text: string, match?: string): void {
    d.feed = [{ at: Date.now(), kind, text, ...(match ? { match } : {}) }, ...d.feed].slice(0, CUPS.feedKeep);
  }

  // ---------- match rooms ----------

  /** SocketHooks: a cup match room was broadcast (checked right after, never inside the broadcast) */
  onRoom(room: Room): void {
    if (room.cupMatch) this.soonRoom(room.code);
  }

  /** a match room against its cup: the link follows the cup, games the cup won't count stop, old lobbies close, a full table starts */
  private checkRoom(code: string): void {
    const room = this.deps.rooms.peek(code);
    if (this.frozen || !room?.cupMatch) return;
    safe(room, 'cup room', () => this.checkRoomNow(room));
  }

  private checkRoomNow(room: Room): void {
    const link = room.cupMatch!;
    const d = this.doc(link.cupId);
    if (!d) {
      if (this.unknown.has(link.cupId)) this.dropRoom(room, CUP_ROOM_TEXT.closedEnded);
      else
        void this.load(link.cupId)
          .then(() => this.soonRoom(room.code))
          .catch((err: Error) => console.error('[cups] could not load a cup:', err.message));
      return;
    }
    if (this.busy(d._id)) return;
    if (d.status === 'ended') return this.dropRoom(room, CUP_ROOM_TEXT.closedEnded);
    const m = d.matches.find((x) => x.id === link.matchId);
    // the table this room is on now; once all are done, the last one it played (the decider after its board)
    const t = m && (m.tables.find((x) => x.room === room.code && x.status !== 'done') ?? [...m.tables].reverse().find((x) => x.room === room.code));
    if (!m || !t) return this.dropRoom(room, CUP_ROOM_TEXT.closedMoved);
    const key = tableKey(d._id, m.id, t.board);
    // a game the cup won't count (the match is settled, or the table moved on to another game): stopped
    const counted = room.gameId === t.gameId || room.gameId === this.starting.get(key);
    if (room.phase === 'playing' && (m.status === 'done' || t.status !== 'live' || !counted) && room.gameId !== this.starting.get(key)) {
      this.clearRoomTimer(room.code);
      const note = this.stopNotes.get(room.code) ?? (m.status === 'done' ? CUP_ROOM_TEXT.decided(decidedText(d, m)) : CUP_ROOM_TEXT.noCount);
      this.stopNotes.delete(room.code);
      this.deps.ops.stop(room, note);
      return;
    }
    const fresh = linkFor(d, m, t, this.nextGameAt(room, m, t));
    const changed = JSON.stringify(fresh) !== JSON.stringify(link);
    const notes = changed && fresh.decided && !link.decided ? [room.note('room', CUP_ROOM_TEXT.decided(fresh.decided))] : [];
    if (changed) room.cupMatch = fresh;
    if (m.status === 'done' || d.status !== 'running') {
      this.clearRoomTimer(room.code);
      if (room.phase === 'lobby') return this.deps.ops.close(room, fresh.decided ?? CUP_ROOM_TEXT.closedOver);
      if (changed) this.deps.ops.publish(room, notes);
      return;
    }
    if (changed) this.deps.ops.publish(room, notes);
    this.armRoom(d, room, m, t);
  }

  /** a room its cup no longer plays in: a game on stops, then the room closes (a finished game's screen stays) */
  private dropRoom(room: Room, reason: string): void {
    this.clearRoomTimer(room.code);
    this.nextGame.delete(room.code);
    if (room.phase === 'playing') this.deps.ops.stop(room, CUP_ROOM_TEXT.noCount);
    if (room.phase !== 'over' && this.deps.rooms.isOpen(room)) this.deps.ops.close(room, reason);
  }

  /** reads a cup into memory (a room or request for a cup this server hasn't loaded); one read at a time per cup */
  private load(id: string): Promise<CupDoc | null> {
    const have = this.doc(id);
    if (have) return Promise.resolve(have);
    const reading = this.loading.get(id);
    if (reading) return reading;
    const read = this.deps.store
      .load(id)
      .then((d) => {
        if (!d) {
          this.unknown.add(id);
          return null;
        }
        if (!this.doc(id)) {
          this.keep(d);
          this.armCup(d);
        }
        return this.doc(id);
      })
      .finally(() => this.loading.delete(id));
    this.loading.set(id, read);
    return read;
  }

  /** when a room's next game starts: a table waiting again while its room shows the last game's end */
  private nextGameAt(room: Room, m: CupMatchView, t: CupTable): number | null {
    const open = (m.status === 'ready' || m.status === 'live') && !m.hold && t.status === 'waiting' && room.phase === 'over';
    if (!open) {
      this.nextGame.delete(room.code);
      return null;
    }
    let at = this.nextGame.get(room.code);
    if (at === undefined) {
      at = Date.now() + this.times.nextGameMs;
      this.nextGame.set(room.code, at);
    }
    return at;
  }

  /** a waiting table's room: the next game after a short wait, or (lobby) a countdown once every player is here and connected */
  private armRoom(d: CupDoc, room: Room, m: CupMatchView, t: CupTable): void {
    const code = room.code;
    const timer = this.roomTimers.get(code);
    const open = (m.status === 'ready' || m.status === 'live') && !m.hold && t.status === 'waiting';
    if (!open || room.phase === 'playing') return this.clearRoomTimer(code);
    if (room.phase === 'over') {
      const at = this.nextGame.get(code);
      if (at !== undefined && timer?.kind !== 'next') this.setRoomTimer(code, 'next', at - Date.now(), () => this.nextGameNow(code));
      return;
    }
    const all = this.seatsFor(d, m, t, room) !== null;
    if (!all) {
      if (timer?.kind === 'auto') this.clearRoomTimer(code);
      return;
    }
    if (timer?.kind === 'auto') return;
    // a start that was just refused (an old app, a rule of the game) waits a while before the next try
    const wait = Math.max(this.times.autoStartMs, (this.noStartUntil.get(code) ?? 0) - Date.now());
    this.setRoomTimer(code, 'auto', wait, () => this.startTable(code));
    if (!this.noStartUntil.has(code)) this.deps.ops.publish(room, [room.note('room', CUP_ROOM_TEXT.allHere)]);
  }

  private setRoomTimer(code: string, kind: 'auto' | 'next', ms: number, fn: () => void): void {
    this.clearRoomTimer(code);
    if (this.frozen) return;
    const timer = setTimeout(() => {
      this.roomTimers.delete(code);
      fn();
    }, Math.max(0, ms));
    timer.unref?.();
    this.roomTimers.set(code, { kind, timer });
  }

  private clearRoomTimer(code: string): void {
    const t = this.roomTimers.get(code);
    if (t) clearTimeout(t.timer);
    this.roomTimers.delete(code);
  }

  /** the wait after a game is over: back to the lobby, and straight into the next game when everyone is still here */
  private nextGameNow(code: string): void {
    this.nextGame.delete(code);
    const room = this.deps.rooms.peek(code);
    if (this.frozen || !room?.cupMatch || room.phase !== 'over') return;
    safe(room, 'cup next game', () => {
      room.backToLobby(room.hostId);
      const d = this.cups.get(room.cupMatch!.cupId);
      const m = d?.matches.find((x) => x.id === room.cupMatch!.matchId);
      const t = m?.tables.find((x) => x.room === code && x.status === 'waiting');
      if (d && m && t && this.seatsFor(d, m, t, room)) this.startTable(code);
      else this.deps.ops.publish(room, []);
    });
  }

  /** a game's label at the start ("🏆 Semi-final 1 · Game 2", "🏆 Final · Board 1") */
  private startLabel(m: CupMatchView, t: CupTable): string {
    const parts = [`🏆 ${m.label}`];
    if (t.board === 3) parts.push('Decider');
    else if (t.board > 0) parts.push(`Board ${t.board}`);
    if (m.bestOf > 1 || m.games.length > 0) parts.push(`Game ${m.games.length + 1}`);
    return parts.join(' · ');
  }

  /** starts a full table's game in its room: settings, seats in table order, the game, then the cup records it (or the game stops) */
  private startTable(code: string): void {
    const room = this.deps.rooms.peek(code);
    if (this.frozen || !room?.cupMatch || room.phase !== 'lobby') return;
    const d = this.cups.get(room.cupMatch.cupId);
    if (!d || d.status !== 'running') return;
    if (this.busy(d._id)) return this.soonRoom(code);
    const m = d.matches.find((x) => x.id === room.cupMatch!.matchId);
    const t = m?.tables.find((x) => x.room === code && x.status === 'waiting');
    if (!m || !t || m.hold || !m.game || (m.status !== 'ready' && m.status !== 'live')) return;
    safe(room, 'cup start', () => {
      const seats = this.seatsFor(d, m, t, room);
      if (!seats) return this.deps.ops.publish(room, []);
      const game = m.game!.game;
      const refused = (notes: string[]) => {
        this.noStartUntil.set(code, Date.now() + Math.max(REFUSED_WAIT_MS, this.times.autoStartMs));
        this.deps.ops.publish(room, notes.map((text) => room.note('room', text)));
      };
      if (!this.deps.switches.enabled(game)) {
        // switched off since the match was readied: another game from the list, or the match pauses
        refused([SWITCH_TEXT.disabled(game)]);
        this.repick(d._id, m.id);
        return;
      }
      const old = missingApp(room, seats, game);
      if (old.length > 0) {
        for (const x of old) if (x.userId) this.noApp.add(x.userId);
        return refused(old.map((x) => CUP_ROOM_TEXT.updateApp(x.name, gameName(game))));
      }
      // Pair up: partners sharing a seat need an app that shows it
      const core = coreOf(d);
      const shared = isPairs(d, m, t) && seats.some((a, i) => seats.findIndex((b) => accountSide(core, b) === accountSide(core, a)) !== i);
      const oldPairs = shared ? missingPairs(room, seats) : [];
      if (oldPairs.length > 0) {
        for (const x of oldPairs) if (x.userId) this.noApp.add(x.userId);
        return refused(oldPairs.map((x) => CUP_ROOM_TEXT.updateApp(x.name, 'shared seats')));
      }
      for (const id of seats) this.noApp.delete(id);
      const config = matchConfig(d, m, t, this.deps.switches);
      if (JSON.stringify(room.config) !== JSON.stringify(config)) room.config = config;
      if (game === 'wordhunt') warmDictionary();
      arrangeSeats(room, seats, isDuo(d, m, t));
      if (!room.members.some((x) => x.id === room.hostId)) room.hostId = room.players()[0]?.id ?? '';
      const key = tableKey(d._id, m.id, t.board);
      const started = this.deps.ops.start(room, this.startLabel(m, t));
      if (room.phase !== 'playing') {
        // refused (a rule of the game): the reason shows in the room; the time to join keeps running
        started.catch((err: Error) => refused([err instanceof GameError ? err.message : CUP_ROOM_TEXT.noCount]));
        return;
      }
      this.noStartUntil.delete(code);
      started.catch((err: Error) => console.error('[cups] start:', err.message));
      const gameId = room.gameId;
      this.starting.set(key, gameId);
      this.mutate(d._id, (x) => {
        if (!tableStarted(coreOf(x), m.id, t.board, gameId)) throw new GameError(CUP_TEXT.matchDone);
      })
        .catch(() => {
          const r = this.deps.rooms.peek(code);
          if (r && r.gameId === gameId && r.phase === 'playing') this.deps.ops.stop(r, CUP_ROOM_TEXT.noCount);
        })
        .finally(() => {
          if (this.starting.get(key) === gameId) this.starting.delete(key);
        });
    });
  }

  /** a ready match picks its game again (one was switched off): the next that fits and is on, else it pauses */
  private repick(id: string, matchId: string): void {
    this.mutate(id, (d, tx) => {
      const m = d.matches.find((x) => x.id === matchId);
      if (!m || (m.status !== 'ready' && m.status !== 'live') || m.tables.some((t) => t.status === 'live')) {
        tx.skip = true;
        return;
      }
      this.armReady(d, m, tx, Date.now());
    }).catch((err: Error) => console.error('[cups] new game pick:', err.message));
  }

  /** SocketHooks: a cup room's game ended (before it's saved); it counts only for the game its table is on, once */
  onGame(room: Room, record: GameRecord, how: CupGameEnd): void {
    const link = room.cupMatch;
    const gameId = record.gameId;
    if (!link || !gameId || this.frozen) return;
    this.nextGame.delete(room.code);
    const finished = finishedGame(room, record, how === 'abandoned');
    const at = record.endedAt.getTime();
    const played: PlayedGame = {
      places: finished ? accountPlaces(room, record) : null,
      absent: finished ? [] : absentAccounts(room, record),
      at,
      // seconds by the cup's clock (tests run it faster)
      sec: Math.max(0, Math.round((at - record.startedAt.getTime()) / (this.times.minuteMs / 60))),
      quit: walkedOut(room, record),
    };
    this.mutate(link.cupId, (d, tx) => this.countGame(d, tx, link.matchId, gameId, played)).catch((err: Error) => {
      if (!(err instanceof GameError)) console.error('[cups] could not count a game:', err);
    });
  }

  /** a table's game: a result by account (places) or an early end with who wasn't there (absent) */
  private countGame(d: CupDoc, tx: CupTx, matchId: string, gameId: string, g: PlayedGame): void {
    const m = d.matches.find((x) => x.id === matchId);
    const t = m?.tables.find((x) => x.gameId === gameId);
    if (d.status !== 'running' || d.applied.includes(gameId) || !m || !t || t.status !== 'live' || (m.status !== 'ready' && m.status !== 'live')) {
      tx.skip = true;
      return;
    }
    const core = coreOf(d);
    const events = isOpenCup(d)
      ? this.openResult(d, m, t, gameId, g, tx)
      : g.places
        ? reportTable(core, m.id, t.board, gameId, g.places, this.rand, g.at, { sec: g.sec, quit: g.quit })
        : stopTable(core, m.id, t.board, g.absent, this.rand, g.at);
    d.applied = [...d.applied, gameId].slice(-CUP_APPLIED_KEEP);
    if (g.places) d.lastGameAt = g.at;
    this.absorb(d, events, tx, Date.now());
  }

  /** an open cup's game: one over at once gives no points; when all but one walked out, the one who stayed wins */
  private openResult(d: CupDoc, m: CupMatchView, t: CupTable, gameId: string, g: PlayedGame, tx: CupTx): CupEvent[] {
    const core = coreOf(d);
    const stay = t.players.filter((id) => !g.absent.includes(id));
    const places = g.places ?? (g.absent.length > 0 && stay.length === 1 ? [stay, g.absent] : null);
    if (places ? g.sec < MIN_REWARD_GAME_SEC : stay.length === 0) {
      if (t.room) tx.notes.set(t.room, CUP_ROOM_TEXT.tooShort);
      return dropGame(core, m.id, [], this.rand);
    }
    if (!places) return stopTable(core, m.id, t.board, g.absent, this.rand, g.at);
    return reportTable(core, m.id, t.board, gameId, places, this.rand, g.at, { sec: g.sec, quit: g.places ? g.quit : g.absent });
  }

  /** the engine's events on the cup: feed lines, room notes, matches readied (game, time to join, alerts), the cup's end */
  absorb(d: CupDoc, events: CupEvent[], tx: CupTx, now: number): void {
    const readied: string[] = [];
    const decided: string[] = [];
    for (const e of events) {
      const m = d.matches.find((x) => x.id === ('match' in e ? e.match : ''));
      if (e.kind === 'ready' && !readied.includes(e.match)) readied.push(e.match);
      else if (e.kind === 'decided' && !decided.includes(e.match)) decided.push(e.match);
      else if (e.kind === 'replay' && m) {
        this.feed(d, 'replay', CUP_FEED_TEXT.replay(m.label, e.why), m.id);
        const text = e.why === 'draw' ? CUP_ROOM_TEXT.draw : e.why === 'tie' ? CUP_ROOM_TEXT.tie : e.why === 'stopped' ? CUP_ROOM_TEXT.stopped : CUP_ROOM_TEXT.hostReplay;
        for (const t of m.tables) if (t.room && (e.board === undefined || t.board === e.board)) tx.notes.set(t.room, text);
      } else if (e.kind === 'decider' && m) {
        this.feed(d, 'replay', CUP_FEED_TEXT.decider(m.label), m.id);
        for (const t of m.tables) if (t.room) tx.notes.set(t.room, CUP_ROOM_TEXT.decider);
      } else if (e.kind === 'toss' && m) this.feed(d, 'toss', CUP_FEED_TEXT.toss(m.label, nameOf(d, e.side)), m.id);
    }
    for (const id of decided) {
      const m = d.matches.find((x) => x.id === id);
      if (!m?.result || m.result.how === 'bye') continue;
      this.feed(d, m.result.how === 'walkover' ? 'walkover' : 'result', decidedText(d, m), m.id);
    }
    for (const id of readied) {
      const m = d.matches.find((x) => x.id === id);
      if (m && (m.status === 'ready' || m.status === 'live')) this.armReady(d, m, tx, now);
    }
    // an open cup past its closing time is over once its last game is
    if (d.status === 'running' && d.closing && !d.closed && d.matches.every((m) => m.status === 'done')) closeOpen(coreOf(d), this.rand);
    if (d.status === 'running' && cupOver(coreOf(d))) this.finish(d, tx, now);
  }

  /** a match turned ready (again): its game (switched-off games skipped, none: paused), the time to join, its rooms, alerts */
  private armReady(d: CupDoc, m: CupMatchView, tx: CupTx, now: number): void {
    const first = m.games.length === 0 && m.replays === 0 && !m.stops && m.readyAt === null;
    const pick = pickGame(coreOf(d), m.id, this.rand, (k) => this.deps.switches.enabled(k));
    if (!pick) {
      const off = m.game ?? d.settings.games.list[0];
      m.hold = CUP_TEXT.paused(gameName(off.game));
      this.feed(d, 'ready', CUP_FEED_TEXT.paused(m.label, gameName(off.game)), m.id);
    } else m.hold = null;
    m.readyAt = now;
    m.deadline = !m.hold && d.settings.turnUpMin > 0 ? now + d.settings.turnUpMin * this.times.minuteMs : null;
    this.reuseRooms(d, m);
    if (first && !m.hold) this.feed(d, 'ready', CUP_FEED_TEXT.ready(m.label), m.id);
    if (!m.hold) tx.after.push(() => this.notifyReady(d, m.id, null));
  }

  /** a new table with no room takes a room of the same match its players are already in (a decider, a changed game) */
  private reuseRooms(d: CupDoc, m: CupMatchView): void {
    for (const t of m.tables) {
      if (t.status !== 'waiting' || t.room) continue;
      const taken = new Set(m.tables.filter((x) => x !== t && x.status !== 'done' && x.room).map((x) => x.room));
      let best: { code: string; n: number } | null = null;
      for (const room of this.deps.rooms.all()) {
        const link = room.cupMatch;
        if (!link || link.cupId !== d._id || link.matchId !== m.id || room.phase === 'playing' || taken.has(room.code)) continue;
        const n = t.players.filter((id) => room.members.some((x) => x.userId === id)).length;
        if (n > 0 && (!best || n > best.n)) best = { code: room.code, n };
      }
      if (best) t.room = best.code;
    }
  }

  /** cup:ready to the players at the match's waiting tables (only: these accounts), and a push to those not in its room */
  notifyReady(d: CupDoc, matchId: string, only: string[] | null): number {
    const m = d.matches.find((x) => x.id === matchId);
    if (!m || m.hold || (m.status !== 'ready' && m.status !== 'live')) return 0;
    const ev: CupReadyEvent = { cupId: d._id, code: d.code, name: d.settings.name, match: { id: m.id, label: m.label, game: m.game?.game ?? null }, deadline: m.deadline };
    const wait = d.settings.turnUpMin > 0 ? waitText(d.settings.turnUpMin) : null;
    let n = 0;
    for (const t of m.tables) {
      if (t.status !== 'waiting') continue;
      const room = this.roomOf(d, t);
      for (const id of t.players) {
        if (only && !only.includes(id)) continue;
        n++;
        for (const sid of this.deps.presence.socketsOf(id)) this.deps.io.to(sid).emit('cup:ready', ev);
        if ((room && connectedAt(room, id)) || !this.deps.pushOn()) continue;
        const notice = { title: CUP_PUSH_TEXT.readyTitle(m.label), body: CUP_PUSH_TEXT.readyBody(d.settings.name, wait), url: `/?cup=${d.code}`, tag: `cup-${d._id}` };
        void this.track(this.deps.push(id, notice, d.settings.turnUpMin > 0 ? (d.settings.turnUpMin * this.times.minuteMs) / 1000 : 3_600)).catch((err: Error) =>
          console.error('[cups] push:', err.message),
        );
      }
    }
    return n;
  }

  /** every stage is done: the cup is over; the champion's players get the trophy (once) and everyone still in counts a cup played */
  private finish(d: CupDoc, tx: CupTx, now: number): void {
    d.status = 'done';
    d.endedAt = now;
    d.purgeAt = new Date(now + CUP_KEEP_MS);
    for (const m of d.matches) m.deadline = null;
    if (!d.championId || d.crowned) {
      this.feed(d, 'ended', isOpenCup(d) ? CUP_FEED_TEXT.notEnough : CUP_FEED_TEXT.overNoChampion);
      if (!d.crowned) allBack(d);
      return;
    }
    d.crowned = true;
    const left = d.entrants.filter((e) => e.left).map((e) => e.id);
    d.prizes = [...cupWinners(coreOf(d), left), ...cupFinishers(coreOf(d), left)].map((p) => ({ ...p, state: 'due' as const }));
    if (isOpenCup(d)) unplayedBack(d);
    sharePot(d);
    d.prizeDue = d.prizes.length > 0;
    if (d.prizeDue) tx.after.push(() => this.settlePrizes(d._id));
    this.feed(d, 'champion', CUP_FEED_TEXT.champion(nameOf(d, d.championId)));
    const champs = d.members[d.championId] ?? [d.championId];
    // an open cup counts for those who played in it, whoever else had joined
    const played = isOpenCup(d) ? d.sides.filter((s) => sidePlayed(d, s)) : d.sides;
    const players = activeEntrants(d).map((e) => e.id).filter((id) => !isOpenCup(d) || played.includes(id));
    const kind = cupKindOf(d.settings);
    const size = cupPlayers(played.length, d.settings.teams);
    const wins = championWins(d);
    const trophy = (userId: string): CupTrophy => {
      const partner = d.settings.teams ? champs.find((x) => x !== userId) : undefined;
      return {
        cupId: d._id,
        name: d.settings.name,
        trophy: d.settings.trophy,
        format: d.settings.format,
        sides: played.length,
        teams: d.settings.teams,
        partner: partner ? playerName(d, partner) : null,
        at: now,
        kind,
        tier: cupTier(size, wins),
        players: size,
        wins,
      };
    };
    tx.after.push(() => void this.track(this.deps.store.crown(players, champs, trophy)).catch((err: Error) => console.error('[cups] could not give the trophy:', err.message)));
  }

  /** pays a finished cup's prizes in the background; what fails is tried again on the regular check */
  private settlePrizes(id: string): void {
    if (this.frozen || this.paying.has(id)) return;
    this.paying.add(id);
    void this.track(this.payPrizes(id))
      .catch((err: Error) => console.error('[cups] could not pay the prizes:', err.message))
      .finally(() => this.paying.delete(id));
  }

  private async payPrizes(id: string): Promise<void> {
    // the entries first: cup:prize tells the winner's part of them too
    await this.settleEntries(id);
    const d = await this.load(id);
    if (!d?.prizeDue || !d.prizes) return;
    // someone whose entry couldn't be settled yet waits for it, the others don't
    const waits = new Set(d.settle?.map((s) => s.user));
    const at = new Date(d.endedAt ?? Date.now());
    const states = new Map<string, 'paid' | 'limit' | 'gone'>();
    for (const p of d.prizes) {
      if (p.state !== 'due' || waits.has(p.id)) continue;
      // only a part of the entries, which they have by now: no prize to pay
      const res = p.coins === 0 ? 'paid' : await this.deps.store.payPrize(p.id, id, p.coins, at, p.place === 0).catch((err: Error) => console.error('[cups] could not pay a prize yet:', err.message));
      if (!res) continue;
      states.set(p.id, res === 'already' ? 'paid' : res);
      if (res !== 'paid' && res !== 'limit') continue;
      const ev: CupPrizeEvent = { cupId: id, code: d.code, name: d.settings.name, place: p.place, coins: p.coins, paid: res === 'paid', ...(p.pot ? { pot: p.pot } : {}) };
      const open = this.deps.presence.socketsOf(p.id);
      for (const sid of open) this.deps.io.to(sid).emit('cup:prize', ev);
      const won = (res === 'paid' ? p.coins : 0) + (p.pot ?? 0);
      if (won === 0 || open.length > 0 || !this.deps.pushOn()) continue;
      const notice = { title: CUP_PUSH_TEXT.prizeTitle(won), body: CUP_PUSH_TEXT.prizeBody(d.settings.name, p.place), url: `/?cup=${d.code}`, tag: `cup-prize-${id}` };
      void this.track(this.deps.push(p.id, notice, 86_400)).catch((err: Error) => console.error('[cups] push:', err.message));
    }
    if (states.size === 0 && d.prizes.some((p) => p.state === 'due')) return;
    await this.mutate(id, (x) => {
      x.prizes = x.prizes?.map((p) => ({ ...p, state: states.get(p.id) ?? p.state }));
      x.prizeDue = x.prizes?.some((p) => p.state === 'due') ?? false;
    });
  }

  /** settles a cup's entries on their way out in the background (a run that is on takes new ones too); what fails is tried again on the regular check */
  private settleSoon(id: string): void {
    if (this.frozen || this.settling.has(id)) return;
    this.settleEntries(id).catch((err: Error) => console.error('[cups] could not settle the entries:', err.message));
  }

  /** the run settling this cup's entries: the one that is on, else a new one */
  private settleEntries(id: string): Promise<void> {
    const on = this.settling.get(id);
    if (on) return on;
    const run = this.track(this.settleAll(id));
    this.settling.set(id, run);
    return run;
  }

  /** each entry is settled (once, guarded on the account), then taken off the cup's list, until none are left that weren't tried */
  private async settleAll(id: string): Promise<void> {
    const tried = new Set<string>();
    try {
      for (;;) {
        const d = await this.load(id);
        const list = (d?.settle ?? []).filter((s) => !tried.has(s.entry));
        if (!d || this.frozen || list.length === 0) return;
        const got = await Promise.allSettled(list.map((s) => this.deps.store.settleEntry(s.user, s.entry, s.coins, s.back ? 'cup_entry' : 'cup_pot')));
        const done = new Set<string>();
        for (const [i, s] of list.entries()) {
          tried.add(s.entry);
          const r = got[i];
          if (r.status === 'rejected') {
            console.error('[cups] could not settle an entry:', (r.reason as Error).message);
            continue;
          }
          done.add(s.entry);
          if (r.value && s.back) this.tellBack(d, s.user, s.coins, s.back);
        }
        if (done.size === 0) continue;
        await this.mutate(id, (x) => {
          const rest = (x.settle ?? []).filter((s) => !done.has(s.entry));
          if (rest.length > 0) x.settle = rest;
          else delete x.settle;
        });
      }
    } finally {
      this.settling.delete(id);
    }
  }

  /** cup:entry to every open app of someone whose entry is back on their account */
  private tellBack(d: CupDoc, userId: string, coins: number, why: CupEntryEvent['why']): void {
    const ev: CupEntryEvent = { cupId: d._id, code: d.code, name: d.settings.name, coins, why };
    for (const sid of this.deps.presence.socketsOf(userId)) this.deps.io.to(sid).emit('cup:entry', ev);
  }

  /** takes what coming in costs (0: nothing), then lets them in; an entry that didn't get them in goes back. Never inside a change to the cup: that can run twice */
  private async payIn(userId: string, cup: string, coins: number, host: boolean, enter: (paid: CupPaid | null) => Promise<CupDoc>): Promise<CupDoc> {
    if (coins === 0) return enter(null);
    this.assertOpen();
    // like the shop: coins may already be lost in the game they're in
    if (this.deps.rooms.inStakedGame(userId)) throw new GameError(STAKED_GAME_TEXT);
    const entry: CupPaid = { id: newCupId(), coins };
    let taken = true;
    let d: CupDoc | null = null;
    try {
      const { paid, have } = await this.deps.store.payEntry(userId, cup, entry.id, coins);
      taken = paid;
      if (!paid) throw new GameError(CUP_TEXT.entryShort(coins, have, host));
      d = await enter(entry);
      return d;
    } finally {
      if (taken && d?.paid?.[userId]?.id !== entry.id) await this.undoEntry(userId, cup, entry);
    }
  }

  /** an entry that got nobody in goes back, unless the cup as saved has it (a write can land though its answer was lost); if that can't be read now, the sweep does it later */
  private async undoEntry(userId: string, cup: string, entry: CupPaid): Promise<void> {
    try {
      // an empty change first: after it a write still on its way can't land any more, and the copy in memory is the saved one
      const saved = await this.mutate(cup, (d) => d).catch((err: Error) => {
        // no such cup, or this server is stopping
        if (err instanceof GameError) return this.deps.store.load(cup);
        throw err;
      });
      if (saved && entryIds(saved).includes(entry.id)) return;
      await this.deps.store.settleEntry(userId, entry.id, entry.coins);
    } catch (err) {
      console.error('[cups] could not give an entry back yet:', (err as Error).message);
    }
  }

  /** gives back entries no cup knows, in the background, and settles those a cup still owes (also a cup this server never had in memory) */
  private sweep(now = Date.now()): void {
    this.sweptAt = now;
    this.track(this.deps.store.sweepEntries(now, (cup) => this.settleSoon(cup))).catch((err: Error) => console.error('[cups] could not look for lost entries:', err.message));
  }

  /** in the background: cups whose saved copy isn't the one in memory. A deploy's old server plays on after this one started, and a write can land though its answer was lost */
  private catchUp(): void {
    const look = async () => {
      const saved = await this.deps.store.revs();
      for (const id of new Set([...saved.keys(), ...this.cups.keys()])) if (saved.get(id) !== this.cups.get(id)?.rev && !this.busy(id)) await this.reread(id);
    };
    this.track(look()).catch((err: Error) => console.error('[cups] could not look for newer cups:', err.message));
  }

  /** reads a cup again: if the saved one is newer than the copy in memory, it counts from now on */
  private reread(id: string): Promise<void> {
    return this.queue(id, async () => {
      const have = this.doc(id);
      const saved = await this.deps.store.load(id);
      if (!this.frozen && saved && saved.rev > (have?.rev ?? -1)) this.commit(saved, have ?? saved, new CupTx());
    });
  }

  /** the cup ends before a champion (the host, a quiet cup, a lobby nobody started): its rooms close and every entry goes back */
  endCup(d: CupDoc, why: 'host' | 'idle' | 'lobby', tx: CupTx, now: number): void {
    d.status = 'ended';
    d.endedWhy = why;
    d.endedAt = now;
    d.purgeAt = new Date(now + CUP_KEEP_MS);
    for (const m of d.matches) m.deadline = null;
    this.feed(d, 'ended', CUP_FEED_TEXT.ended(why));
    allBack(d);
    const codes = [...new Set(d.matches.flatMap((m) => m.tables.flatMap((t) => (t.room ? [t.room] : []))))];
    tx.after.push(() => {
      for (const code of codes) {
        const room = this.deps.rooms.peek(code);
        if (!room?.cupMatch || room.cupMatch.cupId !== d._id) continue;
        safe(room, 'cup end', () => {
          if (room.phase === 'playing') this.deps.ops.stop(room, why === 'host' ? CUP_ROOM_TEXT.ended : CUP_ROOM_TEXT.noCount);
          if (this.deps.rooms.isOpen(room)) this.deps.ops.close(room, why === 'host' ? CUP_ROOM_TEXT.ended : CUP_ROOM_TEXT.closedEnded);
        });
      }
    });
  }

  /** the timer's work: a lobby starts or ends, an open cup makes tables or closes, a quiet cup ends; matches past their time to join are judged */
  private due(d: CupDoc, tx: CupTx, now: number): void {
    if (d.status === 'lobby') return this.lobbyDue(d, tx, now);
    if (d.status !== 'running') {
      tx.skip = true;
      return;
    }
    if (!isOpenCup(d) && now >= (d.lastGameAt ?? d.startedAt ?? d.createdAt) + this.times.idleMs) return this.endCup(d, 'idle', tx, now);
    let changed = isOpenCup(d) && this.openDue(d, tx, now);
    for (const m of [...d.matches]) if (this.judged(m) && m.deadline! <= now && this.turnUp(d, m, tx, now)) changed = true;
    if (!changed) tx.skip = true;
  }

  /** a lobby's timer: the reminder, the start by itself (at its time, or once enough have joined after it), the end when nobody started it */
  private lobbyDue(d: CupDoc, tx: CupTx, now: number): void {
    if (now >= this.lobbyEnd(d)) return this.endCup(d, 'lobby', tx, now);
    let changed = this.remind(d, tx, now);
    if (d.goAt && now >= d.goAt) {
      changed = true;
      // the server slept through the start time: nobody is here, so the host decides
      const slept = d.goAt === d.settings.startAt && now > d.goAt + this.times.startLateMs;
      d.goAt = null;
      const not = startProblem(d, this.allowed);
      if (slept) this.feed(d, 'time', CUP_FEED_TEXT.late);
      else if (not) this.feed(d, 'time', not.short > 0 ? CUP_FEED_TEXT.waits(not.short) : CUP_FEED_TEXT.cantStart(not.why));
      else this.begin(d, tx, now);
    }
    if (!changed) tx.skip = true;
  }

  /** the lobby starts: the draw, the plan, the first matches ready */
  private begin(d: CupDoc, tx: CupTx, now: number): void {
    const events = startCup(d, this.rand, this.allowed, now);
    d.goAt = null;
    this.feed(d, 'start', CUP_FEED_TEXT.start(d.sides.length, nounOf(d.settings)));
    this.absorb(d, events, tx, now);
  }

  /** CUPS.remindMin minutes before the start (open cups: the meeting time) everyone in the cup hears about it, once */
  private remind(d: CupDoc, tx: CupTx, now: number): boolean {
    const at = d.settings.startAt ?? null;
    if (at === null || d.reminded || now < at - CUPS.remindMin * this.times.minuteMs) return false;
    d.reminded = true;
    if (at > now) tx.after.push(() => this.tellSoon(d, at));
    return true;
  }

  /** cup:soon to everyone in the cup who isn't in a game of it, and a push for a closed app */
  private tellSoon(d: CupDoc, at: number): void {
    const open = isOpenCup(d);
    const ev: CupSoonEvent = { cupId: d._id, code: d.code, name: d.settings.name, at, open };
    const min = Math.max(0, Math.round((at - Date.now()) / 60_000));
    const notice = { title: CUP_PUSH_TEXT.soonTitle(d.settings.name, min), body: CUP_PUSH_TEXT.soonBody(at, open), url: `/?cup=${d.code}`, tag: `cup-soon-${d._id}` };
    const busy = this.playingIn(d);
    for (const e of activeEntrants(d)) if (!busy.has(e.id)) this.tell(e.id, 'cup:soon', ev, notice, 1_800);
  }

  /** an event to an account's open apps, or a notice to its phones when none is open */
  private tell(userId: string, event: string, body: object, notice: { title: string; body: string; url: string; tag: string }, ttlSec: number): void {
    const open = this.deps.presence.socketsOf(userId);
    for (const sid of open) this.deps.io.to(sid).emit(event, body);
    if (open.length > 0 || !this.deps.pushOn()) return;
    void this.track(this.deps.push(userId, notice, ttlSec)).catch((err: Error) => console.error('[cups] push:', err.message));
  }

  // ---------- open cups: people come and go, and whoever is free plays ----------

  /** accounts with a game of this cup ready or on */
  private playingIn(d: CupDoc): Set<string> {
    return new Set(d.matches.filter((m) => m.status !== 'done').flatMap((m) => matchSides(m)));
  }

  /** an open cup's timer: the reminder, the meeting time, a table for those waiting, closing time, and games still on long after it */
  private openDue(d: CupDoc, tx: CupTx, now: number): boolean {
    const end = d.settings.closeAt ?? d.createdAt;
    const at = d.settings.startAt ?? null;
    if (d.closing) {
      if (now < end + this.times.openOverMs) return false;
      const late = d.matches.filter((m) => m.status !== 'done');
      const codes = late.flatMap((m) => m.tables.flatMap((t) => (t.room && t.status === 'live' ? [t.room] : [])));
      tx.after.push(() => codes.forEach((code) => this.stopNotes.set(code, CUP_ROOM_TEXT.timeUp)));
      this.absorb(d, late.flatMap((m) => dropGame(coreOf(d), m.id, [], this.rand)), tx, now);
      return true;
    }
    if (now >= end) {
      d.closing = true;
      d.waiting = [];
      d.seatAt = null;
      unplayedBack(d, this.playingIn(d));
      if (d.matches.some((m) => m.status !== 'done')) this.feed(d, 'time', CUP_FEED_TEXT.closing);
      this.absorb(d, [], tx, now);
      return true;
    }
    let changed = this.remind(d, tx, now);
    if (at !== null && !d.met && now >= at) {
      d.met = changed = true;
      // the server slept through it: nobody is called to a meeting that is long over
      if (now <= at + this.times.startLateMs) {
        this.feed(d, 'time', CUP_FEED_TEXT.meet);
        tx.after.push(() => this.tellSoon(d, at));
      }
    }
    if (d.seatAt && now >= d.seatAt) {
      this.seatOpen(d, tx, now);
      changed = true;
    }
    return changed;
  }

  /** the games the people waiting (and online) can play now, and when the rest are looked at again */
  private nextTables(d: CupDoc, now: number): ReturnType<typeof openTables> {
    const online = (id: string) => this.deps.presence.isOnline(id);
    const line = openNow(d) ? (d.waiting ?? []) : [];
    const busy = this.playingIn(d);
    const alone = !activeEntrants(d).some((e) => online(e.id) && !busy.has(e.id) && !line.some((w) => w.id === e.id));
    const on = line.filter((w) => online(w.id)).map((w) => ({ side: w.id, at: w.at }));
    return openTables(coreOf(d), on, this.rand, { now, patience: this.times.openWaitMs, alone, allowed: this.allowed });
  }

  /** makes those games and sets the timer for the next look */
  private seatOpen(d: CupDoc, tx: CupTx, now: number): void {
    const list = openNow(d) ? (d.waiting ?? []) : [];
    const { games, again } = this.nextTables(d, now);
    const seated = new Set(games.flatMap((g) => g.sides));
    d.waiting = list.filter((w) => !seated.has(w.id));
    d.seatAt = again;
    if (games.length > 0) this.absorb(d, addGames(coreOf(d), games, this.rand), tx, now);
  }

  /** these people are free again and keep the place in the line they had */
  private backInLine(d: CupDoc, ids: string[], since: number): void {
    const line = d.waiting ?? [];
    const back = ids.filter((id) => !line.some((w) => w.id === id) && d.entrants.some((e) => e.id === id && !e.left)).map((id) => ({ id, at: since }));
    if (openNow(d)) d.waiting = [...line, ...back].sort((a, b) => a.at - b.at);
  }

  /** an open cup's game whose time to join ran out: dropped without points, and those who came are first in line again */
  private dropOpen(d: CupDoc, m: CupMatchView, here: string[], away: string[], tx: CupTx, now: number): void {
    this.absorb(d, dropGame(coreOf(d), m.id, away, this.rand), tx, now);
    if (d.status !== 'running') return;
    this.backInLine(d, here, m.readyAt ?? now);
    this.seatOpen(d, tx, now);
  }

  /** out of an open cup while it is on (their own choice, or the host's): a game not started yet is dropped, one that is on is given up */
  private leaveOpen(d: CupDoc, userId: string, tx: CupTx, now: number): void {
    const me = d.entrants.find((e) => e.id === userId)!;
    me.left = true;
    d.waiting = (d.waiting ?? []).filter((w) => w.id !== userId);
    this.passHost(d, userId);
    for (const m of d.matches.filter((x) => x.status === 'ready' && matchSides(x).includes(userId))) {
      const others = matchSides(m).filter((s) => s !== userId);
      this.dropOpen(d, m, others, [userId], tx, now);
    }
    tx.after.push(() => this.forfeitIn(d, userId));
    if (d.status === 'running') this.absorb(d, sideLeft(coreOf(d), userId, this.rand), tx, now);
    if (d.status === 'running' && activeEntrants(d).length === 0) this.endCup(d, 'host', tx, now);
  }

  /** someone wants a game and nobody is free: the others in the cup hear about it, each at most once per CALL_GAP_MS */
  private callOthers(d: CupDoc, from: { id: string; name: string }): void {
    const now = Date.now();
    for (const [k, at] of this.calledAt) if (now - at >= CALL_GAP_MS) this.calledAt.delete(k);
    const ev: CupCallEvent = { cupId: d._id, code: d.code, name: d.settings.name, fromId: from.id, fromName: from.name };
    const notice = { title: CUP_PUSH_TEXT.callTitle(from.name), body: CUP_PUSH_TEXT.callBody(d.settings.name), url: `/?cup=${d.code}`, tag: `cup-call-${d._id}` };
    const busy = this.playingIn(d);
    for (const e of activeEntrants(d)) {
      const key = `${d._id}:${e.id}`;
      if (e.id === from.id || busy.has(e.id) || this.calledAt.has(key)) continue;
      this.calledAt.set(key, now);
      this.tell(e.id, 'cup:call', ev, notice, 600);
    }
  }

  /** open cups on the regular check: people waiting who went offline lose their place after openAwayMs, and those back online get a table */
  private checkWaiting(d: CupDoc, now: number): void {
    const gone: string[] = [];
    for (const w of d.waiting ?? []) {
      const key = `${d._id}:${w.id}`;
      if (this.deps.presence.isOnline(w.id)) {
        this.offSince.delete(key);
        continue;
      }
      const since = this.offSince.get(key) ?? now;
      this.offSince.set(key, since);
      if (now - since < this.times.openAwayMs) continue;
      this.offSince.delete(key);
      gone.push(w.id);
    }
    const next = this.nextTables(d, now);
    // nothing to do: nobody lost their place, no table can be made, and the timer for the next one is set
    if (gone.length === 0 && next.games.length === 0 && (next.again === null || d.seatAt)) return;
    this.mutate(d._id, (x, tx) => {
      x.waiting = (x.waiting ?? []).filter((w) => !gone.includes(w.id));
      this.seatOpen(x, tx, Date.now());
    }).catch((err: Error) => console.error('[cups] waiting players:', err.message));
  }

  /** cup:queue: I want a game now (or not any more); a table is made as soon as enough people are free */
  async wantGame(userId: string, id: string, on: boolean): Promise<CupView> {
    this.assertOpen();
    this.limit(userId, 40);
    const cup = await this.mutate(id, (d, tx) => {
      if (!isOpenCup(d)) throw new GameError(CUP_TEXT.openOnly);
      if (d.status !== 'running') throw new GameError(CUP_TEXT.over);
      const me = d.entrants.find((e) => e.id === userId && !e.left);
      if (!me) throw new GameError(CUP_TEXT.notIn);
      const now = Date.now();
      const line = d.waiting ?? [];
      if (line.some((w) => w.id === userId) === on) {
        tx.skip = true;
        return d;
      }
      if (!on) d.waiting = line.filter((w) => w.id !== userId);
      else {
        if (d.closing) throw new GameError(CUP_TEXT.closed);
        if (this.playingIn(d).has(userId)) throw new GameError(CUP_TEXT.haveGame);
        if ((standings(coreOf(d), 'league').find((r) => r.side === userId)?.played ?? 0) >= CUPS.openMax) throw new GameError(CUP_TEXT.mostGames);
        d.waiting = [...line, { id: userId, at: now }];
      }
      this.seatOpen(d, tx, now);
      // nobody else is free: the others hear that someone wants a game
      if (on && d.seatAt === null && d.waiting.some((w) => w.id === userId)) tx.after.push(() => this.callOthers(d, me));
      return d;
    });
    return this.viewOf(this.doc(id) ?? cup);
  }

  /** sides at a match's waiting tables: here (every player seated, and connected or seen in the last minute; Pair up: one of the team) or away; busy: an away player is playing another cup's match */
  private judge(d: CupDoc, m: CupMatchView, now: number): { here: string[]; away: string[]; busy: boolean } {
    const core = coreOf(d);
    const waiting = m.tables.filter((t) => t.status === 'waiting');
    // Pair up: one partner here can play the team's seat alone
    const shared = waiting.some((t) => isPairs(d, m, t));
    const isHere = (t: CupTable, a: string) => {
      const room = this.roomOf(d, t);
      return !!room && presentAt(room, a, now) && !this.noApp.has(a);
    };
    const here: string[] = [];
    const away: string[] = [];
    let busy = false;
    for (const side of nextSides(core, m)) {
      const seats = waiting.flatMap((t) => t.players.filter((a) => accountSide(core, a) === side).map((a) => ({ t, a })));
      const missing = seats.filter(({ t, a }) => !isHere(t, a));
      const gone = shared ? seats.length > 0 && missing.length === seats.length : missing.length > 0;
      (gone ? away : here).push(side);
      if (gone && missing.some(({ a }) => this.liveElsewhere(a, d._id, m.id))) busy = true;
    }
    return { here, away, busy };
  }

  /**
   * a match's time to join ran out: two or more sides here, the others lose this match and those here play; one here, it wins;
   * none: void (points tables) or the host decides (knockouts). A player still in another cup's match holds the clock
   */
  private turnUp(d: CupDoc, m: CupMatchView, tx: CupTx, now: number): boolean {
    const { here, away, busy } = this.judge(d, m, now);
    // an open cup doesn't wait: two or more here play on if a game fits them, else the game is dropped
    if (isOpenCup(d) && away.length > 0) {
      const fits = here.length >= 2 && d.settings.games.list.some((p) => this.allowed(p.game) && gameFits(p, here.length, false));
      if (!fits) {
        this.dropOpen(d, m, here, away, tx, now);
        return true;
      }
    } else if (busy) {
      m.deadline = now + Math.min(Math.max(1, d.settings.turnUpMin), 5) * this.times.minuteMs;
      return true;
    }
    const soon = now + Math.max(CUP_SEEN_MS, this.times.autoStartMs * 3);
    if (away.length === 0) {
      // everyone is here but no game started yet: looked at again shortly
      m.deadline = soon;
      for (const t of m.tables) if (t.room && t.status === 'waiting') tx.after.push(() => this.soonRoom(t.room!));
      return true;
    }
    if (here.length === 0 && m.advance > 0) {
      m.deadline = null;
      this.feed(d, 'walkover', CUP_FEED_TEXT.nobody(m.label), m.id);
      return true;
    }
    this.absorb(d, noShow(coreOf(d), m.id, away, this.rand), tx, now);
    // those here play now: their tables start as soon as everyone left in them is connected
    if ((m.status === 'ready' || m.status === 'live') && m.deadline !== null && m.deadline <= now) m.deadline = soon;
    for (const t of m.tables) if (t.room && t.status === 'waiting') tx.after.push(() => this.startSoon(t.room!));
    return true;
  }

  /** an account is playing a live table of another cup match right now */
  private liveElsewhere(accountId: string, cupId: string, matchId: string): boolean {
    for (const d of this.cups.values()) {
      if (d.status !== 'running') continue;
      for (const m of d.matches) {
        if (m.status !== 'live' || (d._id === cupId && m.id === matchId)) continue;
        if (m.tables.some((t) => t.status === 'live' && t.players.includes(accountId))) return true;
      }
    }
    return false;
  }

  // ---------- boot and the regular check ----------

  /** loads every unfinished cup, moves deadlines due during the restart's grace, re-arms timers, starts the regular check */
  async boot(): Promise<void> {
    this.bootAt = Date.now();
    if (!this.frozen && !this.checkTimer) {
      this.checkTimer = setInterval(() => void this.check().catch((err: Error) => console.error('[cups] check:', err)), this.times.checkMs);
      this.checkTimer.unref?.();
    }
    // prizes a restart cut short
    for (const d of await this.deps.store.prizeDue()) this.settlePrizes(d._id);
    const docs = await this.deps.store.unfinished();
    for (const d of docs) if (!this.doc(d._id)) this.keep(d);
    const soon = this.bootAt + this.times.liveGraceMs;
    for (const d of [...this.cups.values()]) {
      for (const m of d.matches) for (const t of m.tables) if (t.status === 'live') this.lost.set(tableKey(d._id, m.id, t.board), this.bootAt);
      const early = d.status === 'running' && d.matches.some((m) => this.judged(m) && m.deadline! < soon);
      if (!early) {
        this.armCup(d);
        continue;
      }
      this.mutate(d._id, (x) => {
        for (const m of x.matches) if (this.judged(m) && m.deadline! < soon) m.deadline = soon;
      }).catch((err: Error) => console.error('[cups] boot:', err.message));
    }
    // entries a restart cut short: on their way out, or paid by someone who never got in
    for (const d of await this.deps.store.settleDue()) this.settleSoon(d._id);
    this.sweep();
  }

  /** live tables whose room is gone (or no longer playing) for liveGraceMs go back to waiting, or count the result left in the room; paused matches whose game is back */
  async check(now = Date.now()): Promise<void> {
    if (this.frozen) return;
    for (const d of this.finished.values()) if (d.prizeDue) this.settlePrizes(d._id);
    for (const d of [...this.finished.values(), ...this.cups.values()]) if (d.settle?.length) this.settleSoon(d._id);
    if (now - this.sweptAt >= ENTRY_SWEEP_MS) this.sweep(now);
    this.catchUp();
    for (const d of [...this.cups.values()]) {
      if (d.status !== 'running' || this.busy(d._id)) continue;
      if (openNow(d) && d.waiting?.length) this.checkWaiting(d, now);
      for (const m of d.matches) {
        if (m.status !== 'ready' && m.status !== 'live') continue;
        if (m.hold && this.canUnhold(d, m)) this.unhold(d._id, m.id);
        // a game switched off since the match was readied: the next one that fits, else it pauses
        else if (!m.hold && m.game && !this.deps.switches.enabled(m.game.game) && m.tables.every((t) => t.status !== 'live')) this.repick(d._id, m.id);
        for (const t of m.tables) {
          const key = tableKey(d._id, m.id, t.board);
          const room = this.roomOf(d, t);
          if (t.status !== 'live' || (room?.phase === 'playing' && (room.gameId === t.gameId || room.gameId === this.starting.get(key)))) {
            this.lost.delete(key);
            continue;
          }
          const since = this.lost.get(key) ?? now;
          this.lost.set(key, since);
          if (now - since < this.times.liveGraceMs) continue;
          this.lost.delete(key);
          if (room && room.phase === 'over' && room.table && room.gameId === t.gameId && !d.applied.includes(t.gameId ?? '')) {
            // the result is still in the room: counted now
            const record = room.snapshot(room.table.aborted ? 'ended_early' : 'finished');
            if (record) this.onGame(room, record, 'finished');
            continue;
          }
          this.mutate(d._id, (x, tx) => {
            const xm = x.matches.find((y) => y.id === m.id);
            const xt = xm?.tables.find((y) => y.board === t.board);
            if (!xm || !xt || xt.status !== 'live' || xt.gameId !== t.gameId) {
              tx.skip = true;
              return;
            }
            this.absorb(x, replayTable(coreOf(x), m.id, t.board, 'stopped', this.rand), tx, Date.now());
          }).catch((err: Error) => console.error('[cups] lost table:', err.message));
        }
      }
    }
  }

  /** a paused match has a fitting game switched on again */
  private canUnhold(d: CupDoc, m: CupMatchView): boolean {
    const k = nextSides(coreOf(d), m).length;
    return d.settings.games.list.some((p) => this.deps.switches.enabled(p.game) && gameFits(p, k, d.settings.teams));
  }

  private unhold(id: string, matchId: string): void {
    this.mutate(id, (d, tx) => {
      const m = d.matches.find((x) => x.id === matchId);
      if (!m?.hold || (m.status !== 'ready' && m.status !== 'live')) {
        tx.skip = true;
        return;
      }
      this.armReady(d, m, tx, Date.now());
      if (m.hold) tx.skip = true;
    }).catch((err: Error) => console.error('[cups] unpause:', err.message));
  }

  // ---------- what players and hosts do (socket events) ----------

  private readonly allowed = (k: GameKind): boolean => this.deps.switches.enabled(k);

  private assertOpen(): void {
    if (this.frozen) throw new GameError(SERVER_RESTART_TEXT.en);
  }

  private assertNoMaintenance(): void {
    if (this.deps.switches.maintenanceOn) throw new GameError(SWITCH_TEXT.maintenance);
  }

  private hostLobby(d: CupDoc, userId: string): void {
    if (d.hostId !== userId) throw new GameError(CUP_TEXT.hostOnly);
    if (d.status !== 'lobby') throw new GameError(CUP_TEXT.started);
  }

  /** a cup by its code: in memory, else from the database (null: none) */
  async byCode(code: string): Promise<CupDoc | null> {
    for (const d of this.cups.values()) if (d.code === code) return d;
    for (const d of this.finished.values()) if (d.code === code) return d;
    const found = await this.deps.store.byCode(code);
    if (!found) return null;
    if (!this.doc(found._id)) {
      this.keep(found);
      this.armCup(found);
    }
    return this.doc(found._id);
  }

  private async needCode(code: string): Promise<CupDoc> {
    const d = await this.byCode(code);
    if (!d) throw new GameError(CUP_TEXT.notFound);
    return d;
  }

  /** cup:create: a new lobby with the creator in it, who pays the entry they ask */
  async create(user: CupUser, settings: CupSettings): Promise<CupView> {
    this.assertOpen();
    this.assertNoMaintenance();
    this.limit(user.id);
    const now = Date.now();
    const problems = [...cupSettingsProblems(settings, null, this.allowed), ...cupTimeProblems(settings, now, undefined, this.times.minuteMs)];
    const entry = settings.entry ?? 0;
    const most = this.deps.switches.prices().cupEntryMax;
    if (entry > most) problems.push(most > 0 ? CUP_TEXT.entryMax(most) : CUP_TEXT.entryOff);
    if (problems.length > 0) throw new GameError(problems[0]);
    const counts = await this.deps.store.counts(user.id);
    if (counts.host >= CUPS.hostLimit) throw new GameError(CUP_TEXT.hostLimit);
    if (counts.member >= CUPS.memberLimit) throw new GameError(CUP_TEXT.memberLimit);
    const id = newCupId();
    const doc = await this.track(
      this.payIn(user.id, id, entry, true, (paid) =>
        this.deps.store.insert((code) => {
          const d = newCupDoc(id, code, user, settings, now);
          if (paid) d.paid = { [user.id]: paid };
          if (isOpenCup(d)) {
            openDoors(d, this.rand, now);
            this.feed(d, 'start', CUP_FEED_TEXT.open(settings.closeAt!));
          }
          planStart(d, now, this.times, this.allowed);
          // made less than the reminder's time ahead: everyone just heard the time
          d.reminded = (settings.startAt ?? Infinity) - now <= CUPS.remindMin * this.times.minuteMs;
          d.nextAt = this.dueAt(d);
          return d;
        }),
      ),
    );
    this.keep(doc);
    this.armCup(doc);
    this.sendMine(user.id);
    void this.track(this.tellFriends(doc)).catch((err: Error) => console.error('[cups] friends:', err.message));
    return this.viewOf(doc);
  }

  /** cup:friends to the host's friends with the app open: their Home asks for the cups they can join */
  private async tellFriends(d: CupDoc): Promise<void> {
    if (d.settings.findable === false) return;
    for (const id of await this.deps.friendIdsOf(d.hostId)) for (const sid of this.deps.presence.socketsOf(id)) this.deps.io.to(sid).emit('cup:friends', { cupId: d._id });
  }

  /** cup:open: the cup as it is now */
  async open(code: string): Promise<CupView> {
    return this.viewOf(await this.needCode(code));
  }

  /** why an account can't come into a cup now (null: it can): it started or is over, it's full, or the host took them out */
  private joinProblem(d: CupDoc, userId: string): string | null {
    if (d.status !== 'lobby' && !openNow(d)) return d.status !== 'running' ? CUP_TEXT.over : isOpenCup(d) ? CUP_TEXT.closed : CUP_TEXT.started;
    if (d.removed?.includes(userId)) return CUP_TEXT.removed;
    const taken = isOpenCup(d) ? d.sides.filter((s) => s !== userId).length : activeEntrants(d).length;
    return taken >= seatsOf(d.settings) ? CUP_TEXT.full : null;
  }

  /** cup:join: into the lobby while there is room, or into an open cup any time until it closes; shown: the entry their app showed */
  async join(user: CupUser, code: string, shown = 0): Promise<CupView> {
    this.assertOpen();
    this.assertNoMaintenance();
    this.limit(user.id);
    // one tap at a time per player, so a second one finds them in and pays nothing
    return this.lockTable(`join:${code}:${user.id}`, () => this.comeIn(user, code, shown));
  }

  private async comeIn(user: CupUser, code: string, shown: number): Promise<CupView> {
    let found = await this.needCode(code);
    // about to pay: the saved cup decides, another server may have let them in already
    if (entryDue(found, user.id) > 0) {
      await this.reread(found._id);
      found = this.doc(found._id) ?? found;
    }
    if (found.entrants.some((e) => e.id === user.id && !e.left)) return this.viewOf(found);
    const no = this.joinProblem(found, user.id);
    if (no) throw new GameError(no);
    if ((await this.deps.store.counts(user.id)).member >= CUPS.memberLimit) throw new GameError(CUP_TEXT.memberLimit);
    const entry = entryDue(found, user.id);
    if (entry > shown) throw new GameError(CUP_TEXT.entryShown(entry));
    const enter = (paid: CupPaid | null) =>
      this.mutate(found._id, (x, tx) => {
        if (x.entrants.some((e) => e.id === user.id && !e.left)) {
          tx.skip = true;
          return x;
        }
        const why = this.joinProblem(x, user.id);
        if (why) throw new GameError(why);
        // their earlier entry went back meanwhile: nobody comes in without one
        const owed = entryDue(x, user.id);
        if (owed > (paid?.coins ?? 0)) throw new GameError(CUP_TEXT.busy);
        const now = Date.now();
        if (isOpenCup(x)) {
          joinOpenCup(x, user, now, this.rand);
          this.feed(x, 'join', CUP_FEED_TEXT.joined(user.displayName));
        } else {
          addEntrant(x, user, now);
          planStart(x, now, this.times, this.allowed);
        }
        if (paid && owed > 0) x.paid = { ...x.paid, [user.id]: paid };
        return x;
      });
    const d = await this.track(this.payIn(user.id, found._id, entry, false, enter));
    return this.viewOf(this.doc(found._id) ?? d);
  }

  /** cup:leave: out of the lobby (the host role passes on; the host alone ends it), or out of a running cup (their team too); a game they're in is forfeited. Their entry goes back from a lobby, or from an open cup they haven't played in */
  async leave(userId: string, id: string): Promise<void> {
    await this.mutate(id, (d, tx) => {
      const me = d.entrants.find((e) => e.id === userId && !e.left);
      if (!me) throw new GameError(CUP_TEXT.notIn);
      const now = Date.now();
      if (d.status === 'lobby') {
        entryBack(d, userId, 'left');
        const host = d.hostId === userId ? nextHost(d, userId) : d.hostId;
        if (!host) return this.endCup(d, 'host', tx, now);
        dropEntrant(d, userId);
        planStart(d, now, this.times, this.allowed);
        if (host !== d.hostId) {
          d.hostId = host;
          this.feed(d, 'left', CUP_FEED_TEXT.hostNow(playerName(d, host)));
        }
        return;
      }
      if (d.status !== 'running') throw new GameError(CUP_TEXT.over);
      if (isOpenCup(d)) {
        if (!playedOpen(d, userId)) entryBack(d, userId, 'left');
        this.feed(d, 'left', CUP_FEED_TEXT.left(me.name));
        return this.leaveOpen(d, userId, tx, now);
      }
      me.left = true;
      const side = accountSide(coreOf(d), userId);
      const team = d.settings.teams && side ? d.teams.find((t) => t.id === side) : undefined;
      this.feed(d, 'left', team ? CUP_FEED_TEXT.teamOut(me.name, team.name) : CUP_FEED_TEXT.left(me.name));
      this.passHost(d, userId);
      tx.after.push(() => this.forfeitIn(d, userId));
      this.absorb(d, side ? sideLeft(coreOf(d), side, this.rand) : [], tx, now);
    });
  }

  /** a running cup's host left: the earliest to join who is still in takes over */
  private passHost(d: CupDoc, leaving: string): void {
    const host = d.hostId === leaving ? nextHost(d, leaving) : null;
    if (!host) return;
    d.hostId = host;
    this.feed(d, 'left', CUP_FEED_TEXT.hostNow(playerName(d, host)));
  }

  /** a player who left the cup gives up a game they're playing at one of its tables */
  private forfeitIn(d: CupDoc, userId: string): void {
    for (const m of d.matches) {
      for (const t of m.tables) {
        const room = this.roomOf(d, t);
        const member = room ? memberOf(room, userId) : undefined;
        if (!room || !member || room.phase !== 'playing' || !room.table?.order.includes(member.id) || !room.inPlay(member.id)) continue;
        safe(room, 'cup leave', () => this.deps.ops.forfeit(room, member.id));
      }
    }
  }

  async setSettings(userId: string, id: string, s: CupSettings): Promise<void> {
    await this.mutate(id, (d) => {
      this.hostLobby(d, userId);
      const now = Date.now();
      setRules(d, s, this.allowed, now, this.times.minuteMs);
      planStart(d, now, this.times, this.allowed);
    });
  }

  async setTeams(userId: string, id: string, pairs: [string, string][]): Promise<void> {
    await this.mutate(id, (d) => {
      this.hostLobby(d, userId);
      setPairs(d, pairs);
    });
  }

  async setSeeds(userId: string, id: string, order: string[]): Promise<void> {
    await this.mutate(id, (d) => {
      this.hostLobby(d, userId);
      setSeeds(d, order);
    });
  }

  /** cup:remove (host): someone out of the lobby, or out of an open cup while it is on (they can't come back in); their entry always goes back */
  async remove(userId: string, id: string, entrant: string): Promise<void> {
    await this.mutate(id, (d, tx) => {
      const open = openNow(d);
      if (open && d.hostId !== userId) throw new GameError(CUP_TEXT.hostOnly);
      if (!open) this.hostLobby(d, userId);
      if (entrant === userId) throw new GameError(CUP_TEXT.selfRemove);
      const who = d.entrants.find((e) => e.id === entrant && !e.left);
      if (!who) throw new GameError(CUP_TEXT.notEntrant);
      const now = Date.now();
      entryBack(d, entrant, 'removed');
      if (open) {
        d.removed = [...(d.removed ?? []), entrant];
        this.feed(d, 'left', CUP_FEED_TEXT.removed(who.name));
        return this.leaveOpen(d, entrant, tx, now);
      }
      dropEntrant(d, entrant);
      planStart(d, now, this.times, this.allowed);
    });
  }

  /** cup:start (host): the draw, the plan, the first matches ready */
  async start(userId: string, id: string): Promise<void> {
    this.assertOpen();
    await this.mutate(id, (d, tx) => {
      this.hostLobby(d, userId);
      this.begin(d, tx, Date.now());
    });
  }

  /** cup:host: start now with whoever is here, give the match to a side (or count sides absent), or play the current game again */
  async host(userId: string, id: string, matchId: string, action: 'startNow' | 'walkover' | 'replay', side?: string, absent?: string[]): Promise<void> {
    this.assertOpen();
    await this.mutate(id, (d, tx) => {
      if (d.hostId !== userId) throw new GameError(CUP_TEXT.hostOnly);
      if (d.status !== 'running') throw new GameError(CUP_TEXT.notRunning);
      // an open cup judges its own games: nobody gives points away
      if (isOpenCup(d) && action !== 'replay') throw new GameError(CUP_TEXT.openRuns);
      const m = d.matches.find((x) => x.id === matchId);
      if (!m) throw new GameError(CUP_TEXT.noMatch);
      if (m.status !== 'ready' && m.status !== 'live') throw new GameError(m.status === 'done' ? CUP_TEXT.matchDone : CUP_TEXT.notReady);
      const core = coreOf(d);
      const now = Date.now();
      const mine = accountSide(core, userId);
      const own = !!mine && matchSides(m).includes(mine);
      if (own && action !== 'replay' && m.deadline !== null && now < m.deadline) throw new GameError(CUP_TEXT.ownMatch);
      const playing = m.tables.filter((t) => t.room && t.status === 'live').map((t) => t.room!);
      if (action === 'replay') {
        const events = replayMatch(core, m.id, 'host', this.rand);
        if (events.length === 0) throw new GameError(CUP_TEXT.notReady);
        tx.after.push(() => playing.forEach((code) => this.stopNotes.set(code, CUP_ROOM_TEXT.hostReplay)));
        this.absorb(d, events, tx, now);
        return;
      }
      if (action === 'walkover') {
        const live = liveSides(core, m);
        const out = absent && absent.length > 0 ? absent : null;
        if (out ? out.some((s) => !live.includes(s)) : !side || !live.includes(side)) throw new GameError(CUP_TEXT.notInMatch);
        const events = out ? noShow(core, m.id, out, this.rand) : giveWalkover(core, m.id, side!, this.rand);
        const note = out ? CUP_ROOM_TEXT.noCount : CUP_ROOM_TEXT.hostGave(nameOf(d, side!));
        tx.after.push(() => playing.forEach((code) => this.stopNotes.set(code, note)));
        this.absorb(d, events, tx, now);
        return;
      }
      // start now: whoever is here plays, the others lose this match
      const { here, away } = this.judge(d, m, now);
      if (here.length === 0) throw new GameError(CUP_TEXT.nobodyHere);
      if (away.length > 0) this.absorb(d, noShow(core, m.id, away, this.rand), tx, now);
      for (const t of m.tables) if (t.room && t.status === 'waiting') tx.after.push(() => this.startSoon(t.room!));
    });
  }

  /** a waiting table's room starts as soon as everyone left in it is connected (no countdown when they already are) */
  private startSoon(code: string): void {
    const room = this.deps.rooms.peek(code);
    if (room?.phase === 'over') this.nextGameNow(code);
    else if (room?.phase === 'lobby') this.startTable(code);
  }

  /** cup:end (host): the cup ends now; games on don't count */
  async end(userId: string, id: string): Promise<void> {
    await this.mutate(id, (d, tx) => {
      if (d.hostId !== userId) throw new GameError(CUP_TEXT.hostOnly);
      if (d.status !== 'lobby' && d.status !== 'running') throw new GameError(CUP_TEXT.over);
      this.endCup(d, 'host', tx, Date.now());
    });
  }

  /** cup:again (host of a finished cup): a new lobby with the same rules; everyone still in gets cup:invited; shown: the entry the host's app showed */
  async again(user: CupUser, id: string, shown = 0): Promise<CupView> {
    this.assertOpen();
    // one tap at a time, so a second one gets the cup the first one made and paid for
    return this.lockTable(`again:${id}`, () => this.nextCup(user, id, shown));
  }

  private async nextCup(user: CupUser, id: string, shown: number): Promise<CupView> {
    const old = await this.load(id);
    if (!old) throw new GameError(CUP_TEXT.notFound);
    if (old.hostId !== user.id) throw new GameError(CUP_TEXT.hostOnly);
    if (old.status !== 'done' && old.status !== 'ended') throw new GameError(CUP_TEXT.againState);
    if (old.nextCode) {
      const next = await this.byCode(old.nextCode);
      if (next) return this.viewOf(next);
    }
    // the same entry, at most what the admin allows today
    const entry = Math.min(old.settings.entry ?? 0, this.deps.switches.prices().cupEntryMax);
    if (entry > shown) throw new GameError(CUP_TEXT.entryShown(entry));
    // its times are over: a lobby waits for the host again, an open cup stays open as long as the last one did
    const now = Date.now();
    const long = Math.min(CUPS.openLongest * 60 * this.times.minuteMs, Math.max(CUPS.openShortest * this.times.minuteMs, (old.settings.closeAt ?? 0) - old.createdAt));
    const view = await this.create(user, { ...structuredClone(old.settings), entry, startAt: null, closeAt: isOpenCup(old) ? now + long : null });
    // the new cup is made and paid for: it opens even if the old one can't note it down
    await this.mutate(id, (d) => {
      d.nextCode = view.code;
    }).catch((err: Error) => console.error('[cups] next cup:', err.message));
    const invite: CupInviteEvent = { cupId: view.id, code: view.code, name: view.settings.name, fromId: user.id, fromName: user.displayName, ...(entry > 0 ? { entry } : {}) };
    for (const e of activeEntrants(old)) {
      if (e.id === user.id) continue;
      for (const sid of this.deps.presence.socketsOf(e.id)) this.deps.io.to(sid).emit('cup:invited', invite);
    }
    return view;
  }

  /** cup:invite: a friend gets cup:invited on every open app, or a push when the app is closed (once per 30 s per friend) */
  async invite(user: CupUser, id: string, friendId: string): Promise<{ pushed?: boolean }> {
    this.limit(user.id);
    const d = await this.load(id);
    if (!d) throw new GameError(CUP_TEXT.notFound);
    if (d.status !== 'lobby' && !openNow(d)) throw new GameError(isOpenCup(d) ? CUP_TEXT.closed : CUP_TEXT.started);
    if (!d.entrants.some((e) => e.id === user.id && !e.left)) throw new GameError(CUP_TEXT.notIn);
    if (d.entrants.some((e) => e.id === friendId && !e.left)) throw new GameError(CUP_TEXT.alreadyIn);
    if (friendId === user.id || !(await this.deps.areFriends(user.id, friendId))) throw new GameError(CUP_TEXT.friendsOnly);
    const now = Date.now();
    for (const [k, at] of this.invitedAt) if (now - at >= INVITE_GAP_MS) this.invitedAt.delete(k);
    const pair = `${user.id}:${friendId}`;
    if (this.invitedAt.has(pair)) throw new GameError(CUP_TEXT.invitedJust);
    // 0 for a friend whose entry is still in (they left an open cup)
    const entry = entryDue(d, friendId);
    const ev: CupInviteEvent = { cupId: d._id, code: d.code, name: d.settings.name, fromId: user.id, fromName: user.displayName, ...(entry > 0 ? { entry } : {}) };
    const sockets = this.deps.presence.socketsOf(friendId);
    if (sockets.length > 0) {
      for (const sid of sockets) this.deps.io.to(sid).emit('cup:invited', ev);
      this.invitedAt.set(pair, now);
      return {};
    }
    const on = this.deps.pushOn();
    // 1st place of a full cup: the prize and its part of the entries
    const { maxSides, teams } = d.settings;
    const top = (cupPrizes(maxSides, teams)[0] ?? 0) + (potByPlace((d.settings.entry ?? 0) * seatsOf(d.settings), maxSides, teams)[0] ?? 0);
    const notice = { title: CUP_PUSH_TEXT.inviteTitle(user.displayName), body: CUP_PUSH_TEXT.inviteBody(d.settings.name, top, entry, !!d.paid?.[friendId]), url: `/?cup=${d.code}`, tag: `cup-invite-${d._id}` };
    const sent = on ? await this.track(this.deps.push(friendId, notice, 3_600)) : 0;
    if (sent === 0) throw new GameError(on ? CUP_TEXT.friendOffline : CUP_TEXT.friendOfflineNoPush);
    this.invitedAt.set(pair, now);
    return { pushed: true };
  }

  /** cup:nudge: the match's missing players get their ready alert (and a push) again; once a minute per match */
  nudge(userId: string, id: string, matchId: string): { count: number } {
    const d = this.cups.get(id);
    if (!d || d.status !== 'running') throw new GameError(CUP_TEXT.notRunning);
    const m = d.matches.find((x) => x.id === matchId);
    if (!m || (m.status !== 'ready' && m.status !== 'live')) throw new GameError(CUP_TEXT.notReady);
    if (!m.tables.some((t) => t.players.includes(userId)) && d.hostId !== userId) throw new GameError(CUP_TEXT.notYours);
    const key = `${id}:${matchId}`;
    const now = Date.now();
    if (now - (this.nudgedAt.get(key) ?? -Infinity) < NUDGE_GAP_MS) throw new GameError(CUP_TEXT.nudgedJust);
    const missing = m.tables
      .filter((t) => t.status === 'waiting')
      .flatMap((t) => {
        const room = this.roomOf(d, t);
        return t.players.filter((a) => a !== userId && !(room && connectedAt(room, a)));
      });
    if (missing.length === 0) throw new GameError(CUP_TEXT.nobodyMissing);
    this.nudgedAt.set(key, now);
    if (this.nudgedAt.size > 2_000) for (const [k, at] of this.nudgedAt) if (now - at >= NUDGE_GAP_MS) this.nudgedAt.delete(k);
    return { count: this.notifyReady(d, m.id, missing) };
  }

  // ---------- seats in match rooms (cup:play, cup:watch) ----------

  /** the table an account plays at in a match, checked for play now */
  playTable(userId: string, id: string, matchId: string, app: CupApp): { d: CupDoc; m: CupMatchView; t: CupTable } {
    this.assertOpen();
    const d = this.cups.get(id);
    if (!d) throw new GameError(this.finished.has(id) ? CUP_TEXT.over : CUP_TEXT.notFound);
    if (d.status !== 'running') throw new GameError(CUP_TEXT.notRunning);
    const m = d.matches.find((x) => x.id === matchId);
    if (!m) throw new GameError(CUP_TEXT.noMatch);
    if (m.status === 'done') throw new GameError(CUP_TEXT.matchDone);
    if (m.status === 'waiting') throw new GameError(CUP_TEXT.notReady);
    if (m.hold) throw new GameError(m.hold);
    const t = m.tables.find((x) => x.status !== 'done' && x.players.includes(userId));
    if (!t) {
      const side = accountSide(coreOf(d), userId);
      if (!side || !matchSides(m).includes(side)) throw new GameError(CUP_TEXT.notYours);
      throw new GameError(m.tables.some((x) => x.board === 3 && x.status !== 'done') ? CUP_TEXT.captains : CUP_TEXT.boardDone);
    }
    const game = m.game?.game;
    if (!game) throw new GameError(CUP_TEXT.notReady);
    if (!this.deps.switches.enabled(game)) {
      if (m.tables.every((x) => x.status !== 'live')) this.repick(d._id, m.id);
      throw new GameError(SWITCH_TEXT.disabled(game));
    }
    if (!appHas(app, game)) throw new GameError(CUP_TEXT.updateApp(gameName(game)));
    return { d, m, t };
  }

  /** a new match room's settings and link */
  roomSetup(d: CupDoc, m: CupMatchView, t: CupTable): { config: GameConfig; link: CupMatchLink } {
    return { config: matchConfig(d, m, t, this.deps.switches), link: linkFor(d, m, t, null) };
  }

  /** records the room a table plays in (opened by its first player, or a new one when the old room was gone) */
  async setRoom(id: string, matchId: string, board: number, code: string, was: string | null): Promise<void> {
    await this.mutate(id, (d) => {
      const m = d.matches.find((x) => x.id === matchId);
      const t = m?.tables.find((x) => x.board === board);
      if (!m || !t || t.status === 'done' || (m.status !== 'ready' && m.status !== 'live') || t.room !== was) throw new GameError(CUP_TEXT.matchDone);
      t.room = code;
      t.here = [];
    });
  }

  /** cup:play's seat-taking runs one at a time per table, so two taps at once open one room (joining and Play again use it with keys of their own) */
  lockTable<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.tableLocks.get(key) ?? Promise.resolve();
    const run = before.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tableLocks.set(key, tail);
    void tail.then(() => {
      if (this.tableLocks.get(key) === tail) this.tableLocks.delete(key);
    });
    return run;
  }

  /** the room to watch a match in: a board, else the live table, else the latest with a room */
  watchRoom(id: string, matchId: string, board?: number): string {
    const d = this.doc(id);
    if (!d) throw new GameError(CUP_TEXT.notFound);
    const m = d.matches.find((x) => x.id === matchId);
    if (!m) throw new GameError(CUP_TEXT.noMatch);
    const t =
      board !== undefined
        ? m.tables.find((x) => x.board === board)
        : (m.tables.find((x) => x.status === 'live' && x.room) ?? m.tables.find((x) => x.status !== 'done' && x.room) ?? [...m.tables].reverse().find((x) => x.room));
    if (!t?.room) throw new GameError(CUP_TEXT.noRoom);
    return t.room;
  }

  // ---------- lists (HTTP) ----------

  /** GET /api/me/cups: unfinished cups and those that ended in the last 30 days, newest first, with my trophies */
  async myCups(userId: string): Promise<MyCupsResponse> {
    const docs = await this.deps.store.mine(userId, new Date(Date.now() - MY_CUPS_DAYS * 86_400_000), MY_CUPS_MAX);
    const cups = docs.map((x) => cardOf(this.doc(x._id) ?? x, userId));
    // trophies and today's prizes come in one read of the account
    const [{ trophies, prizesToday }, friends] = await Promise.all([this.deps.store.shelfOf(userId), this.friendCups(userId)]);
    return { cups, trophies, prizesToday, friends };
  }

  /** cups my friends are in that I can come into now (the host didn't hide them): open ones first, then the soonest to start */
  private async friendCups(userId: string): Promise<CupCard[]> {
    const joinable = [...this.cups.values()].filter((d) => d.settings.findable !== false && !d.entrants.some((e) => e.id === userId && !e.left) && !this.joinProblem(d, userId));
    if (joinable.length === 0) return [];
    const friends = new Set(await this.deps.friendIdsOf(userId));
    const cards = joinable.flatMap((d) => {
      const known = activeEntrants(d).filter((e) => friends.has(e.id));
      const who = known.find((e) => e.id === d.hostId) ?? known[0];
      return who ? [cardOf(d, null, { name: who.name, avatar: who.avatar })] : [];
    });
    const soon = (c: CupCard) => (c.status === 'running' ? 0 : (c.startAt ?? Infinity));
    return cards.sort((a, b) => (soon(a) === soon(b) ? b.updatedAt - a.updatedAt : soon(a) - soon(b))).slice(0, FRIEND_CUPS_MAX);
  }

  /** admin 🏆 Cups: every cup in the lobby or running (all are in memory), running first, newest first */
  adminList(): AdminCupRow[] {
    const rows = [...this.cups.values()]
      .filter((d) => d.status === 'lobby' || d.status === 'running')
      .map((d): AdminCupRow => ({
        ...cardOf(d, null),
        liveMatches: d.matches.filter((m) => m.tables.some((t) => t.status === 'live')).length,
        doneMatches: d.matches.filter((m) => m.result !== null).length,
        totalMatches: d.matches.length,
      }));
    return rows.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.updatedAt - a.updatedAt);
  }

  /** GET /api/cups/:code: the cup's card with who is in it (my place in it when logged in); null: no such cup */
  async card(code: string, userId: string | null): Promise<CupCard | null> {
    const d = await this.byCode(code);
    return d ? { ...cardOf(d, userId), people: peopleOf(d) } : null;
  }
}
