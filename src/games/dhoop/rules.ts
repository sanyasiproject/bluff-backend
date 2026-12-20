// Dhoop Chhaon's pure rules: checking a seat's actions and resolving one phase (the game and the bots' look-ahead share them)
import {
  DHOOP_ACTIONS, DHOOP_CENTRE_BONUS, dhoopApply, dhoopCentre, dhoopCost, dhoopIncome, DHOOP_SHADOW,
  type DhoopAction,
} from '../../types.js';

/** the park between phases */
export interface DhoopBoard {
  size: number;
  owner: number[];
  height: number[];
}

/** a locked action with the sunshine it costs */
export type DhoopPaid = DhoopAction & { cost: number };

/** one phase's outcome: the new board, sunshine and score changes per seat, what each action did */
export interface DhoopOutcome {
  owner: number[];
  height: number[];
  tariff: number;
  /** sunshine spent per seat (done actions only) */
  spent: number[];
  /** sale points per seat */
  sold: number[];
  /** sunshine earned per seat after the actions */
  income: number[];
  done: boolean[][];
}

/** the actions with their costs, or a reason they are refused (distinct cells, each allowed on the board after the ones before, all within sun) */
export function dhoopCheck(b: DhoopBoard, seat: number, sun: number, actions: readonly DhoopAction[]): DhoopPaid[] | string {
  if (actions.length > DHOOP_ACTIONS) return `At most ${DHOOP_ACTIONS} actions a phase`;
  const cells = new Set<number>();
  let owner = b.owner;
  let height = b.height;
  let total = 0;
  const out: DhoopPaid[] = [];
  for (const a of actions) {
    if (cells.has(a.cell)) return 'Two actions on one cell';
    cells.add(a.cell);
    const cost = dhoopCost(owner, height, b.size, seat, a);
    if (cost === null) return a.kind === 'plant' ? 'Plant on an empty cell near your pieces' : a.kind === 'grow' ? 'Grow one of your pieces below a tower' : 'Sell one of your towers';
    total += cost;
    if (total > sun) return 'Not enough sunshine';
    out.push({ ...a, cost });
    ({ owner, height } = dhoopApply(owner, height, seat, a));
  }
  return out;
}

/** every seat's checked actions at once: sales at one tariff, then grows, then plants (a clash or a taken cell is refunded), then income for the phase's shadow (2v2: team, partners never shade each other) */
export function dhoopResolve(b: DhoopBoard, tariff: number, phase: number, acts: readonly (readonly DhoopPaid[])[], earning: readonly boolean[], team: readonly number[] | null = null): DhoopOutcome {
  const n = acts.length;
  const owner = b.owner.slice();
  const height = b.height.slice();
  const spent = new Array<number>(n).fill(0);
  const sold = new Array<number>(n).fill(0);
  const done = acts.map((list) => list.map(() => false));
  let sales = 0;
  acts.forEach((list, s) =>
    list.forEach((a, k) => {
      if (a.kind !== 'sell') return;
      sold[s] += tariff + (dhoopCentre(b.size, a.cell) ? DHOOP_CENTRE_BONUS : 0);
      spent[s] += a.cost;
      owner[a.cell] = -1;
      height[a.cell] = 0;
      done[s][k] = true;
      sales++;
    }),
  );
  acts.forEach((list, s) =>
    list.forEach((a, k) => {
      if (a.kind !== 'grow') return;
      height[a.cell]++;
      spent[s] += a.cost;
      done[s][k] = true;
    }),
  );
  const planters = new Map<number, number>();
  for (const list of acts) for (const a of list) if (a.kind === 'plant') planters.set(a.cell, (planters.get(a.cell) ?? 0) + 1);
  acts.forEach((list, s) =>
    list.forEach((a, k) => {
      if (a.kind !== 'plant' || planters.get(a.cell)! > 1 || owner[a.cell] !== -1) return;
      owner[a.cell] = s;
      height[a.cell] = 0;
      spent[s] += a.cost;
      done[s][k] = true;
    }),
  );
  const income = dhoopIncome(owner, height, b.size, phase, n, team).map((v, s) => (earning[s] ? v : 0));
  return { owner, height, tariff: Math.max(0, tariff - sales), spent, sold, income, done };
}

/** where this phase's shadows fall, in words */
export const dhoopFall = (phase: number): string => {
  const [dr, dc] = DHOOP_SHADOW[phase % 3];
  return dr < 0 ? 'north' : dc < 0 ? 'west' : 'east';
};
