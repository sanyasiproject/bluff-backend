// Aaina Mahal helpers shared by the rules and the bots: setup, open pushes and lit murals (on the shared aainaTrace / aainaPush)
import type { RandomInt } from '../../rand.js';
import { AAINA_PUSH_LINES, AAINA_SIZE, aainaPush, aainaTrace, sameAainaSlot, type AainaMural, type AainaSide, type AainaSlot, type AainaTile } from '../../types.js';

export const AAINA_SIDES: readonly AainaSide[] = ['T', 'R', 'B', 'L'];

/** chance in percent that a tile is a mirror, by the mirrors option */
export const AAINA_MIRROR_PCT = { few: 25, normal: 40, many: 55 } as const;
export type AainaMirrors = keyof typeof AAINA_MIRROR_PCT;

/** lanterns in seat order on even slots (never on a push line); the 4 of them are one quarter turn apart */
export const AAINA_LANTERNS: Record<number, readonly AainaSlot[]> = {
  2: [{ side: 'L', index: 2 }, { side: 'R', index: 4 }],
  3: [{ side: 'L', index: 2 }, { side: 'T', index: 4 }, { side: 'R', index: 4 }],
  4: [{ side: 'L', index: 2 }, { side: 'T', index: 4 }, { side: 'R', index: 4 }, { side: 'B', index: 2 }],
};

/** the 10 murals' values: mostly 1s and 2s, a few 3s */
export const AAINA_MURAL_VALUES: readonly (1 | 2 | 3)[] = [1, 1, 1, 1, 2, 2, 2, 2, 3, 3];

/** setups tried before the fairest one so far is kept anyway */
const SETUP_TRIES = 60;

/** one push: the slot and the spare as it goes in */
export type AainaPushMove = { side: AainaSide; index: number; tile: AainaTile };

/** a slot as 0..27 (side order T R B L) */
export const slotKey = (s: AainaSlot): number => AAINA_SIDES.indexOf(s.side) * AAINA_SIZE + s.index;

/** mural values by slotKey (0: no mural) */
export function muralTable(murals: readonly AainaMural[]): Uint8Array {
  const t = new Uint8Array(AAINA_SIDES.length * AAINA_SIZE);
  for (const m of murals) t[slotKey(m)] = m.value;
  return t;
}

/** the mural value a lantern's beam lights on these tiles (0: none) */
export function litValue(tiles: readonly number[], lantern: AainaSlot, table: Uint8Array): number {
  return table[slotKey(aainaTrace(tiles, lantern).exit)];
}

/** the pushes open now: every push line but the blocked slot, with the spare as it is or turned */
export function aainaMoves(spare: AainaTile, blocked: AainaSlot | null): AainaPushMove[] {
  const tiles: AainaTile[] = spare === 0 ? [0] : [spare, spare === 1 ? 2 : 1];
  const out: AainaPushMove[] = [];
  for (const side of AAINA_SIDES) {
    for (const index of AAINA_PUSH_LINES) {
      if (sameAainaSlot({ side, index }, blocked)) continue;
      for (const tile of tiles) out.push({ side, index, tile });
    }
  }
  return out;
}

export type AainaSetup = { tiles: AainaTile[]; spare: AainaTile; murals: AainaMural[] };

const rollTile = (pct: number, rand: RandomInt): AainaTile => (rand(100) < pct ? ((1 + rand(2)) as AainaTile) : 0);

function shuffle<T>(list: T[], rand: RandomInt): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/** 1 to 4 murals on each side */
const spreadOk = (slots: readonly AainaSlot[]): boolean =>
  AAINA_SIDES.every((side) => {
    const k = slots.filter((m) => m.side === side).length;
    return k >= 1 && k <= 4;
  });

function roll(lanterns: readonly AainaSlot[], pct: number, rand: RandomInt): AainaSetup {
  const tiles = Array.from({ length: AAINA_SIZE * AAINA_SIZE }, () => rollTile(pct, rand));
  const spare = rollTile(pct, rand);
  // no lantern starts lit: murals keep off the lanterns and the slots their beams leave by now
  const taken = [...lanterns, ...lanterns.map((l) => aainaTrace(tiles, l).exit)];
  const free: AainaSlot[] = [];
  for (const side of AAINA_SIDES) {
    for (let index = 0; index < AAINA_SIZE; index++) if (!taken.some((l) => sameAainaSlot(l, { side, index }))) free.push({ side, index });
  }
  let slots = shuffle(free, rand).slice(0, AAINA_MURAL_VALUES.length);
  for (let tries = 0; tries < 20 && !spreadOk(slots); tries++) slots = shuffle(free, rand).slice(0, AAINA_MURAL_VALUES.length);
  const values = shuffle([...AAINA_MURAL_VALUES], rand);
  const murals = values.map((value, i) => ({ ...slots[i], value }));
  // murals in slot order, so the view reads the same way round every time
  murals.sort((a, b) => slotKey(a) - slotKey(b));
  return { tiles, spare, murals };
}

/** pushes (any open line, any tile) that light a mural for each lantern */
export function litChances(tiles: readonly number[], lanterns: readonly AainaSlot[], table: Uint8Array): number[] {
  const count = lanterns.map(() => 0);
  for (const side of AAINA_SIDES) {
    for (const index of AAINA_PUSH_LINES) {
      for (const tile of [0, 1, 2] as AainaTile[]) {
        const next = aainaPush(tiles, { side, index }, tile).tiles;
        lanterns.forEach((l, i) => {
          if (litValue(next, l, table) > 0) count[i]++;
        });
      }
    }
  }
  return count;
}

/** pushes (of any tile at any line) that must light a mural for each lantern at the start */
export const AAINA_MIN_CHANCES = 3;

/** how far a start is from fair (0: fair): 1 to 4 murals on each side, no beam lit yet, every lantern lit by a few pushes */
export function unfairness(s: AainaSetup, lanterns: readonly AainaSlot[]): number {
  const table = muralTable(s.murals);
  let bad = spreadOk(s.murals) ? 0 : 100;
  bad += 100 * lanterns.filter((l) => litValue(s.tiles, l, table) > 0).length;
  for (const k of litChances(s.tiles, lanterns, table)) bad += Math.max(0, AAINA_MIN_CHANCES - k);
  return bad;
}

export const fairStart = (s: AainaSetup, lanterns: readonly AainaSlot[]): boolean => unfairness(s, lanterns) === 0;

/** a seeded board for `players` lanterns; re-rolled until the start is fair (after SETUP_TRIES the fairest roll is kept) */
export function aainaSetup(players: number, mirrors: AainaMirrors, rand: RandomInt): AainaSetup {
  const lanterns = AAINA_LANTERNS[players];
  const pct = AAINA_MIRROR_PCT[mirrors] ?? AAINA_MIRROR_PCT.normal;
  let best = roll(lanterns, pct, rand);
  let bad = unfairness(best, lanterns);
  for (let tries = 1; tries < SETUP_TRIES && bad > 0; tries++) {
    const s = roll(lanterns, pct, rand);
    const b = unfairness(s, lanterns);
    if (b < bad) [best, bad] = [s, b];
  }
  return best;
}
