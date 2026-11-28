// Private rooms: the remove vote's counting and the room's PIN and vote bans. Pure, no sockets.
import { GameError } from './game.js';
import type { Member } from './models.js';
import { REMOVE_VOTE, ROOM_PIN_PATTERN, type RemoveVoteView } from './types.js';

/** a remove vote running in a room; votes by member id */
export interface RemoveVote {
  target: string;
  by: string;
  votes: Map<string, boolean>;
  endsAt: number;
}

export interface VoteTally {
  /** connected people other than the target */
  eligible: string[];
  yes: number;
  no: number;
  needed: number;
}

/** a 4-digit PIN, or null to unlock */
export function parsePin(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !ROOM_PIN_PATTERN.test(value)) throw new GameError('The PIN is 4 digits');
  return value;
}

/** a PIN typed when joining: missing reads as none */
export function parseJoinPin(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value.trim() : null;
}

/** may vote: a connected person who isn't the target */
const canVote = (m: Member, target: string): boolean => !m.bot && m.socketId !== null && m.id !== target;

/** counts only the votes of people who may vote right now; never fewer than 2 yes votes needed */
export function tallyVote(vote: RemoveVote, members: Member[]): VoteTally {
  const eligible = members.filter((m) => canVote(m, vote.target)).map((m) => m.id);
  let yes = 0;
  let no = 0;
  for (const id of eligible) {
    const v = vote.votes.get(id);
    if (v === true) yes++;
    else if (v === false) no++;
  }
  return { eligible, yes, no, needed: Math.max(2, Math.floor(eligible.length / 2) + 1) };
}

/** passed once enough say yes; failed at the deadline or once it can't pass any more */
export function voteResult(vote: RemoveVote, members: Member[], now: number): 'passed' | 'failed' | null {
  const t = tallyVote(vote, members);
  if (t.yes >= t.needed) return 'passed';
  const open = t.eligible.length - t.yes - t.no;
  if (now >= vote.endsAt || t.yes + open < t.needed) return 'failed';
  return null;
}

/** checks a new vote: a seated person against another person, 3 or more people, none running, no cooldown */
export function assertCanStartVote(members: Member[], vote: RemoveVote | null, cooldown: Map<string, number>, by: string, targetId: string, now: number): Member {
  const starter = members.find((m) => m.id === by);
  if (!starter || starter.bot) throw new GameError('You are not in this room');
  if (starter.watching) throw new GameError('Only players can start a vote');
  if (targetId === by) throw new GameError("You can't vote to remove yourself");
  const target = members.find((m) => m.id === targetId);
  if (!target) throw new GameError('That player is not in this room');
  if (target.bot) throw new GameError('Only the host can remove a bot');
  if (members.filter((m) => !m.bot).length < REMOVE_VOTE.minPeople) throw new GameError(`A vote needs at least ${REMOVE_VOTE.minPeople} people in the room`);
  if (vote) throw new GameError('A vote is already running');
  // the starter and at least one more person online must be able to vote
  if (members.filter((m) => canVote(m, targetId)).length < 2) throw new GameError('Not enough people online to vote');
  const until = cooldown.get(targetId) ?? 0;
  if (now < until) throw new GameError(`${target.name} was just voted on. Try again in ${Math.ceil((until - now) / 1000)}s`);
  return target;
}

/** what one member sees of the running vote */
export function voteView(vote: RemoveVote | null, members: Member[], meId: string): RemoveVoteView | null {
  if (!vote) return null;
  const t = tallyVote(vote, members);
  const mine = vote.votes.get(meId);
  return { target: vote.target, by: vote.by, yes: t.yes, no: t.no, needed: t.needed, endsAt: vote.endsAt, canVote: t.eligible.includes(meId), myVote: mine ?? null };
}

/** a removed player's keys: the account, or a guest's network and name */
export function banKeys(userId: string | null, ip: string, name: string): string[] {
  return userId ? [`u:${userId}`] : [`g:${ip}:${name.toLowerCase()}`];
}

/** clears expired bans and cooldowns */
export function dropExpired(map: Map<string, number>, now: number): void {
  for (const [k, until] of map) if (until <= now) map.delete(k);
}
