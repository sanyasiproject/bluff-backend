import { GameError } from './game.js';
import {
  RTC_MAX_SDP,
  BET_STEPS,
  BIG_MAX,
  BOT_LEVELS,
  GAME_CATALOG,
  GAME_EXTRAS,
  PLUGGED_GAMES,
  isPlugged,
  type PluggedKind,
  CRAZY7_HAND_SIZES,
  CRAZY7_MAX_PICKS,
  GIFT_STEPS,
  MAX_CARD_SHIELDS,
  RANG_MAX_PICKS,
  RANG_HAND_SIZES,
  RANG_MISSED_PENALTIES,
  RANG_TIMES,
  MAX_PEEKS,
  chatSetOf,
  RANKS,
  RANG_COLORS,
  sazaOf,
  SOUNDS,
  STAKES,
  THROWS,
  TURN_SECONDS,
  ROOM_CHAT_LENGTH,
  TURN_TIMER,
  type TurnSeconds,
  type BotLevel,
  type ChatKind,
  type GameConfig,
  type GameExtra,
  type Rank,
  type RangColor,
  type Suit,
  type Role,
  type SazaBadge,
  type GameKind,
  CUPS,
  type CupSettings,
} from './types.js';
import { DM_MAX_LENGTH, GAME_LOOKS, MAX_SEATS_STRICT, type GameLookChoice, type GameLooks } from './types.js';
import { CONTACT_KINDS, CONTACT_MIN_LENGTH, CONTACT_TEXT, type ContactKind } from './types.js';

export type Payload = Record<string, unknown>;

export function asPayload(input: unknown): Payload {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Payload) : {};
}

export function parseName(value: unknown): string {
  // control, format (zero-width, right-to-left), private-use and unassigned characters go
  const name = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, '').replace(/\s+/g, ' ').trim() : '';
  if (name.length < 1 || name.length > 16) throw new GameError('Name must be 1 to 16 characters');
  if (!/[\p{L}\p{N}]/u.test(name)) throw new GameError('Use at least one letter or number');
  return name;
}

export function parseCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^[A-Z]{4}$/.test(code)) throw new GameError('Room code is 4 letters');
  return code;
}

export function parseToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new GameError('Invalid session');
  return value;
}

