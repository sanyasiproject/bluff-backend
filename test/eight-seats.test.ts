import { describe, expect, it } from 'vitest';
import { createLocalGame, type LocalSeat } from '../src/local/runner.js';
import type { MemberAccount } from '../src/models.js';
import { MAX_PLAYERS, Room } from '../src/rooms.js';
import {
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  GAME_CATALOG,
  MAX_SEATS,
  MAX_SEATS_STRICT,
  PARTY_COLORS,
  PARTY_COLORS_8,
  playersRangeText,
  seatCapOf,
  seatLimitOf,
  seatPairsOn,
  seatRulesOf,
  type CupMatchLink,
  type GameKind,
} from '../src/types.js';
import { parseConfig, parseSide } from '../src/validate.js';

/** the 16 games that seat up to 8 in casual rooms */
const EIGHT: GameKind[] = ['bluff', 'crazy7', 'rang', 'bingo', 'ank', 'wordhunt', 'bomb', 'snakes', 'khazana', 'colorwar', 'seabattle', 'darts', 'sikka', 'gomoku', 'dots', 'tapu'];

const config = (game: GameKind, more: object = {}) => parseConfig({ decks: 1, bluffRule: 'one', game, ...more });

const account = (n: string): MemberAccount => ({ userId: `u_${n}`, username: n.toLowerCase(), coins: 5000, level: 3, stats: null, avatar: null, back: DEFAULT_CARD_BACK, table: DEFAULT_TABLE_THEME, habits: null });

/** a lobby: the first is the host, who picks the game before the others join; every app knows every game and shared seats */
function lobby(n: number, game: GameKind = 'bluff', more: object = {}) {
  const r = new Room('EIGHT');
  const add = (name: string) => {
    const m = r.addMember(name);
    m.games = [game];
    m.hasPairs = true;
    m.hasRang = true;
    return m;
  };
  const host = add('P1');
  r.setConfig(host.id, config(game, more));
  const people = [host];
  for (let i = 2; i <= n; i++) people.push(add(`P${i}`));
  return { r, people, add };
}

const seated = (r: Room) => r.players().length;

describe('seat limits: the shared helper', () => {
  it('the 16 games go to 8 in the catalog; every other game keeps its own limit (at most 5)', () => {
    for (const g of GAME_CATALOG) {
      if (EIGHT.includes(g.kind)) expect(g.maxPlayers, g.kind).toBe(MAX_SEATS);
      else expect(g.maxPlayers, g.kind).toBeLessThanOrEqual(MAX_SEATS_STRICT);
    }
    expect(MAX_SEATS).toBe(8);
    expect(MAX_SEATS_STRICT).toBe(5);
    expect(MAX_PLAYERS).toBe(MAX_SEATS_STRICT);
  });

  it('casual 8; ranked Bluff, cup matches and one phone 5; Pair up 5 sides of 2; 2v2 exactly 4', () => {
    expect(seatLimitOf('bluff')).toBe(8);
    expect(seatCapOf('bluff')).toBe(8);
    expect(seatLimitOf('ludo')).toBe(4);
    expect(seatLimitOf('uttt')).toBe(2);
    expect(seatLimitOf('barsaat')).toBe(5);
    // ranked counts for Bluff only
    expect(seatLimitOf('bluff', { ranked: true })).toBe(5);
    expect(seatLimitOf('crazy7', { ranked: true })).toBe(8);
    expect(seatLimitOf('snakes', { cup: true })).toBe(5);
    expect(seatLimitOf('ludo', { cup: true })).toBe(4);
    expect(seatLimitOf('darts', { offline: true })).toBe(5);
    expect(seatLimitOf('ludo', { offline: true })).toBe(4);
    // Pair up: sides, two people each
    expect(seatPairsOn('sikka', { pairs: true })).toBe(true);
    expect(seatLimitOf('sikka', { pairs: true })).toBe(5);
    expect(seatCapOf('sikka', { pairs: true })).toBe(10);
    expect(seatCapOf('ludo', { pairs: true })).toBe(8);
    // real-time games can't share seats: Pair up changes nothing
    expect(seatPairsOn('bomb', { pairs: true })).toBe(false);
    expect(seatCapOf('bomb', { pairs: true })).toBe(8);
    // Pair up is off with 2v2 or ranked Bluff
    expect(seatCapOf('bluff', { pairs: true, ranked: true })).toBe(5);
    expect(seatCapOf('bluff', { pairs: true, teams: true })).toBe(4);
    expect(seatLimitOf('bluff', { teams: true })).toBe(4);
    expect(seatLimitOf('rang', { teams: true })).toBe(4);
    // Crazy 7 has no teams: the switch changes nothing
    expect(seatLimitOf('crazy7', { teams: true })).toBe(8);
    expect(seatRulesOf(config('bluff', { ranked: true }), true)).toEqual({ ranked: true, teams: false, pairs: false, cup: true });
    expect(playersRangeText(2, 8)).toBe('2–8 players');
    expect(playersRangeText(4, 4)).toBe('4 players');
  });

  it('8 seat colours: the 4 party colours first, then the 5-seat games\' purple', () => {
    expect(PARTY_COLORS_8.length).toBe(MAX_SEATS);
    expect(PARTY_COLORS_8.slice(0, 4)).toEqual([...PARTY_COLORS]);
    expect(PARTY_COLORS_8[4]).toBe('#c58cff');
    expect(new Set(PARTY_COLORS_8).size).toBe(MAX_SEATS);
  });

  it('a Pair up side index stays 0 to 4', () => {
    expect(parseSide(4)).toBe(4);
    expect(() => parseSide(5)).toThrow('Invalid side');
  });
});

