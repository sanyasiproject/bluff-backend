// Goti Kood rules core: the board as numbers, every legal move as a full path, and play/undo; shared by the game and the bots.
import { gotiStartCells, type GotiPiece, type GotiStyle } from '../../types.js';

/** 1 white (moves up, first), -1 black */
export type Side = 1 | -1;
/** one legal move: the path [from, land1, ...], the squares of the pieces it takes, and whether a man ends as a king */
export interface GotiMove {
  path: number[];
  captured: number[];
  crowned: boolean;
  /** a man moved (resets the quiet count) */
  man: boolean;
}

/** cell values: 0 empty, 1 white man, 2 white king, -1 black man, -2 black king */
export const PIECE_CODE: Record<GotiPiece, number> = { w: 1, W: 2, b: -1, B: -2 };
const CODE_PIECE: Record<number, GotiPiece | null> = { 0: null, 1: 'w', 2: 'W', [-1]: 'b', [-2]: 'B' };
export const pieceOf = (v: number): GotiPiece | null => CODE_PIECE[v] ?? null;

/** the start position as numbers */
export function startCells(size: number): Int8Array {
  return Int8Array.from(gotiStartCells(size), (p) => (p ? PIECE_CODE[p] : 0));
}

// diagonals: 0 up-left, 1 up-right, 2 down-left, 3 down-right
const DIRS: [number, number][] = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
const RAYS = new Map<number, number[][][]>();

/** squares along each diagonal from each square, nearest first (cached per board size) */
export function raysOf(size: number): number[][][] {
  let r = RAYS.get(size);
  if (r) return r;
  r = [];
  for (let i = 0; i < size * size; i++) {
    const row = Math.floor(i / size);
    const col = i % size;
    r.push(DIRS.map(([dr, dc]) => {
      const out: number[] = [];
      for (let k = 1; ; k++) {
        const rr = row + dr * k;
        const cc = col + dc * k;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) break;
        out.push(rr * size + cc);
      }
      return out;
    }));
  }
  RAYS.set(size, r);
  return r;
}

/** a side's forward diagonals: white goes up */
const forward = (side: Side, d: number): boolean => (side === 1 ? d < 2 : d >= 2);
/** the row where a side's men are crowned */
export const farRow = (side: Side, size: number): number => (side === 1 ? 0 : size - 1);

/** board and rules: everything a search needs, nothing about players */
export interface GotiRules {
  size: number;
  style: GotiStyle;
  force: boolean;
}

/** quiet (non-capturing) moves of one side */
export function quietMoves(cells: Int8Array, side: Side, r: GotiRules): GotiMove[] {
  const rays = raysOf(r.size);
  const flying = r.style !== 'classic';
  const far = farRow(side, r.size);
  const out: GotiMove[] = [];
  for (let sq = 0; sq < cells.length; sq++) {
    const v = cells[sq] * side;
    if (v <= 0) continue;
    const king = v === 2;
    for (let d = 0; d < 4; d++) {
      if (!king && !forward(side, d)) continue;
      const ray = rays[sq][d];
      for (let k = 0; k < ray.length; k++) {
        const to = ray[k];
        if (cells[to] !== 0) break;
        out.push({ path: [sq, to], captured: [], crowned: !king && Math.floor(to / r.size) === far, man: !king });
        if (!king || !flying) break;
      }
    }
  }
  return out;
}

/** every capture chain of one side (all of them: no maximum rule here) */
export function captureMoves(cells: Int8Array, side: Side, r: GotiRules): GotiMove[] {
  const out: GotiMove[] = [];
  for (let sq = 0; sq < cells.length; sq++) {
    const v = cells[sq] * side;
    if (v <= 0) continue;
    // the piece leaves its square for the chain
    const keep = cells[sq];
    cells[sq] = 0;
    chain(cells, side, r, sq, v === 2, v !== 2, [sq], [], out);
    cells[sq] = keep;
  }
  return out;
}

