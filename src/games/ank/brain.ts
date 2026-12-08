import type { AnkStep, BotLevel } from '../../types.js';
import { closest, solve, stepsFor, within, type AnkSolved } from './solver.js';

/** when a bot locks (share of the round), how often it is exact, and how far off it lands otherwise (0: the closest miss) */
export const ANK_BOT = {
  normal: { lock: [0.55, 0.9], exact: 0.25, near: 15 },
  hard: { lock: [0.3, 0.7], exact: 0.6, near: 6 },
  expert: { lock: [0.12, 0.45], exact: 0.92, near: 0 },
} as const;

/** a bot's answer for a round: real steps from the solver, the value's index, and when to lock (share of the round) */
export interface AnkBotAnswer {
  steps: AnkStep[];
  answer: number;
  value: number;
  share: number;
}

/** picks a bot's answer from the round's numbers and target only (what its own view shows) */
export function botAnswer(nums: readonly number[], target: number, level: BotLevel, r: () => number, solved: AnkSolved = solve(nums)): AnkBotAnswer {
  const lv = ANK_BOT[level] ?? ANK_BOT.hard;
  const share = lv.lock[0] + r() * (lv.lock[1] - lv.lock[0]);
  let value: number | null = null;
  if (r() < lv.exact && solved.values.has(target)) value = target;
  if (value === null && lv.near > 0) {
    const near = within(solved, target, 1, lv.near);
    if (near.length > 0) value = near[Math.floor(r() * near.length)];
  }
  value ??= closest(solved, target, true) ?? closest(solved, target)!;
  const built = stepsFor(solved, value)!;
  return { steps: built.steps, answer: built.answer, value, share };
}