export function parseConfig(p: Payload): GameConfig {
  const decks = p.decks === 1 || p.decks === 2 ? p.decks : null;
  const bluffRule = p.bluffRule === 'all' || p.bluffRule === 'one' ? p.bluffRule : null;
  const stake = p.stake === undefined ? 0 : (STAKES as readonly unknown[]).includes(p.stake) ? (p.stake as number) : null;
  // settings added later default to off, so older apps can still change the rest
  const peeks = p.peeks === undefined ? 0 : Number.isInteger(p.peeks) && (p.peeks as number) >= 0 && (p.peeks as number) <= MAX_PEEKS ? (p.peeks as number) : null;
  const bets = p.bets === undefined ? false : typeof p.bets === 'boolean' ? p.bets : null;
  const teams = p.teams === undefined ? false : typeof p.teams === 'boolean' ? p.teams : null;
  // shared seats came later; older apps don't send it
  const pairs = p.pairs === undefined ? false : typeof p.pairs === 'boolean' ? p.pairs : null;
  // the game and its Crazy 7 settings came later; older apps don't send them
  const game = p.game === undefined ? 'bluff' : p.game === 'bluff' || p.game === 'crazy7' || p.game === 'rang' || isPlugged(p.game as GameKind) ? (p.game as GameKind) : null;
  const handSize = p.handSize === undefined ? 7 : (CRAZY7_HAND_SIZES as readonly unknown[]).includes(p.handSize) ? (p.handSize as 5 | 7) : null;
  const maxPicks =
    p.maxPicks === undefined ? 1 : Number.isInteger(p.maxPicks) && (p.maxPicks as number) >= 1 && (p.maxPicks as number) <= CRAZY7_MAX_PICKS ? (p.maxPicks as number) : null;
  const stack7 = p.stack7 === undefined ? true : typeof p.stack7 === 'boolean' ? p.stack7 : null;
  // the bot level came later too; older apps get the strongest bots
  const botLevel = p.botLevel === undefined ? 'expert' : (BOT_LEVELS as readonly unknown[]).includes(p.botLevel) ? (p.botLevel as BotLevel) : null;
  const saza = p.saza === undefined ? false : typeof p.saza === 'boolean' ? p.saza : null;
  const secretLies = p.secretLies === undefined ? false : typeof p.secretLies === 'boolean' ? p.secretLies : null;
  // voice is on unless the host turns it off
  const voice = p.voice === undefined ? true : typeof p.voice === 'boolean' ? p.voice : null;
  const kismat = p.kismat === undefined ? false : typeof p.kismat === 'boolean' ? p.kismat : null;
  const seedhi = p.seedhi === undefined ? false : typeof p.seedhi === 'boolean' ? p.seedhi : null;
  const turnTimer = p.turnTimer === undefined ? false : typeof p.turnTimer === 'boolean' ? p.turnTimer : null;
  const shields = p.shields === undefined ? 0 : Number.isInteger(p.shields) && (p.shields as number) >= 0 && (p.shields as number) <= MAX_CARD_SHIELDS ? (p.shields as number) : null;
  const bool = (v: unknown, fallback: boolean) => (v === undefined ? fallback : typeof v === 'boolean' ? v : null);
  // Crazy 7 power cards and Rang's settings came later; older apps don't send them
  const c7Power = bool(p.c7Power, false);
  const rangPicks = p.rangPicks === undefined ? 1 : Number.isInteger(p.rangPicks) && (p.rangPicks as number) >= 1 && (p.rangPicks as number) <= RANG_MAX_PICKS ? (p.rangPicks as number) : null;
  const rangStack = bool(p.rangStack, true);
  const rangChallenge = bool(p.rangChallenge, true);
  const rangSwap = bool(p.rangSwap, false);
  const rangForce = bool(p.rangForce, false);
  const rangDoubles = bool(p.rangDoubles, false);
  const rangHand = p.rangHand === undefined ? 7 : (RANG_HAND_SIZES as readonly unknown[]).includes(p.rangHand) ? (p.rangHand as 5 | 7 | 10) : null;
  const rangTime = p.rangTime === undefined ? 0 : (RANG_TIMES as readonly unknown[]).includes(p.rangTime) ? (p.rangTime as 0 | 3 | 5) : null;
  const rangMissed = p.rangMissed === undefined ? 2 : (RANG_MISSED_PENALTIES as readonly unknown[]).includes(p.rangMissed) ? (p.rangMissed as 1 | 2 | 4) : null;
  const turnSec = p.turnSec === undefined ? TURN_TIMER.turnSec : (TURN_SECONDS as readonly unknown[]).includes(p.turnSec) ? (p.turnSec as TurnSeconds) : null;
  if (!decks || !bluffRule || stake === null || peeks === null || bets === null || teams === null || pairs === null) throw new GameError('Invalid settings');
  if (!game || handSize === null || maxPicks === null || stack7 === null || botLevel === null || saza === null || secretLies === null || voice === null || kismat === null || seedhi === null || turnTimer === null || turnSec === null || shields === null || c7Power === null || rangPicks === null || rangStack === null || rangChallenge === null || rangSwap === null || rangForce === null || rangDoubles === null || rangHand === null || rangMissed === null || rangTime === null) {
    throw new GameError('Invalid settings');
  }
  const opts = parseOpts(p.opts);
  // Bluff's extras are kept while Crazy 7 is picked (it ignores them), so switching back keeps them; bets need coins at stake
  return { ...(opts ? { opts } : {}), game, decks, bluffRule, stake, peeks, bets: bets && stake > 0, teams, pairs, handSize, maxPicks, stack7, botLevel, saza, secretLies, voice, kismat, seedhi, turnTimer, turnSec, shields, c7Power, rangPicks, rangStack, rangChallenge, rangSwap, rangForce, rangHand, rangMissed, rangDoubles, rangTime };
}

