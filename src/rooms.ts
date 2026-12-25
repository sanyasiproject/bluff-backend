import { NO_WEAR, shopLookOf } from './services/shop.js';
import { randomBytes, randomInt } from 'node:crypto';
import { computeAwards } from './awards.js';
import { cardName, describeClaim, ordinal, secureRandom } from './cards.js';
import { Crazy7Game } from './crazy7/game.js';
import { RangGame } from './rang/game.js';
import type { PluggedGame } from './games/module.js';
import { maybeModule, moduleOf } from './games/registry.js';
import { rangCardName, rangColorName } from './rang/names.js';
import { Game, GameError } from './game.js';
import type { GameEvent, GameRecord, Member, MemberAccount, TableGame, WatchRequest } from './models.js';
import { dealSecrets, secretView } from './secrets.js';
import { ReplayRecorder } from './replay.js';
import { assertCanStartVote, dropExpired, tallyVote, voteResult, voteView, type RemoveVote, type VoteSeats } from './removeVote.js';
import { CUP_TEXT } from './cups/text.js';
import {
  BOT_LEVEL_NAMES,
  botStakeCap,
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  SAZA_BADGES,
  sazaOf,
  stakeCapFor,
  stakeLevelOf,
  type AnnounceKind,
  type Announcement,
  type ChatEvent,
  type ChatKind,
  type CoinResult,
  type Crazy7View,
  type Card,
  type RangCard,
  type RangView,
  type PluggedView,
  type Suit,
  rangHandPoints,
  gameInfo,
  isPlugged,
  MAX_SEATS_STRICT,
  pairsAllowed,
  seatCapOf,
  seatLimitOf,
  seatRulesOf,
  type GameConfig,
  type Phase,
  type PlayerPlays,
  type RoomView,
  type SazaBadge,
  type SecretView,
  type ThrowEvent,
  TURN_TIMER,
  ROOM_CHAT_MAX,
  type RoomMessage,
  DEFAULT_LUDO_LOOK,
  GAME_LOOKS,
  botGameLook,
  gameLookChoice,
  type GameLookChoice,
  type GameLooks,
  NUDGE_COOLDOWN_MS,
  RANK_KICK_WAIT_MS,
  REMOVE_VOTE,
  VOTE_ERROR_TEXT,
  WATCH_TALK_TEXT,
  type GameKind,
  type CupMatchLink,
  COIN_TEXT,
  FEE_BACK_SEC,
  paidChoices,
  THROW_BACK_MS,
  CHAT_SLOW_TEXT,
  SEAT_SLOW_TEXT,
  COHOST_LOCKED,
  COHOST_TEXT,
  HOST_AWAY_STOP_SEC,
  STOP_TEXT,
  STRICT_TURN_SEC,
} from './types.js';

/** a throw back may arrive this much later than the app's own countdown (a slow phone) */
const THROW_BACK_GRACE_MS = 1_500;

/** why a stake is too high for the bots at the table, for players to read */
export function botStakeText(config: GameConfig): string {
  const cap = botStakeCap(config);
  const level = BOT_LEVEL_NAMES[stakeLevelOf(config)];
  return cap > 0 ? `With ${level} bots the stake can be up to ${cap.toLocaleString('en-IN')}` : `${level} bots play only without a stake`;
}

/** seats at a strict table (cup, Pair up sides); other rooms follow seatLimitOf in types.ts, up to MAX_SEATS */
export const MAX_PLAYERS = MAX_SEATS_STRICT;
/** seated players plus watchers */
export const MAX_MEMBERS = 12;
const MAX_ROOMS = 200;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
/** a disconnected player keeps their lobby seat this long */
const LOBBY_GRACE_MS = 2 * 60_000;
/** a room with nobody connected is deleted after this long */
const ROOM_IDLE_MS = 30 * 60_000;
/** minimum gap between one person's chat messages */
const CHAT_GAP_MS = 700;
/** chat lines, emoji and throws one person may send in a short while, and in a minute */
const CHAT_BURST = { max: 5, ms: 10_000 };
const CHAT_PER_MIN = 20;
/** seat moves (watching, swaps) one person may make in a short while: each one is told to the whole room */
const SEAT_MOVES = { max: 4, ms: 10_000 };
/** small actions that send the whole room to everyone again (ready, voice, looks, PIN, watchers' talk): this many of each per person in a short while */
const CHEAP_TAPS = { max: 8, ms: 10_000 };
/** people waiting for the host to let them watch */
const MAX_WATCH_REQUESTS = 10;
/** after asking to watch, or being turned down, wait this long before asking again */
export const WATCH_ASK_GAP_MS = 10_000;
/** room creation per network (IP), so one script can't fill the server */
const CREATE_WINDOW_MS = 10 * 60_000;

export interface RoomLimits {
  /** new rooms one network may create per 10 minutes */
  createsPerIp: number;
  /** rooms one network may have open at once */
  liveRoomsPerIp: number;
}

export const DEFAULT_ROOM_LIMITS: RoomLimits = { createsPerIp: 10, liveRoomsPerIp: 5 };

/** Rang: the +2/+4 cards on top of the pile that add up to the waiting penalty, oldest first */
function penaltyChain(pile: RangCard[], penalty: number): number[] {
  const out: number[] = [];
  let sum = 0;
  for (let i = pile.length - 1; i >= 0 && sum < penalty; i--) {
    const v = pile[i].value === 'draw2' ? 2 : pile[i].value === 'wild4' ? 4 : 0;
    if (v === 0) break;
    out.unshift(v);
    sum += v;
  }
  return sum === penalty ? out : [penalty];
}

/** power cards: the suit a J names, spoken */
const SUIT_WORDS: Record<Suit, string> = { S: 'spades', H: 'hearts', D: 'diamonds', C: 'clubs' };

/** what a seat carries of its account (a guest: none of it) */
const accountSide = (account: MemberAccount | null) => ({
  userId: account?.userId ?? null,
  coins: account?.coins ?? null,
  username: account?.username ?? null,
  level: account?.level ?? null,
  stats: account?.stats ?? null,
  avatar: account?.avatar ?? null,
  back: account?.back ?? DEFAULT_CARD_BACK,
  table: account?.table ?? DEFAULT_TABLE_THEME,
  habits: account?.habits ?? null,
  shop: account?.shop ?? NO_WEAR,
  // logged-in people start a season at Bronze 0
  rank: account ? (account.rank ?? { division: 'bronze', points: 0 }) : null,
  streak: account?.streak ?? 0,
});

export class Room {
  members: Member[] = [];
  /** hidden admins (ADMIN_WATCH): they see the room but are never in members, so no list, count, note or rule knows them (missing on older saves) */
  unseen: Member[] = [];
  hostId = '';
  /** the co-host's member id (COHOST): may pick the game and its rules in the lobby; null: nobody */
  coHostId: string | null = null;
  /** goes up with every change of the settings; apps send back the one they saw */
  configRev = 0;
  /** who made the last settings change (member id); null: the server did, or nobody yet */
  private configBy: string | null = null;
  config: GameConfig = { game: 'bluff', decks: 1, bluffRule: 'one', stake: 0, peeks: 0, bets: false, teams: false, pairs: false, handSize: 7, maxPicks: 1, stack7: true, botLevel: 'expert', saza: false, secretLies: false, voice: true, kismat: false, seedhi: false, turnTimer: false, turnSec: 30, shields: 0, c7Power: false, rangPicks: 1, rangStack: true, rangChallenge: true, rangSwap: false, rangForce: false, rangHand: 7, rangMissed: 2, rangDoubles: false, rangTime: 0 };
  /** game over with Saza on: the loser's new badge, which the winner may swap until the room goes back to the lobby */
  sazaPick: { loserId: string; winnerId: string } | null = null;
  /** a Bluff game */
  game: Game | null = null;
  /** a Crazy 7 game */
  c7: Crazy7Game | null = null;
  rang: RangGame | null = null;
  /** a registry game (Ludo and every game after it) */
  plugged: PluggedGame | null = null;
  /** the running game's steps for its replay; null in the lobby */
  replay: ReplayRecorder | null = null;
  startedAt: Date | null = null;
  /** when the room was opened (admin Rooms); missing in rooms saved before it was kept */
  openedAt?: number = Date.now();
  /** coin changes of the last finished game, filled once it's saved */
  coinResults: CoinResult[] | null = null;
  /** true while a staked start is checking balances */
  starting = false;
  /** the running (or last) game's id, made at Start; a save with this id settles once */
  gameId = '';
  /** stakes held from each account at this game's start, by user id (escrow) */
  held = new Map<string, number>();
  /** what this game cost each account that paid for it, by user id; empty when it was free */
  feePaid = new Map<string, number>();
  /** the game was stopped: whether its price goes back to everyone who paid (stopFees decides, once); null until then */
  feeBack: boolean | null = null;
  /** coins the game on gives each person with an account who plays it to the end (0: none) */
  give = 0;
  /** the last game's save, still settling coins */
  saving: Promise<void> | null = null;
  /** secret mission card of each person in the current game, by member id; server only, each person sees just their own */
  secretCards = new Map<string, string>();
  /** players the host removed mid-game, kept so the saved game still has their name */
  private departed = new Map<string, Member>();
  /** shared seats in the running game: seat id (its owner's member id) to everyone who plays it, owner first; seats of one aren't kept */
  seatTeams = new Map<string, string[]>();
  /** people who left (false) or were removed (true) from a shared seat that played on without them, this game */
  seatLeft = new Map<string, boolean>();
  /** 2v2 or Pair up lobby: who asked whom to swap places (sides), by the asked player's id */
  private swapAsks = new Map<string, string>();
  /** after the game has started, newcomers ask the host before they can watch */
  private watchRequests: WatchRequest[] = [];
  /** when each requester last asked or was turned down, by WatchRequest.key */
  private askedAt = new Map<string, number>();
  /** network that created the room, for the per-network room limit */
  creatorIp = '';
  /** when someone in the room last did anything, for closing forgotten lobbies on a full server */
  activeAt = Date.now();
  private announceSeq = 0;
  private lastChat = new Map<string, number>();
  /** each person's chat taps and seat moves of the last minute */
  private chatTimes = new Map<string, number[]>();
  private seatMoves = new Map<string, number[]>();
  /** each person's cheap taps of the last while, by "what:member id" (missing on older saves) */
  private cheapTaps = new Map<string, number[]>();
  /** when the last paid sound and big message went out, so they never pile up (missing: none yet) */
  soundAt?: number;
  bigAt?: number;
  /** the last emoji that hit each member, for throwing back (missing: none yet) */
  private hits?: Map<string, { from: string; index: number; at: number }>;
  /** by account, kept after leaving, so leaving and joining again doesn't skip the wait */
  /** members who turned live voice on; they count only while isLive says so */
  private live = new Set<string>();
  /** of those, who has their mic on (the rest only listen) */
  private mics = new Set<string>();
  /** turn timer: the running turn's clock (TurnClock sets it); null when off or no person's turn */
  turnClock: { key: string; playerId: string; endsAt: number } | null = null;
  /** turn timer: timed-out turns in a row, by member id */
  turnMisses = new Map<string, number>();
  /** offline seats held mid-game: member id to when the seat forfeits (SeatGuard sets it) */
  seatHeld = new Map<string, number>();
  /** host-set 4-digit PIN for room:join; only the host's view carries it */
  pin: string | null = null;
  /** the remove vote running now */
  vote: RemoveVote | null = null;
  /** member id to when they may be voted on again */
  voteCooldown = new Map<string, number>();
  /** removed by a vote: account or guest key (banKeys) to when they may join again */
  voteBans = new Map<string, number>();
  /** watchers may chat and talk in live voice; the host switches it any time (missing on older saves: on) */
  watchTalk = true;
  /** places in this room's last finished registry game, by member id (Play again rotation) */
  lastPlaces = new Map<string, number | null>();
  /** the game kind lastPlaces came from */
  lastPlacesKind: GameKind | null = null;
  /** the room's chat list, oldest first; gone with the room */
  messages: RoomMessage[] = [];
  private messageSeq = 0;
  /** this room plays a cup match (src/cups): only its players get seats, and the cup decides who plays; null otherwise */
  cupMatch: CupMatchLink | null = null;
  /** cup chess: who resigned which game (giving up a lost game isn't walking out of it) */
  cupResign: { gameId: string; userId: string } | null = null;

  constructor(readonly code: string) {}

  /** turn timer on and they let TURN_TIMER.missesToAway turns in a row run out */
  isAway(id: string): boolean {
    return (this.turnMisses.get(id) ?? 0) >= TURN_TIMER.missesToAway && this.timerOn;
  }

  /** every turn has a clock: the host turned the timer on, a strict table, or a game that counts for rank */
  get timerOn(): boolean {
    return this.config.turnTimer || this.strict || this.ranked;
  }

  /** seconds a turn shows: the room's own when the host turned the timer on, STRICT_TURN_SEC where it runs anyway, else the default (a bot partner's wait) */
  get turnSeconds(): number {
    if (this.config.turnTimer) return this.config.turnSec ?? TURN_TIMER.turnSec;
    return this.strict || this.ranked ? STRICT_TURN_SEC : TURN_TIMER.turnSec;
  }

  /** they made a move themselves: no longer away */
  markActive(id: string): void {
    this.turnMisses.delete(id);
  }

  /** whichever game is on */
  get table(): TableGame<Card> | TableGame<RangCard> | null {
    return this.game ?? this.c7 ?? this.rang ?? this.plugged;
  }

  /** seats in this room's game: the room's limit, or fewer for a game made for fewer players */
  get seatLimit(): number {
    return seatLimitOf(this.config.game, seatRulesOf(this.config, !!this.cupMatch));
  }

  /** still playing the running game: holding cards, or (registry games) still racing */
  inPlay(id: string): boolean {
    const g = this.table;
    if (!g) return false;
    if (this.plugged && isPlugged(this.plugged.config.game)) return moduleOf(this.plugged.config.game).inPlay(this.plugged, id);
    return g.hand(id).length > 0;
  }

  get phase(): Phase {
    const g = this.table;
    if (!g) return 'lobby';
    return g.over ? 'over' : 'playing';
  }

  /** members with a seat */
  players(): Member[] {
    return this.members.filter((m) => !m.watching);
  }

  member(id: string): Member {
    const m = this.members.find((x) => x.id === id);
    if (!m) throw new GameError('You are not in this room');
    return m;
  }

  /** shared seats on in the lobby: switched on for a turn-based game, not with 2v2 (a cup match only when its Pair up table set it) */
  get pairsOn(): boolean {
    return this.pairsOnFor(this.config);
  }

  private pairsOnFor(config: GameConfig): boolean {
    const info = gameInfo(config.game);
    const teams = config.teams && config.game !== 'crazy7' && info.teams;
    // a cup match room's config comes from the cup (matchConfig), never the host
    return !!config.pairs && pairsAllowed(info) && !teams;
  }

