// Private rooms: the remove vote's counting and the room's PIN and vote bans. Pure, no sockets.
import { GameError } from './game.js';
import type { Member } from './models.js';
import { REMOVE_VOTE, ROOM_PIN_PATTERN, VOTE_ERROR_TEXT, type RemoveVoteView } from './types.js';

/** a remove vote running in a room; votes by member id */
export interface RemoveVote {
  target: string;
  by: string;
  votes: Map<string, boolean>;
  /** the vote's deadline, or while awaitingHost the host's */
  endsAt: number;
  /** the target is the host: passes on every other seated person's yes, no approval */
  hostTarget?: boolean;
  /** every voter said yes; the host approves or declines before endsAt */
  awaitingHost?: boolean;
  /** yes votes when the host was asked */
  agreed?: number;
  /** how long the host has to answer (ms) */
  approveMs?: number;
}

/** who sits in the room right now and who hosts it */
export interface VoteSeats {
  /** seated people: in the lobby not watching, in a game the game's players still in the room */
  // shared seats: a seat's partners too, so they start votes and vote like its owner
  seated: Member[];
  hostId: string;
}

export interface VoteTally {
  /** seated, connected people who may vote: never the target, bots or watchers, and not the host unless the host is the target */
  eligible: string[];
  yes: number;
  no: number;
  /** every voter must say yes */
  needed: number;
}

export type VoteResult = 'passed' | 'failed' | 'approve' | 'declined';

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

/** may vote on this vote right now */
function isVoter(m: Member, vote: RemoveVote, hostId: string): boolean {
  return !m.bot && m.socketId !== null && m.id !== vote.target && (vote.hostTarget === true || m.id !== hostId);
}

/** counts only the votes of people who may vote right now */
export function tallyVote(vote: RemoveVote, seats: VoteSeats): VoteTally {
  const eligible = seats.seated.filter((m) => isVoter(m, vote, seats.hostId)).map((m) => m.id);
  let yes = 0;
  let no = 0;
  for (const id of eligible) {
    const v = vote.votes.get(id);
    if (v === true) yes++;
    else if (v === false) no++;
  }
  return { eligible, yes, no, needed: eligible.length };
}

/** any no or no voter left: failed; everyone yes: passed (host target) or approve (the host decides); time up: failed, or declined while the host was asked */
export function voteResult(vote: RemoveVote, seats: VoteSeats, now: number): VoteResult | null {
  if (vote.awaitingHost) return now >= vote.endsAt ? 'declined' : null;
  const t = tallyVote(vote, seats);
  if (t.no > 0 || t.eligible.length === 0) return 'failed';
  // the host is never voted out by fewer than minPeople - 1 connected people (no 1v1 loophole while someone is offline)
  if (vote.hostTarget && t.eligible.length < REMOVE_VOTE.minPeople - 1) return 'failed';
  if (t.yes >= t.needed) return vote.hostTarget ? 'passed' : 'approve';
  return now >= vote.endsAt ? 'failed' : null;
}

/** checks a new vote: a seated person who isn't the host against another person; the host only with minPeople+ seated; none running, no cooldown */
export function assertCanStartVote(members: Member[], seats: VoteSeats, vote: RemoveVote | null, cooldown: Map<string, number>, by: string, targetId: string, now: number): Member {
  const starter = members.find((m) => m.id === by);
  if (!starter || starter.bot) throw new GameError('You are not in this room');
  if (by === seats.hostId) throw new GameError(VOTE_ERROR_TEXT.hostStarts);
  if (!seats.seated.includes(starter)) throw new GameError(VOTE_ERROR_TEXT.watcher);
  if (targetId === by) throw new GameError("You can't vote to remove yourself");
  const target = members.find((m) => m.id === targetId);
  if (!target) throw new GameError('That player is not in this room');
  if (target.bot) throw new GameError('Only the host can remove a bot');
  // the host is never voted out: the rule below is kept, but no vote on the host starts any more
  if (targetId === seats.hostId) throw new GameError(VOTE_ERROR_TEXT.hostNever);
  // the host only with minPeople+ connected seated people; offline ones can't vote, so they don't count
  if (targetId === seats.hostId && seats.seated.filter((m) => !m.bot && m.socketId !== null).length < REMOVE_VOTE.minPeople) throw new GameError(VOTE_ERROR_TEXT.hostTwo);
  if (vote) throw new GameError('A vote is already running');
  const until = cooldown.get(targetId) ?? 0;
  if (now < until) throw new GameError(`${target.name} was just voted on. Try again in ${Math.ceil((until - now) / 1000)}s`);
  return target;
}

/** what one member sees of the running vote */
export function voteView(vote: RemoveVote | null, seats: VoteSeats, meId: string): RemoveVoteView | null {
  if (!vote) return null;
  const mine = vote.votes.get(meId) ?? null;
  const base = { target: vote.target, by: vote.by, endsAt: vote.endsAt, myVote: mine, hostTarget: vote.hostTarget === true };
  if (vote.awaitingHost) {
    const agreed = vote.agreed ?? 0;
    return { ...base, yes: agreed, no: 0, needed: agreed, canVote: false, awaitingHost: true };
  }
  const t = tallyVote(vote, seats);
  return { ...base, yes: t.yes, no: t.no, needed: t.needed, canVote: t.eligible.includes(meId), awaitingHost: false };
}

/** a removed player's keys: the account, or a guest's network and name */
export function banKeys(userId: string | null, ip: string, name: string): string[] {
  return userId ? [`u:${userId}`] : [`g:${ip}:${name.toLowerCase()}`];
}

/** clears expired bans and cooldowns */
export function dropExpired(map: Map<string, number>, now: number): void {
  for (const [k, until] of map) if (until <= now) map.delete(k);
}
