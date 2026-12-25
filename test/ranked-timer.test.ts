import { afterEach, describe, expect, it } from 'vitest';
import type { GameEvent, MemberAccount } from '../src/models.js';
import { Room } from '../src/rooms.js';
import { TurnClock } from '../src/turnClock.js';
import { DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, RANKED_TIMER_TEXT, STRICT_TURN_SEC, type Announcement, type GameConfig } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

// 1 s on the clock is 10 ms here: a 30 s turn shows 300 ms, the hidden grace is 50 ms
const SPEED = 0.01;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(10);
  }
}
const clocks: TurnClock[] = [];
afterEach(() => clocks.splice(0).forEach((c) => c.stop()));

const account = (name: string): MemberAccount => ({
  userId: `u-${name.toLowerCase()}`,
  username: name.toLowerCase(),
  coins: 1000,
  level: 1,
  stats: null,
  avatar: null,
  back: DEFAULT_CARD_BACK,
  table: DEFAULT_TABLE_THEME,
  habits: null,
});

/** a dealt room: `accounts` logged-in people, `guests` guests and `bots` bots; every move wakes the clock again, as the server does */
function table(seats: { accounts?: number; guests?: number; bots?: number }, config: Partial<GameConfig> = {}) {
  const r = new Room('RANK');
  const names = ['Asha', 'Ravi', 'Meena', 'Kabir'];
  const people = [
    ...names.slice(0, seats.accounts ?? 0).map((n) => r.addMember(n, account(n))),
    ...names.slice(seats.accounts ?? 0, (seats.accounts ?? 0) + (seats.guests ?? 0)).map((n) => r.addMember(n)),
  ];
  people.forEach((m) => {
    m.socketId = `s-${m.id}`;
    m.games = ['chess', 'ludo'];
  });
  r.setConfig(people[0].id, parseConfig({ decks: 1, bluffRule: 'one', ...config }));
  for (let i = 0; i < (seats.bots ?? 0); i++) r.addBot(people[0].id, `Bot${i}`);
  r.start(people[0].id);
  const moves: { events: GameEvent[]; notes: string[] }[] = [];
  const clock = new TurnClock(
    (room, events, notes: Announcement[]) => {
      moves.push({ events, notes: notes.map((n) => n.text) });
      clock.wake(room);
    },
    () => true,
    SPEED,
  );
  clocks.push(clock);
  clock.wake(r);
  return { r, people, clock, moves };
}

describe('a game that counts for rank always has a turn timer (item 20)', () => {
  it('says so in one line the apps show', () => {
    expect(RANKED_TIMER_TEXT).toBe('This game counts for rank, so every turn has a timer');
    expect(STRICT_TURN_SEC).toBe(30);
  });

  it('runs a 30 s clock at a ranked table whose host left the timer off, and plays the missed turn', async () => {
    const { r, moves } = table({ accounts: 2 });
    expect(r.config.turnTimer).toBe(false);
    expect([r.ranked, r.strict, r.timerOn, r.timedTurns]).toEqual([true, false, true, true]);
    expect(r.turnSeconds).toBe(STRICT_TURN_SEC);
    const first = r.game!.turnId!;
    expect(r.turnClock).toMatchObject({ playerId: first });
    for (const m of r.members) {
      const left = r.view(m.id).turnMsLeft!;
      expect(left).toBeGreaterThan(200);
      expect(left).toBeLessThanOrEqual(STRICT_TURN_SEC * 1000 * SPEED);
    }
    // nothing while the shown clock runs
    await wait(150);
    expect(moves).toEqual([]);
    await until(() => moves.length >= 1);
    expect(moves[0].events).toMatchObject([{ kind: 'play', playerId: first, count: 1 }]);
    expect(moves[0].notes[0]).toMatch(/ran out of time/);
    expect(r.game!.turnId).not.toBe(first);
    expect(r.turnMisses.get(first)).toBe(1);
  });

  it('marks someone away after two missed turns there too, with the short clock', async () => {
    const { r, moves } = table({ accounts: 2 });
    const first = r.game!.turnId!;
    r.turnMisses.set(first, 1);
    await until(() => moves.length >= 1);
    expect(moves[0].notes.some((n) => n.includes('is away'))).toBe(true);
    expect(r.isAway(first)).toBe(true);
    expect(r.view(r.members[0].id).players.find((p) => p.id === first)!.away).toBe(true);
  });

  it('uses the room’s own seconds when the host turned the timer on', () => {
    const { r } = table({ accounts: 2 }, { turnTimer: true, turnSec: 15 });
    expect(r.turnSeconds).toBe(15);
    const left = r.view(r.members[0].id).turnMsLeft!;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(15 * 1000 * SPEED);
  });

  it('counts for rank with a guest or a bot at the table too, as long as two accounts play', () => {
    const { r } = table({ accounts: 2, guests: 1, bots: 1 });
    expect(r.ranked).toBe(true);
    expect(r.game!.turnId === null || r.isBot(r.game!.turnId) || r.turnClock !== null).toBe(true);
    expect(r.timerOn).toBe(true);
  });

  it('gives no clock to a table that does not count for rank: guests only', async () => {
    const { r, moves } = table({ guests: 3 });
    expect([r.ranked, r.timerOn, r.timedTurns]).toEqual([false, false, false]);
    expect(r.turnClock).toBeNull();
    for (const m of r.members) expect(r.view(m.id).turnMsLeft).toBeNull();
    await wait(450);
    expect(moves).toEqual([]);
    expect(r.turnMisses.size).toBe(0);
  });

  it('gives no clock to one person playing with bots, or to one account among guests', async () => {
    const solo = table({ accounts: 1, bots: 2 });
    expect([solo.r.ranked, solo.r.timerOn]).toEqual([false, false]);
    expect(solo.r.turnClock).toBeNull();
    const mixed = table({ accounts: 1, guests: 2 });
    expect([mixed.r.ranked, mixed.r.timerOn]).toEqual([false, false]);
    expect(mixed.r.turnClock).toBeNull();
    await wait(450);
    expect(solo.moves).toEqual([]);
    expect(mixed.moves).toEqual([]);
    // nobody is "away" without a timer, whatever was counted before
    mixed.r.turnMisses.set(mixed.people[0].id, 5);
    expect(mixed.r.isAway(mixed.people[0].id)).toBe(false);
  });

  it('leaves games with their own clocks alone: ranked chess has no turn timer', () => {
    const { r } = table({ accounts: 2 }, { game: 'chess' });
    expect(r.plugged?.config.game).toBe('chess');
    expect(r.ranked).toBe(true);
    expect(r.turnClock).toBeNull();
    expect(r.view(r.members[0].id).turnMsLeft).toBeNull();
  });

  it('times a ranked registry game the same way (Ludo)', () => {
    const { r } = table({ accounts: 2 }, { game: 'ludo' });
    expect(r.plugged?.config.game).toBe('ludo');
    expect(r.turnClock).not.toBeNull();
    expect(r.view(r.members[0].id).turnMsLeft!).toBeLessThanOrEqual(STRICT_TURN_SEC * 1000 * SPEED);
  });
});