describe('seat limits in a room', () => {
  it('a casual Bluff room seats 8; the 9th waits as a watcher', () => {
    const { r, add } = lobby(8);
    expect(r.seatLimit).toBe(8);
    expect(r.seatCap).toBe(8);
    expect(seated(r)).toBe(8);
    const ninth = add('P9');
    expect(ninth.watching).toBe(true);
    expect(() => r.setWatching(ninth.id, ninth.id, false)).toThrow('All 8 seats are taken');
  });

  it('bots fill up to the seat cap and no further', () => {
    const { r, people } = lobby(2);
    for (let i = 0; i < 6; i++) r.addBot(people[0].id, `Bot${i}`);
    expect(seated(r)).toBe(8);
    expect(() => r.addBot(people[0].id, 'Bot9')).toThrow('All 8 seats are taken');
    // a game for 4: two bots have to go first
    expect(() => r.setConfig(people[0].id, config('ludo'))).toThrow('Ludo is for 2 to 4 players. Move 4 to watching first');
  });

  it('ranked Bluff seats 5: turning it on with 6 seated is refused, and turning it off seats the one waiting', () => {
    const { r, people, add } = lobby(6);
    expect(() => r.setConfig(people[0].id, config('bluff', { ranked: true }))).toThrow('Ranked tables are for 2 to 5 players. Move 1 to watching first');
    r.setWatching(people[0].id, people[5].id, true);
    r.setConfig(people[0].id, config('bluff', { ranked: true }));
    expect(r.seatLimit).toBe(5);
    const late = add('P7');
    expect(late.watching).toBe(true);
    expect(() => r.setWatching(late.id, late.id, false)).toThrow('All 5 seats are taken');
    // casual again: the newcomer waiting for a seat sits down (P6 chose to watch and stays put)
    r.setConfig(people[0].id, config('bluff'));
    expect(late.watching).toBe(false);
    expect(people[5].watching).toBe(true);
    expect(seated(r)).toBe(6);
  });

  it('ranked counts for Bluff only: ranked Crazy 7 still seats 8', () => {
    const { r } = lobby(8, 'crazy7', { ranked: true });
    expect(r.seatLimit).toBe(8);
    expect(seated(r)).toBe(8);
  });

  it('Pair up on an 8-seat game: at most 5 sides, 10 people; 8 seated can turn it on', () => {
    const { r, people, add } = lobby(8, 'sikka');
    expect(r.seatCap).toBe(8);
    r.setConfig(people[0].id, config('sikka', { pairs: true }));
    expect(r.pairsOn).toBe(true);
    expect(r.seatLimit).toBe(5);
    expect(r.seatCap).toBe(10);
    const sides = r.view(people[0].id).sides!;
    expect(sides.filter((s) => s.length > 0).length).toBe(4);
    add('P9');
    const tenth = add('P10');
    expect(tenth.watching).toBe(false);
    expect(seated(r)).toBe(10);
    expect(r.view(people[0].id).sides!.length).toBe(5);
    const eleventh = add('P11');
    expect(eleventh.watching).toBe(true);
    // Pair up off with 10 seated: 2 have to watch first
    expect(() => r.setConfig(people[0].id, config('sikka'))).toThrow('Sikka Line is for 2 to 8 players. Move 2 to watching first');
  });

  it('2v2 is exactly 4: a 5th newcomer watches, and turning it on with 5 seated is refused', () => {
    const { r, people, add } = lobby(4, 'bluff', { teams: true });
    expect(r.seatCap).toBe(4);
    const fifth = add('P5');
    expect(fifth.watching).toBe(true);
    r.setConfig(people[0].id, config('bluff'));
    expect(fifth.watching).toBe(false);
    expect(() => r.setConfig(people[0].id, config('bluff', { teams: true }))).toThrow('Teams need exactly 4 players. Move 1 to watching first');
  });

  it('a cup match room seats at most 5, even for an 8-seat game', () => {
    const r = new Room('CUP8');
    const names = ['A', 'B', 'C', 'D', 'E', 'F'];
    r.config = config('bluff');
    r.cupMatch = { cupId: 'c1', code: 'ABCDE', name: 'Cup', trophy: 'gold', matchId: 'm1', label: 'Final', board: 0, bestOf: 1, score: [], players: names.map((n) => `u_${n}`), deadline: null, decided: null, nextGameAt: null } as unknown as CupMatchLink;
    const members = names.map((n) => r.addMember(n, account(n)));
    expect(r.seatLimit).toBe(5);
    expect(r.seatCap).toBe(5);
    expect(members.filter((m) => !m.watching).length).toBe(5);
    expect(members[5].watching).toBe(true);
  });
});

describe('seat limits on one phone', () => {
  it('offline play seats at most 5, even for an 8-seat game', () => {
    const seats: LocalSeat[] = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, name: `P${i + 1}`, ...(i > 0 ? { bot: 'normal' as const } : {}) }));
    expect(() => createLocalGame('snakes', {}, seats)).toThrow('Saanp Seedhi needs 2 to 5 players');
  });
});
