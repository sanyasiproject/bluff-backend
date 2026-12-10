// Cup match room settings: carrom's mode by table (no database)
import { describe, expect, it } from 'vitest';
import type { CupDoc } from '../src/db/documents.js';
import { matchConfig } from '../src/cups/rooms.js';
import { Switches } from '../src/switches.js';
import type { CupMatchView, CupTable } from '../src/types.js';

const doc = (teams: boolean) => ({ settings: { teams } }) as unknown as CupDoc;
const match = (mode?: string) => ({ game: { game: 'carrom', ...(mode ? { opts: { mode } } : {}) } }) as unknown as CupMatchView;
const table = (n: number) => ({ board: 0, players: ['a', 'b', 'c', 'd'].slice(0, n), room: null, status: 'waiting', places: null }) as CupTable;
const modeOf = (teams: boolean, n: number, mode?: string) => matchConfig(doc(teams), match(mode), table(n), new Switches()).opts?.mode;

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
});
