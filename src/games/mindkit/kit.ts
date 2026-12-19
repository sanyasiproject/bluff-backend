import { GameError } from '../../errors.js';
import type { MindFormatEvent } from '../../tableTypes.js';
import type { AnnounceKind, GameConfig } from '../../types.js';
import type { GameModule } from '../module.js';
import type { MindDuel } from './duel.js';

/** knockout: the hold before the fresh deal, the last position still showing */
export const MIND_DEAL_MS = 1500;

/** a game:move payload as a plain record (anything else reads as empty) */
export const payload = (raw: unknown): Record<string, unknown> => (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {});

/** a number field of a payload (NaN when missing, so the rules give their own message) */
export const num = (x: unknown): number => (typeof x === 'number' ? x : NaN);

/** a payload that isn't this game's move */
export const invalid = (): never => {
  throw new GameError('Invalid move');
};

/** a timer stand-in for a person (never a bot's own move) */
export const autoOf = (g: MindDuel, playerId: string, raw: unknown): boolean => payload(raw).auto === true && !g.bots.has(playerId);

/** the game-over line: stopped, bots only, a walk-out, or the board's own line (`pair`: 2v2 with both winners still in) */
export function overLine(
  g: MindDuel,
  n: (id: string | null) => string,
  board: (w: string, l: string) => string,
  pair?: (a: string, b: string, l: string) => string,
): [AnnounceKind, string] {
  if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
  if (g.closed || !g.winner) return ['over', 'Game over. Only bots are left playing'];
  const won = g.winnerIds.map((id) => n(id));
  if (g.end === 'left') return ['over', won.length === 2 ? `Game over. ${won[0]} and ${won[1]} win 🎉` : `Game over. ${n(g.winner)} wins 🎉`];
  // last move wins: the round winners are placed, the one left finishes last
  if (g.format === 'knockout') return ['over', g.top.length > 0 ? `Game over. ${n(g.loser)} finishes last` : `${n(g.winner)} is the last one in and wins 🎉`];
  if (g.format === 'teams' && won.length === 2 && pair) return ['over', pair(won[0], won[1], n(g.loser))];
  return ['over', board(n(g.winner), n(g.format === 'duel' ? g.other(g.winner) : g.loser))];
}

/** a knockout out (`outLine` per game), a fresh deal, or a 2v2 partner playing on */
// out: a round win (last move wins) or a misère out, by the game's own line
export function formatLine(e: MindFormatEvent, n: (id: string | null) => string, outLine: (name: string, round: number) => string): [AnnounceKind, string] {
  if (e.type === 'out') return ['round', outLine(n(e.playerId), e.round)];
  if (e.type === 'deal') return ['round', `Round ${e.round}: a fresh deal for the last ${e.players}`];
  return ['play', `${n(e.playerId)} left. ${n(e.partnerId)} plays on for the team`];
}

/** knockout's round-win line where the last coin wins */
export const lastCoinWins = (name: string, round: number): string => `${name} takes the last coin and wins round ${round} 🏆`;

/** the pile games' start check: 2-4 players; 2v2 needs exactly 4 (as the room says) */
export function mindCheckStart(title: string): (config: GameConfig, players: number) => void {
  return (config, players) => {
    if (players < 2 || players > 4) throw new GameError(`${title} is for 2 to 4 players`);
    if (config.teams && players !== 4) throw new GameError('Teams need exactly 4 players');
  };
}

/** "1 coin", "3 coins" */
export const coins = (k: number): string => `${k} ${k === 1 ? 'coin' : 'coins'}`;

/** Play again: the last game's loser moves first (teams: one of the losing pair at random); no last game keeps the random pick */
export function loserStarts(g: MindDuel, seats: { id: string; lastPlace?: number | null }[]): void {
  let picks: string[] = [];
  let worst = -Infinity;
  for (const s of seats) {
    if (typeof s.lastPlace !== 'number') continue;
    if (s.lastPlace > worst) {
      worst = s.lastPlace;
      picks = [s.id];
    } else if (s.lastPlace === worst) picks.push(s.id);
  }
  if (picks.length === 1) g.startWith(picks[0]);
  else if (g.teams && picks.length === 2 && g.teamOf(picks[0]) === g.teamOf(picks[1])) g.startWith(picks[g.rand(2)]);
}

/** what every mind module shares: knockout's fresh deal as the only automatic step, no game clock, timers keyed per step, no counters */
export function mindCommon<G extends MindDuel>(): Pick<GameModule<G>, 'onStart' | 'auto' | 'clock' | 'turnKey' | 'inPlay' | 'tallies' | 'missionCounts'> {
  return {
    onStart: (g, seats) => loserStarts(g, seats),
    auto: (g) => (g.pending !== null && !g.over ? { delayMs: MIND_DEAL_MS, run: () => g.freshDeal() } : null),
    clock: () => null,
    turnKey: (g) => `${g.stepSeq}|${g.turnId}`,
    inPlay: (g, id) => g.inPlay(id),
    tallies: () => ({}),
    missionCounts: () => ({}),
  };
}