  /** people who can sit at once: the game's seats, two to a seat with shared seats */
  private seatCapFor(config: GameConfig): number {
    // rooms up to 8 seats; cup and Pair up tables up to 5; 2v2 exactly 4 (seatLimitOf in types.ts)
    return seatCapOf(config.game, seatRulesOf(config, !!this.cupMatch));
  }

  get seatCap(): number {
    return this.seatCapFor(this.config);
  }

  /** the game seat a member plays for: their side's owner while they share one in a game, else their own id */
  seatOf(id: string): string {
    if (this.table) for (const [seat, ids] of this.seatTeams) if (ids.includes(id)) return seat;
    return id;
  }

  /** everyone who plays a seat in this game, owner first, those who left too; just the seat when nobody shares it */
  seatMembers(seat: string): string[] {
    return this.seatTeams.get(seat) ?? [seat];
  }

  /** the people still playing a seat (no bots), owner first */
  seatPeople(seat: string): Member[] {
    return this.seatMembers(seat).flatMap((id) => this.members.filter((m) => m.id === id && !m.bot && !this.seatLeft.has(id)));
  }

  /** a bot sharing a person's seat: it plays that seat's turn only when the turn clock runs out */
  botPartnerOf(seat: string): Member | null {
    const ids = this.seatTeams.get(seat);
    if (!ids || this.isBot(seat)) return null;
    return this.members.find((m) => m.bot && m.id !== seat && ids.includes(m.id)) ?? null;
  }

  /** a person's turn can run out on its own: the turn timer, a strict table, or a bot partner waiting to play it */
  get timedTurns(): boolean {
    return this.timerOn || [...this.seatTeams.keys()].some((seat) => this.botPartnerOf(seat) !== null);
  }

  /** what the table calls a seat: a shared seat's side ("Asha & Ravi", only those still in it), else the member's own name */
  nameOf(id: string | null): string {
    if (id && this.seatTeams.has(id)) return this.sideName(id);
    return (this.members.find((m) => m.id === id) ?? this.departed.get(id ?? ''))?.name ?? 'Someone';
  }

  private sideName(seat: string): string {
    const ids = this.seatMembers(seat);
    const here = ids.filter((id) => !this.seatLeft.has(id) && this.members.some((m) => m.id === id));
    return (here.length > 0 ? here : ids).map((id) => (this.members.find((m) => m.id === id) ?? this.departed.get(id))?.name ?? 'Someone').join(' & ');
  }

  /** a person leaving (or removed from) a shared seat mid-game while another person still plays it: the seat plays on without them */
  playsOnWithout(id: string): boolean {
    const g = this.table;
    const seat = this.seatOf(id);
    if (this.phase !== 'playing' || !g || !this.seatTeams.has(seat) || !g.order.includes(seat)) return false;
    return this.seatPeople(seat).some((m) => m.id !== id);
  }

  /** stakes in the pot: every person at a seat, and each bot playing its own seat */
  potSeats(): number {
    const g = this.table;
    if (!g) return 0;
    return g.order.reduce((n, seat) => n + (this.isBot(seat) ? 1 : this.seatMembers(seat).filter((id) => !this.isBot(id)).length), 0);
  }

  /** the ids a seat's result is saved for: each person who played it (a bot only for its own seat, never a bot partner) */
  private recordIds(seat: string): string[] {
    return this.seatMembers(seat).filter((id) => id === seat || !this.isBot(id));
  }

  /** watch: join as a watcher by choice (lobby) */
  addMember(name: string, account: MemberAccount | null = null, watch = false): Member {
    if (this.members.length >= MAX_MEMBERS) throw new GameError(`Room is full (max ${MAX_MEMBERS})`);
    if (account && this.members.some((m) => m.userId === account.userId)) throw new GameError('Your account is already in this room');
    if (this.cupMatch) {
      // a cup match: a repeated name gets a number, and only the match's players get seats
      name = this.freeName(name);
      watch = !account || !this.cupMatch.players.includes(account.userId);
    }
    if (this.members.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
      throw new GameError('That name is taken in this room');
    }
    // late or extra people watch, and get a seat in the next game
    const member = this.newMember(name, account, watch || this.phase === 'playing' || this.players().length >= this.seatCap, watch);
    this.members.push(member);
    if (!this.hostId) this.hostId = member.id;
    return member;
  }

  /** a fresh member, not yet in any list */
  private newMember(name: string, account: MemberAccount | null, watching: boolean, watchByChoice: boolean): Member {
    return {
      id: randomBytes(6).toString('hex'),
      token: randomBytes(16).toString('hex'),
      name,
      socketId: null,
      lastSeen: Date.now(),
      watching,
      watchByChoice,
      slot: null,
      side: null,
      ...accountSide(account),
      bot: false,
      ready: false,
      hasReady: false,
      hasTwists: false,
      hasRang: false,
      games: [],
      hasPairs: false,
      hasCoins: false,
      saza: null,
      ludoLook: DEFAULT_LUDO_LOOK,
      gameLooks: {},
    };
  }

  /** admin:watch: an admin comes in hidden; they count for no limit and their name is never checked against the room's */
  addUnseen(name: string, account: MemberAccount): Member {
    const member = { ...this.newMember(name, account, true, true), adminSeat: true, hidden: true };
    this.unseen.push(member);
    return member;
  }

  /** a hidden admin goes (left, or the account sat down elsewhere); false: no such hidden admin */
  dropUnseen(id: string): boolean {
    const before = this.unseen.length;
    this.unseen = this.unseen.filter((m) => m.id !== id);
    this.seatMoves.delete(id);
    return this.unseen.length !== before;
  }

  /** admin:show on: a hidden admin becomes a watcher everyone sees; false when they are shown already */
  showAdmin(id: string): boolean {
    const m = this.unseen.find((x) => x.id === id);
    if (!m) return false;
    if (this.members.length >= MAX_MEMBERS) throw new GameError(`Room is full (max ${MAX_MEMBERS})`);
    if (this.members.some((x) => x.userId === m.userId)) throw new GameError('Your account is already in this room');
    // told to the whole room, so it shares the seat-move limit
    this.tapSeatMove(id);
    this.unseen = this.unseen.filter((x) => x !== m);
    Object.assign(m, { hidden: false, watching: true, watchByChoice: true, name: this.freeName(m.name) });
    this.members.push(m);
    if (!this.hostId) this.hostId = m.id;
    return true;
  }

  /** admin:show off: a shown admin (always a watcher) leaves for everyone else and stays as a hidden one; null when they are hidden already */
  hideAdmin(id: string): GameEvent[] | null {
    const m = this.members.find((x) => x.id === id && x.adminSeat);
    if (!m) return null;
    this.tapSeatMove(id);
    const times = this.seatMoves.get(id);
    const events = this.removeMember(id);
    // the limit on showing and hiding outlives the leave
    if (times) this.seatMoves.set(id, times);
    m.hidden = true;
    this.unseen.push(m);
    return events;
  }

  /** a guest who logged in at the table keeps the seat, now as their account; false: it stays the guest's (a game is on, or the account sits here already) */
  signIn(member: Member, name: string, account: MemberAccount): boolean {
    if (member.userId || member.bot || this.phase !== 'lobby' || this.cupMatch || !this.members.includes(member)) return false;
    if (this.members.some((m) => m.userId === account.userId)) return false;
    // their own old name doesn't count as taken
    member.name = '';
    Object.assign(member, accountSide(account), { name: this.freeName(name), ready: false });
    return true;
  }

  /** a name nobody here has: the name itself, else "Rahul 2", "Rahul 3".. */
  private freeName(name: string): string {
    const taken = (n: string) => this.members.some((m) => m.name.toLowerCase() === n.toLowerCase());
    let out = name;
    for (let i = 2; taken(out); i++) out = `${name} ${i}`;
    return out;
  }

  /** a cup match room: seats, settings and the host's powers belong to the cup */
  private assertNotCup(): void {
    if (this.cupMatch) throw new GameError(CUP_TEXT.roomLocked);
  }

  /** leaves the room; a player seated in a running game forfeits it. Returns any game events */
  removeMember(id: string): GameEvent[] {
    const leaving = this.member(id);
    if (this.vote?.target === id) this.vote = null;
    this.live.delete(id);
    this.mics.delete(id);
    let events: GameEvent[] = [];
    const seat = this.seatOf(id);
    if (this.table?.order.includes(seat)) {
      // kept so the saved game and the game-over screen still have their name
      this.departed.set(id, leaving);
      if (this.playsOnWithout(id)) {
        // a shared seat plays on with the rest; leaving it mid-game is their own forfeit (pays, never wins)
        if (this.inPlay(seat)) this.seatLeft.set(id, false);
      } else if (this.phase === 'playing') events = this.table.leave(seat);
    }
    this.members = this.members.filter((m) => m.id !== id);
    this.lastChat.delete(id);
    this.chatTimes.delete(id);
    this.seatMoves.delete(id);
    this.forgetCheap(id);
    this.hits?.delete(id);
    this.forgetSwaps(id);
    if (this.phase === 'lobby') this.fillSeats();
    if (this.hostId === id) {
      // the host role only ever goes to a person
      const people = this.members.filter((m) => !m.bot);
      this.hostId = (people.find((m) => !m.watching) ?? people[0])?.id ?? '';
    }
    this.endCoHost();
    return events;
  }

  /** a seated player gives up the running game but stays in the room (dropped out, or stopped a strict game). Returns any game events */
  forfeit(id: string): GameEvent[] {
    const g = this.table;
    this.seatHeld.delete(id);
    return this.phase === 'playing' && g && !g.over && g.order.includes(id) ? g.leave(id) : [];
  }

  /** host seats a bot in the lobby; bots cap the stake by their level. Returns the bot and whether the stake came down */
  addBot(by: string, name: string): { bot: Member; stakeLowered: boolean } {
    this.assertNotCup();
    this.assertHost(by);
    this.assertNotStarting();
    if (this.phase !== 'lobby') throw new GameError('Bots can only join in the lobby');
    if (this.players().length >= this.seatCap) throw new GameError(`All ${this.seatCap} seats are taken`);
    const bot = this.addMember(name);
    bot.bot = true;
    return { bot, stakeLowered: this.capStake() };
  }

  /** the highest stake for who sits here now: the bots' cap by level, and STAKE_SHARE of the poorest person's coins; who: that person when their coins decide */
  stakeCap(): { cap: number; who: Member | null } {
    let cap = this.seatBots().length > 0 ? botStakeCap(this.config) : Infinity;
    let who: Member | null = null;
    for (const m of this.players()) {
      if (m.bot || !m.userId || m.coins === null) continue;
      const own = stakeCapFor(m.coins);
      if (own < cap) [cap, who] = [own, m];
    }
    return { cap, who };
  }

  /** brings a stake above stakeCap down to it (a free game needs no bets); true if it came down */
  capStake(): boolean {
    const { cap } = this.stakeCap();
    if (this.config.stake <= cap) return false;
    this.config = { ...this.config, stake: cap, bets: cap > 0 && this.config.bets };
    // the server's own change: everyone looks again before changing or starting
    this.configRev++;
    this.configBy = null;
    return true;
  }

  /** lobby: bots that will play a seat of their own; a bot sharing a person's seat never lowers the stake */
  seatBots(): Member[] {
    if (!this.pairsOn) return this.players().filter((m) => m.bot);
    return this.sideIds().flatMap((side) => this.members.filter((m) => m.id === side[0] && m.bot));
  }

  /** at least one person is here; a room is never left to bots alone */
  get hasPeople(): boolean {
    return this.members.some((m) => !m.bot);
  }

  /** the last person left: the bots go with them */
  clearBots(): void {
    this.members = this.members.filter((m) => !m.bot);
  }

  /** the last person is leaving: a running game ends at once */
  endGameNow(): GameEvent[] {
    const g = this.table;
    return g && !g.over ? g.close() : [];
  }

  /** nobody but bots holds cards and the last play is settled: end the game now (2v2 plays on to find the team) */
  endIfOnlyBots(): GameEvent[] {
    const g = this.table;
    if (!g || g.over || g.teams) return [];
    // last cards still open to a call: the bots get their chance first
    if (this.game?.goingOut()) return [];
    const people = g.order.filter((id) => !this.isBot(id));
    return people.every((id) => !this.inPlay(id)) ? g.close() : [];
  }

  isBot(id: string): boolean {
    return (this.members.find((m) => m.id === id) ?? this.departed.get(id))?.bot ?? false;
  }

  /** a game is running: newcomers ask the host instead of joining straight away */
  get needsApproval(): boolean {
    return this.phase === 'playing';
  }

  requestWatch(name: string, account: MemberAccount | null, socketId: string, key: string, via: { askedOf?: string; watch?: boolean } = {}): WatchRequest {
    const now = Date.now();
    for (const [k, at] of this.askedAt) if (now - at >= WATCH_ASK_GAP_MS) this.askedAt.delete(k);
    const last = this.askedAt.get(key);
    if (last !== undefined) throw new GameError(`Wait ${Math.ceil((WATCH_ASK_GAP_MS - (now - last)) / 1000)} s before asking again`);
    if (this.members.length >= MAX_MEMBERS) throw new GameError(`Room is full (max ${MAX_MEMBERS})`);
    if (this.watchRequests.length >= MAX_WATCH_REQUESTS) throw new GameError('The host has a lot of requests, try again soon');
    if (account && this.members.some((m) => m.userId === account.userId)) throw new GameError('Your account is already in this room');
    const taken = [...this.members.map((m) => m.name), ...this.watchRequests.map((r) => r.name)];
    if (taken.some((n) => n.toLowerCase() === name.toLowerCase())) throw new GameError('That name is taken in this room');
    this.dropWatchRequests(socketId);
    const req: WatchRequest = { id: randomBytes(6).toString('hex'), name, account, socketId, key, ...via };
    this.watchRequests.push(req);
    this.askedAt.set(key, now);
    return req;
  }

  /** the host answers one request; it's removed either way, and a no starts the wait before asking again */
  takeWatchRequest(by: string, id: string, accept: boolean): WatchRequest {
    const req = this.watchRequests.find((r) => r.id === id);
    if (!req) throw new GameError('That request was cancelled');
    if (by !== this.approverOf(req)) throw new GameError(req.askedOf ? 'Only the friend they asked can answer' : 'Only the host can do that');
    this.watchRequests = this.watchRequests.filter((r) => r !== req);
    // a no starts the wait before asking again; a yes clears it
    if (!accept) this.askedAt.set(req.key, Date.now());
    else this.askedAt.delete(req.key);
    return req;
  }

  /** returns true if that connection had a request here */
  dropWatchRequests(socketId: string): boolean {
    const before = this.watchRequests.length;
    this.watchRequests = this.watchRequests.filter((r) => r.socketId !== socketId);
    return this.watchRequests.length !== before;
  }