/** registry games' settings: only option ids in GAME_CATALOG with one of their choices; anything else is dropped (missing: defaults) */
export function parseOpts(value: unknown): Record<string, string | number | boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [id, v] of Object.entries(value as Payload).slice(0, 40)) {
    const ok = GAME_CATALOG.some((g) => g.options.some((o) => o.id === id && o.choices.some((c) => c.value === v)));
    if (ok) out[id] = v as string | number | boolean;
  }
  return out;
}

/** the registry games an app knows (handshake auth.games); anything else is ignored */
export function parseGames(value: unknown): PluggedKind[] {
  if (!Array.isArray(value)) return [];
  return PLUGGED_GAMES.filter((k) => value.includes(k));
}

/** game:move: { kind, move } for the registry game on; the move itself is checked by that game's module */
export function parsePluggedMove(p: Payload, on: string): unknown {
  if (p.kind !== on) throw new GameError('That move is for another game');
  if (p.move === undefined || p.move === null || typeof p.move !== 'object') throw new GameError('Invalid move');
  return p.move;
}

// only the browsers' own push services: the server never posts to any other address a client sends
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;

/** a push service address for this phone */
export function parsePushEndpoint(value: unknown): string {
  let url: URL | null = null;
  try {
    url = typeof value === 'string' && value.length <= 2048 ? new URL(value) : null;
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname)) throw new GameError('This browser\'s notifications are not supported');
  return url.href;
}

/** the browser's PushSubscription.toJSON(): endpoint plus its two encryption keys */
export function parsePushSubscription(p: Payload): { endpoint: string; p256dh: string; auth: string } {
  const keys = asPayload(p.keys);
  const key = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,200}={0,2}$/.test(v) ? v : null);
  const p256dh = key(keys.p256dh);
  const auth = key(keys.auth);
  if (!p256dh || !auth) throw new GameError('Invalid notification settings');
  return { endpoint: parsePushEndpoint(p.endpoint), p256dh, auth };
}

/** the longest design id kept from game:looks */
export const GAME_LOOK_ID_MAX = 24;

/** game:looks picks: games with looks only, known slots only, short strings only (designs and levels are checked when shown) */
export function parseGameLooks(value: unknown): GameLooks {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GameError('Invalid looks');
  const raw = value as Payload;
  const out: GameLooks = {};
  // only the games and slots we know are read, so a huge payload costs nothing
  for (const [kind, slots] of Object.entries(GAME_LOOKS) as [GameKind, NonNullable<(typeof GAME_LOOKS)[GameKind]>][]) {
    const picks = raw[kind];
    if (!picks || typeof picks !== 'object' || Array.isArray(picks)) continue;
    const choice: GameLookChoice = {};
    for (const { slot } of slots) {
      const id = (picks as Payload)[slot];
      if (typeof id === 'string' && id.length > 0 && id.length <= GAME_LOOK_ID_MAX) choice[slot] = id;
    }
    out[kind] = choice;
  }
  return out;
}

/** one of the saza badges */
export function parseSaza(value: unknown): SazaBadge {
  if (typeof value === 'string' && sazaOf(value)) return value as SazaBadge;
  throw new GameError('Pick one of the badges');
}

/** a card id like "7S1" */
export function parseCardId(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[2-9]|10|[AJQK])[SHDC][12]$/.test(value)) throw new GameError('Invalid card');
  return value;
}

/** a bet on a bluff call: 0 for none, otherwise one of BET_STEPS */
export function parseBet(value: unknown): number {
  if (value === undefined || value === null || value === 0) return 0;
  if (!(BET_STEPS as readonly unknown[]).includes(value)) throw new GameError('Invalid bet');
  return value as number;
}

