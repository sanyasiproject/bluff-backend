import { afterEach, describe, expect, it } from 'vitest';
import { LivePersist, roomDoc, type LiveRoomDoc, type LiveRoomsCollection, type PersistTimes } from '../src/persist/index.js';
import type { LiveRoomFilter } from '../src/persist/types.js';
import { roomCodec } from '../src/persist/classes.js';
import { RoomManager, type Room } from '../src/rooms.js';
import type { ChessTable } from '../src/games/chess/game.js';
import { parseConfig } from '../src/validate.js';
import { run } from './persist/movers.js';

/** an in-memory stand-in for the live_rooms collection, with the filters the persister uses */
class FakeCollection implements LiveRoomsCollection {
  docs = new Map<string, LiveRoomDoc>();
  writes = 0;
  failOn = new Set<string>();
  private match(d: LiveRoomDoc, f: LiveRoomFilter): boolean {
    const q = f as { _id?: string | { $nin: string[] }; savedAt?: { $lte?: Date; $lt?: Date } };
    if (typeof q._id === 'string' && d._id !== q._id) return false;
    if (q._id && typeof q._id === 'object' && q._id.$nin.includes(d._id)) return false;
    if (q.savedAt?.$lte && d.savedAt > q.savedAt.$lte) return false;
    if (q.savedAt?.$lt && d.savedAt >= q.savedAt.$lt) return false;
    return true;
  }
  async replaceOne(f: LiveRoomFilter, doc: LiveRoomDoc): Promise<unknown> {
    if (this.failOn.has(doc._id)) throw new Error('write failed');
    const cur = this.docs.get(doc._id);
    // like Mongo: the guard misses, the upsert tries an insert and the _id is taken
    if (cur && !this.match(cur, f)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    this.writes++;
    this.docs.set(doc._id, structuredClone(doc));
    return {};
  }
  async deleteOne(f: LiveRoomFilter): Promise<unknown> {
    const d = [...this.docs.values()].find((x) => this.match(x, f));
    if (d) this.docs.delete(d._id);
    return {};
  }
  async deleteMany(f: LiveRoomFilter): Promise<{ deletedCount: number }> {
    const gone = [...this.docs.values()].filter((x) => this.match(x, f));
    for (const d of gone) this.docs.delete(d._id);
    return { deletedCount: gone.length };
  }
  async findOne(f: LiveRoomFilter): Promise<LiveRoomDoc | null> {
    return structuredClone([...this.docs.values()].find((x) => this.match(x, f)) ?? null);
  }
  async countDocuments(f: LiveRoomFilter): Promise<number> {
    return [...this.docs.values()].filter((x) => this.match(x, f)).length;
  }
}

const TIMES: PersistTimes = { debounceMs: 20, playMs: 20, abandonMs: 60_000, maxAgeMs: 60 * 60_000, sweepMs: 60_000, resumeGraceMs: 0 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const live: LivePersist[] = [];
afterEach(() => live.splice(0).forEach((p) => p.stop()));

function server(col: FakeCollection, times: Partial<PersistTimes> = {}) {
  const manager = new RoomManager({ createsPerIp: 1000, liveRoomsPerIp: 1000 });
  const persist = new LivePersist(manager, col, { ...TIMES, ...times });
  live.push(persist);
  return { manager, persist };
}

/** a 2-player game in a new room on this manager */
function game(manager: RoomManager, kind: 'bluff' | 'chess' | 'ludo' = 'bluff'): { room: Room; tokens: string[] } {
  const { room, member } = manager.create('Asha');
  const other = room.addMember('Ravi');
  for (const m of [member, other]) m.games = [kind];
  room.setConfig(member.id, parseConfig({ decks: 1, bluffRule: 'one', game: kind }));
  room.start(member.id);
  return { room, tokens: [member.token, other.token] };
}

describe('saving live rooms', () => {
  it('debounces a burst of changes into one write', async () => {
    const col = new FakeCollection();
    const { manager, persist } = server(col);
    const { room } = game(manager);
    for (let i = 0; i < 5; i++) persist.changed(room);
    expect(col.writes).toBe(0);
    await wait(60);
    await persist.settled();
    expect(col.writes).toBe(1);
    expect(col.docs.get(room.code)!.phase).toBe('playing');
  });

  it('moves in a running game are saved at most every playMs; a change that matters (the game ending) is saved soon', async () => {
    const col = new FakeCollection();
    const { manager, persist } = server(col, { debounceMs: 20, playMs: 300 });
    const { room } = game(manager);
    persist.changed(room);
    await wait(80);
    const first = col.writes;
    expect(first).toBe(1);
    // ten moves over 200 ms: nothing new is written yet
    for (let i = 0; i < 10; i++) {
      persist.changed(room);
      await wait(20);
    }
    expect(col.writes).toBe(first);
    // its turn comes playMs after the last save: one write for all of them
    await wait(200);
    expect(col.writes).toBe(first + 1);
    // the game is over: that is saved after the short wait, not the long one
    persist.changed(room);
    room.backToLobby(room.hostId);
    persist.changed(room);
    await wait(80);
    expect(col.writes).toBe(first + 2);
    expect(col.docs.get(room.code)?.phase).toBe('lobby');
  });

  it('snapshotAll saves every room now and removes closed ones', async () => {
    const col = new FakeCollection();
    const { manager, persist } = server(col);
    const a = game(manager).room;
    const b = game(manager).room;
    persist.changed(a);
    persist.changed(b);
    await persist.snapshotAll();
    expect([...col.docs.keys()].sort()).toEqual([a.code, b.code].sort());
    b.clearBots();
    b.members = [];
    manager.dropIfEmpty(b);
    await persist.snapshotAll();
    expect([...col.docs.keys()]).toEqual([a.code]);
  });

  it('a failed write is logged and the other rooms still save', async () => {
    const col = new FakeCollection();
    const { manager, persist } = server(col);
    const a = game(manager).room;
    const b = game(manager).room;
    col.failOn.add(a.code);
    persist.changed(a);
    persist.changed(b);
    await persist.snapshotAll();
    expect([...col.docs.keys()]).toEqual([b.code]);
  });
});

describe('restoring after a restart', () => {
  it('loads nothing at boot; a rejoin loads the room, and the players finish the game', async () => {
    const col = new FakeCollection();
    const before = server(col);
    const { room, tokens } = game(before.manager);
    run(room, 10);
    const hand = room.game!.hand(room.members[0].id);
    before.persist.changed(room);
    await before.persist.snapshotAll();
    before.persist.stop();

    const after = server(col);
    expect(await after.persist.restore()).toBe(1);
    expect(() => after.manager.get(room.code)).toThrow('not found');
    await after.persist.fresh(room.code);
    const { room: back, member } = after.manager.rejoin(room.code, tokens[0]);
    expect(member.name).toBe('Asha');
    expect(back.game!.hand(member.id)).toEqual(hand);
    member.socketId = 'new-socket';
    after.persist.changed(back);
    expect(after.persist.pausedCount).toBe(0);
    run(back, 5000);
    expect(back.phase).toBe('over');
    expect(back.snapshot('finished')!.players.map((p) => p.name).sort()).toEqual(['Asha', 'Ravi']);
  });

  it('drops a room that fails to load (or is too old) and carries on with the rest', async () => {
    const col = new FakeCollection();
    const before = server(col);
    const a = game(before.manager).room;
    before.persist.changed(a);
    await before.persist.snapshotAll();
    col.docs.set('BAD1', { ...col.docs.get(a.code)!, _id: 'BAD1', state: '{"broken":' });
    col.docs.set('OLD1', { ...roomDoc(a, Date.now() - 3 * 60 * 60_000)!, _id: 'OLD1' });
    const after = server(col);
    for (const code of ['BAD1', 'OLD1', a.code]) await after.persist.fresh(code);
    await after.persist.settled();
    expect([...col.docs.keys()]).toEqual([a.code]);
    expect(() => after.manager.get('BAD1')).toThrow('not found');
    expect(after.manager.get(a.code).code).toBe(a.code);
  });

  it('deletes saved rooms nobody comes back to, loaded or not', async () => {
    const col = new FakeCollection();
    const before = server(col);
    const one = game(before.manager).room;
    const two = game(before.manager).room;
    before.persist.changed(one);
    before.persist.changed(two);
    await before.persist.snapshotAll();
    before.persist.stop();
    const after = server(col, { abandonMs: 30, sweepMs: 20 });
    // one is loaded by a rejoin that never reconnects; the other is never asked for
    await after.persist.fresh(one.code);
    expect(after.manager.get(one.code).code).toBe(one.code);
    await wait(150);
    await after.persist.settled();
    expect(() => after.manager.get(one.code)).toThrow('not found');
    expect(col.docs.size).toBe(0);
  });

  it('a room everyone has left is not brought back by its last save, also before the next sweep', async () => {
    const col = new FakeCollection();
    const { manager, persist } = server(col);
    const { room, tokens } = game(manager);
    persist.changed(room);
    await wait(60);
    expect([...col.docs.keys()]).toEqual([room.code]);
    for (const m of [...room.members]) room.removeMember(m.id);
    manager.dropIfEmpty(room);
    expect(() => manager.get(room.code)).toThrow('not found');
    // the other app still has the seat (Wide ↔ Upright)
    await Promise.all([persist.fresh(room.code), persist.fresh(room.code)]);
    expect(() => manager.rejoin(room.code, tokens[0])).toThrow('not found');
    await persist.settled();
    expect(col.docs.size).toBe(0);
  });

  it('pauses clocks until the first person is back', async () => {
    const col = new FakeCollection();
    const before = server(col);
    const { room, tokens } = game(before.manager, 'chess');
    run(room, 4);
    const g = room.plugged as ChessTable;
    const left = g.timeLeft(g.turn)!;
    before.persist.changed(room);
    await before.persist.snapshotAll();
    const after = server(col);
    await wait(150);
    await after.persist.fresh(room.code);
    const { room: back, member } = after.manager.rejoin(room.code, tokens[0]);
    member.socketId = 'sock';
    after.persist.changed(back);
    const b = back.plugged as ChessTable;
    // only the time between the save and this check runs, not the time down
    expect(left - b.timeLeft(b.turn)!).toBeLessThan(100);
  });

  it('two servers in a deploy overlap: the new one loads the old one\'s last save on rejoin', async () => {
    const col = new FakeCollection();
    const old = server(col);
    const { room, tokens } = game(old.manager);
    old.persist.changed(room);
    await old.persist.snapshotAll();
    // the new server boots and passes its health check; nothing is loaded yet
    const fresh = server(col);
    expect(await fresh.persist.restore()).toBe(1);
    // the old server keeps playing, then saves on its way out (SIGTERM)
    run(room, 6);
    await wait(5);
    await old.persist.snapshotAll();
    old.persist.stop();
    await fresh.persist.fresh(room.code);
    const back = fresh.manager.rejoin(room.code, tokens[1]).room;
    expect(back.game!.pile.length).toBe(room.game!.pile.length);
    expect(back.game!.hand(room.members[1].id)).toEqual(room.game!.hand(room.members[1].id));
    // the whole game is the old server's last state
    expect(JSON.stringify(roomCodec.encode(back.game))).toBe(JSON.stringify(roomCodec.encode(room.game)));
  });

  it('never overwrites a newer save with older state', async () => {
    const col = new FakeCollection();
    const a = server(col);
    const b = server(col);
    const { room } = game(a.manager);
    // b holds a copy of the same room (as a lagging instance would)
    a.persist.changed(room);
    await a.persist.snapshotAll();
    await b.persist.fresh(room.code);
    const stale = b.manager.get(room.code);
    stale.members[0].socketId = 'sock';
    // a moves on and saves; then b, whose clock lags, tries to save its older copy
    run(room, 6);
    await a.persist.snapshotAll();
    const newest = col.docs.get(room.code)!;
    const realNow = Date.now;
    Date.now = () => newest.savedAt.getTime() - 5_000;
    try {
      b.persist.changed(stale);
      await b.persist.snapshotAll();
    } finally {
      Date.now = realNow;
    }
    expect(col.docs.get(room.code)!.state).toBe(newest.state);
    expect(col.docs.get(room.code)!.savedAt).toEqual(newest.savedAt);
  });
});