  /** who answers a request: the friend they asked while that friend is still here, otherwise the host */
  private approverOf(req: WatchRequest): string | null {
    return req.askedOf && this.members.some((m) => m.id === req.askedOf) ? req.askedOf : this.hostId;
  }

  /** back in the lobby, everyone waiting on the host just comes in; those who asked a friend still wait for their answer */
  takeAllWatchRequests(): WatchRequest[] {
    const forHost = this.watchRequests.filter((r) => !r.askedOf);
    this.watchRequests = this.watchRequests.filter((r) => r.askedOf);
    return forHost;
  }

  /** host removes someone; mid-game their cards leave the game. Returns who left and any game events */
  kick(by: string, targetId: string): { kicked: Member; events: GameEvent[] } {
    this.assertHost(by);
    if (targetId === by) throw new GameError("You can't remove yourself");
    const target = this.member(targetId);
    if (this.vote?.target === targetId) this.vote = null;
    let events: GameEvent[] = [];
    const seat = this.seatOf(targetId);
    if (this.table?.order.includes(seat)) {
      // kept so the saved game and the game-over screen still have their name
      this.departed.set(targetId, target);
      // a shared seat plays on with the rest; the removed person pays nothing and wins nothing
      if (this.playsOnWithout(targetId)) this.seatLeft.set(targetId, true);
      // already finished: like leaving, they keep their place and what it wins; already given up: they stay a loser
      else if (this.phase === 'playing' && (this.table.placeOf(seat) !== null || this.table.forfeited.has(seat))) events = this.table.leave(seat);
      else if (this.phase === 'playing') events = this.table.removePlayer(seat);
    }
    this.members = this.members.filter((m) => m.id !== targetId);
    this.lastChat.delete(targetId);
    this.chatTimes.delete(targetId);
    this.seatMoves.delete(targetId);
    this.forgetCheap(targetId);
    this.hits?.delete(targetId);
    this.forgetSwaps(targetId);
    if (this.phase === 'lobby') this.fillSeats();
    this.endCoHost();
    return { kicked: target, events };
  }

  /** an admin removes anyone, the host too: the host's kick (nothing charged); a removed host's role passes on as on leaving */
  adminRemove(targetId: string): { kicked: Member; events: GameEvent[] } {
    this.member(targetId);
    this.live.delete(targetId);
    this.mics.delete(targetId);
    if (this.hostId === targetId) {
      const people = this.members.filter((m) => !m.bot && m.id !== targetId);
      this.hostId = (people.find((m) => !m.watching) ?? people[0])?.id ?? '';
    }
    return this.kick(this.hostId, targetId);
  }

  /** staked, a cup match or rated chess while it runs: kicks and Stop can't void the game */
  get fairLocked(): boolean {
    const g = this.plugged as (PluggedGame & { rated?: boolean }) | null;
    return this.strict || (!!g && g.config.game === 'chess' && g.rated === true);
  }

  /** the host's Remove: refused on locked tables while the target still plays */
  hostKick(by: string, targetId: string): { kicked: Member; events: GameEvent[] } {
    this.assertNotCup();
    this.assertHost(by);
    const g = this.table;
    const seat = this.seatOf(targetId);
    const playing = this.phase === 'playing' && !!g?.order.includes(seat) && (this.inPlay(seat) || this.game?.goingOut() === seat);
    if (playing && this.fairLocked) throw new GameError(VOTE_ERROR_TEXT.strictKick);
    // rank points at stake: only a player who holds the game up, so nobody dodges a loss by removing who's ahead
    if (playing && this.ranked) {
      this.assertLastCardsSettled(targetId);
      if (!this.holdsUp(seat)) throw new GameError(VOTE_ERROR_TEXT.rankedKick);
    }
    return this.kick(by, targetId);
  }

  /** host hands the host role to someone else who is here, in the lobby */
  transferHost(by: string, targetId: string): Member {
    this.assertNotCup();
    this.assertHost(by);
    if (this.phase !== 'lobby') throw new GameError('The host can only be changed in the lobby');
    if (targetId === by) throw new GameError("You're already the host");
    const target = this.member(targetId);
    if (target.bot) throw new GameError("A bot can't be the host");
    if (!target.socketId) throw new GameError(`${target.name} is offline`);
    // a vote to remove the old host has no target any more
    if (this.vote?.hostTarget) this.vote = null;
    // the old host was about to start anyway
    this.member(by).ready = true;
    this.hostId = target.id;
    this.endCoHost();
    return target;
  }

  /** the host gives the co-host role, moves it or takes it back (null); the co-host passes it on or gives it up. made: who has it now; ended: who lost it with nobody taking over */
  setCoHost(by: string, targetId: string | null): { made: Member | null; ended: Member | null } {
    if (this.cupMatch) throw new GameError(COHOST_TEXT.cup);
    if (by !== this.hostId && (!this.coHostId || by !== this.coHostId)) throw new GameError(COHOST_TEXT.hostOnly);
    if (this.phase === 'playing') throw new GameError('The co-host can only change between games');
    const was = this.members.find((m) => m.id === this.coHostId) ?? null;
    const target = targetId === null ? null : (this.members.find((m) => m.id === targetId) ?? null);
    // a person here who isn't the host, a bot or the one asking
    if (targetId !== null && (!target || target.bot || target.id === by || target.id === this.hostId)) throw new GameError(COHOST_TEXT.pick);
    if ((target?.id ?? null) === this.coHostId) return { made: null, ended: null };
    // told to the whole room, so it shares the seat-move limit
    this.tapSeatMove(by);
    this.coHostId = target?.id ?? null;
    return { made: target, ended: target ? null : was };
  }

  /** has the settings version this app saw (null: an older app) fallen behind a change its sender didn't make */
  staleFor(by: string, rev: number | null): boolean {
    return rev !== null && rev < this.configRev && by !== this.configBy;
  }

  /** the co-host role ends when that person is gone or became the host */
  private endCoHost(): void {
    if (this.coHostId && (this.coHostId === this.hostId || !this.members.some((m) => m.id === this.coHostId))) this.coHostId = null;
  }

  /** in the lobby anyone can sit out and watch, or take a free seat again; the host can move anyone */
  setWatching(by: string, targetId: string, watching: boolean): Member {
    this.assertNotCup();
    if (targetId !== by) this.assertHost(by);
    this.assertNotStarting();
    if (this.phase !== 'lobby') throw new GameError('You can switch between playing and watching in the lobby');
    const m = this.member(targetId);
    if (m.bot) throw new GameError('Bots always play. Remove the bot instead');
    if (watching) {
      m.watching = true;
      m.watchByChoice = true;
      // someone waiting for a seat gets the one just freed
      this.fillSeats();
      return m;
    }
    if (m.watching && this.players().length >= this.seatCap) throw new GameError(`All ${this.seatCap} seats are taken`);
    if (m.watching) m.ready = false;
    m.watching = false;
    m.watchByChoice = false;
    // an admin who sits down to play is a normal member from then on
    if (m.adminSeat) m.adminSeat = false;
    return m;
  }

  /** lobby: a seated person says they're ready to start, or that they need a minute; the host has Start instead */
  setReady(by: string, ready: boolean): Member {
    if (this.phase !== 'lobby') throw new GameError('Getting ready is for the lobby');
    const m = this.member(by);
    if (m.watching) throw new GameError("You're watching. Switch to Play to take a seat");
    if (by === this.hostId) throw new GameError('The host starts the game once everyone is ready');
    m.ready = ready;
    return m;
  }

  /** when the host last nudged the room to get ready */
  private nudgedAt = -Infinity;

  /** host buzzes everyone not ready yet; once every NUDGE_COOLDOWN_MS. Returns who gets the buzz */
  nudge(by: string, now = Date.now()): Member[] {
    this.assertHost(by);
    if (this.phase !== 'lobby') throw new GameError('The game has already started');
    const waiting = this.waitingFor();
    if (waiting.length === 0) throw new GameError('Everyone is ready');
    const left = this.nudgedAt + NUDGE_COOLDOWN_MS - now;
    if (left > 0) throw new GameError(`Wait ${Math.ceil(left / 1000)}s to buzz again`);
    this.nudgedAt = now;
    return waiting;
  }

  /** seated people who haven't said they're ready; the host, bots and older apps never hold up the start */
  waitingFor(): Member[] {
    return this.players().filter((m) => !m.bot && m.id !== this.hostId && m.hasReady && !m.ready);
  }

  /** returns whether the stake came down because the bots' level (or the game) changed, and whether people must say they're ready again */
  setConfig(by: string, config: GameConfig, rev: number | null = null): { stakeLowered: boolean; readyAgain: boolean } {
    this.assertNotCup();
    // the co-host may change everything but COHOST_LOCKED; with one in the room, anyone else is told about both roles
    const coHost = this.coHostId !== null && by === this.coHostId;
    if (!coHost && by !== this.hostId && this.coHostId) throw new GameError(COHOST_TEXT.notYours);
    if (!coHost) this.assertHost(by);
    this.assertNotStarting();
    if (this.phase !== 'lobby') throw new GameError('Settings can only change in the lobby');
    // rev: the settings version the sender saw (null: an older app); behind someone else's change, they look again first
    const behind = rev !== null && rev < this.configRev;
    if (behind && by !== this.configBy) throw new GameError(COHOST_TEXT.stale);
    if (coHost && COHOST_LOCKED.some((k) => config[k] !== this.config[k])) throw new GameError(behind ? COHOST_TEXT.stale : COHOST_TEXT.locked);
    // picking a stake above what the bots allow is refused; picking a lower bot level brings the stake down with it
    const sameBots = stakeLevelOf(config) === stakeLevelOf(this.config);
    if (this.seatBots().length > 0 && sameBots && config.stake > botStakeCap(config)) throw new GameError(botStakeText(config));
    // a game for fewer players (or shared seats off): someone has to watch first
    const info = gameInfo(config.game);
    const cap = this.seatCapFor(config);
    if (this.players().length > cap) {
      const limit = seatLimitOf(config.game, seatRulesOf(config));
      const why = config.teams && info.teams ? 'Teams need exactly 4 players' : `${info.name} is for ${info.minPlayers} to ${limit} players`;
      throw new GameError(`${why}. Move ${this.players().length - cap} to watching first`);
    }
    const before = this.config;
    const revBefore = this.configRev;
    this.config = config;
    // back to a game with more seats (or shared seats on): people waiting for one sit down
    if (cap > this.seatCapFor(before)) this.fillSeats();
    // swap asks last while 2v2 stays on, or while Pair up stays on
    if (!(config.teams && before.teams) && !(this.pairsOn && this.pairsOnFor(before))) this.swapAsks.clear();
    // Saza switched off: every badge comes off
    if (!config.saza) for (const m of this.members) m.saza = null;
    const stakeLowered = this.capStake();
    // one step per change, and its maker may tap on from a screen a moment behind
    this.configRev = revBefore + 1;
    this.configBy = by;
    // a new stake, a different game or a twist on or off: everyone agrees again before the host can start
    const changed =
      this.config.stake !== before.stake ||
      this.config.game !== before.game ||
      this.config.kismat !== before.kismat ||
      this.config.seedhi !== before.seedhi ||
      // a paid choice (Ludo's two dice) changes what everyone pays
      paidChoices(this.config).join() !== paidChoices(before).join() ||
      this.pairsOn !== this.pairsOnFor(before);
    const readyAgain = changed && this.resetReady();
    return { stakeLowered, readyAgain };
  }

  /** everyone agrees again before the next start (a new setting, or the game costs more now); true if someone besides the host had said they're ready */
  resetReady(): boolean {
    const wasReady = this.members.some((m) => m.ready && m.id !== this.hostId);
    for (const m of this.members) m.ready = false;
    return wasReady;
  }

  /** 2v2: move yourself into a free team slot, which also picks your team and partner */
  moveToSlot(by: string, slot: number): void {
    this.assertNotCup();
    this.assertNotStarting();
    const m = this.teamLobbyMember(by);
    this.syncSlots();
    if (this.players().some((p) => p.slot === slot && p !== m)) throw new GameError('That slot is taken. Ask them to swap instead');
    m.slot = slot;
    this.forgetSwaps(by);
  }

  /** 2v2: ask another player to swap places with you; Pair up: someone on another side to swap sides; they answer in the app */
  askSwap(by: string, targetId: string): Member {
    this.assertNotCup();
    if (targetId === by) throw new GameError("That's your own place");
    if (this.pairsOn) {
      const me = this.pairsLobbyMember(by);
      const target = this.pairsSwapMember(targetId);
      if (me.side === target.side) throw new GameError("You're already on the same side");
      this.swapAsks.set(targetId, by);
      return target;
    }
    this.teamLobbyMember(by);
    const target = this.teamLobbyMember(targetId);
    this.swapAsks.set(targetId, by);
    return target;
  }

  /** the asked player says yes (places swap) or no; returns who asked */
  answerSwap(by: string, fromId: string, accept: boolean): Member {
    this.assertNotCup();
    this.assertNotStarting();
    if (this.swapAsks.get(by) !== fromId) throw new GameError('That swap request has expired');
    this.swapAsks.delete(by);
    if (this.pairsOn) {
      // Pair up: the two swap sides, so every side keeps its count
      const from = this.pairsSwapMember(fromId);
      const me = this.pairsSwapMember(by);
      if (!accept) return from;
      if (from.side === me.side) throw new GameError("You're already on the same side");
      [from.side, me.side] = [me.side, from.side];
      this.forgetSwaps(fromId);
      this.forgetSwaps(by);
      this.capStake();
      return from;
    }
    const from = this.teamLobbyMember(fromId);
    const me = this.teamLobbyMember(by);
    if (accept) {
      this.syncSlots();
      [from.slot, me.slot] = [me.slot, from.slot];
      this.forgetSwaps(fromId);
      this.forgetSwaps(by);
    }
    return from;
  }

  /** a seated player in a 2v2 lobby */
  private teamLobbyMember(id: string): Member {
    if (this.phase !== 'lobby') throw new GameError('Teams can only change in the lobby');
    if (!this.teamGame) throw new GameError('Turn on 2 vs 2 teams first');
    const m = this.member(id);
    if (m.watching) throw new GameError(`${m.name} is watching, not playing`);
    return m;
  }

  /** a seated person in a Pair up lobby, with the sides up to date */
  private pairsSwapMember(id: string): Member {
    this.assertPairsLobby();
    const m = this.member(id);
    if (m.watching) throw new GameError(`${m.name} is watching, not playing`);
    this.syncSides();
    return m;
  }

  private forgetSwaps(id: string): void {
    this.swapAsks.delete(id);
    for (const [to, from] of this.swapAsks) if (from === id) this.swapAsks.delete(to);
  }

