// Domineering board helpers shared by the rules and the bots (pure).
import { domineeringCornerCells, type DomineeringCorner } from '../../types.js';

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

/** the lobby's pieces choice: 'corners' adds L corners, anything else is plain dominoes */
export const domPieces = (v: unknown): DomPieces => (v === 'corners' ? 'corners' : 'dominoes');

export type DomPieces = 'dominoes' | 'corners';

/** 'own': each side its own way; 'both': anyone down or across */
export type DomLay = 'own' | 'both';

/** is v one of an L corner's 4 turns (the empty square of its 2x2 box)? */
export const isDomCorner = (v: unknown): v is DomineeringCorner => v === 0 || v === 1 || v === 2 || v === 3;

/** can an L corner go in the 2x2 box with its top-left square on `cell`, leaving square `corner` empty? cells: -1 empty */
export function domCornerFits(cells: ArrayLike<number>, size: number, cell: number, corner: number): boolean {
  if (!isDomCorner(corner)) return false;
  const squares = domineeringCornerCells(size, cell, corner);
  return squares !== null && squares.every((i) => cells[i] === -1);
}

/** every L corner that fits now */
export function domCorners(cells: ArrayLike<number>, size: number): { cell: number; corner: DomineeringCorner }[] {
  const out: { cell: number; corner: DomineeringCorner }[] = [];
  for (let cell = 0; cell < size * size; cell++) {
    for (const corner of [0, 1, 2, 3] as const) if (domCornerFits(cells, size, cell, corner)) out.push({ cell, corner });
  }
  return out;
}