/** 2v2 team slot, 0 to 3 */
export function parseSlot(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 3) throw new GameError('Invalid slot');
  return value as number;
}

/** shared seats: a side's index in the lobby (0 to MAX_SEATS_STRICT - 1: Pair up stays at 5 sides on every table) */
export function parseSide(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= MAX_SEATS_STRICT) throw new GameError('Invalid side');
  return value as number;
}

/** room member id (12 hex chars) */
export function parseMemberId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{12}$/.test(value)) throw new GameError('Invalid player');
  return value;
}

/** the settings version an app saw (RoomView.configRev); null when it sends none (older apps) */
export function parseRev(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 0) throw new GameError('Invalid settings');
  return value as number;
}

/** account id (MongoDB ObjectId, 24 hex chars) */
export function parseUserId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/.test(value)) throw new GameError('Invalid user');
  return value;
}

/** no per-play limit; 104 (two full decks) is just a sanity cap */
export function parseCardIds(value: unknown): string[] {
  const valid = Array.isArray(value) && value.length <= 104 && value.every((id) => typeof id === 'string' && id.length <= 8);
  if (!valid) throw new GameError('Invalid cards');
  return value as string[];
}

/** Crazy 7 power cards: the suit named with a J; undefined when not sent */
export function parseSuit(value: unknown): Suit | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== 'S' && value !== 'H' && value !== 'D' && value !== 'C') throw new GameError('Invalid suit');
  return value;
}

/** a Rang card id: rg-<colour or w>-<value>-<copy>, e.g. rg-red-7-2, rg-w-wild4-1 */
export function parseRangCardId(value: unknown): string {
  // copies run to 8: a second deck (6 or more players) numbers its wilds 5 to 8
  if (typeof value !== 'string' || !/^rg-(?:red|blue|green|yellow|w)-(?:[0-9]|skip|reverse|draw2|wild|wild4)-[1-8]$/.test(value)) throw new GameError('Invalid card');
  return value;
}

/** Rang: the colour named with a wild; undefined when not sent */
export function parseRangColor(value: unknown): RangColor | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(RANG_COLORS as readonly string[]).includes(value)) throw new GameError('Invalid colour');
  return value as RangColor;
}

/** Rang doubles: the other cards put down with the first, in order; [] when not sent */
export function parseRangCardIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 7) throw new GameError('Invalid cards');
  return value.map(parseRangCardId);
}

/** Rang 7-0: the player to swap hands with; undefined when not sent */
export function parseTargetId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > 64) throw new GameError('Invalid player');
  return value;
}

export function parseRank(value: unknown): Rank | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(RANKS as readonly string[]).includes(value)) throw new GameError('Invalid rank');
  return value as Rank;
}

/** 🔒 Card Shield on a play: only true turns it on (older apps don't send it) */
export function parseShield(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value !== true) throw new GameError('Invalid play');
  return true;
}

export function parsePlayId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64) throw new GameError('Invalid play');
  return value;
}

/** only picks from the fixed lists, never free text; on 'pile' (reactions only) drops it on the last play */
export function parseChat(p: Payload, game?: GameKind): { kind: ChatKind; index: number; on?: 'pile' } {
  const kind = p.kind === 'reaction' || p.kind === 'message' ? p.kind : null;
  const set = chatSetOf(game);
  const size = kind === 'reaction' ? set.reactions.length : set.messages.length;
  const index = p.index;
  if (!kind || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= size) {
    throw new GameError('Invalid message');
  }
  if (p.on === undefined || p.on === null) return { kind, index };
  if (p.on !== 'pile' || kind !== 'reaction') throw new GameError('Invalid message');
  return { kind, index, on: 'pile' };
}

export function parseThrow(p: Payload): { to: string; index: number } {
  const index = p.index;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= THROWS.length) throw new GameError('Invalid emoji');
  return { to: parseMemberId(p.to), index };
}