  /** keeps 2v2 slots valid: watchers have none, each slot has at most one player, and empty ones fill in join order */
  private syncSlots(): void {
    for (const m of this.members) if (m.watching) m.slot = null;
    if (!this.config.teams) return;
    const taken = new Set<number>();
    for (const m of this.players()) {
      if (m.slot !== null && !taken.has(m.slot)) taken.add(m.slot);
      else m.slot = null;
    }
    for (const m of this.players()) {
      if (m.slot !== null) continue;
      const free = [0, 1, 2, 3].find((s) => !taken.has(s));
      if (free === undefined) break;
      m.slot = free;
      taken.add(free);
    }
  }

  /** member id in each 2v2 slot, null when empty */
  private slotIds(): (string | null)[] {
    this.syncSlots();
    return [0, 1, 2, 3].map((s) => this.players().find((m) => m.slot === s)?.id ?? null);
  }

  /** shared seats lobby: sides as many as the game's seats at most, 2 at least, about one per 2 people */
  private sideCount(): number {
    return Math.min(this.seatLimit, Math.max(2, Math.ceil(this.players().length / 2)));
  }

  /** keeps sides valid: watchers have none, at most 2 a side, newcomers on the emptiest side, and no side left empty while another has 2 */
  private syncSides(): void {
    const on = this.pairsOn;
    for (const m of this.members) if (m.watching || !on) m.side = null;
    if (!on) return;
    const cup = this.cupMatch;
    if (cup) {
      // a cup's Pair up table: each team on its own side (the cup seats team A at 0 & 2, team B at 1 & 3)
      for (const m of this.players()) m.side = m.userId && cup.players.includes(m.userId) ? cup.players.indexOf(m.userId) % 2 : null;
      return;
    }
    const n = this.sideCount();
    const size = new Array<number>(n).fill(0);
    for (const m of this.players()) {
      const s = m.side ?? null;
      if (s !== null && s < n && size[s] < 2) size[s]++;
      else m.side = null;
    }
    for (const m of this.players()) {
      if (m.side !== null && m.side !== undefined) continue;
      const free = size.reduce((best, k, i) => (k < 2 && (best < 0 || k < size[best]) ? i : best), -1);
      // more people than 2 a side: Start says so
      if (free < 0) break;
      m.side = free;
      size[free]++;
    }
    for (let s = 0; s < n; s++) {
      if (size[s] > 0) continue;
      const mover = this.players().filter((m) => m.side !== null && m.side !== undefined && size[m.side] === 2).pop();
      if (!mover) break;
      size[mover.side!]--;
      mover.side = s;
      size[s]++;
    }
  }

  /** shared seats lobby: member ids on each side in seat order, people first (the first person owns the seat); [] for an empty side */
  private sideIds(): string[][] {
    this.syncSides();
    return Array.from({ length: this.sideCount() }, (_, s) => {
      const on = this.players().filter((m) => m.side === s);
      return [...on.filter((m) => !m.bot), ...on.filter((m) => m.bot)].map((m) => m.id);
    });
  }

  /** shared seats: move yourself to a side with room. Returns whether the stake came down (a bot now plays a seat of its own) */
  moveToSide(by: string, side: number): boolean {
    this.assertNotCup();
    this.assertNotStarting();
    const m = this.pairsLobbyMember(by);
    const sides = this.sideIds();
    if (side >= sides.length) throw new GameError('Invalid side');
    if (m.side === side) return false;
    if (sides[side].length >= 2) throw new GameError('That side is full');
    if (sides[m.side!].length < 2) throw new GameError('Your side would be left empty');
    m.side = side;
    this.forgetSwaps(by);
    return this.capStake();
  }

  /** host deals everyone onto the sides at random, a new pairing when there is one. Returns whether the stake came down */
  shufflePairs(by: string): boolean {
    this.assertNotCup();
    this.assertHost(by);
    this.assertNotStarting();
    this.assertPairsLobby();
    const people = this.players();
    if (people.length < 3) throw new GameError('Pairs need at least 3 players');
    const n = this.sideCount();
    const key = () => this.sideIds().map((ids) => [...ids].sort().join(',')).sort().join('|');
    const before = key();
    for (let tries = 0; tries < 12; tries++) {
      const order = [...people];
      for (let i = order.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
      }
      // dealt round the sides, so they stay even (2, 2, 1)
      order.forEach((m, i) => (m.side = i % n));
      if (key() !== before) break;
    }
    this.swapAsks.clear();
    return this.capStake();
  }

  /** a seated person in a lobby with shared seats on */
  private pairsLobbyMember(id: string): Member {
    this.assertPairsLobby();
    const m = this.member(id);
    if (m.watching) throw new GameError("You're watching. Switch to Play to take a seat");
    return m;
  }

  private assertPairsLobby(): void {
    if (this.phase !== 'lobby') throw new GameError('Sides can only change in the lobby');
    if (!this.pairsOn) throw new GameError('Turn on Pair up first');
  }

  /** host, lobby and player-count checks; staked checks need coin balances and run in socket.ts */
  assertCanStart(by: string): void {
    this.assertHost(by);
    if (this.phase !== 'lobby') throw new GameError('Game already started');
    const info = gameInfo(this.config.game);
    // shared seats: the game counts sides, two people at most on each
    if (this.pairsOn && this.players().length > this.seatLimit * 2) throw new GameError('Too many players for 2 per side');
    const sides = this.pairsOn ? this.sideIds().filter((ids) => ids.length > 0) : null;
    const seats = sides ? sides.length : this.players().length;
    // a game for a set number (Raja Mantri: 4) or more than 2 players
    if (seats < info.minPlayers) {
      throw new GameError(info.minPlayers === info.maxPlayers ? `${info.name} needs exactly ${info.minPlayers} players${info.bots ? '. Add bots to fill the table' : ''}` : `${info.name} needs at least ${info.minPlayers} players`);
    }
    if (seats < 2) throw new GameError('Need at least 2 players');
    // 2v2 says so below
    if (!this.teamGame && seats > this.seatLimit) throw new GameError(`${info.name} is for ${info.minPlayers} to ${this.seatLimit} players`);
    if (!this.players().some((m) => !m.bot)) throw new GameError('Someone has to play with the bots');
    if (this.teamGame && this.players().length !== 4) throw new GameError('Teams need exactly 4 players');
    // older apps can't show the Kismat card or make Seedhi claims
    if ((this.config.game ?? 'bluff') === 'bluff' && (this.config.kismat || this.config.seedhi)) {
      const old = this.players().filter((m) => !m.bot && !m.hasTwists);
      if (old.length > 0) throw new GameError(`${old.map((m) => m.name).join(', ')} must update the app (reload it) to play with twists`);
    }
    // Rang and Crazy 7's power cards need an app that knows them
    if (this.config.game === 'rang' || (this.config.game === 'crazy7' && this.config.c7Power)) {
      const old = this.players().filter((m) => !m.bot && !m.hasRang);
      if (old.length > 0) throw new GameError(`${old.map((m) => m.name).join(', ')} must update the app (reload it) to play ${this.config.game === 'rang' ? 'Rang' : 'with power cards'}`);
    }
    // registry games need an app that has them
    if (isPlugged(this.config.game)) {
      const old = this.players().filter((m) => !m.bot && !m.games.includes(this.config.game));
      if (old.length > 0) throw new GameError(`${old.map((m) => m.name).join(', ')} must update the app (reload it) to play ${info.name}`);
    }
    // two dice need an app that can roll them
    if (paidChoices(this.config).includes('twoDice')) {
      const old = this.players().filter((m) => !m.bot && !m.hasExtras);
      if (old.length > 0) throw new GameError(COIN_TEXT.twoDiceUpdate(old.map((m) => m.name).join(', ')));
    }
    // older apps can't show a shared seat
    if (sides?.some((ids) => ids.length > 1)) {
      const old = this.players().filter((m) => !m.bot && !m.hasPairs);
      if (old.length > 0) throw new GameError(`${old.map((m) => m.name).join(', ')} must update the app (reload it) to play shared seats`);
    }
    maybeModule(this.config.game)?.checkStart?.(this.config, seats);
    const waiting = this.waitingFor();
    if (waiting.length > 0) throw new GameError(`Waiting for ${waiting.map((m) => m.name).join(', ')} to be ready`);
  }

  /** 2v2 is on and the game plays in teams: Bluff or Rang (Crazy 7 keeps the setting but ignores it) */
  private get teamGame(): boolean {
    return this.config.teams && this.config.game !== 'crazy7' && gameInfo(this.config.game).teams;
  }

  /** the logged-in people whose rank this game moves (lobby: would, started now), each with the side they play for; people who left it too, never a removed one */
  private rankPeople(): { id: string; seat: string; side: string }[] {
    const account = (id: string) => (this.members.find((m) => m.id === id) ?? this.departed.get(id))?.userId ?? null;
    const g = this.table;
    if (!g) {
      const slots = this.teamGame ? this.slotIds() : null;
      const sides = this.pairsOn ? this.sideIds() : null;
      const sideOf = (id: string) => (slots ? String(slots.indexOf(id) % 2) : sides ? String(sides.findIndex((ids) => ids.includes(id))) : id);
      return this.players().filter((m) => !m.bot && m.userId).map((m) => ({ id: m.id, seat: m.id, side: sideOf(m.id) }));
    }
    return g.order
      .filter((seat) => !g.kicked.has(seat))
      .flatMap((seat) => {
        const team = g.teams?.findIndex((t) => t.includes(seat)) ?? -1;
        return this.seatMembers(seat)
          .filter((id) => account(id) !== null && this.seatLeft.get(id) !== true)
          .map((id) => ({ id, seat, side: team >= 0 ? `team${team}` : seat }));
      });
  }

  /** every game is ranked, but its result needs 2 or more logged-in people who aren't all on one side; bots and guests never count */
  get ranked(): boolean {
    return new Set(this.rankPeople().map((p) => p.side)).size >= 2;
  }

  /** Stop would place this member last in rank (rankedSeats): still playing, with a person on another side who has finished or is connected and still in */
  stopCostsRank(id: string): boolean {
    const g = this.table;
    if (this.phase !== 'playing' || !g) return false;
    const placed = (seat: string) => g.teams === null && g.placeOf(seat) !== null;
    const people = this.rankPeople().filter((p) => !this.seatLeft.has(p.id) && !g.forfeited.has(p.seat));
    const me = people.find((p) => p.id === id);
    return !!me && !placed(me.seat) && people.some((p) => p.side !== me.side && (placed(p.seat) || !!this.members.find((m) => m.id === p.id)?.socketId));
  }

  /** when anyone last moved in the game on (a bot or a timer too) */
  movedAt = new Date();

  /** a seat that keeps a ranked game waiting: nobody has moved for RANK_KICK_WAIT_MS and it isn't someone else's turn (an offline one forfeits by itself, SEAT_GRACE) */
  private holdsUp(seat: string, now = Date.now()): boolean {
    const turn = this.table?.turnId ?? null;
    return (turn === null || turn === seat) && now - this.movedAt.getTime() >= RANK_KICK_WAIT_MS;
  }

  /** a staked table or a cup match: dropping out or stopping a game forfeits it, and the turn timer is always on */
  get strict(): boolean {
    // cup matches too: Stop is your own forfeit, the turn timer runs, watchers see no hands
    return (this.table?.config ?? this.config).stake > 0 || !!this.cupMatch;
  }

  /** someone already finished 1st while the game runs (Bluff's first out, Ludo's first home, a settled Sadak Sprint finish) */
  get firstPlaced(): boolean {
    const g = this.table;
    if (!g || g.over) return false;
    const own = g as { firstPlaced?: () => boolean };
    return own.firstPlaced ? own.firstPlaced() : g.order.some((id) => g.placeOf(id) === 1);
  }

  /** a staked table before anyone is 1st: Stop ends the game for everyone and every player's stake is lost (rated chess keeps the rated forfeit) */
  get stopEndsAll(): boolean {
    const g = this.table;
    if (this.phase !== 'playing' || !g || g.over || g.config.stake <= 0 || this.cupMatch) return false;
    const rated = (this.plugged as (PluggedGame & { rated?: boolean }) | null)?.rated === true;
    return !rated && !this.firstPlaced;
  }

  /** host swaps partners: the 1st player gets a different partner (the 2nd or the 4th seat, at random) */
  shuffleTeams(by: string): void {
    this.assertNotCup();
    this.assertHost(by);
    this.assertNotStarting();
    if (this.phase !== 'lobby') throw new GameError('Teams can only change in the lobby');
    const slots = this.slotIds();
    if (!this.teamGame || slots.includes(null) || this.players().length !== 4) throw new GameError('Teams need exactly 4 players');
    // partners hold slots 0 & 2; swapping slot 2 with slot 1 or 3 pairs slot 0 with someone new
    const a = this.member(slots[2]!);
    const b = this.member(slots[randomInt(2) === 0 ? 1 : 3]!);
    [a.slot, b.slot] = [b.slot, a.slot];
    this.swapAsks.clear();
  }

  /** a bet must be one of the steps, at most the stake, and covered by what the caller can still lose */
  checkBet(member: Member, bet: number): number {
    if (bet === 0) return 0;
    const g = this.requireGame();
    if (!g.config.bets) throw new GameError('Bets are off in this room');
    if (bet > g.config.stake) throw new GameError(`You can bet up to the stake (${g.config.stake.toLocaleString('en-IN')})`);
    if (bet > this.betRoom(member)) throw new GameError("You don't have enough coins for that bet");
    return bet;
  }

  /** coins a player can still risk: balance at the start, minus the stake, plus bets already won, minus bets lost */
  private betRoom(member: Member): number {
    const g = this.game;
    if (!g || member.coins === null) return 0;
    const net = this.countedBets().reduce((sum, b) => sum + (b.to === member.id ? b.amount : 0) - (b.from === member.id ? b.amount : 0), 0);
    return Math.max(0, member.coins - g.config.stake + net);
  }

  /** false when these coins are already lost in this game's bets: the winner gets them once it's saved, so they can't be spent before */
  canSpend(member: Member, coins: number): boolean {
    const g = this.game;
    if (!g?.config.bets || this.coinResults !== null || !g.order.includes(member.id)) return true;
    // bets are paid in the order they were made: coins won back later can't cover an earlier loss
    let left = (member.coins ?? 0) - g.config.stake;
    let least = left;
    for (const b of this.countedBets()) {
      left += (b.to === member.id ? b.amount : 0) - (b.from === member.id ? b.amount : 0);
      least = Math.min(least, left);
    }
    return coins <= least;
  }

  /** coins an account lost in this game's bets before it left: the winners get them when it ends */
  owedBy(userId: string): number {
    if (this.phase !== 'playing') return 0;
    return this.countedBets().reduce((sum, b) => sum + (this.departed.get(b.from)?.userId === userId ? b.amount : 0), 0);
  }

  /** this game's bets that will be paid: one with a removed player doesn't count */
  private countedBets() {
    const g = this.game;
    return g ? g.bets.filter((b) => !g.kicked.has(b.from) && !g.kicked.has(b.to)) : [];
  }

