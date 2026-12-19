// Bandar Aaya!'s round, steps 1–7 (bananas, kids, catches, monkeys, squabbles, mangoes): shared by the game and the bots
import { BANDAR_BANANA_RADIUS, BANDAR_BANANA_ROUNDS, bandarKidStep, bandarPreview, gridKing, type BandarKid, type BandarMonkey } from '../../types.js';

/** the yard and everything on it (kids by seat; an out kid has cell -1) */
export interface BandarBoard {
  size: number;
  trees: boolean[];
  gates: number[];
  homes: number[];
  kids: BandarKid[];
  monkeys: BandarMonkey[];
  /** mango by cell */
  mango: boolean[];
}

/** one seat's locked choice */
export interface BandarPick {
  move: number;
  banana: boolean;
}

/** what a round's steps 1–7 did, by seat index */
export interface BandarOutcome {
  bananas: number[];
  /** kids caught (stepping onto a monkey, or a monkey landing on them) */
  caught: number[];
  picked: number[];
  squabbles: number;
}

/** a deep enough copy to play a round on */
export const copyBoard = (b: BandarBoard): BandarBoard => ({
  size: b.size,
  trees: b.trees,
  gates: b.gates,
  homes: b.homes,
  kids: b.kids.map((k) => ({ ...k })),
  monkeys: b.monkeys.map((m) => ({ ...m })),
  mango: [...b.mango],
});

/** plays steps 1–7 on the board in place (caught kids stay where they were caught; the game scatters and respawns them) */
export function playRound(b: BandarBoard, picks: readonly (BandarPick | null)[]): BandarOutcome {
  const { size, trees, kids, monkeys } = b;
  // (1) bananas pin every monkey near the thrower's cell before anyone moves
  const bananas: number[] = [];
  kids.forEach((k, i) => {
    const p = picks[i];
    if (!p || !p.banana || !k.banana || k.cell < 0) return;
    k.banana = false;
    bananas.push(i);
    for (const m of monkeys) if (gridKing(size, m.cell, k.cell) <= BANDAR_BANANA_RADIUS) m.pinned = BANDAR_BANANA_ROUNDS;
  });
  // (2) kids move
  kids.forEach((k, i) => {
    const p = picks[i];
    if (!p || k.cell < 0) return;
    const to = bandarKidStep(size, trees, k.cell, p.move);
    if (to >= 0) k.cell = to;
  });
  // (3) a kid that stepped onto a monkey is caught; that monkey climbs home instead of stepping
  const caught = new Set<number>();
  const home = new Set<number>();
  kids.forEach((k, i) => {
    if (k.cell < 0) return;
    monkeys.forEach((m, j) => {
      if (m.cell === k.cell) {
        caught.add(i);
        home.add(j);
      }
    });
  });
  // (4) unpinned monkeys step toward their nearest uncaught kid
  const next = bandarPreview(size, trees, monkeys, kids);
  monkeys.forEach((m, j) => {
    m.cell = home.has(j) ? m.home : next[j];
    if (m.pinned > 0) m.pinned--;
  });
  // (5) monkeys sharing a square squabble: all but the lowest index climb home
  const first = new Map<number, number>();
  const sent: number[] = [];
  monkeys.forEach((m, j) => {
    if (!first.has(m.cell)) first.set(m.cell, j);
    else sent.push(j);
  });
  const squabbles = new Set(sent.map((j) => monkeys[j].cell)).size;
  for (const j of sent) monkeys[j].cell = monkeys[j].home;
  // (6) a monkey on a kid catches every kid there and climbs home
  const landed: number[] = [];
  monkeys.forEach((m, j) => {
    let hit = false;
    kids.forEach((k, i) => {
      if (k.cell >= 0 && k.cell === m.cell && !caught.has(i)) {
        caught.add(i);
        hit = true;
      }
    });
    if (hit) landed.push(j);
  });
  for (const j of landed) monkeys[j].cell = monkeys[j].home;
  // (7) uncaught kids take the mango under them; two kids on one mango: nobody
  const on = new Map<number, number>();
  kids.forEach((k, i) => {
    if (k.cell >= 0 && !caught.has(i)) on.set(k.cell, (on.get(k.cell) ?? 0) + 1);
  });
  const picked: number[] = [];
  kids.forEach((k, i) => {
    if (k.cell < 0 || caught.has(i) || !b.mango[k.cell] || on.get(k.cell) !== 1) return;
    b.mango[k.cell] = false;
    k.mangoes++;
    picked.push(i);
  });
  return { bananas, caught: [...caught].sort((x, y) => x - y), picked, squabbles };
}

/** cells nothing stands on: not a tree, gate, kid, monkey or mango */
export function freeCells(b: BandarBoard): boolean[] {
  const free = b.trees.map((t) => !t);
  for (const g of b.gates) free[g] = false;
  for (const k of b.kids) if (k.cell >= 0) free[k.cell] = false;
  for (const m of b.monkeys) free[m.cell] = false;
  b.mango.forEach((has, i) => {
    if (has) free[i] = false;
  });
  return free;
}