/** an emoji for everyone at the table: its index in THROWS */
export function parseThrowIndex(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= THROWS.length) throw new GameError('Invalid emoji');
  return value;
}

/** a sound button: its index in SOUNDS */
export function parseSound(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= SOUNDS.length) throw new GameError('Invalid sound');
  return value;
}

/** characters that show nothing or turn a line around (not the joiners Hindi and emoji need) */
const UNSEEN = /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff9-\ufffb]/g;

/** a big message: one short line that shows something, without marks piled up over the board */
export function parseBig(value: unknown): string {
  const text = parseRoomText(typeof value === 'string' ? value.replace(UNSEEN, '').replace(/(\p{M}{3})\p{M}+/gu, '$1') : value);
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(text)) throw new GameError('Type a message first');
  if ([...text].length > BIG_MAX) throw new GameError(`Big messages can be up to ${BIG_MAX} characters`);
  return text;
}

/** what a player buys in the game on */
export function parseGameExtra(value: unknown): GameExtra {
  if (!(GAME_EXTRAS as readonly unknown[]).includes(value)) throw new GameError('Invalid extra');
  return value as GameExtra;
}

/** a live voice connection message for one other player: who it's for, and an offer or answer of bounded size */
export function parseRtcSignal(p: Payload): { to: string; sdp: { type: 'offer' | 'answer'; sdp: string } } {
  const to = parseMemberId(p.to);
  const sdp = p.sdp as { type?: unknown; sdp?: unknown } | null | undefined;
  if (!sdp || typeof sdp !== 'object' || (sdp.type !== 'offer' && sdp.type !== 'answer')) throw new GameError('Invalid voice connection');
  if (typeof sdp.sdp !== 'string' || sdp.sdp.length === 0 || sdp.sdp.length > RTC_MAX_SDP) throw new GameError('Invalid voice connection');
  return { to, sdp: { type: sdp.type, sdp: sdp.sdp } };
}

/** a cup voice connection message for one account of the same cup */
export function parseCupRtc(p: Payload): { id: string; to: string; sdp: { type: 'offer' | 'answer'; sdp: string } } {
  const sdp = p.sdp as { type?: unknown; sdp?: unknown } | null | undefined;
  if (!sdp || typeof sdp !== 'object' || (sdp.type !== 'offer' && sdp.type !== 'answer')) throw new GameError('Invalid voice connection');
  if (typeof sdp.sdp !== 'string' || sdp.sdp.length === 0 || sdp.sdp.length > RTC_MAX_SDP) throw new GameError('Invalid voice connection');
  return { id: parseCupId(p.id), to: parseUserId(p.to), sdp: { type: sdp.type, sdp: sdp.sdp } };
}

export function parseGift(value: unknown): number {
  if (typeof value !== 'number' || !(GIFT_STEPS as readonly number[]).includes(value)) throw new GameError('Pick one of the gift amounts');
  return value;
}

export function parseUsername(value: unknown): string {
  const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new GameError('Username must be 3 to 20 letters, numbers or _');
  return username;
}

export function parsePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw new GameError('Password must be 8 to 128 characters');
  }
  return value;
}

export function parseRole(value: unknown): Role {
  if (value !== 'user' && value !== 'admin') throw new GameError('Role must be user or admin');
  return value;
}

export function parseFlag(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new GameError(`${what} must be true or false`);
  return value;
}

export function parseCoinAmount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value === 0 || Math.abs(value) > 1_000_000) {
    throw new GameError('Amount must be a whole number between -1,000,000 and 1,000,000 (not 0)');
  }
  return value;
}

export function parseReason(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > 100) throw new GameError('Reason is at most 100 characters');
  return value.trim();
}

/** query-string number in 0..max, falling back when missing or invalid */
export function parseQueryInt(value: unknown, fallback: number, max: number): number {
  const n = typeof value === 'string' ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
}