  /** heldStakes: stakes already taken from each account (escrow), by user id; fees: the game's price they paid, the same way; give: coins it gives for playing it to the end */
  start(by: string, gameId: string = randomBytes(12).toString('hex'), heldStakes: Map<string, number> = new Map(), fees: Map<string, number> = new Map(), give = 0): void {
    this.assertCanStart(by);
    this.gameId = gameId;
    this.held = heldStakes;
    this.feePaid = fees;
    this.feeBack = null;
    this.give = give;
    this.notePlaces();
    // another kind starting: the places are cleared (Sikka, Bluff, Sikka doesn't reuse the first Sikka's)
    if (this.lastPlacesKind !== (this.config.game ?? 'bluff')) {
      this.lastPlaces = new Map();
      this.lastPlacesKind = null;
    }
    this.startedAt = new Date();
    this.movedAt = this.startedAt;
    this.swapAsks.clear();
    this.coinResults = null;
    this.departed.clear();
    // every game starts with nobody away
    this.turnMisses.clear();
    this.turnClock = null;
    // shared seats: one seat per side in side order, played by its first person (a bot owns only a side with no person)
    const sides = this.pairsOn ? this.sideIds().filter((ids) => ids.length > 0) : null;
    this.seatTeams = new Map((sides ?? []).filter((ids) => ids.length > 1).map((ids) => [ids[0], [...ids]]));
    this.seatLeft = new Map();
    const owners = sides ? sides.map((ids) => ids[0]) : null;
    const mod = maybeModule(this.config.game);
    if (mod) {
      this.game = null;
      this.c7 = null;
      this.rang = null;
      // 2v2 plays in slot order, so partners sit opposite
      const seats = owners ?? (this.teamGame ? (this.slotIds().filter((id) => id !== null) as string[]) : this.players().map((m) => m.id));
      this.plugged = mod.create(seats, this.config, secureRandom, seats.filter((id) => this.isBot(id)));
      // places from the last finished game of this kind, for the Play again rotation
      const last = this.lastPlacesKind === this.config.game ? this.lastPlaces : null;
      mod.onStart?.(this.plugged, seats.map((id) => {
        const m = this.member(id);
        // shared seats: the side's name, the host's side, and chess stays unrated (a cup match too)
        const shared = this.seatTeams.has(id);
        return { id, userId: m.userId, name: this.nameOf(id), bot: m.bot, host: this.seatMembers(id).includes(this.hostId), lastPlace: last?.get(id) ?? null, ...(shared && { shared }), ...(this.cupMatch && { cup: true }) };
      }));
      // no secret cards or replay for registry games
      this.secretCards.clear();
      this.replay = null;
      return;
    }
    this.plugged = null;
    if (this.config.game === 'rang') {
      this.game = null;
      this.c7 = null;
      // stepwise like Crazy 7: automatic picks and passes come one at a time (RangAuto)
      // 2v2 plays in slot order, so the teams alternate turns
      const seats = owners ?? (this.teamGame ? (this.slotIds().filter((id) => id !== null) as string[]) : this.players().map((m) => m.id));
      this.rang = new RangGame(seats, this.config, secureRandom, true, true);
      // game time: when it runs out the room ends the game (RangClock in socket.ts)
      this.rang.endsAt = this.config.rangTime ? Date.now() + this.config.rangTime * 60_000 : null;
      this.dealSecretCards();
      this.startReplay();
      return;
    }
    this.rang = null;
    if (this.config.game === 'crazy7') {
      this.game = null;
      // stepwise: the automatic picks and passes come one at a time (Crazy7Auto), so people can follow them
      this.c7 = new Crazy7Game(owners ?? this.players().map((m) => m.id), this.config, secureRandom, true, true);
      this.dealSecretCards();
      this.startReplay();
      return;
    }
    this.c7 = null;
    // 2v2 plays in slot order, so the teams alternate turns
    const order = owners ?? (this.config.teams ? (this.slotIds().filter((id) => id !== null) as string[]) : this.players().map((m) => m.id));
    // shared seats play without bets: a call's bet has no one person to pay it
    const config = this.seatTeams.size > 0 ? { ...this.config, bets: false } : this.config;
    this.game = new Game(order, config, secureRandom, order.filter((id) => this.isBot(id)));
    this.dealSecretCards();
    this.startReplay();
  }

  /** a new step list for this game; Bluff's real cards are kept only when lies aren't secret */
  private startReplay(): void {
    const g = this.table!;
    const players = g.order.map((id) => ({ id, name: this.nameOf(id), bot: this.isBot(id) }));
    this.replay = new ReplayRecorder(this.c7 ? 'crazy7' : this.rang ? 'rang' : 'bluff', players, !!this.game && !this.config.secretLies);
    this.replay.start(g, this.game, this.c7, this.rang);
  }

  /** one move for the replay: the lines the table heard and the table right after */
  recordStep(lines: string[], events: GameEvent[]): void {
    const g = this.table;
    if (g && this.replay) this.replay.record(g, this.game, this.c7, lines, events, this.rang);
  }

  /** every person at the new table gets a secret mission card for this game; bots get none, and no card the table's settings rule out */
  private dealSecretCards(): void {
    const order = this.table?.order ?? [];
    // Crazy 7 without Stack 7s can't answer a 7; with lies kept secret, cards that would show whether someone lied aren't dealt
    const skip = this.rang ? (this.config.rangStack ? [] : ['rgStack']) : this.c7 ? (this.config.stack7 ? [] : ['stack7']) : this.config.secretLies ? ['sneak2', 'bigLie', 'bait'] : [];
    // shared seats: each person gets a card of their own, done by the seat's play
    const people = order.flatMap((seat) => this.seatMembers(seat)).filter((id) => !this.isBot(id));
    this.secretCards = dealSecrets(people, this.rang ? 'rang' : this.c7 ? 'crazy7' : 'bluff', secureRandom, skip);
  }

  /** a person's secret card with live progress from their own game; null for bots, watchers and in the lobby */
  private secretOf(id: string): SecretView | null {
    const g = this.table;
    const card = this.secretCards.get(id);
    const seat = this.seatOf(id);
    return g && card ? secretView(card, g.stats.get(seat), this.game?.playLogOf(seat) ?? []) : null;
  }

  /** game over: every person's card in seat order, turned over (not those the host removed); empty while the game runs */
  private revealedSecrets(): RoomView['secrets'] {
    const g = this.table;
    if (!g?.over) return [];
    return g.order.flatMap((seat) =>
      this.seatMembers(seat).flatMap((id) => {
        const kicked = this.seatLeft.get(id) ?? g.kicked.has(seat);
        const s = kicked ? null : this.secretOf(id);
        const name = (this.members.find((m) => m.id === id) ?? this.departed.get(id))?.name ?? 'Someone';
        return s ? [{ playerId: id, name, id: s.id, done: s.done }] : [];
      }),
    );
  }

  /** the current game as a record to save; take it before the game is cleared */
  snapshot(status: GameRecord['status']): GameRecord | null {
    const g = this.table;
    if (!g) return null;
    const member = (id: string) => this.members.find((m) => m.id === id) ?? this.departed.get(id);
    return {
      roomCode: this.code,
      config: g.config,
      status,
      startedAt: this.startedAt ?? new Date(),
      endedAt: new Date(),
      // a shared seat: one player per person who played it (never a bot partner), each with the seat's result
      players: g.order.flatMap((seat, side) =>
        this.recordIds(seat).map((id) => {
          // left a seat that played on: their own forfeit (pays, never wins); removed from it: neither pays nor wins
          const left = this.seatLeft.get(id);
          return {
            memberId: id,
            userId: member(id)?.userId ?? null,
            name: member(id)?.name ?? 'Someone',
            place: left === undefined ? g.placeOf(seat) : null,
            loser: status === 'finished' && (left === undefined ? g.losers().includes(seat) : !left),
            won: status === 'finished' && left === undefined && g.winners().includes(seat),
            kicked: left ?? g.kicked.has(seat),
            bot: member(id)?.bot ?? false,
            // for the rank: their 2v2 team, walked out, or (a stopped game) offline right now
            ...(g.teams && { team: g.teams.findIndex((t) => t.includes(seat)) }),
            ...((g.forfeited.has(seat) || left === false) && { left: true }),
            ...(member(id)?.bot === false && member(id)?.socketId === null && { offline: true }),
            // a shared seat's play isn't one person's habits
            stats: this.seatTeams.has(seat) ? { ...g.stats.get(seat)!, habits: undefined } : { ...g.stats.get(seat)! },
            // the card dealt to this person and whether it's done by now; null for bots
            secret: this.secretRecord(id),
            ...(this.seatTeams.has(seat) && { side }),
          };
        }),
      ),
      // a shared seat's award goes to each person who played it
      awards: status === 'finished' ? computeAwards(g.stats, g.config.game).map((a) => ({ ...a, playerIds: a.playerIds.flatMap((id) => this.recordIds(id)) })) : [],
      bets: status === 'finished' ? [...g.bets] : [],
      // who caught whom lying, for the rivals records (Bluff only)
      catches: this.game ? this.game.catchList() : [],
      replay: this.replay?.toReplay() ?? null,
      gameId: this.gameId || undefined,
      ...(this.held.size > 0 && { held: Object.fromEntries(this.held) }),
      ...(this.feePaid.size > 0 && { fees: Object.fromEntries(this.feePaid), ...((this.feeBack ?? (status !== 'finished' && this.justStarted)) && { feeBack: true }) }),
      ...(this.give > 0 && { give: this.give }),
    };
  }

  /** still in the first FEE_BACK_SEC seconds of the game: stopped now, its price goes back */
  private get justStarted(): boolean {
    return this.startedAt !== null && Date.now() - this.startedAt.getTime() <= FEE_BACK_SEC * 1000;
  }

  /** a chess game aborted before both sides moved */
  private get neverBegan(): boolean {
    const g = this.table;
    return !!g && g.config.game === 'chess' && g.aborted && !g.closed && g.kicked.size === 0;
  }

  /** the game on is being stopped, or is over because someone left: true when its price goes back to who paid it, always after a server error or an admin's stop,
   * or for a chess game that never began. Decided once, so the line people read and the saved game agree */
  stopFees(always = false): boolean {
    this.feeBack ??= always || this.justStarted || this.neverBegan;
    return this.feeBack && this.feePaid.size > 0;
  }

  /** the price a player the host, a vote or an admin just removed gets back; 0 when they paid none, or count as having left */
  removedFee(m: Member): number {
    const removed = this.seatLeft.get(m.id) ?? this.table?.kicked.has(this.seatOf(m.id)) ?? false;
    return removed && m.userId ? (this.feePaid.get(m.userId) ?? 0) : 0;
  }

  /** what the game on cost each person; 0 when nobody paid */
  feeOf(): number {
    return Math.max(0, ...this.feePaid.values());
  }

  /** a stopped game's line, made true when the game cost coins: "No coins moved" goes, and a price that comes back is told */
  stopLine(text: string): string {
    if (this.feePaid.size === 0) return text;
    const said = text.replace(/\. No coins moved$/, '');
    // chess says "Nothing counts", which isn't true when the price stays spent
    return this.stopFees() ? `${said}. ${COIN_TEXT.back(this.feeOf())}` : said.replace(/\. Nothing counts$/, '');
  }

  /** a person's card this game and whether it's done, for the saved game */
  private secretRecord(id: string): { id: string; done: boolean } | null {
    const s = this.secretOf(id);
    return s ? { id: s.id, done: s.done } : null;
  }

  /** after game over anyone can return; mid-game only the host (or anyone if the host is offline) */
  // the host offline: only someone still playing the game, once the host has been away awayMs (0: at once, the staked tables' own rule)
  assertCanStop(by: string, awayMs: number = HOST_AWAY_STOP_SEC * 1000, now = Date.now()): void {
    if (this.phase !== 'playing' || by === this.hostId) return;
    const host = this.member(this.hostId);
    if (host.socketId) {
      throw new GameError('Only the host can end the game');
    }
    const seat = this.seatOf(by);
    if (!this.members.some((m) => m.id === by) || !this.table?.order.includes(seat) || !this.inPlay(seat)) throw new GameError(STOP_TEXT.playersOnly);
    const left = host.lastSeen + awayMs - now;
    if (left > 0) throw new GameError(STOP_TEXT.hostAway(Math.ceil(left / 1000)));
  }

  /** who a Stop by this member counts against in rank: the host who walked away from a game they still play, else whoever stopped it */
  stopBlame(by: string): string {
    if (this.phase !== 'playing' || by === this.hostId) return by;
    const seat = this.seatOf(this.hostId);
    return this.table?.order.includes(seat) && this.inPlay(seat) ? this.hostId : by;
  }

  /** clears the table; assertCanStop says who may */
  backToLobby(by: string): void {
    this.assertCanStop(by);
    this.notePlaces();
    this.game = null;
    this.c7 = null;
    this.rang = null;
    this.plugged = null;
    this.replay = null;
    this.coinResults = null;
    this.sazaPick = null;
    this.departed.clear();
    this.seatTeams.clear();
    this.seatLeft.clear();
    this.secretCards.clear();
    this.seatHeld.clear();
    this.fillSeats();
  }

  /** keeps each seat's place from a finished registry game; a stopped one clears them */
  private notePlaces(): void {
    const g = this.plugged;
    if (!g) return;
    if (!g.over || g.aborted) {
      this.lastPlaces = new Map();
      this.lastPlacesKind = null;
      return;
    }
    this.lastPlaces = new Map(g.order.map((id) => [id, g.placeOf(id)]));
    this.lastPlacesKind = g.config.game;
  }

  /** host ends the game once someone has won; 1st place wins and everyone else loses */
  endGame(by: string): GameEvent[] {
    this.assertNotCup();
    this.assertHost(by);
    if (this.c7) throw new GameError('In Crazy 7 the first player out wins. Use Stop game instead');
    if (this.rang) throw new GameError('In Rang the first player out wins. Use Stop game instead');
    if (this.plugged) throw new GameError(`${gameInfo(this.plugged.config.game).name} plays to the end. Use Stop game instead`);
    return this.requireGame().endEarly();
  }

  /** host clears the finished game so the same table can be dealt again */
  rematch(by: string): void {
    this.assertNotCup();
    this.assertHost(by);
    if (this.phase !== 'over') throw new GameError('The game is not over yet');
    this.backToLobby(by);
  }

  requireGame(): Game {
    if (!this.game || this.game.over) throw new GameError('No game in progress');
    return this.game;
  }

  requireRang(): RangGame {
    if (!this.rang || this.rang.over) throw new GameError('No Rang game in progress');
    return this.rang;
  }

  /** the registry game on, for game:move */
  requirePlugged(): PluggedGame {
    if (!this.plugged || this.plugged.over) throw new GameError('No game in progress');
    return this.plugged;
  }

  requireCrazy7(): Crazy7Game {
    if (!this.c7 || this.c7.over) throw new GameError('No Crazy 7 game in progress');
    return this.c7;
  }

