// Sikka Line board helpers shared by the game and the bots: cells are rows × cols, row 0 at the top, -1 empty.

/** the four line directions as [dCol, dRow]: across, down, down-right, down-left */
export const DIRS: readonly [number, number][] = [[1, 0], [0, 1], [1, 1], [-1, 1]];

/** the run of colour c through at in one direction (at counts as c), as cell indexes end to end */
export function runThrough(cells: ArrayLike<number>, cols: number, rows: number, at: number, c: number, dx: number, dy: number): number[] {
  const x0 = at % cols;
  const y0 = Math.floor(at / cols);
  const back: number[] = [];
  const fwd: number[] = [];
  for (let k = 1; ; k++) {
    const x = x0 - dx * k;
    const y = y0 - dy * k;
    if (x < 0 || y < 0 || x >= cols || y >= rows || cells[y * cols + x] !== c) break;
    back.unshift(y * cols + x);
  }
  for (let k = 1; ; k++) {
    const x = x0 + dx * k;
    const y = y0 + dy * k;
    if (x < 0 || y < 0 || x >= cols || y >= rows || cells[y * cols + x] !== c) break;
    fwd.push(y * cols + x);
  }
  return [...back, at, ...fwd];
}

/** the longest line through at (at counted as colour c) */
export function longestAt(cells: ArrayLike<number>, cols: number, rows: number, at: number, c: number): number[] {
  let best: number[] = [];
  for (const [dx, dy] of DIRS) {
    const run = runThrough(cells, cols, rows, at, c, dx, dy);
    if (run.length > best.length) best = run;
  }
  return best;
}

/** how long the longest line through at would be (at counted as colour c); no arrays, for the bots */
export function lengthAt(cells: ArrayLike<number>, cols: number, rows: number, at: number, c: number): number {
  const x0 = at % cols;
  const y0 = Math.floor(at / cols);
  let best = 1;
  for (const [dx, dy] of DIRS) {
    let n = 1;
    for (let x = x0 + dx, y = y0 + dy; x >= 0 && y >= 0 && x < cols && y < rows && cells[y * cols + x] === c; x += dx, y += dy) n++;
    for (let x = x0 - dx, y = y0 - dy; x >= 0 && y >= 0 && x < cols && y < rows && cells[y * cols + x] === c; x -= dx, y -= dy) n++;
    if (n > best) best = n;
  }
  return best;
}

/** the row a coin dropped in col lands on, or -1 when the column is full */
export function dropRowOf(cells: ArrayLike<number>, cols: number, rows: number, col: number): number {
  for (let r = rows - 1; r >= 0; r--) if (cells[r * cols + col] === -1) return r;
  return -1;
}

/** a small fast board for the bots' search: play and undo by column */
export class SikkaBoard {
  readonly cells: Int8Array;
  /** coins in each column */
  readonly height: Int8Array;
  filled = 0;

  constructor(readonly cols: number, readonly rows: number, readonly line: number, from?: ArrayLike<number>) {
    this.cells = new Int8Array(cols * rows).fill(-1);
    this.height = new Int8Array(cols);
    if (from) {
      for (let i = 0; i < this.cells.length; i++) this.cells[i] = from[i];
      for (let col = 0; col < cols; col++) {
        let h = 0;
        for (let r = rows - 1; r >= 0 && this.cells[r * cols + col] !== -1; r--) h++;
        this.height[col] = h;
        this.filled += h;
      }
    }
  }

  get full(): boolean {
    return this.filled === this.cells.length;
  }

  /** the cell a coin in col would take, or -1 */
  cellOf(col: number): number {
    const h = this.height[col];
    return h >= this.rows ? -1 : (this.rows - 1 - h) * this.cols + col;
  }

  /** drops colour c in col (must not be full); true when it makes a line */
  play(col: number, c: number): boolean {
    const at = this.cellOf(col);
    this.cells[at] = c;
    this.height[col]++;
    this.filled++;
    return lengthAt(this.cells, this.cols, this.rows, at, c) >= this.line;
  }

  undo(col: number): void {
    this.height[col]--;
    this.filled--;
    this.cells[(this.rows - 1 - this.height[col]) * this.cols + col] = -1;
  }

  /** colour c would make a line at this empty cell */
  winsAt(at: number, c: number): boolean {
    return lengthAt(this.cells, this.cols, this.rows, at, c) >= this.line;
  }

  /** columns where colour c lines up with its next coin */
  winningCols(c: number): number[] {
    const out: number[] = [];
    for (let col = 0; col < this.cols; col++) {
      const at = this.cellOf(col);
      if (at >= 0 && this.winsAt(at, c)) out.push(col);
    }
    return out;
  }
}

const WINDOWS = new Map<string, Int16Array[]>();

/** every run of `line` cells in a row on the board (cached by size) */
export function windowsOf(cols: number, rows: number, line: number): Int16Array[] {
  const key = `${cols}x${rows}x${line}`;
  const hit = WINDOWS.get(key);
  if (hit) return hit;
  const out: Int16Array[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      for (const [dx, dy] of DIRS) {
        const ex = x + dx * (line - 1);
        const ey = y + dy * (line - 1);
        if (ex < 0 || ex >= cols || ey >= rows) continue;
        const w = new Int16Array(line);
        for (let k = 0; k < line; k++) w[k] = (y + dy * k) * cols + x + dx * k;
        out.push(w);
      }
    }
  }
  WINDOWS.set(key, out);
  return out;
}