/** game history filter: one catalog game, or null (every game) when missing, empty or 'all' */
export function parseGameFilter(value: unknown): GameKind | null {
  if (value === undefined || value === '' || value === 'all') return null;
  const game = GAME_CATALOG.find((g) => g.kind === value);
  if (!game) throw new GameError('Unknown game');
  return game.kind;
}

export function parseSearch(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 40) : '';
}

export function parseCardIndex(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new GameError('Invalid card');
  return value;
}

/** a private message: trimmed, 1 to DM_MAX_LENGTH characters */
export function parseDmText(value: unknown): string {
  // line breaks stay; other control characters go
  const text = typeof value === 'string' ? value.replace(/[^\P{Cc}\n]/gu, '').trim() : '';
  if (!text) throw new GameError('Type a message first');
  if ([...text].length > DM_MAX_LENGTH) throw new GameError(`Messages can be up to ${DM_MAX_LENGTH} characters`);
  return text;
}

/** what a message to the admins is about */
export function parseContactKind(value: unknown): ContactKind {
  const kind = CONTACT_KINDS.find((k) => k === value);
  if (!kind) throw new GameError(CONTACT_TEXT.kind);
  return kind;
}

/** a message to the admins: cleaned like a private message, CONTACT_MIN_LENGTH to DM_MAX_LENGTH characters; '' when left out and that's allowed */
export function parseContactText(value: unknown, optional = false): string {
  if (optional && (value === undefined || value === null || (typeof value === 'string' && !value.trim()))) return '';
  const text = parseDmText(value);
  if ([...text].length < CONTACT_MIN_LENGTH) throw new GameError(CONTACT_TEXT.short);
  return text;
}

/** a typed room chat line: trimmed, one line, up to ROOM_CHAT_LENGTH characters */
export function parseRoomText(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!text) throw new GameError('Type a message first');
  if ([...text].length > ROOM_CHAT_LENGTH) throw new GameError(`Messages can be up to ${ROOM_CHAT_LENGTH} characters`);
  return text;
}

/** an ISO time for paging back through messages; undefined when missing */
export function parseBefore(value: unknown): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const at = typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (Number.isNaN(at.getTime())) throw new GameError('Invalid time');
  return at;
}

/** a private message's id (MongoDB ObjectId, 24 hex chars) */
export function parseMessageId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/.test(value)) throw new GameError('Invalid message');
  return value;
}

// ---------- cups ----------

/** a short text field of cup settings: cleaned, at most `max` characters (longer is refused by the cup's own checks) */
const cupText = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max) : '');
/** numbers and true/false pass as they are; anything else becomes NaN or undefined, which the cup's checks refuse */
const cupNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const cupBool = (v: unknown): boolean => (typeof v === 'boolean' ? v : (undefined as unknown as boolean));
/** a time (ms), or none; anything else becomes NaN, which the cup's time checks refuse */
const cupTime = (v: unknown): number | null => (v === undefined || v === null ? null : cupNum(v));

