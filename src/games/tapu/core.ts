// Tapu search state for the bots: tiles, pieces and turn order, with play / undo (never saved with the game)

const NEIGHBOURS = new Map<number, Int16Array[]>();

/** the up-to-8 cells around each cell of a size × size board */
export function neighboursOf(size: number): Int16Array[] {
  let out = NEIGHBOURS.get(size);
  if (out) return out;
  out = [];
  for (let i = 0; i < size * size; i++) {
    const r = Math.floor(i / size);
    const c = i % size;
    const list: number[] = [];
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const nr = r + dr;
        const nc = c + dc;
        if ((dr || dc) && nr >= 0 && nc >= 0 && nr < size && nc < size) list.push(nr * size + nc);
      }
    }
    out.push(Int16Array.from(list));
  }
  NEIGHBOURS.set(size, out);
  return out;
}

/** one undo record: who moved from where, which tile sank (-1 none); out: a player taken off the board */
type Undo = { p: number; from: number; to: number; sink: number; out: boolean };

/** players in turn order from the bot (index 0); pos -1 once out */
export class TapuCore {
  readonly n: number;
  readonly nb: Int16Array[];
  readonly tiles: Uint8Array;
  readonly occ: Uint8Array;
  readonly pos: number[];
  private readonly stack: Undo[] = [];

  constructor(readonly size: number, tiles: readonly boolean[], pos: readonly number[]) {
    this.n = pos.length;
    this.nb = neighboursOf(size);
    this.tiles = Uint8Array.from(tiles, (t) => (t ? 1 : 0));
    this.occ = new Uint8Array(size * size);
    this.pos = [...pos];
    for (const p of pos) if (p >= 0) this.occ[p] = 1;
  }

  /** cells player p may step to */
  moves(p: number): number[] {
    const at = this.pos[p];
    if (at < 0) return [];
    const out: number[] = [];
    for (const c of this.nb[at]) if (this.tiles[c] && !this.occ[c]) out.push(c);
    return out;
  }

  /** how many steps player p has */
  mobility(p: number): number {
    const at = this.pos[p];
    if (at < 0) return 0;
    let k = 0;
    for (const c of this.nb[at]) if (this.tiles[c] && !this.occ[c]) k++;
    return k;
  }

  alive(p: number): boolean {
    return this.pos[p] >= 0;
  }

  /** the next player still on the board after p (p itself when no one else is) */
  next(p: number): number {
    for (let s = 1; s <= this.n; s++) {
      const q = (p + s) % this.n;
      if (this.pos[q] >= 0) return q;
    }
    return p;
  }

  /** p steps to `to` (may be where it stands) and sinks `sink` (-1: none) */
  play(p: number, to: number, sink: number): void {
    const from = this.pos[p];
    this.occ[from] = 0;
    this.occ[to] = 1;
    this.pos[p] = to;
    if (sink >= 0) this.tiles[sink] = 0;
    this.stack.push({ p, from, to, sink, out: false });
  }

  /** p is stuck and leaves the board */
  knockOut(p: number): void {
    const from = this.pos[p];
    this.occ[from] = 0;
    this.pos[p] = -1;
    this.stack.push({ p, from, to: -1, sink: -1, out: true });
  }

  /** moves played on this core (undo back to a mark after a timeout) */
  get played(): number {
    return this.stack.length;
  }

  undo(): void {
    const u = this.stack.pop()!;
    if (u.out) {
      this.pos[u.p] = u.from;
      this.occ[u.from] = 1;
      return;
    }
    if (u.sink >= 0) this.tiles[u.sink] = 1;
    this.occ[u.to] = 0;
    this.occ[u.from] = 1;
    this.pos[u.p] = u.from;
  }

  /** tiles each player reaches strictly first (8-way steps over tiles, pieces block); index by player */
  reach(): number[] {
    const cells = this.size * this.size;
    const owner = new Int8Array(cells).fill(-1);
    const dist = new Int16Array(cells).fill(-1);
    const queue = new Int16Array(cells);
    let head = 0;
    let tail = 0;
    for (let p = 0; p < this.n; p++) {
      const at = this.pos[p];
      if (at < 0) continue;
      owner[at] = p;
      dist[at] = 0;
      queue[tail++] = at;
    }
    const count = new Array<number>(this.n).fill(0);
    while (head < tail) {
      const c = queue[head++];
      const o = owner[c];
      for (const x of this.nb[c]) {
        if (!this.tiles[x] || this.occ[x]) continue;
        if (dist[x] < 0) {
          dist[x] = dist[c] + 1;
          owner[x] = o;
          queue[tail++] = x;
          if (o >= 0) count[o]++;
        } else if (dist[x] === dist[c] + 1 && owner[x] !== o && owner[x] >= 0) {
          // reached at the same time by two players: nobody's
          count[owner[x]]--;
          owner[x] = -2;
        }
      }
    }
    return count;
  }
}
