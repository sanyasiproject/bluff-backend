// A cup before it starts: the new document, joining and leaving, teams, who plays whom, and the start (plan + first matches).
import { randomBytes } from 'node:crypto';
import type { CupDoc } from '../db/documents.js';
import { GameError } from '../game.js';
import { CUP_TEAM_LOOKS, CUPS, type CupSettings, type CupTeamView, type GameKind } from '../types.js';
import { cupSettingsProblems, cupSideRange, planCup, refresh, shuffled, type CupEvent } from './engine/index.js';
import type { CupUser } from './model.js';
import { CUP_TEXT } from './text.js';
import { activeEntrants, coreOf } from './view.js';

/** a new cup's id */
export const newCupId = (): string => randomBytes(8).toString('hex');

/** a new cup in the lobby with its host as the first entrant */
export function newCupDoc(id: string, code: string, host: CupUser, settings: CupSettings, now: number): CupDoc {
  const doc: CupDoc = {
    _id: id,
    code,
    hostId: host.id,
    status: 'lobby',
    settings,
    sides: [],
    gone: [],
    stages: [],
    matches: [],
    championId: null,
    podium: [],
    tossOrder: [],
    members: {},
    entrants: [],
    teams: [],
    feed: [],
    createdAt: now,
    startedAt: null,
    endedAt: null,
    nextCode: null,
    endedWhy: null,
    rev: 0,
    applied: [],
    updatedAt: new Date(now),
    purgeAt: null,
    entrantIds: [],
    nextAt: null,
    lastGameAt: null,
  };
  addEntrant(doc, host, now);
  return doc;
}

/** players or teams, for messages */
export const nounOf = (s: CupSettings) => (s.teams ? 'teams' : 'players');

/** how many people may join: the most sides, two per team */
export const seatsOf = (s: CupSettings) => s.maxSides * (s.teams ? 2 : 1);

/** someone joins the lobby (or comes back after leaving it) */
export function addEntrant(d: CupDoc, u: CupUser, now: number): void {
  d.entrants = d.entrants.filter((e) => e.id !== u.id);
  d.entrants.push({ id: u.id, name: u.displayName, username: u.username, avatar: u.avatar, level: u.level, joinedAt: now, team: null, left: false });
  relist(d);
}

/** the lobby's order and players: solo in join order (or the host's), teams in team order; entrantIds for "my cups" */
export function relist(d: CupDoc): void {
  const active = activeEntrants(d);
  d.entrantIds = d.entrants.map((e) => e.id);
  if (d.settings.teams) {
    d.teams = d.teams.filter((t) => t.members.every((id) => active.some((e) => e.id === id)));
    d.teams = d.teams.map((t, i) => teamAt(i, t.members));
    for (const e of d.entrants) e.team = d.teams.find((t) => t.members.includes(e.id))?.id ?? null;
    d.sides = d.teams.map((t) => t.id);
    d.members = Object.fromEntries(d.teams.map((t) => [t.id, [...t.members]]));
    return;
  }
  d.teams = [];
  for (const e of d.entrants) e.team = null;
  const ids = active.map((e) => e.id);
  d.sides = [...d.sides.filter((s) => ids.includes(s)), ...ids.filter((id) => !d.sides.includes(id))];
  d.members = Object.fromEntries(d.sides.map((s) => [s, [s]]));
}

/** team i with its name, emoji and colour */
const teamAt = (i: number, members: [string, string]): CupTeamView => ({ id: `t${i + 1}`, ...CUP_TEAM_LOOKS[i], members: [members[0], members[1]] });

/** someone leaves the lobby (or the host removes them): their team breaks up, the partner waits to pair again */
export function dropEntrant(d: CupDoc, userId: string): void {
  d.entrants = d.entrants.filter((e) => e.id !== userId);
  d.teams = d.teams.filter((t) => !t.members.includes(userId));
  relist(d);
}