/** cup:create / cup:settings: the settings' shape only; what's allowed is checked with cupSettingsProblems */
export function parseCupSettings(value: unknown): CupSettings {
  const p = asPayload(value);
  const g = asPayload(p.games);
  const list = Array.isArray(g.list) ? g.list.slice(0, GAME_CATALOG.length + 1) : [];
  const byPhase = asPayload(g.byPhase);
  const teams = cupBool(p.teams);
  return {
    name: cupText(p.name, CUPS.nameMax + 8),
    trophy: cupText(p.trophy, 12) as CupSettings['trophy'],
    format: cupText(p.format, 12) as CupSettings['format'],
    teams,
    // Pair up: team cups only (solo cups and older apps: off); anything but true or false is refused by the cup's checks
    pairs: teams !== true || p.pairs === undefined ? false : typeof p.pairs === 'boolean' ? p.pairs : (null as unknown as boolean),
    maxSides: cupNum(p.maxSides),
    games: {
      mode: cupText(g.mode, 12) as CupSettings['games']['mode'],
      list: list.map((raw) => {
        const pick = asPayload(raw);
        const opts = Object.entries(asPayload(pick.opts))
          .slice(0, 12)
          .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
          .map(([k, v]) => [k.slice(0, 20), String(v).slice(0, 20)] as const);
        return { game: cupText(pick.game, 12) as GameKind, ...(opts.length > 0 ? { opts: Object.fromEntries(opts) } : {}) };
      }),
      ...(Object.keys(byPhase).length > 0 ? { byPhase: Object.fromEntries(Object.entries(byPhase).slice(0, 24).map(([k, v]) => [k.slice(0, 12), cupNum(v)])) } : {}),
    },
    koSize: cupNum(p.koSize),
    koAdvance: cupNum(p.koAdvance),
    koDuelFinals: cupBool(p.koDuelFinals),
    bestOf: cupNum(p.bestOf),
    finalBestOf: cupNum(p.finalBestOf),
    thirdPlace: cupBool(p.thirdPlace),
    leagueSize: cupNum(p.leagueSize),
    rounds: cupNum(p.rounds),
    points: cupText(p.points, 12) as CupSettings['points'],
    playoff: cupText(p.playoff, 12) as CupSettings['playoff'],
    groupCount: cupNum(p.groupCount),
    groupAdvance: cupNum(p.groupAdvance),
    draw: cupText(p.draw, 12) as CupSettings['draw'],
    turnUpMin: cupNum(p.turnUpMin),
    startAt: cupTime(p.startAt),
    closeAt: p.format === 'open' ? cupTime(p.closeAt) : null,
    // friends see it on their Home unless the host turned that off
    findable: p.findable !== false,
    // coins to come in; none sent (older apps): free
    entry: p.entry === undefined || p.entry === null ? 0 : cupNum(p.entry),
  };
}

/** cup:join / cup:again: the entry the app showed; nothing usable (older apps send none): 0, so a cup that costs coins is refused */
export function parseShownEntry(value: unknown): number {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : 0;
}

/** a cup's code: 5 letters */
export function parseCupCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!new RegExp(`^[A-Z]{${CUPS.codeLength}}$`).test(code)) throw new GameError(`A cup code is ${CUPS.codeLength} letters`);
  return code;
}

/** a cup's id (16 hex characters) */
export function parseCupId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{16}$/.test(value)) throw new GameError('Invalid cup');
  return value;
}

/** a match in a cup ('m1'..) */
export function parseMatchId(value: unknown): string {
  if (typeof value !== 'string' || !/^m\d{1,4}$/.test(value)) throw new GameError('Invalid match');
  return value;
}

/** a match's table: 0 one room, 1 and 2 the boards, 3 the decider; missing: any */
export function parseBoard(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 3) throw new GameError('Invalid board');
  return value as number;
}

/** a side in a cup: an account id, or a team id t1..t8 */
export function parseSideId(value: unknown): string {
  if (typeof value !== 'string' || !/^([a-f0-9]{24}|t[1-8])$/.test(value)) throw new GameError('Invalid player');
  return value;
}

/** cup:teams: pairs of account ids, in team order */
export function parsePairs(value: unknown): [string, string][] {
  if (!Array.isArray(value) || value.length > CUPS.maxTeams) throw new GameError('Invalid teams');
  return value.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new GameError('A team is 2 players');
    return [parseUserId(pair[0]), parseUserId(pair[1])];
  });
}

/** cup:seeds: every player's account id, in order */
export function parseSeedOrder(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > CUPS.maxSolo) throw new GameError('Invalid order');
  return value.map((id) => parseUserId(id));
}

/** cup:host: what the host does with a match */
export function parseCupAction(value: unknown): 'startNow' | 'walkover' | 'replay' {
  if (value !== 'startNow' && value !== 'walkover' && value !== 'replay') throw new GameError('Invalid action');
  return value;
}