  /** on 'pile': an emoji dropped on the last play, only while a game is on */
  /** a line for the room's chat list; the oldest drop off past ROOM_CHAT_MAX. tapped: the speed limit was checked when they tapped Send */
  addMessage(by: string, text: string, quick: boolean, tapped = quick, big = false): RoomMessage {
    const m = this.member(by);
    if (!tapped) this.tapChat(by);
    const msg: RoomMessage = { id: ++this.messageSeq, from: m.id, name: m.name, username: m.username, text, at: Date.now(), quick, ...(big && { big }) };
    this.messages.push(msg);
    if (this.messages.length > ROOM_CHAT_MAX) this.messages.splice(0, this.messages.length - ROOM_CHAT_MAX);
    return msg;
  }

  /** the chat speed limit, counted from each tap: one message, emoji or throw every CHAT_GAP_MS */
  tapChat(by: string): void {
    const now = Date.now();
    if (now - (this.lastChat.get(by) ?? 0) < CHAT_GAP_MS) throw new GameError('Slow down');
    // a burst and a minute's worth: nobody fills everyone's screen
    const times = (this.chatTimes.get(by) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= CHAT_PER_MIN || times.filter((t) => now - t < CHAT_BURST.ms).length >= CHAT_BURST.max) throw new GameError(CHAT_SLOW_TEXT);
    this.chatTimes.set(by, [...times, now]);
    this.lastChat.set(by, now);
  }

  /** moving to watching or back and asking for a swap are told to the whole room: a few in a short while, no more */
  tapSeatMove(by: string): void {
    const now = Date.now();
    const times = (this.seatMoves.get(by) ?? []).filter((t) => now - t < SEAT_MOVES.ms);
    if (times.length >= SEAT_MOVES.max) throw new GameError(SEAT_SLOW_TEXT);
    this.seatMoves.set(by, [...times, now]);
  }

  /** a small action that sends the whole room to everyone again: a few of each kind per person in a short while; false: over the limit (nothing counted) */
  cheapOk(by: string, what: string): boolean {
    const now = Date.now();
    const key = `${what}:${by}`;
    const times = (this.cheapTaps.get(key) ?? []).filter((t) => now - t < CHEAP_TAPS.ms);
    if (times.length >= CHEAP_TAPS.max) return false;
    this.cheapTaps.set(key, [...times, now]);
    return true;
  }

  /** the same, refused with the seat-move text */
  tapCheap(by: string, what: string): void {
    if (!this.cheapOk(by, what)) throw new GameError(SEAT_SLOW_TEXT);
  }

  private forgetCheap(id: string): void {
    for (const key of this.cheapTaps.keys()) if (key.endsWith(`:${id}`)) this.cheapTaps.delete(key);
  }

  chat(by: string, kind: ChatKind, index: number, on?: 'pile'): ChatEvent {
    this.member(by);
    if (on && (!this.table || this.table.over)) throw new GameError('Nothing to react to right now');
    this.tapChat(by);
    return on ? { from: by, kind, index, on } : { from: by, kind, index };
  }

  /** an emoji thrown at someone else in the room; shares the chat speed limit */
  throwAt(by: string, to: string, index: number): ThrowEvent {
    this.member(by);
    if (by === to) throw new GameError('Pick someone else');
    if (!this.members.some((m) => m.id === to)) throw new GameError('That player has left');
    this.tapChat(by);
    return { from: by, to, index };
  }

  /** everyone an emoji thrown at the whole table hits: each person and bot with a seat, but not the thrower (nor someone who came in after the game) */
  tableMates(by: string): Member[] {
    return this.members.filter((m) => m.id !== by && this.seatedNow(m));
  }

  /** remembers a throw that went out, so the one it hit can throw back */
  noteHit(t: ThrowEvent): void {
    (this.hits ??= new Map()).set(t.to, { from: t.from, index: t.index, at: Date.now() });
  }

  /** the throw this member can still answer: not too long ago, and the thrower is still here */
  hitOn(id: string): { from: Member; index: number; at: number } | null {
    const hit = this.hits?.get(id);
    const from = hit && this.members.find((m) => m.id === hit.from);
    return hit && from && Date.now() - hit.at <= THROW_BACK_MS + THROW_BACK_GRACE_MS ? { from, index: hit.index, at: hit.at } : null;
  }

  /** answered: one throw can't be thrown back twice (a newer one, by when it hit, still can) */
  forgetHit(id: string, at: number): void {
    if (this.hits?.get(id)?.at === at) this.hits.delete(id);
  }

  /** seated right now: in the game's order once it's on, otherwise not watching */
  // a partner on a shared seat too (seatOf gives their seat), e.g. for the remove vote
  private seatedNow(m: Member): boolean {
    return this.table ? this.table.order.includes(this.seatOf(m.id)) : !m.watching;
  }

  /** the seat someone plays in the game on (a seat's own id after its owner left too), or a seated member's own id in the lobby; null for watchers */
  private seatIdOf(id: string): string | null {
    const g = this.table;
    const m = this.members.find((x) => x.id === id);
    if (!g) return m && !m.watching ? id : null;
    const seat = this.seatOf(id);
    return g.order.includes(seat) && (m !== undefined || seat === id) ? seat : null;
  }

  /** whose details a seat shows: its owner, or after the owner left the first person still playing it */
  private repOf(seat: string): Member | undefined {
    return this.members.find((m) => m.id === seat) ?? this.seatPeople(seat)[0];
  }

  /** turns live voice on or off for a member; only logged-in, seated people may turn it on, and only while voice is on */
  setLive(by: string, on: boolean, mic = false): void {
    const member = this.member(by);
    if (!on) {
      this.live.delete(by);
      this.mics.delete(by);
      return;
    }
    if (member.bot) throw new GameError('Only players in the game can talk. Watchers just watch');
    if (!this.seatedNow(member) && this.watchTalk === false) throw new GameError(WATCH_TALK_TEXT.refused);
    if (!this.config.voice) throw new GameError('The host turned voice off');
    if (!member.userId) throw new GameError('Log in to talk');
    this.live.add(by);
    if (mic) this.mics.add(by);
    else this.mics.delete(by);
  }

  /** in live voice with the mic on */
  micOn(id: string): boolean {
    return this.isLive(id) && this.mics.has(id);
  }

  /** in live voice now: turned it on and still logged in, connected, with the host's voice switch on; seated, or watching while watchers may talk */
  isLive(id: string): boolean {
    const m = this.members.find((x) => x.id === id);
    return !!m && this.live.has(id) && this.config.voice && !!m.userId && !m.bot && m.socketId !== null && (this.seatedNow(m) || this.watchTalk !== false);
  }

  /** host lets watchers talk or mutes them; muting drops them from live voice at once. False when nothing changed */
  setWatchTalk(by: string, on: boolean): boolean {
    this.assertHost(by);
    if ((this.watchTalk !== false) === on) return false;
    this.watchTalk = on;
    if (!on) for (const m of this.members) if (!this.seatedNow(m)) this.dropLive(m.id);
    return true;
  }

  /** refuses a watcher's chat, emoji or voice while the host has muted watchers */
  assertCanTalk(id: string): void {
    const m = this.member(id);
    if (this.watchTalk === false && !m.bot && !this.seatedNow(m)) throw new GameError(WATCH_TALK_TEXT.refused);
  }

  /** a fresh connection starts with live voice off (a reload, another tab) */
  dropLive(id: string): void {
    this.live.delete(id);
    this.mics.delete(id);
  }

  /** the game a view shows: the one on, else the lobby's pick */
  private get viewGame(): GameKind {
    return (this.table?.config ?? this.config).game;
  }

  /** stores a member's game:looks picks (sanitised; each game sent replaces theirs); true when their look in this room's game changed */
  setGameLooks(id: string, looks: GameLooks): boolean {
    const m = this.member(id);
    const look = this.lookFor(this.viewGame);
    const was = look ? JSON.stringify(look(m)) : '';
    m.gameLooks = { ...m.gameLooks, ...looks };
    return look !== null && JSON.stringify(look(m)) !== was;
  }

  /** each player's looks in a game that has them (null otherwise): bots a fixed pick, people their picks as their level allows now */
  private lookFor(kind: GameKind): ((m: Member) => GameLookChoice) | null {
    if (!GAME_LOOKS[kind]) return null;
    // rooms saved before game looks have no gameLooks: the free designs
    return (m) => (m.bot ? botGameLook(kind, m.id) : gameLookChoice(kind, m.gameLooks?.[kind], m.level ?? 1));
  }

  view(meId: string): RoomView {
    // g is whichever game is on; b only while it's Bluff
    const g = this.table;
    const b = this.game;
    // the games played with playing cards (Rang has its own cards, in RoomView.rang)
    const pc = this.game ?? this.c7;
    const lp = b?.lastPlay;
    // during a game the seats are that game's players (a shared seat once, by its owner or the partner left); everyone else watches
    const seated = g ? g.order.flatMap((id) => this.repOf(id) ?? []) : this.players();
    const me = this.members.find((m) => m.id === meId);
    // 2v2 lobby: who sits in which team slot
    const lobbySlots = !g && this.teamGame ? this.slotIds() : null;
    // the game seat I play for: my own, or my side's owner's while I share it; null when watching
    const seatId = this.seatIdOf(meId);
    const sid = seatId ?? meId;
    const seatOfEntry = (m: Member) => (g ? this.seatOf(m.id) : m.id);
    const shared = g !== null && this.seatTeams.size > 0;
    const stillIn = (id: string) => !this.seatLeft.has(id) && this.members.some((m) => m.id === id);
    const watcherOf = (m: Member) => ({
      id: m.id,
      name: m.name,
      avatar: m.avatar,
      connected: m.socketId !== null,
      username: m.username,
      level: m.level,
      byChoice: m.watchByChoice,
      live: this.isLive(m.id),
      mic: this.micOn(m.id),
    });
    // staked tables and cup matches: watchers see no hidden cards until the game is over (a second phone can't help a player)
    const hidden = this.strict && this.phase === 'playing';
    // an admin who came in from the Admin section: hidden (in unseen), or shown as a watcher; they see every hand in the card games at strict tables too
    const ghost = this.unseen.find((m) => m.id === meId);
    const admin = ghost ?? (me?.adminSeat ? me : undefined);
    const cardsHidden = hidden && !admin;
    const look = this.lookFor(this.viewGame);
    return {
      code: this.code,
      meId,
      hostId: this.hostId,
      coHostId: this.coHostId,
      ...(admin && { adminWatch: { shown: !ghost } }),
      configRev: this.configRev,
      phase: this.phase,
      config: g?.config ?? this.config,
      ...(g && this.config.stake !== g.config.stake && { nextStake: this.config.stake }),
      players: seated.map((m) => {
        const seat = seatOfEntry(m);
        const team = g ? this.seatTeams.get(seat) : undefined;
        return {
          id: seat,
          // a shared seat in a game: the side's name, and who else plays it
          name: team ? this.sideName(seat) : m.name,
          ...(team ? { partners: team.filter((id) => id !== seat && stillIn(id)) } : {}),
          avatar: m.bot ? null : m.avatar,
          back: m.back,
          table: m.table,
          connected: m.bot || (team ? this.seatPeople(seat).some((p) => p.socketId !== null) : m.socketId !== null),
          cardCount: g?.hands.get(seat)?.length ?? 0,
          handValue: g?.over && g.hands.has(seat) ? g.handValueOf(seat) : null,
          place: g ? g.placeOf(seat) : null,
          registered: m.userId !== null,
          coins: m.coins,
          username: m.username,
          level: m.level,
          bot: m.bot,
          ready: m.bot || m.id === this.hostId || !m.hasReady || m.ready,
          saza: this.sazaOn ? m.saza : null,
          shop: shopLookOf(m.shop),
          live: this.isLive(seat),
          mic: this.micOn(seat),
          rank: m.bot ? null : m.rank,
          away: this.isAway(seat),
          streak: m.bot ? 0 : m.streak,
          ludoLook: m.ludoLook,
          ...(look ? { look: look(m) } : {}),
          seatMsLeft: this.seatHeld.has(seat) ? Math.max(0, this.seatHeld.get(seat)! - Date.now()) : null,
        };
      }),
      // a hidden admin is listed only in their own view
      watchers: [...this.members.filter((m) => !this.seatedNow(m)), ...(ghost ? [ghost] : [])].map(watcherOf),
      seatId,
      // shared seats: in a game each seat's id first, then the others still playing it; in the lobby the sides as they will sit
      sides: g ? (shared ? g.order.map((seat) => [seat, ...this.seatMembers(seat).filter((id) => id !== seat && stillIn(id))]) : null) : this.pairsOn ? this.sideIds() : null,
      // partners who aren't a seat's entry in players, with their own name, avatar and voice
      mates: shared ? this.members.filter((m) => this.seatedNow(m) && !g!.order.includes(m.id)).map(watcherOf) : [],
      turnId: g?.turnId ?? null,
      turnMsLeft: this.turnClock && this.turnClock.playerId === g?.turnId ? Math.max(0, this.turnClock.endsAt - Date.now()) : null,
      ranked: this.ranked,
      ...(this.stopCostsRank(meId) && { stopCostsRank: true }),
      strict: this.strict,
      stopEndsAll: this.stopEndsAll,
      now: Date.now(),
      roundRank: b?.roundRank ?? null,
      kismat: b?.kismat ?? null,
      pileCount: g?.pile.length ?? 0,
      pileTopBy: b ? b.pileBy.slice(-7) : [],
      lastPlay: lp ? { id: lp.id, playerId: lp.playerId, count: lp.cards.length, rank: lp.rank, shielded: !!lp.shielded } : null,
      passedIds: b ? [...b.passed] : [],
      reveal: b?.reveal ?? null,
      // Rang's cards are in RoomView.rang.hand
      hand: [...(pc?.hands.get(sid) ?? [])],
      loserId: b?.loserId ?? null,
      loserIds: g?.over ? g.losers() : [],
      endedEarly: g?.endedEarly ?? false,
      awards: g?.over ? computeAwards(g.stats, g.config.game) : [],
      // only people without a seat see the cards; seated players (and their partners) never get this
      watch:
        pc && seatId === null && !cardsHidden
          ? {
              hands: Object.fromEntries(pc.order.map((id) => [id, [...(pc.hands.get(id) ?? [])]])),
              lastPlayCards: lp ? [...lp.cards] : null,
            }
          : null,
      coinResults: this.coinResults,
      stopped: g?.aborted ?? false,
      bluffCallsLeft: b && seatId ? b.bluffCallsLeft(seatId) : 0,
      peeksLeft: b && seatId ? b.peeksLeft(seatId) : 0,
      shieldsLeft: b && seatId ? b.shieldsLeft(seatId) : 0,
      betLimit: me && b?.config.bets && seatId ? Math.min(b.config.stake, this.betRoom(me)) : 0,
      // in the lobby, show who would pair up if the game started now
      teams: g ? g.teams : lobbySlots && !lobbySlots.includes(null) ? [[lobbySlots[0]!, lobbySlots[2]!], [lobbySlots[1]!, lobbySlots[3]!]] : null,
      winnerIds: g ? g.winners() : [],
      slots: lobbySlots,
      swapAsks: [...this.swapAsks].map(([toId, fromId]) => ({ fromId, toId })),
      // partners plan together: each sees the other's hand; nobody else gets it
      partnerHand: b?.teams && seatId ? [...(b.hands.get(b.partnerOf(seatId) ?? '') ?? [])] : null,
      // each person sees only the requests they answer
      watchRequests: this.watchRequests
        .filter((r) => this.approverOf(r) === meId)
        .map((r) => ({ id: r.id, name: r.name, registered: r.account !== null, level: r.account?.level ?? null, watch: r.watch ?? true, viaFriend: !!r.askedOf })),
      leftPlayers: g
        ? g.order.flatMap((id) => {
            const m = g.forfeited.has(id) ? this.departed.get(id) : undefined;
            return m ? [{ id, name: this.seatTeams.has(id) ? this.sideName(id) : m.name, registered: m.userId !== null, level: m.level }] : [];
          })
        : [],
      crazy7: this.c7 ? this.crazy7View(sid) : null,
      rang: this.rang ? this.rangView(sid, seatId !== null, cardsHidden) : null,
      plugged: this.pluggedView(sid, seatId !== null, hidden),
      // set only at a Saza game's end, cleared back in the lobby
      sazaPick: this.sazaPick,
      // null until the game is over
      lieRecap: b && !b.config.secretLies ? b.lieRecap((id) => (this.seatTeams.has(id) ? this.sideName(id) : (this.members.find((m) => m.id === id) ?? this.departed.get(id))?.name ?? 'Someone')) : null,
      // only my own card while the game runs; everyone's once it's over
      secret: this.secretOf(meId),
      secrets: this.revealedSecrets(),
      locked: this.pin !== null,
      pin: meId === this.hostId ? this.pin : null,
      vote: voteView(this.vote, this.voteSeats(), meId),
      watchTalk: this.watchTalk !== false,
      cupMatch: this.cupMatchView(),
    };
  }