/** the squares a piece at pos may land on after taking the next enemy along diagonal d; [] when none */
function jumpsFrom(cells: Int8Array, side: Side, r: GotiRules, pos: number, king: boolean, d: number, taken: number[]): { over: number; lands: number[] } | null {
  const ray = raysOf(r.size)[pos][d];
  if (king && r.style !== 'classic') {
    let i = 0;
    while (i < ray.length && cells[ray[i]] === 0) i++;
    if (i >= ray.length) return null;
    const over = ray[i];
    // own pieces and pieces already taken this chain block the way
    if (cells[over] * side >= 0 || taken.includes(over)) return null;
    const lands: number[] = [];
    for (let j = i + 1; j < ray.length && cells[ray[j]] === 0; j++) lands.push(ray[j]);
    return lands.length ? { over, lands } : null;
  }
  if (!king && r.style === 'classic' && !forward(side, d)) return null;
  if (ray.length < 2) return null;
  const over = ray[0];
  if (cells[over] * side >= 0 || taken.includes(over) || cells[ray[1]] !== 0) return null;
  return { over, lands: [ray[1]] };
}

/** can a piece at pos take anything more this chain */
function canTake(cells: Int8Array, side: Side, r: GotiRules, pos: number, king: boolean, taken: number[]): boolean {
  for (let d = 0; d < 4; d++) if (jumpsFrom(cells, side, r, pos, king, d, taken)) return true;
  return false;
}

// walks one capture chain; a chain goes on while it can and records a move where it has to stop
function chain(cells: Int8Array, side: Side, r: GotiRules, pos: number, king: boolean, wasMan: boolean, path: number[], taken: number[], out: GotiMove[]): void {
  const far = farRow(side, r.size);
  let went = false;
  for (let d = 0; d < 4; d++) {
    const j = jumpsFrom(cells, side, r, pos, king, d, taken);
    if (!j) continue;
    const next = [...taken, j.over];
    // a flying king must land where it can go on taking, if any landing allows it
    let lands = j.lands;
    if (lands.length > 1) {
      const on = lands.filter((l) => canTake(cells, side, r, l, true, next));
      if (on.length) lands = on;
    }
    for (const land of lands) {
      went = true;
      const onFar = Math.floor(land / r.size) === far;
      const p = [...path, land];
      if (!king && onFar && r.style === 'classic') {
        // classic: crowning ends the move
        out.push({ path: p, captured: next, crowned: true, man: true });
        continue;
      }
      // russian: crowned mid-chain, it keeps taking as a king; international: a man stays a man until the move ends
      const nowKing = king || (onFar && r.style === 'russian');
      chain(cells, side, r, land, nowKing, wasMan, p, next, out);
    }
  }
  if (!went && taken.length > 0) {
    const crowned = wasMan && (king || Math.floor(pos / r.size) === far);
    out.push({ path, captured: taken, crowned, man: wasMan });
  }
}

/** the legal moves: force on = a capture must be taken (international: the most pieces); force off = any capture or quiet move */
export function legalMoves(cells: Int8Array, side: Side, r: GotiRules): GotiMove[] {
  let caps = captureMoves(cells, side, r);
  if (r.force && r.style === 'international' && caps.length > 1) {
    const most = Math.max(...caps.map((m) => m.captured.length));
    caps = caps.filter((m) => m.captured.length === most);
  }
  if (r.force && caps.length) return caps;
  return caps.length ? [...caps, ...quietMoves(cells, side, r)] : quietMoves(cells, side, r);
}

/** what play() changed, for undo */
export interface Undo {
  piece: number;
  taken: number[];
}

/** plays a move on the cells (captured pieces come off at the end of the chain) */
export function play(cells: Int8Array, m: GotiMove): Undo {
  const from = m.path[0];
  const to = m.path[m.path.length - 1];
  const piece = cells[from];
  const taken = m.captured.map((c) => cells[c]);
  cells[from] = 0;
  for (const c of m.captured) cells[c] = 0;
  cells[to] = m.crowned ? (piece > 0 ? 2 : -2) : piece;
  return { piece, taken };
}

export function unplay(cells: Int8Array, m: GotiMove, u: Undo): void {
  cells[m.path[m.path.length - 1]] = 0;
  m.captured.forEach((c, i) => (cells[c] = u.taken[i]));
  cells[m.path[0]] = u.piece;
}

/** same position key for the repetition rule */
export const positionKey = (cells: Int8Array, side: Side): string => `${side}:${Array.from(cells).join(',')}`;

export const pathKey = (path: number[]): string => path.join('-');
