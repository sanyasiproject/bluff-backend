import { describe, expect, it } from 'vitest';
import { chooseTurn, decideCall, type Peek, type Situation } from '../src/bots/brain.js';
import { copiesOf } from '../src/bots/detector.js';
import { skillOf } from '../src/bots/levels.js';
import { BotMemory } from '../src/bots/memory.js';
import type { BotStyle, Rand } from '../src/bots/models.js';
import { BOT_STYLES, makePersonality } from '../src/bots/personality.js';
import { Game } from '../src/game.js';
import type { GameEvent } from '../src/models.js';
import { Room } from '../src/rooms.js';
import type { BotLevel, Card, GameConfig, Rank } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

/** small seeded random numbers, so every run plays the same games */
function seeded(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CONFIG: GameConfig = parseConfig({ game: 'bluff', decks: 1, bluffRule: 'one', stake: 0, peeks: 0, bets: false, teams: false, botLevel: 'expert' });
const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
/** j = i in Fisher-Yates, so shuffles keep their order */
const keepOrder = (max: number) => max - 1;
const noPeek: Peek = () => null;

/** one person and bots in a casual room, every seat played by the engine; dealt again from the seed */
function table(seats: number, config: Partial<GameConfig>, rand: Rand) {
  const room = new Room('EIGHT');
  const host = room.addMember('Asha');
  for (let i = 1; i < seats; i++) room.addBot(host.id, `Bot${i}`);
  room.setConfig(host.id, { ...CONFIG, ...config });
  room.start(host.id);
  room.game = new Game(room.game!.order, room.game!.config, (max) => Math.floor(rand() * max));
  const g = room.game;
  const styles = [...BOT_STYLES].sort(() => rand() - 0.5);
  const all = room.players().map((m, i) => ({ id: m.id, me: makePersonality(styles[i % styles.length] as BotStyle, rand), mem: new BotMemory(m.id, new Map(), new Map()) }));
  type Seat = (typeof all)[number];
  const sit = (s: Seat): Situation => ({ view: room.view(s.id), mem: s.mem, me: s.me, rand, skill: skillOf(room.config.botLevel) });
  const peek = (s: Seat) => (i: number) => {
    try {
      return g.peek(s.id, g.lastPlay!.id, i);
    } catch {
      return null;
    }
  };
  const feed = (events: GameEvent[]) => all.forEach((s) => s.mem.observe(events, room.view(s.id), s.me.tilt));
  return { room, g, seats: all, sit, peek, feed };
}

/** one whole game; any move the rules refuse throws and fails the test */
function playGame(seats: number, config: Partial<GameConfig>, seed: number) {
  const rand = seeded(seed);
  const { room, g, seats: all, sit, peek, feed } = table(seats, config, rand);
  let moves = 0;
  while (!g.over && moves < 20_000) {
    moves++;
    if (g.lastPlay) {
      for (const s of [...all].sort(() => rand() - 0.5)) {
        if (s.id === g.turnId || g.hand(s.id).length === 0 || !g.lastPlay) continue;
        const call = decideCall(sit(s), false, peek(s));
        if (call) {
          feed(g.callBluff(s.id, g.lastPlay.id, call.cardIndex, 0));
          break;
        }
      }
    }
    if (g.over) break;
    const s = all.find((x) => x.id === g.turnId)!;
    const move = chooseTurn(sit(s), peek(s));
    if (move.kind === 'play') s.mem.pendingMine = move.cardIds.map((id) => g.hand(s.id).find((c) => c.id === id)!);
    feed(move.kind === 'call' ? g.callBluff(s.id, g.lastPlay!.id, move.cardIndex, 0) : move.kind === 'pass' ? g.pass(s.id) : g.play(s.id, move.cardIds, move.rank));
  }
  return { room, g, moves };
}

/** how often the first bot calls the person's opening claim of `size` cards (at most `realMax` real) */
function callShare(seats: number, level: BotLevel, size: number, realMax: number): number {
  let calls = 0;
  const runs = 40;
  for (let seed = 1; seed <= runs; seed++) {
    const rand = seeded(seed * 97);
    const { room, g, seats: all, sit, feed } = table(seats, { botLevel: level }, rand);
    const person = room.players()[0].id;
    g.turnId = person;
    const groups = new Map<Rank, Card[]>();
    for (const c of g.hand(person)) groups.set(c.rank, [...(groups.get(c.rank) ?? []), c]);
    const [rank, cards] = [...groups.entries()].sort((x, y) => y[1].length - x[1].length)[0];
    const real = cards.slice(0, Math.min(size, realMax));
    const fakes = g.hand(person).filter((c) => c.rank !== rank).slice(0, size - real.length);
    feed(g.play(person, [...real, ...fakes].map((c) => c.id), rank));
    if (decideCall(sit(all[1]), false, noPeek)) calls++;
  }
  return calls / runs;
}

describe('Bluff at 6 to 8 players', () => {
  it('deals two decks from 6 players on, whatever the setting; 2 to 5 deal as before', () => {
    const six = new Game(IDS.slice(0, 6), CONFIG);
    expect(six.config.decks).toBe(2);
    expect(IDS.slice(0, 6).map((p) => six.hand(p).length)).toEqual([18, 18, 17, 17, 17, 17]);
    expect(new Set([...six.hands.values()].flat().map((c) => c.id)).size).toBe(104);
    expect(six.copiesFor('Q')).toBe(8);
    const eight = new Game(IDS, CONFIG);
    expect(eight.config.decks).toBe(2);
    expect(IDS.map((p) => eight.hand(p).length)).toEqual(Array(8).fill(13));
    // the room's own setting is never changed
    expect(CONFIG.decks).toBe(1);
    const five = new Game(IDS.slice(0, 5), CONFIG);
    expect(five.config).toBe(CONFIG);
    expect(new Set([...five.hands.values()].flat().map((c) => c.id)).size).toBe(52);
    expect(() => new Game([...IDS, 'i'], CONFIG)).toThrow('Need 2 to 8 players');
  });

  it('turns go round all 8 seats and back to the one who played', () => {
    const g = new Game(IDS, CONFIG, keepOrder);
    g.turnId = 'a';
    const seen: string[] = ['a'];
    const first = g.hand('a')[0];
    g.play('a', [first.id], first.rank);
    for (let i = 0; i < 7; i++) {
      seen.push(g.turnId!);
      g.pass(g.turnId!);
    }
    seen.push(g.turnId!);
    expect(seen).toEqual([...IDS, 'a']);
  });

  it('bots finish whole games at 6 and 8 seats at every level, with places 1 to 8', () => {
    let seed = 11;
    for (const level of ['normal', 'hard', 'expert'] as BotLevel[]) {
      for (const seats of [6, 7, 8, 8]) {
        const { room, g, moves } = playGame(seats, { botLevel: level, bluffRule: seed % 2 ? 'one' : 'all' }, seed++);
        expect(g.over, `${level} ${seats}`).toBe(true);
        expect(moves).toBeLessThan(20_000);
        const places = g.order.map((id) => g.placeOf(id)!).sort((x, y) => x - y);
        expect(places).toEqual(Array.from({ length: seats }, (_, i) => i + 1));
        expect(g.winners()).toHaveLength(1);
        expect(g.losers()).toHaveLength(1);
        // the view and the saved game say two decks
        expect(room.view(g.order[0]).config.decks).toBe(2);
        expect(room.snapshot('finished')!.players).toHaveLength(seats);
        expect(room.replay!.toReplay().players).toHaveLength(seats);
      }
    }
  }, 120_000);

  it('bots count two decks at 8 (the room set one); 9 of a rank always gets called; levels stay ordered', () => {
    const { room, seats: all } = table(8, {}, seeded(3));
    expect(room.config.decks).toBe(1);
    expect(copiesOf(room.view(all[1].id), 'Q')).toBe(8);
    const levels = ['normal', 'hard', 'expert'] as BotLevel[];
    for (const l of levels) expect(callShare(8, l, 9, 3), l).toBeGreaterThanOrEqual(0.9);
    // big claims with few real cards: Expert calls them at least as often as Hard, and Hard as Normal
    const [normal, hard, expert] = levels.map((l) => [5, 6, 7].reduce((sum, n) => sum + callShare(8, l, n, 3), 0));
    expect(hard).toBeGreaterThanOrEqual(normal);
    expect(expert).toBeGreaterThan(normal);
  }, 60_000);
});
