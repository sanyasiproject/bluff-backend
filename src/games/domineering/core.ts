// Domineering board helpers shared by the rules and the bots (pure).

export type DomDir = 'down' | 'across';

/** the board size for a lobby choice: 6, 7 or 8 (default 7) */
export const domSize = (v: unknown): number => ([6, 7, 8].includes(Number(v)) ? Number(v) : 7);

/** the second square a domino laid from `cell` covers */
export const domPartner = (cell: number, size: number, dir: DomDir): number => (dir === 'down' ? cell + size : cell + 1);

/** can `dir` lay a domino with its top (down) or left (across) square on `cell`? cells: -1 empty */
export function domFits(cells: ArrayLike<number>, size: number, cell: number, dir: DomDir): boolean {
  if (!Number.isInteger(cell) || cell < 0 || cell >= size * size) return false;
  if (dir === 'down' ? Math.floor(cell / size) >= size - 1 : cell % size >= size - 1) return false;
  return cells[cell] === -1 && cells[domPartner(cell, size, dir)] === -1;
}

/** every cell `dir` could lay a domino from now */
export function domPlaces(cells: ArrayLike<number>, size: number, dir: DomDir): number[] {
  const out: number[] = [];
  for (let cell = 0; cell < size * size; cell++) if (domFits(cells, size, cell, dir)) out.push(cell);
  return out;
}
