// Cup match room settings: carrom's mode by table, and Pair up rooms (sides by team, places for both partners) (no database)
import { describe, expect, it } from 'vitest';
import type { CupDoc } from '../src/db/documents.js';
import { absentAccounts, accountPlaces, arrangeSeats, isPairs, matchConfig } from '../src/cups/rooms.js';
import { CUP_TEXT } from '../src/cups/text.js';
import type { MemberAccount } from '../src/models.js';
import { Room } from '../src/rooms.js';
import { Switches } from '../src/switches.js';
import { DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, type CupMatchLink, type CupMatchView, type CupTable, type GameKind } from '../src/types.js';

const doc = (teams: boolean, pairs?: boolean) => ({ settings: { teams, ...(pairs !== undefined && { pairs }) } }) as unknown as CupDoc;
const match = (mode?: string, game: GameKind = 'carrom') => ({ game: { game, ...(mode ? { opts: { mode } } : {}) } }) as unknown as CupMatchView;
const table = (n: number, players = ['a', 'b', 'c', 'd']) => ({ board: 0, players: players.slice(0, n), room: null, status: 'waiting', places: null }) as CupTable;
const modeOf = (teams: boolean, n: number, mode?: string, pairs?: boolean) => matchConfig(doc(teams, pairs), match(mode), table(n), new Switches()).opts?.mode;

describe('cup carrom mode', () => {
  it('a solo table of 4 plays Points, never Classic partners, so every player gets a place', () => {
    expect(modeOf(false, 4)).toBe('freestyle');
    expect(modeOf(false, 4, 'classic')).toBe('freestyle');
    expect(modeOf(false, 4, 'freestyle')).toBe('freestyle');
  });

  it("1 v 1 keeps the chosen mode (none: the game's default, Classic), and a team match plays Classic 2 v 2", () => {
    expect(modeOf(false, 2)).toBeUndefined();
    expect(modeOf(false, 2, 'classic')).toBe('classic');
    expect(modeOf(false, 2, 'freestyle')).toBe('freestyle');
    expect(modeOf(true, 4, 'freestyle')).toBe('classic');
  });

  it('a Pair up team match keeps the chosen mode: 2 seats, each team sharing one', () => {
    expect(modeOf(true, 4, 'freestyle', true)).toBe('freestyle');
    expect(modeOf(true, 4, 'classic', true)).toBe('classic');
  });
});

const account = (n: string): MemberAccount => ({ userId: `u_${n}`, username: n.toLowerCase(), coins: 0, level: 3, stats: null, avatar: null, back: DEFAULT_CARD_BACK, table: DEFAULT_TABLE_THEME, habits: null });

describe('cup Pair up rooms', () => {
  it('the room config has pairs on (2v2 off) only for a shareable game in a Pair up team cup', () => {
    const cfg = (d: CupDoc, game: GameKind) => matchConfig(d, match(undefined, game), table(4), new Switches());
    expect([cfg(doc(true, true), 'uttt').pairs, cfg(doc(true, true), 'uttt').teams]).toEqual([true, false]);
    expect([cfg(doc(true, true), 'ludo').pairs, cfg(doc(true, true), 'ludo').teams]).toEqual([true, false]);
    expect([cfg(doc(true, false), 'ludo').pairs, cfg(doc(true, false), 'ludo').teams]).toEqual([false, true]);
    expect(cfg(doc(true, true), 'fruit').pairs).toBe(false);
    expect(cfg(doc(true), 'uttt').pairs).toBe(false);
    expect(cfg(doc(false, true), 'uttt').pairs).toBe(false);
    expect(isPairs(doc(true, true), match(undefined, 'uttt'), { ...table(4), board: 1 })).toBe(false);
  });

  /** a cup room for a Pair up table A0, B0, A1, B1 (accounts u_<name>), people joined in this order */
  function cupRoom(order: string[]) {
    const players = ['Asha', 'Bala', 'Amar', 'Bindu'].map((n) => `u_${n}`);
    const r = new Room('CUPPA');
    r.cupMatch = { cupId: 'c1', code: 'ABCDE', name: 'Cup', trophy: 'gold', matchId: 'm1', label: 'Final', board: 0, bestOf: 1, score: [], players, deadline: null, decided: null, nextGameAt: null } as unknown as CupMatchLink;
    r.config = matchConfig(doc(true, true), match(undefined, 'uttt'), table(4, players), new Switches());
    const by: Record<string, string> = {};
    for (const n of order) {
      const m = r.addMember(n, account(n));
      m.games = ['uttt'];
      m.hasPairs = true;
      by[n] = m.id;
    }
    return { r, players, by };
  }

  it('each team shares its own side whatever order they join in; the cup decides, so no moves, shuffles or swaps', () => {
    const { r, players, by } = cupRoom(['Bindu', 'Asha', 'Bala', 'Amar']);
    expect(r.pairsOn).toBe(true);
    expect(r.view(by.Asha).sides!.map((s) => [...s].sort())).toEqual([[by.Asha, by.Amar].sort(), [by.Bala, by.Bindu].sort()]);
    expect(() => r.moveToSide(by.Amar, 1)).toThrow(CUP_TEXT.roomLocked);
    expect(() => r.shufflePairs(r.hostId)).toThrow(CUP_TEXT.roomLocked);
    expect(() => r.askSwap(by.Amar, by.Bala)).toThrow(CUP_TEXT.roomLocked);
    // the runner seats them in table order: each captain owns the team's seat
    arrangeSeats(r, players, false);
    expect(r.view(by.Asha).sides).toEqual([[by.Asha, by.Amar], [by.Bala, by.Bindu]]);
    r.start(r.hostId);
    expect(r.plugged!.order).toEqual([by.Asha, by.Bala]);
    expect([r.seatOf(by.Amar), r.seatOf(by.Bindu)]).toEqual([by.Asha, by.Bala]);
  });

  it("places by account count both partners of each seat, live and from the saved record; a seat given up is absent for both", () => {
    const { r, players, by } = cupRoom(['Asha', 'Bala', 'Amar', 'Bindu']);
    const [a0, b0, a1, b1] = players;
    arrangeSeats(r, players, false);
    r.start(r.hostId);
    // Amar leaves: Asha plays on alone, and Amar still counts with the seat
    r.removeMember(by.Amar);
    r.forfeit(by.Bala);
    expect(r.plugged!.over).toBe(true);
    const rec = r.snapshot('finished')!;
    expect(accountPlaces(r, rec)).toEqual([[a0, a1], [b0, b1]]);
    expect(absentAccounts(r, rec).sort()).toEqual([b0, b1].sort());
    // the same game from its record (the room moved on): one player per person with the seat's index
    const saved = { ...rec, gameId: 'gone' };
    expect(accountPlaces(r, saved)).toEqual([[a0, a1], [b0, b1]]);
  });
});
