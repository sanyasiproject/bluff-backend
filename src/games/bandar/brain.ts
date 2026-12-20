// Bandar Aaya! bots: Normal chases the nearest mango, Hard checks each move with rivals standing still, Expert samples rivals' moves
import { BANDAR_SNATCH, bandarKidStep, gridKing, type BandarMoveInput, type BandarView, type BotLevel } from '../../types.js';
import { copyBoard, playRound, type BandarBoard, type BandarPick } from './core.js';

const STAY = 4;
/** rival move samples the Expert plays each of its moves against */
/** the Expert's weights: rival samples, the next round's share, monkey distance, mango distance, rivals' losses, room to move */
const EXPERT = { samples: 16, look: 0.7, near1: 0.3, near2: 0.1, mango: 0.12, rival: 0.5, room: 0.04 };

const boardOf = (v: BandarView): BandarBoard => {
  const mango = new Array<boolean>(v.size * v.size).fill(false);
  for (const c of v.mangoes) mango[c] = true;
  return { size: v.size, trees: v.trees, gates: v.gates, homes: v.homes, kids: v.kids.map((k) => ({ ...k })), monkeys: v.monkeys.map((m) => ({ ...m })), mango };
};

/** moves that land in the yard and not on a tree */
export const legalMoves = (b: BandarBoard, cell: number): number[] => (cell < 0 ? [STAY] : [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((m) => bandarKidStep(b.size, b.trees, cell, m) >= 0));

/** king steps to the nearest mango (the board's width when none) */
function mangoDist(b: BandarBoard, cell: number): number {
  let best = b.size;
  b.mango.forEach((has, i) => {
    if (has) best = Math.min(best, gridKing(b.size, i, cell));
  });
  return best;
}

const euclid = (size: number, a: number, b: number) => Math.hypot(Math.floor(a / size) - Math.floor(b / size), (a % size) - (b % size));

/** the move that gets closest to a mango (ties by a coin), never straight onto a monkey */
function greedy(b: BandarBoard, i: number, rand: () => number, noise = 0.3): number {
  const kid = b.kids[i];
  let best = STAY;
  let bs = -Infinity;
  for (const m of legalMoves(b, kid.cell)) {
    const to = bandarKidStep(b.size, b.trees, kid.cell, m);
    let s = (b.mango[to] ? 3 : 0) - mangoDist(b, to) + rand() * noise;
    if (b.monkeys.some((x) => x.cell === to)) s -= 10;
    if (s > bs) {
      bs = s;
      best = m;
    }
  }
  return best;
}

/** how good the board after a round is for seat i (mangoes it can count on); 2v2 (mate >= 0): the partner's mangoes count too */
function value(before: BandarBoard, after: BandarBoard, out: ReturnType<typeof playRound>, i: number, deep: boolean, mate = -1): number {
  const kid = after.kids[i];
  let s = 0;
  if (out.picked.includes(i)) s += 1;
  // 2v2: the partner's mango is the team's; luring a monkey onto them costs the team
  if (mate >= 0 && out.picked.includes(mate)) s += 1;
  if (mate >= 0 && out.caught.includes(mate)) s -= Math.min(BANDAR_SNATCH, before.kids[mate].mangoes) + 1.5;
  if (out.caught.includes(i)) return s - Math.min(BANDAR_SNATCH, before.kids[i].mangoes) - 1.5;
  // monkeys close by next round
  for (const m of after.monkeys) {
    if (m.pinned > 0) continue;
    const d = euclid(after.size, m.cell, kid.cell);
    if (d <= 1) s -= deep ? EXPERT.near1 : 0.6;
    else if (d <= 2.3) s -= deep ? EXPERT.near2 : 0.2;
  }
  s -= (deep ? EXPERT.mango : 0.12) * mangoDist(after, kid.cell);
  if (deep) {
    // rivals' losses are my gain in the standings (2v2: the other team's only)
    const rivals = after.kids.filter((k, j) => j !== i && j !== mate && k.cell >= 0).length || 1;
    for (const j of out.caught) if (j !== i && j !== mate) s += (EXPERT.rival * Math.min(BANDAR_SNATCH, before.kids[j].mangoes)) / rivals;
    // a kid boxed in by trees and edges is easier to catch
    s += EXPERT.room * legalMoves(after, kid.cell).length;
  }
  return s;
}

/** a bot's move from its own view */
export function decide(v: BandarView, me: string, level: BotLevel, rand: () => number = Math.random): BandarMoveInput {
  const i = v.seats.indexOf(me);
  // 2v2: the partner's seat (their kid plays for the same score)
  const mateId = v.teams?.find((t) => t.includes(me))?.find((id) => id !== me);
  const mate = mateId ? v.seats.indexOf(mateId) : -1;
  const b = boardOf(v);
  const kid = b.kids[i];
  if (!kid || kid.cell < 0 || v.over) return { type: 'lock', move: STAY };
  if (level === 'normal') {
    const move = greedy(b, i, rand, 1.5);
    // now and then the banana when a monkey is right next to it
    const near = b.monkeys.some((m) => gridKing(b.size, m.cell, kid.cell) <= 1);
    return { type: 'lock', move, banana: kid.banana && near && rand() < 0.3 };
  }
  const left = Math.max(0, v.rounds - v.round) / v.rounds;
  const bananaCost = 0.4 + 1.6 * left;
  const options: BandarPick[] = legalMoves(b, kid.cell).flatMap((m) => (kid.banana ? [{ move: m, banana: false }, { move: m, banana: true }] : [{ move: m, banana: false }]));
  const deep = level === 'expert';
  const score = (p: BandarPick, rivals: (number | null)[]): number => {
    const after = copyBoard(b);
    const picks = b.kids.map((k, j) => (j === i ? p : k.cell < 0 ? null : { move: rivals[j] ?? STAY, banana: false }));
    const out = playRound(after, picks);
    const s = value(b, after, out, i, deep, mate) - (p.banana ? bananaCost : 0);
    if (!deep || out.caught.includes(i) || v.round >= v.rounds) return s;
    // the Expert looks one round further: its best next move with rivals standing still
    let next = -Infinity;
    for (const m of legalMoves(after, after.kids[i].cell)) {
      const again = copyBoard(after);
      const o2 = playRound(again, again.kids.map((k, j) => (j === i ? { move: m, banana: false } : k.cell < 0 ? null : { move: STAY, banana: false })));
      next = Math.max(next, value(after, again, o2, i, false, mate));
    }
    return s + EXPERT.look * next;
  };
  let samples: (number | null)[][];
  if (level === 'hard') samples = [b.kids.map(() => STAY)];
  else {
    samples = [];
    for (let s = 0; s < EXPERT.samples; s++) {
      samples.push(
        b.kids.map((k, j) => {
          if (j === i || k.cell < 0) return null;
          const r = rand();
          if (r < 0.6) return greedy(b, j, rand);
          if (r < 0.85) {
            const ms = legalMoves(b, k.cell);
            return ms[Math.floor(rand() * ms.length)];
          }
          return STAY;
        }),
      );
    }
  }
  let best = options[0];
  let bs = -Infinity;
  for (const p of options) {
    let total = 0;
    for (const r of samples) total += score(p, r);
    const s = total / samples.length + rand() * (level === 'hard' ? 0.2 : 0.02);
    if (s > bs) {
      bs = s;
      best = p;
    }
  }
  return { type: 'lock', move: best.move, banana: best.banana };
}