/** the host's pairs, in team order; everyone not in a pair waits unpaired */
export function setPairs(d: CupDoc, pairs: [string, string][]): void {
  if (!d.settings.teams) throw new GameError(CUP_TEXT.teamsOnly);
  if (pairs.length > d.settings.maxSides) throw new GameError(CUP_TEXT.teamsMax(d.settings.maxSides));
  const active = new Set(activeEntrants(d).map((e) => e.id));
  const seen = new Set<string>();
  for (const id of pairs.flat()) {
    if (!active.has(id)) throw new GameError(CUP_TEXT.notEntrant);
    if (seen.has(id)) throw new GameError(CUP_TEXT.oneTeam);
    seen.add(id);
  }
  d.teams = pairs.map((p, i) => teamAt(i, p));
  relist(d);
}

/** the host's order of play (solo): every player once */
export function setSeeds(d: CupDoc, order: string[]): void {
  if (d.settings.teams) throw new GameError(CUP_TEXT.seedsSolo);
  if (d.settings.draw !== 'host') throw new GameError(CUP_TEXT.seedsHost);
  const ids = activeEntrants(d).map((e) => e.id);
  if (order.length !== ids.length || new Set(order).size !== order.length || order.some((id) => !ids.includes(id))) throw new GameError(CUP_TEXT.orderAll);
  d.sides = [...order];
  relist(d);
}

/** new rules for a lobby: refused when fewer would fit than have joined; teams or format changing clears teams and the order */
export function setRules(d: CupDoc, s: CupSettings, allowed: (k: GameKind) => boolean): void {
  const problems = cupSettingsProblems(s, null, allowed);
  if (problems.length > 0) throw new GameError(problems[0]);
  const joined = activeEntrants(d).length;
  if (joined > seatsOf(s)) throw new GameError(CUP_TEXT.maxBelowJoined(s.teams ? Math.ceil(joined / 2) : joined, nounOf(s)));
  if (s.teams !== d.settings.teams || s.format !== d.settings.format) {
    d.teams = [];
    d.sides = [];
  }
  d.settings = s;
  relist(d);
}

/** the earliest-joined player still in, other than this one (the next host) */
export function nextHost(d: CupDoc, leaving: string): string | null {
  const left = activeEntrants(d)
    .filter((e) => e.id !== leaving)
    .sort((a, b) => a.joinedAt - b.joinedAt);
  return left[0]?.id ?? null;
}

/** the start: unpaired players paired at random, the order drawn (or the host's), the plan made and the first matches readied */
export function startCup(d: CupDoc, rand: (n: number) => number, allowed: (k: GameKind) => boolean, now: number): CupEvent[] {
  if (d.settings.teams) {
    const paired = new Set(d.teams.flatMap((t) => t.members));
    const rest = shuffled(activeEntrants(d).filter((e) => !paired.has(e.id)).map((e) => e.id), rand);
    if (rest.length % 2 === 1) throw new GameError(CUP_TEXT.oddPlayers);
    const pairs: [string, string][] = d.teams.map((t) => [t.members[0], t.members[1]]);
    for (let i = 0; i < rest.length; i += 2) pairs.push([rest[i], rest[i + 1]]);
    if (pairs.length > CUPS.maxTeams) throw new GameError(CUP_TEXT.teamsMax(CUPS.maxTeams));
    d.teams = pairs.map((p, i) => teamAt(i, p));
  }
  relist(d);
  const n = d.sides.length;
  if (n < 2) throw new GameError(CUP_TEXT.tooFewSides(cupSideRange(d.settings).min, nounOf(d.settings)));
  const problems = cupSettingsProblems(d.settings, n, allowed);
  if (problems.length > 0) throw new GameError(problems[0]);
  const order = d.settings.draw === 'host' ? [...d.sides] : shuffled(d.sides, rand);
  const core = planCup(d.settings, order, rand, d.members);
  Object.assign(d, {
    settings: core.settings,
    sides: core.sides,
    gone: core.gone,
    stages: core.stages,
    matches: core.matches,
    championId: null,
    podium: [],
    tossOrder: core.tossOrder,
    members: core.members ?? d.members,
  });
  d.status = 'running';
  d.startedAt = now;
  d.lastGameAt = now;
  return refresh(coreOf(d), rand);
}