  /** the cup link with each expected player's seat here (member id) and whether they're seated and connected */
  private cupMatchView(): CupMatchLink | null {
    const link = this.cupMatch;
    if (!link) return null;
    const expected = (link.expected ?? []).map((x) => {
      const m = this.members.find((y) => y.userId === x.id);
      return { ...x, member: m?.id ?? null, here: !!m && !m.watching && m.socketId !== null };
    });
    return { ...link, expected };
  }

  /** host locks the room with a 4-digit PIN, changes it, or unlocks it (null) */
  setPin(by: string, pin: string | null): void {
    this.assertNotCup();
    this.assertHost(by);
    this.pin = pin;
  }

  /** seated people and the host, for the remove vote */
  private voteSeats(): VoteSeats {
    return { seated: this.members.filter((m) => this.seatedNow(m)), hostId: this.hostId };
  }

  /** locked tables and ranked games: nobody is removed while their last cards can still be called, or it could void a win */
  private assertLastCardsSettled(targetId: string): void {
    if ((this.fairLocked || this.ranked) && this.game?.goingOut() === this.seatOf(targetId)) throw new GameError(VOTE_ERROR_TEXT.lastCards);
  }

  /** a seated person (not the host) starts a vote to remove someone; their own yes counts */
  startVote(by: string, targetId: string, now = Date.now(), ms: number = REMOVE_VOTE.ms, approveMs: number = REMOVE_VOTE.approveMs): Member {
    this.assertNotCup();
    dropExpired(this.voteCooldown, now);
    this.assertLastCardsSettled(targetId);
    const target = assertCanStartVote(this.members, this.voteSeats(), this.vote, this.voteCooldown, by, targetId, now);
    this.vote = { target: targetId, by, votes: new Map([[by, true]]), endsAt: now + ms, hostTarget: targetId === this.hostId, awaitingHost: false, approveMs };
    return target;
  }

  /** a vote from a seated person who may vote; a no ends it */
  castVote(by: string, yes: boolean): void {
    const v = this.vote;
    if (!v) throw new GameError('No vote is running');
    if (v.awaitingHost) throw new GameError('Everyone voted. Waiting for the host');
    if (by === v.target) throw new GameError("You can't vote on your own removal");
    const m = this.member(by);
    if (!m.bot && !this.seatedNow(m)) throw new GameError(VOTE_ERROR_TEXT.watcherVote);
    if (by === this.hostId && !v.hostTarget) throw new GameError('The host decides once everyone has voted');
    if (m.bot || !m.socketId) throw new GameError("You can't vote");
    if (yes) this.assertLastCardsSettled(v.target);
    v.votes.set(by, yes);
  }

  /** moves the vote on: everyone yes asks the host (approve); passed, failed or declined end it (failed and declined: the target's cooldown) */
  settleVote(now = Date.now()): { outcome: 'passed' | 'failed' | 'approve' | 'declined'; target: Member; by: string } | null {
    const v = this.vote;
    if (!v) return null;
    const seats = this.voteSeats();
    const outcome = voteResult(v, seats, now);
    if (!outcome) return null;
    const target = this.members.find((m) => m.id === v.target);
    if (outcome === 'approve') {
      v.awaitingHost = true;
      v.agreed = tallyVote(v, seats).yes;
      v.endsAt = now + (v.approveMs ?? REMOVE_VOTE.approveMs);
      return target ? { outcome, target, by: v.by } : null;
    }
    this.vote = null;
    if (!target) return null;
    if (outcome !== 'passed') this.voteCooldown.set(v.target, now + REMOVE_VOTE.cooldownMs);
    return { outcome, target, by: v.by };
  }

  /** the host answers a vote everyone said yes to: yes removes, no keeps them (cooldown) */
  approveVote(by: string, yes: boolean, now = Date.now()): { outcome: 'passed' | 'declined'; target: Member; by: string } {
    if (by !== this.hostId) throw new GameError('Only the host can do that');
    const v = this.vote;
    if (!v?.awaitingHost || v.target === by) throw new GameError(VOTE_ERROR_TEXT.notWaiting);
    const target = this.member(v.target);
    if (yes) this.assertLastCardsSettled(v.target);
    this.vote = null;
    if (!yes) this.voteCooldown.set(v.target, now + REMOVE_VOTE.cooldownMs);
    return { outcome: yes ? 'passed' : 'declined', target, by: v.by };
  }

  /** a passed vote: on locked tables and in ranked games mid-game a kick (nothing paid, no rank moves), otherwise like leaving (mid-game a forfeit); newHost when the host role moved */
  voteOut(targetId: string): { events: GameEvent[]; forfeit: boolean; newHost: Member | null } {
    const wasHost = this.hostId;
    const seat = this.seatOf(targetId);
    const inGame = this.phase === 'playing' && !!this.table?.order.includes(seat);
    const kick = inGame && (this.fairLocked || this.ranked);
    const forfeit = inGame && !kick && (this.inPlay(seat) || this.game?.goingOut() === seat);
    const events = kick ? this.adminRemove(targetId).events : this.removeMember(targetId);
    const newHost = this.hostId !== wasHost ? (this.members.find((m) => m.id === this.hostId) ?? null) : null;
    return { events, forfeit, newHost };
  }

  /** keeps a removed player out for REMOVE_VOTE.banMs */
  banFor(keys: string[], now = Date.now()): void {
    for (const k of keys) this.voteBans.set(k, now + REMOVE_VOTE.banMs);
  }

  /** ms left on a vote ban for any of these keys; 0 when none */
  bannedMs(keys: string[], now = Date.now()): number {
    dropExpired(this.voteBans, now);
    return Math.max(0, ...keys.map((k) => (this.voteBans.get(k) ?? now) - now));
  }

  /** Saza is played: switched on, and the game is Bluff */
  private get sazaOn(): boolean {
    return this.config.saza && (this.config.game ?? 'bluff') === 'bluff';
  }

  /**
   * A Bluff game just ended with Saza on: whoever won takes their badge off, and the last player gets a badge at random, which the
   * winner may swap. After the host's End game, or when only bots were left holding cards, last place is the highest card value left
   * (one of them at random on a tie). 2v2 leaves no single last player, so no new badge then. Shown, not spoken: the game-over lines are
   * read out just before.
   */
  settleSaza(rand: () => number = Math.random): Announcement[] {
    const g = this.game;
    if (!g?.over || !this.sazaOn) return [];
    const notes: Announcement[] = [];
    const won = g.winners();
    for (const m of this.members) {
      // both partners of a winning shared seat
      if (!won.includes(this.seatOf(m.id)) || !m.saza) continue;
      m.saza = null;
      notes.push(this.note('room', `${m.name} won and the saza comes off!`));
    }
    // ended before everyone finished: last place by card value (walk-outs aren't at the table to wear it)
    const last = g.endedEarly || g.closed ? g.losers().filter((id) => !g.forfeited.has(id)) : [];
    const lastId = g.endedEarly || g.closed ? (last.length > 0 ? last[Math.floor(rand() * last.length)] : null) : g.loserId;
    const loser = this.members.find((m) => m.id === lastId);
    // a shared seat, like 2v2, has no single last player
    if (!loser || g.teams || won.length === 0 || this.seatTeams.has(lastId!)) return notes;
    const badge = SAZA_BADGES[Math.floor(rand() * SAZA_BADGES.length)];
    loser.saza = badge.id;
    // a winner who already left can't swap it
    this.sazaPick = { loserId: loser.id, winnerId: won[0] };
    notes.push(this.note('room', `${loser.name} gets the ${badge.name} saza ${badge.emoji}`));
    return notes;
  }

  /** game over with the lie reveal on: everything one player of this game put down, and the cards they still held */
  playsOf(playerId: string): PlayerPlays {
    const g = this.game;
    if (!g?.over) throw new GameError('The cards are shown once the game is over');
    if (g.config.secretLies) throw new GameError('Lies are kept secret in this room');
    if (!g.order.includes(playerId)) throw new GameError('They were not in this game');
    return g.playsOf(playerId)!;
  }

  /** the winner swaps the loser's badge while the game-over screen is up */
  pickSaza(by: string, badge: SazaBadge): Announcement[] {
    const pick = this.sazaPick;
    if (!pick || this.phase !== 'over' || !this.sazaOn) throw new GameError('There is no saza to pick now');
    if (pick.winnerId !== this.seatOf(by)) throw new GameError('Only the winner picks the saza');
    const loser = this.members.find((m) => m.id === pick.loserId);
    if (!loser) throw new GameError('They already left');
    if (loser.saza === badge) return [];
    loser.saza = badge;
    const b = sazaOf(badge)!;
    return [this.note('room', `${this.member(by).name} gave ${loser.name} the ${b.name} saza ${b.emoji}`)];
  }

  /** the Crazy 7 table as one member sees it: the my-turn fields are filled only for the player on turn */
  private crazy7View(meId: string): Crazy7View {
    const c = this.c7!;
    const seated = c.order.includes(meId);
    return {
      top: c.top(),
      under: c.pile.slice(-4, -1),
      pileCount: c.pile.length,
      deckCount: c.deck.length,
      penalty: c.penalty,
      picks: c.picks,
      playable: seated ? c.playable(meId).map((card) => card.id) : [],
      canPick: seated && c.canPick(meId),
      canPass: seated && c.canPass(meId),
      canCall: seated && c.canCall(meId),
      picked: seated && c.turnId === meId ? [...c.picked] : [],
      called: [...c.called],
      missed: [...c.missed],
      atRisk: c.atRisk,
      last: c.last ? { ...c.last } : null,
      turn: c.turnSeq,
      topBy: c.topBy,
      auto: c.autoDue,
      wish: c.wish,
      dir: c.dir,
    };
  }

  note(kind: AnnounceKind, text: string): Announcement {
    return { id: ++this.announceSeq, kind, text };
  }

  announce(events: GameEvent[]): Announcement[] {
    return events.flatMap((e) => {
      const said = this.describe(e);
      if (!said) return [];
      const [kind, text] = said;
      // a stopped game's line, for every game here: what it says about coins stays true when the game cost some
      return [this.note(kind, e.kind === 'gameOver' && this.table?.aborted ? this.stopLine(text) : text)];
    });
  }

  /** what the table hears; null for moves that only show on the seats */
  private describe(e: GameEvent): [AnnounceKind, string] | null {
    const n = (id: string | null) => this.nameOf(id);
    if (this.c7) return this.describeCrazy7(e, n);
    if (this.rang) return this.describeRang(e, n);
    if (this.plugged && isPlugged(this.plugged.config.game)) return moduleOf(this.plugged.config.game).describe(this.plugged, e, n);
    switch (e.kind) {
      case 'play':
        return ['play', `${n(e.playerId)} played ${describeClaim(e.count, e.rank)}${e.shielded ? ' with a Card Shield 🔒' : ''}`];
      case 'pass':
        return ['pass', `${n(e.playerId)} passed`];
      case 'bluff':
        return [
          'bluff',
          (e.bluff
            ? `${n(e.callerId)} called bluff. Caught! ${n(e.playerId)} picks up ${e.pileCount} card${e.pileCount === 1 ? '' : 's'}`
            : `${n(e.callerId)} called bluff. It was true! ${n(e.callerId)} picks up ${e.pileCount} card${e.pileCount === 1 ? '' : 's'}`) +
            (e.bet > 0 ? `. ${n(e.loserId)} pays ${e.bet} coins` : ''),
        ];
      case 'newRound':
        return ['round', `${n(e.starterId)} starts a new round`];
      case 'roundEnd':
        return ['round', `Everyone passed. ${n(e.starterId)} starts a new round`];
      case 'finish':
        return ['finish', `${n(e.playerId)} finished ${ordinal(e.place)}`];
      case 'gameOver': {
        if (this.game?.aborted) {
          return ['over', this.game.teams ? 'Game stopped, a team lost a player. No coins moved' : 'Game stopped, not enough players left. No coins moved'];
        }
        if (this.game?.teams) {
          const won = this.game.winners().map(n).join(' and ');
          return ['over', this.game.endedEarly ? `The host ended the game. ${won} win` : `Game over. ${won} win`];
        }
        if (this.game?.endedEarly) return ['over', `The host ended the game. ${n(this.game.places[0])} wins`];
        if (this.game?.closed) {
          const first = this.game.places[0];
          return ['over', first ? `Game over. Only bots are left playing. ${n(first)} wins` : 'Game over. Only bots are left playing'];
        }
        const liar =this.game ? computeAwards(this.game.stats).find((a) => a.title === 'Biggest liar') : undefined;
        const loser = e.loserId ? `Game over. ${n(e.loserId)} is the loser` : 'Game over';
        return ['over', liar ? `${loser}. Biggest liar: ${liar.playerIds.map(n).join(' and ')}` : loser];
      }
      default:
        return null;
    }
  }

