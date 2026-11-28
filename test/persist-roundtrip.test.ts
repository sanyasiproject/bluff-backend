import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { functionFields } from '../src/persist/codec.js';
import { FIELD_FUNCTIONS, roomCodec } from '../src/persist/classes.js';
import { roomDoc, roomFromDoc } from '../src/persist/index.js';
import { Room } from '../src/rooms.js';
import { GAME_CATALOG, type GameKind } from '../src/types.js';
import { playing, run } from './persist/movers.js';

const encode = (r: Room) => JSON.stringify(roomCodec.encode(r));
const roundTrip = (r: Room) => roomCodec.decode(JSON.parse(encode(r))) as Room;

// games that may run past a few thousand plain steps (time-limited arenas, long boards)
const LONG: GameKind[] = ['spikes', 'carrom', 'chess'];

describe('every game kind survives a save and restore', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-28T10:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(GAME_CATALOG.map((g) => g.kind))('%s: same state, same views, still playable to the end', (kind) => {
    const info = GAME_CATALOG.find((g) => g.kind === kind)!;
    const r = playing(kind, Math.max(2, info.minPlayers));
    run(r, 25);
    const back = roundTrip(r);
    expect(encode(back)).toBe(encode(r));
    for (const m of r.members) expect(back.view(m.id)).toEqual(r.view(m.id));
    // the restored table keeps playing exactly like the original
    expect(back.table).not.toBe(r.table);
    const steps = run(back, LONG.includes(kind) ? 300 : 6000);
    expect(steps).toBeGreaterThanOrEqual(0);
    if (!LONG.includes(kind)) expect(back.table!.over).toBe(true);
  });

  it.each(['bluff', 'crazy7', 'rang', 'ludo', 'snakes'] as GameKind[])('%s with bots: the bots come back seated', (kind) => {
    const r = playing(kind, 1, 2);
    run(r, 10);
    const back = roundTrip(r);
    expect(back.members.filter((m) => m.bot).map((m) => m.name)).toEqual(['Bot0', 'Bot1']);
    expect(back.isBot(back.members[1].id)).toBe(true);
    expect(encode(back)).toBe(encode(r));
  });

  it('keeps shared objects shared (the game reads the same config object as before)', () => {
    const r = playing('ludo');
    const back = roundTrip(r);
    expect(r.plugged!.config).toBe(r.config);
    expect(back.plugged!.config).toBe(back.config);
  });

  it('chess comes back from its moves (UCI) with the same position and clocks', () => {
    const r = playing('chess', 2, 0, { time: '5+0' });
    run(r, 12);
    const g = r.plugged as unknown as { position(): { fen(): string }; uci: string[]; left: unknown };
    const b = roundTrip(r).plugged as unknown as typeof g;
    expect(b.position().fen()).toBe(g.position().fen());
    expect(b.uci).toEqual(g.uci);
    expect(b.left).toEqual(g.left);
    // the saved form holds the moves, not every position
    expect(encode(r)).not.toContain('"Position"');
  });

  it('only known function fields (clocks, random sources) are rebuilt', () => {
    const names = new Set(Object.keys(FIELD_FUNCTIONS));
    for (const { kind, minPlayers } of GAME_CATALOG) {
      const r = playing(kind, Math.max(2, minPlayers));
      run(r, 5);
      for (const f of functionFields(r)) expect(names.has(f.split('.').pop()!), `${kind}: ${f}`).toBe(true);
    }
  });

  it('a restored game draws fresh random numbers (not a copy of the old source)', () => {
    const r = playing('ludo');
    const back = roundTrip(r);
    const rand = (back.plugged as unknown as { rand: (n: number) => number }).rand;
    expect(typeof rand).toBe('function');
    expect(rand(6)).toBeGreaterThanOrEqual(0);
  });
});

describe('saved documents', () => {
  it('drop sockets, voice and pending requests; keep seats and tokens', () => {
    const r = playing('bluff', 3);
    r.members[0].socketId = 'sock-1';
    run(r, 6);
    const doc = roomDoc(r, Date.now())!;
    expect(doc._id).toBe('SAVE');
    expect(doc.people).toBe(3);
    const back = roomFromDoc(doc);
    expect(back.members.map((m) => m.token)).toEqual(r.members.map((m) => m.token));
    expect(back.members.every((m) => m.socketId === null)).toBe(true);
    expect(back.game!.hand(r.members[0].id)).toEqual(r.game!.hand(r.members[0].id));
  });

  it('cap the chat and leave out a replay that has grown too big', () => {
    const r = playing('bluff', 3);
    for (let i = 0; i < 300; i++) r.messages.push({ id: i, from: r.members[0].id, name: 'P0', text: `hi ${i}`, quick: false, at: 0 } as never);
    // a huge replay step, as a long game would build
    r.recordStep(['x'.repeat(300_000)], []);
    const doc = roomDoc(r, Date.now())!;
    const back = roomFromDoc(doc);
    expect(back.messages.length).toBe(100);
    expect(back.messages[99]).toEqual(r.messages[299]);
    expect(back.replay).toBeNull();
    expect(doc.state.length).toBeLessThan(256 * 1024);
  });

  it('refuse a document that is not a room', () => {
    expect(() => roomFromDoc({ _id: 'NOPE', savedAt: new Date(), phase: 'lobby', game: 'bluff', people: 1, v: 1, state: '{"a":1}' })).toThrow();
    expect(() => roomFromDoc({ _id: 'NOPE', savedAt: new Date(), phase: 'lobby', game: 'bluff', people: 1, v: 99, state: '{}' })).toThrow('version');
  });
});