  /** a registry game's view; watchers at a strict table get the game's watcher view when it has hidden info */
  private pluggedView(meId: string, seated: boolean, hidden: boolean): PluggedView | null {
    const g = this.plugged;
    if (!g || !isPlugged(g.config.game)) return null;
    const mod = moduleOf(g.config.game);
    return !seated && hidden && mod.watchView ? mod.watchView(g) : mod.view(g, meId, seated);
  }

  /** hidden: a watcher at a strict table mid-game gets no hands */
  private rangView(meId: string, seated: boolean, hidden = false): RangView {
    const r = this.rang!;
    const mine = seated ? (r.hands.get(meId) ?? []) : [];
    return {
      hand: [...mine],
      top: r.top(),
      under: r.pile.slice(-4, -1),
      color: r.color,
      pileCount: r.pile.length,
      deckCount: r.deck.length,
      dir: r.dir,
      penalty: r.penalty,
      chain: penaltyChain(r.pile, r.penalty),
      msLeft: r.endsAt !== null && !r.over ? Math.max(0, r.endsAt - Date.now()) : null,
      timedOut: r.timedOut,
      picks: r.picks,
      maxPicks: r.maxPicks(),
      playable: seated ? r.playable(meId).map((c) => c.id) : [],
      canPick: seated && r.canPick(meId),
      canPass: seated && r.canPass(meId),
      canCall: seated && r.canCall(meId),
      canChallenge: seated && r.canChallenge(meId),
      picked: seated && r.turnId === meId ? [...r.picked] : [],
      called: [...r.called],
      missed: [...r.missed],
      atRisk: r.atRisk,
      last: r.last ? { ...r.last } : null,
      turn: r.turnSeq,
      auto: r.autoDue,
      topBy: r.topBy,
      // only people without a seat see the cards; seated players never get this
      watch: seated || hidden ? null : Object.fromEntries(r.order.map((id) => [id, [...(r.hands.get(id) ?? [])]])),
      // 2v2: partners see each other's cards (as in Bluff); nobody else's
      partner: seated && r.teams ? [...(r.hands.get(r.partnerOf(meId) ?? '') ?? [])] : null,
    };
  }

  private describeRang(e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
    const r = this.rang!;
    switch (e.kind) {
      case 'rgplay': {
        // doubles: "played two red sevens"; Force play: the card just picked
        const many = e.cards && e.cards.length > 1 ? `${e.cards.length === 2 ? 'two' : e.cards.length === 3 ? 'three' : e.cards.length} × ${rangCardName(e.card)}` : rangCardName(e.card);
        const parts = [`${n(e.playerId)} played ${many}${e.forced ? ' (picked and played)' : ''}${e.targetId ? ` and swaps hands with ${n(e.targetId)}` : ''}`];
        // the winning card ends the game: nothing comes next
        if (r.over) return ['play', parts.join('. ')];
        if (e.color && (e.card.value === 'wild' || e.card.value === 'wild4')) parts.push(`${rangColorName(e.color)} next`);
        if (e.rotated) parts.push('Every hand moves on');
        if (e.reversed && !e.skipped) parts.push('Play turns the other way');
        if (e.skipped) parts.push(`${n(e.skipped)} is skipped`);
        if (e.penalty > 0) parts.push(`Pick ${e.penalty}!`);
        return ['play', parts.join('. ')];
      }
      case 'rgpenalty':
        return ['pass', e.missed ? `${n(e.playerId)} picks ${e.count} and misses a turn` : `${n(e.playerId)} picks ${e.count}`];
      case 'rgchallenge':
        return [
          'bluff',
          e.guilty
            ? `${n(e.playerId)} challenged the +4. Caught! ${n(e.targetId)} had the colour, takes the +4 back and picks ${e.count}`
            : `${n(e.playerId)} challenged the +4, but it was fair. ${n(e.playerId)} picks ${e.count}`,
        ];
      case 'rgcall':
        return ['round', `${n(e.playerId)}: last card!`];
      case 'rgmissed':
        return ['bluff', `Caught! ${n(e.playerId)} didn't say last card`];
      case 'rgshuffle':
        return ['room', 'The pile was shuffled into a new deck'];
      case 'rgpass':
        return e.auto && !this.isBot(e.playerId) ? ['room', `${n(e.playerId)} had no match and passed`] : null;
      case 'gameOver':
        if (r.aborted) return ['over', r.teams ? 'Game stopped, a team lost a player. No coins moved' : 'Game stopped, not enough players left. No coins moved'];
        if (r.timedOut) {
          const won = r.winners();
          const pts = won.length > 0 ? rangHandPoints(r.hand(won[0])) : 0;
          if (r.teams) return ['over', `Time's up! ${won.map(n).join(' and ')} ${won.length > 2 ? 'all share it' : 'win'} with the fewest points`];
          return ['over', won.length > 1 ? `Time's up! ${won.map(n).join(' and ')} share first with ${pts} points` : `Time's up! ${n(won[0] ?? null)} wins with ${pts} points`];
        }
        // 2v2: the first player out wins for both partners
        if (r.teams && r.winners().length > 0) return ['over', `Game over. ${r.winners().map(n).join(' and ')} win`];
        if (r.closed) return ['over', 'Game over. Only bots are left playing'];
        if (r.stalled) return ['over', `Nobody can play and the deck is empty. ${n(r.places[0] ?? null)} wins with the fewest cards`];
        return ['over', `Game over. ${n(r.places[0] ?? null)} wins`];
      default:
        return null;
    }
  }

  private describeCrazy7(e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
    const c = this.c7!;
    switch (e.kind) {
      case 'c7play': {
        const parts = [`${n(e.playerId)} played ${cardName(e.card)}`];
        // the winning card ends the game: nothing comes next
        if (c.over) return ['play', parts[0]];
        // power cards: the suit a J names, a reverse, a skip
        if (e.wish) parts.push(`Next card must be ${SUIT_WORDS[e.wish]}`);
        if (e.reversed && !e.skipped) parts.push('Play turns the other way');
        if (e.skipped) parts.push(e.reversed ? `${n(e.playerId)} goes again` : `${n(e.skipped)} is skipped`);
        if (e.penalty > 0) parts.push(`Pick ${e.penalty}!`);
        return ['play', parts.join('. ')];
      }
      case 'c7penalty':
        return ['pass', e.missed ? `${n(e.playerId)} picks ${e.count} and misses a turn` : `${n(e.playerId)} picks ${e.count}`];
      case 'c7call':
        return ['round', `${n(e.playerId)}: last card!`];
      case 'c7missed':
        return ['bluff', `Caught! ${n(e.playerId)} didn't say last card`];
      case 'c7shuffle':
        return ['room', 'The pile was shuffled into a new deck'];
      case 'c7pass':
        // a person whose whole turn went by itself should know why
        return e.auto && !this.isBot(e.playerId) ? ['room', `${n(e.playerId)} had no match and passed`] : null;
      case 'gameOver':
        if (c.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
        if (c.closed) return ['over', 'Game over. Only bots are left playing'];
        if (c.stalled) return ['over', `Nobody can play and the deck is empty. ${n(c.places[0] ?? null)} wins with the fewest cards`];
        return ['over', `Game over. ${n(c.places[0] ?? null)} wins`];
      default:
        // picks, passes and the winner's last card show on the table instead
        return null;
    }
  }

  /** watchers waiting for a seat take free ones in the order they joined; those who chose to watch stay put */
  private fillSeats(): void {
    for (const m of this.members) {
      if (m.watching && !m.watchByChoice && this.players().length < this.seatCap) {
        m.watching = false;
        m.ready = false;
      }
    }
  }

  /** seats and settings stay put while Start checks coins */
  private assertNotStarting(): void {
    if (this.starting) throw new GameError('The game is starting. Try again in a moment');
  }

  private assertHost(by: string): void {
    if (by !== this.hostId) throw new GameError('Only the host can do that');
  }
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  /** when each network created rooms, for the creation limit */
  private created = new Map<string, number[]>();

  constructor(private readonly limits: RoomLimits = DEFAULT_ROOM_LIMITS) {}

  /** told when a room leaves the list for any reason, so hidden admins still in it hear that it closed (socket.ts sets it) */
  gone?: (room: Room) => void;

  /** takes a room off the list; false when it wasn't (still) on it */
  private close(room: Room): boolean {
    if (this.rooms.get(room.code) !== room) return false;
    this.rooms.delete(room.code);
    this.gone?.(room);
    return true;
  }

  create(name: string, account: MemberAccount | null = null, ip = ''): { room: Room; member: Member } {
    if (this.rooms.size >= MAX_ROOMS) throw new GameError('Server is busy, try again later');
    if (ip) {
      const now = Date.now();
      const recent = (this.created.get(ip) ?? []).filter((t) => now - t < CREATE_WINDOW_MS);
      if (recent.length >= this.limits.createsPerIp) throw new GameError('Too many new rooms from your network. Try again in a few minutes');
      const live = [...this.rooms.values()].filter((r) => r.creatorIp === ip).length;
      if (live >= this.limits.liveRoomsPerIp) throw new GameError('Your network already has several rooms open. Use one of them');
      recent.push(now);
      this.created.set(ip, recent);
    }
    let code = '';
    do {
      code = Array.from({ length: 4 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
    } while (this.rooms.has(code));
    const room = new Room(code);
    room.creatorIp = ip;
    this.rooms.set(code, room);
    return { room, member: room.addMember(name, account) };
  }

  /** a room nobody is in any more goes away at once */
  dropIfEmpty(room: Room): void {
    if (!room.hasPeople) this.close(room);
  }

  join(code: string, name: string, account: MemberAccount | null = null, watch = false): { room: Room; member: Member } {
    const room = this.get(code);
    return { room, member: room.addMember(name, account, watch) };
  }

  /** the room still exists (bots stop playing in one that's gone) */
  isOpen(room: Room): boolean {
    return this.rooms.get(room.code) === room;
  }

  rejoin(code: string, token: string): { room: Room; member: Member } {
    const room = this.get(code);
    // a hidden admin's seat comes back the same way
    const member = room.members.find((m) => m.token === token) ?? room.unseen.find((m) => m.token === token);
    if (!member) throw new GameError('Your seat in this room is gone');
    return { room, member };
  }

  /** the room a logged-in player is in (seated, watching, or holding a seat while offline) */
  roomOfUser(userId: string): Room | null {
    for (const room of this.rooms.values()) {
      if (room.members.some((m) => m.userId === userId)) return room;
    }
    return null;
  }

  /** the open room with this code, or null */
  peek(code: string): Room | null {
    return this.rooms.get(code) ?? null;
  }

  get(code: string): Room {
    const room = this.rooms.get(code);
    if (!room) throw new GameError(`Room ${code} not found`);
    return room;
  }

  /** drops stale lobby seats, stale watchers and idle rooms; returns rooms whose member list changed. ended: a room dropped mid-game, before it goes */
  sweep(now = Date.now(), ended?: (room: Room) => void): Room[] {
    const changed: Room[] = [];
    for (const [ip, times] of this.created) {
      const recent = times.filter((t) => now - t < CREATE_WINDOW_MS);
      if (recent.length > 0) this.created.set(ip, recent);
      else this.created.delete(ip);
    }
    for (const room of this.rooms.values()) {
      // a hidden admin whose app has been gone a while is dropped; nobody is told
      if (room.unseen.length > 0) room.unseen = room.unseen.filter((m) => m.socketId || now - m.lastSeen <= LOBBY_GRACE_MS);
      // bots never count as someone being here
      if (room.members.every((m) => m.bot || (!m.socketId && now - m.lastSeen > ROOM_IDLE_MS))) {
        if (room.phase === 'playing') ended?.(room);
        this.close(room);
        continue;
      }
      const stale = room.members.filter(
        (m) => !m.bot && !m.socketId && now - m.lastSeen > LOBBY_GRACE_MS && (room.phase === 'lobby' || m.watching),
      );
      if (stale.length === 0) continue;
      stale.forEach((m) => room.removeMember(m.id));
      if (!room.hasPeople) {
        if (room.phase === 'playing') ended?.(room);
        this.close(room);
        continue;
      }
      changed.push(room);
    }
    return changed;
  }

  /** the game a room is playing right now (its id), for held stakes; null if none */
  liveGameOf(code: string): string | null {
    const room = this.rooms.get(code);
    return room && room.phase === 'playing' && room.gameId ? room.gameId : null;
  }

  /** lost bets of games just over, by account, until they are paid */
  private readonly unpaid = new Set<Map<string, number>>();

  /** a finished game's bets are about to be paid: what was lost in them stays owed until the returned function is called */
  paying(record: GameRecord): () => void {
    const user = new Map(record.players.map((p) => [p.memberId, p.kicked ? null : p.userId]));
    const lost = new Map<string, number>();
    for (const b of record.bets) {
      const id = user.get(b.from);
      if (id) lost.set(id, (lost.get(id) ?? 0) + b.amount);
    }
    this.unpaid.add(lost);
    return () => void this.unpaid.delete(lost);
  }

  /** coins an account lost in the bets of games it left that are still on, or of games still being paid */
  owed(userId: string): number {
    const over = [...this.unpaid].reduce((sum, lost) => sum + (lost.get(userId) ?? 0), 0);
    return this.all().reduce((sum, r) => sum + r.owedBy(userId), over);
  }

  /** seated in a running staked game, or left one after losing bets: shop buys and friend gifts wait until it ends */
  inStakedGame(userId: string): boolean {
    if (this.owed(userId) > 0) return true;
    const room = this.roomOfUser(userId);
    const g = room?.table;
    if (!room || !g || room.phase !== 'playing' || g.config.stake <= 0) return false;
    // a partner at a shared seat plays it too
    return room.members.some((m) => m.userId === userId && !m.bot && g.order.includes(room.seatOf(m.id)));
  }

  /** every open room (admin Stats) */
  all(): Room[] {
    return [...this.rooms.values()];
  }

  get size(): number {
    return this.rooms.size;
  }

  /** no room can be made right now */
  get full(): boolean {
    return this.rooms.size >= MAX_ROOMS;
  }

  /** the lobby (never a cup's room) untouched for longest, last touched before that time; null: none */
  idlest(before: number): Room | null {
    let found: Room | null = null;
    for (const room of this.rooms.values()) {
      if (room.phase !== 'lobby' || room.cupMatch || room.activeAt >= before) continue;
      if (!found || room.activeAt < found.activeAt) found = room;
    }
    return found;
  }

  /** a room restored after a restart (src/persist) joins the open rooms */
  adopt(room: Room): void {
    if (this.rooms.has(room.code)) throw new GameError(`Room ${room.code} is already open`);
    this.rooms.set(room.code, room);
  }

  /** closes a room (a restored one nobody came back to) */
  remove(room: Room): void {
    this.close(room);
  }
}
