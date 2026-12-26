import type { Collection, ObjectId } from 'mongodb';
import type { Habits, PlayerStats } from '../models.js';
import type { AppBanner, AppMaintenance, AuditAction, CoinReason, ForfeitReason, GameSwitch, ChessColor, ChessEndReason, ChessGamePlayer, ChessPerf, ChessRating, ChessSpeed, ChessVariant, ContactKind, CupEntrant, CupEntryEvent, CupTrophy, CupView, GameConfig, GameKind, GameReplay, LeagueStats, LifetimeStats, Role, SeasonResult, ShopLookKind } from '../types.js';

/** database and collection names, all overridable from env */
export interface DbNames {
  db: string;
  users: string;
  sessions: string;
  games: string;
  audit: string;
  friends: string;
  settings: string;
  /** phones that get friend-invite notifications; push_subscriptions by default */
  push?: string;
  /** one document per ranked season; ranked_seasons by default */
  seasons?: string;
  /** private messages between friends; messages by default */
  messages?: string;
  /** running head-to-head totals per pair of accounts; rival_tallies by default */
  rivals?: string;
  /** chess ratings, one document per account; chess_ratings by default */
  chessRatings?: string;
  /** finished chess games (moves, players, ratings); chess_games by default */
  chessGames?: string;
  /** saved room settings, one document per preset; room_presets by default */
  presets?: string;
  /** cups (tournaments outside rooms), one document per cup; cups by default */
  cups?: string;
}

/** a stake held for one game (escrow) */
export interface HeldStake {
  room: string;
  game: string;
  amount: number;
  at: Date;
}

export interface UserDoc {
  _id: ObjectId;
  /** lowercase, unique */
  username: string;
  displayName: string;
  /** player search: the display name and each of its words, lower case (set with the name; older accounts get it at startup) */
  nameWords?: string[];
  /** scrypt$N$r$p$salt$hash */
  passwordHash: string;
  role: Role;
  coins: number;
  stats: LifetimeStats;
  createdAt: Date;
  lastLoginAt: Date | null;
  /** when the app was last open (a connection came or the last one went); friends see it while they're offline */
  lastSeenAt?: Date;
  /** IST day (YYYY-MM-DD) the daily login bonus was last given */
  lastLoginBonusDay?: string;
  /** days in a row the daily login bonus was given, ending on lastLoginBonusDay (login streak) */
  loginStreak?: number;
  /** IST day of the last daily spin */
  lastSpinDay?: string;
  /** the last few spin slices, oldest first (no repeats, lucky streak) */
  spinRecent?: number[];
  /** finished games won in a row (any game); a finished game not won sets it back to 0 */
  winStreak?: number;
  /** IST day that gamesToday counts */
  gamesTodayDay?: string;
  /** finished games counted towards the daily game rewards on gamesTodayDay */
  gamesToday?: number;
  /** set by an admin: no login, existing sessions are revoked */
  blocked?: boolean;
  /** set by an admin: no friend requests sent or accepted (friends already made stay) */
  friendBan?: boolean;
  /** set by an admin, on both accounts: these people can never become friends with this one */
  friendBlocks?: ObjectId[];
  /** IST day that giftGiven counts */
  giftDay?: string;
  /** coins given to friends on giftDay */
  giftGiven?: number;
  /** IST day that rescues counts */
  rescueDay?: string;
  /** rescue coins paid on rescueDay (services/rescue.ts) */
  rescues?: number;
  /** games whose practice tutorial they finished or skipped */
  tutorials?: GameKind[];
  /** games this player starred: they lead the home game list (any number; only for this account) */
  favGames?: GameKind[];
  /** chosen avatar, "face.bg" */
  avatar?: string;
  /** chosen card back, a CARD_BACKS id */
  cardBack?: string;
  /** chosen table theme, a TABLE_THEMES id */
  tableTheme?: string;
  /** how they really play Bluff, summed over their saved games; only the server and its bots read it */
  habits?: Partial<Habits>;
  /** today's and this week's missions (services/missions.ts); missing until first read or counted */
  missions?: MissionsDoc;
  /** this week's friends league counters, and last week's (services/league.ts) */
  league?: LeagueDoc;
  /** left off friends' league boards */
  leagueHidden?: boolean;
  /** when the player last changed their own display name; the next change waits NAME_CHANGE_DAYS (admin renames don't count) */
  nameChangedAt?: Date;
  /** ranked standing for the season it was earned in (services/ranked.ts) */
  ranked?: RankedDoc;
  /** earlier seasons played, oldest first; added when a standing moves into a new season */
  rankHistory?: SeasonResult[];
  /** coin shop rentals and the looks worn from them (services/shop.ts) */
  shop?: ShopDoc;
  /** season pass progress for one ranked season and pass cycle (services/seasonPass.ts); another one counts as none */
  pass?: PassDoc;
  /** admin gifts paid to this account that are still running, at most GIFT_KEEP_CLAIMED (services/gifts.ts) */
  giftsClaimed?: ObjectId[];
  /** cup prizes paid to this account, newest last, at most CUP_PRIZES_KEEP: each cup pays once, and `day` (IST) counts the daily limit (cups/store.ts); finish: the small prize for playing to the end, with its own limit */
  cupPrizes?: { cup: string; day: string; coins: number; finish?: boolean }[];
  /** who brought this account here and how far the reward has got (services/invites.ts); missing without a friend's link */
  invite?: InviteDoc;
  /** friend spins of the person who brings others (services/invites.ts) */
  friendSpin?: FriendSpinDoc;
  /** a staked game's stake taken at its start, until the game settles or it's given back (services/escrow.ts) */
  held?: HeldStake;
  /** game prices paid for games that aren't saved yet (services/gameFees.ts): gone once the game is saved, given back if it never was. A list: someone can leave a running game and start another */
  gameFees?: HeldStake[];
  /** entries paid into cups that haven't settled yet (cups/store.ts): each goes once, back or into its cup's pot */
  cupEntries?: { id: string; cup: string; coins: number; at: Date }[];
  /** forgot-password code an admin turned on: only its hash, valid until `until`, wrong tries so far */
  /** nets: wrong tries per network (a short hash of its address, never the address) */
  resetCode?: { hash: string; until: Date; tries: number; nets?: Record<string, number> };
  /** when the account last asked the admins for a password change (one ask every PASSWORD_REQUEST_EVERY_H hours) */
  /** since the one Support thread: its last message to the admins of any kind (POST /api/me/contact), and what that was about */
  passwordRequestAt?: Date;
  contactKind?: ContactKind;
  /** the IST day contactCount counts, and the messages sent to the admins on it (at most CONTACT_PER_DAY) */
  contactDay?: string;
  contactCount?: number;
  /** the last logged-out "forgot password" ask for this username: its own once-a-day mark, since anyone can send it */
  forgotAskAt?: Date;
  /** the IST day the "many login tries" notice last went to this account (once a day) */
  loginAlertDay?: string;
  /** an admin deleted the account: personal data erased, login blocked */
  deletedAt?: Date;
  /** cups won, newest first, at most CUPS.trophiesKeep */
  trophies?: CupTrophy[];
  /** named cups pinned to the profile (cupShelfKey), in the order picked, at most CUPS.featuredMax */
  featuredCups?: string[];
}

/** a new player who came through a friend's link */
export interface InviteDoc {
  by: ObjectId;
  /** the inviter's name on that day, for "from Ravi" lines */
  from: string;
  /** real games with other people so far, and the IST days they were on (at most FRIEND_REWARD.days kept) */
  games: number;
  days: string[];
  /** when the sure coins were paid */
  welcome?: Date;
  /** when the inviter's friend spin was settled; nothing is counted after it */
  done?: Date;
}

/** an inviter's friend spins */
export interface FriendSpinDoc {
  /** spins not used yet */
  waiting: number;
  /** friends a spin was given for: each once ever */
  for: ObjectId[];
  /** IST month (YYYY-MM) that got counts */
  month: string;
  got: number;
}

/** an account's season pass for one ranked season */
export interface PassDoc {
  season: number;
  /** the pass cycle in that season; missing: 0, the season's first */
  cycle?: number;
  /** pass XP earned this season */
  xp: number;
  /** tiers claimed, each at most once */
  claimed: number[];
}

/** an account's shop rentals; every one runs out */
export interface ShopDoc {
  /** goes up on every write, so a buy never undoes another write */
  rev: number;
  rentals: { id: string; until: Date }[];
  /** the rental shown for each look kind; ignored once that rental runs out */
  wearing: Partial<Record<ShopLookKind, string>>;
  /** Rank Shields held (older documents: none) */
  shields?: number;
}

/** one IST week of league counters */
export interface LeagueWeekDoc extends LeagueStats {
  /** the IST Monday the week started */
  week: string;
}

/** this week's league counters, with last week's kept for its final board */
export interface LeagueDoc extends LeagueWeekDoc {
  prev?: LeagueWeekDoc | null;
}

/** a player's hidden skill and visible rank points for one season */
export interface RankedDoc {
  season: number;
  /** skill estimate and its uncertainty (src/rating.ts) */
  mu: number;
  sigma: number;
  points: number;
  /** the start of the division shown (older documents: the best division reached); points may go RANK_PROTECTION below it before it drops */
  floor: number;
  games: number;
  wins: number;
  /** IST day that today counts, and the points change so far that day */
  day: string;
  today: number;
  /** losses the floor or the daily cap held off; later gains pay them back first (older documents: 0) */
  debt?: number;
}

/** one of an account's current missions */
export interface MissionDoc {
  /** a MISSIONS id */
  id: string;
  /** counted so far, at most the goal */
  progress: number;
  /** reached the goal; its coins and XP were paid in that same write */
  done: boolean;
}

/** a hard mission bought with coins (a HARD_MISSIONS id) */
export interface HardMissionDoc extends MissionDoc {
  /** it stops counting then, and the next one can be bought */
  endsAt: Date;
}

/** an account's daily and weekly sets; a set from an earlier IST day or week is replaced when next read or counted */
export interface MissionsDoc {
  /** goes up by one on every write; each write checks it, so two writes can't overwrite each other or pay twice */
  rev: number;
  /** IST day (YYYY-MM-DD) of the daily set */
  day: string;
  daily: MissionDoc[];
  /** IST day of the Monday that starts the weekly set */
  week: string;
  weekly: MissionDoc[];
  /** IST day the free swap was last used */
  swapDay?: string;
  /** the hard mission bought last; no day or week starts it again */
  hard?: HardMissionDoc;
}

export interface SessionDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** sha256 of the bearer token; the token itself is never stored */
  tokenHash: string;
  createdAt: Date;
  /** TTL index removes the session after this */
  expiresAt: Date;
}

/** who caught whom lying in a saved game, between logged-in players */
export interface CatchDoc {
  by: ObjectId;
  of: ObjectId;
  n: number;
}

export interface GamePlayerDoc {
  /** null for guests and bots */
  userId: ObjectId | null;
  name: string;
  guest: boolean;
  /** a bot the server played (older games don't have it) */
  bot?: boolean;
  place: number | null;
  won: boolean;
  loser: boolean;
  kicked: boolean;
  /** stake won (+) or paid (-) */
  coinChange: number;
  /** daily games reward this game reached */
  bonus: number;
  /** coins this game gave them for playing it to the end; missing: none */
  give?: number;
  /** coins won (+) or lost (-) on bluff-call bets */
  betChange?: number;
  /** the game's numbers; Bluff bot habits are left out (older games still have them) */
  stats: PlayerStats;
  /** shared seats: the seat's index in the game, the same for partners; missing when nobody shared it */
  side?: number;
}

export interface GameDoc {
  _id: ObjectId;
  roomCode: string;
  config: GameConfig;
  status: 'finished' | 'ended_early';
  startedAt: Date;
  endedAt: Date;
  durationSec: number;
  stake: number;
  /** coins collected from everyone and paid to the winner */
  pot: number;
  players: GamePlayerDoc[];
  winnerName: string | null;
  loserName: string | null;
  awards: { emoji: string; title: string; names: string[]; detail: string }[];
  /** who caught whom lying, between logged-in players (games saved since rivals came in) */
  catches?: CatchDoc[];
  /** already added to rival_tallies (set when saved, or by the one-time backfill) */
  rivalsCounted?: boolean;
  /** step-by-step replay (games saved since replays came in that had a player with an account) */
  replay?: GameReplay;
}

export interface AuditDoc {
  _id: ObjectId;
  action: AuditAction;
  targetUserId: ObjectId;
  /** null when done with the ADMIN_API_KEY */
  byUserId: ObjectId | null;
  /** player: a gift between friends */
  via: 'admin' | 'api_key' | 'player';
  amount?: number;
  balanceAfter?: number;
  reason?: string;
  /** what changed, e.g. "Name: Ravi → Ravi K" */
  detail?: string;
  createdAt: Date;
}

export interface FriendDoc {
  _id: ObjectId;
  /** both user ids sorted and joined, unique per pair */
  pair: string;
  requester: ObjectId;
  recipient: ObjectId;
  status: 'pending' | 'accepted';
  createdAt: Date;
  acceptedAt?: Date;
  /** which of the two starred the other as a favourite (each sees only their own star); goes with the friendship */
  favBy?: ObjectId[];
}

/** one phone (browser) that gets friend-invite notifications for an account */
export interface PushSubscriptionDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** where the browser's push service takes messages for this phone; unique */
  endpoint: string;
  /** the browser's keys for encrypting messages to it */
  p256dh: string;
  auth: string;
  createdAt: Date;
  updatedAt: Date;
  lastSentAt?: Date;
  /** sends failed in a row (not a 404/410); dropped at PUSH_MAX_FAILS */
  fails?: number;
}

/** the one app-wide settings document */
export interface SettingsDoc {
  _id: 'app';
  guestsAllowed: boolean;
  /** missing in older documents: on */
  pushInvites?: boolean;
  /** the ranked season now on; missing in older documents: 1 */
  rankedSeason?: number;
  /** when the season now on started; set at first load for older documents */
  rankedSeasonStartedAt?: Date;
  /** when the next season starts, once an admin asked for it; null or missing otherwise */
  nextSeasonAt?: Date | null;
  /** when that next season was booked; the pass keeps the cycle it was on then (missing in older documents: the season's first) */
  nextSeasonBookedAt?: Date | null;
  /** every older game has been added to rival_tallies */
  rivalsBackfilled?: boolean;
  /** IST month ("YYYY-MM") the monthly old-games clean-up last ran */
  gamesClearedMonth?: string;
  /** remote switches (src/switches.ts); missing: every game on and shown, no banner, no maintenance */
  games?: Partial<Record<GameKind, GameSwitch>>;
  banner?: AppBanner | null;
  maintenance?: AppMaintenance;
  /** chat switches; missing (or a missing field): on */
  chat?: Partial<import('../types.js').AppChat>;
  /** blocked words for names, room chat and DMs (src/blockedWords.ts); missing: none */
  blockedWords?: string[];
  /** coin prices (src/switches.ts); missing (or a missing field): COIN_RULES */
  coins?: Partial<import('../types.js').CoinRules>;
  updatedBy: ObjectId | null;
  updatedAt: Date;
}

export interface Collections {
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  games: Collection<GameDoc>;
  audit: Collection<AuditDoc>;
  friends: Collection<FriendDoc>;
  settings: Collection<SettingsDoc>;
  push: Collection<PushSubscriptionDoc>;
  seasons: Collection<SeasonDoc>;
  messages: Collection<MessageDoc>;
  rivals: Collection<RivalTallyDoc>;
  chessRatings: Collection<ChessRatingDoc>;
  chessGames: Collection<ChessGameDoc>;
  presets: Collection<PresetDoc>;
  cups: Collection<CupDoc>;
  /** admin changes to app settings: who, what, when */
  adminAudit: Collection<AdminAuditDoc>;
  /** game analytics counters, one per IST day and game */
  gameDaily: Collection<GameDailyDoc>;
  /** the coin ledger, one per IST day */
  coinDaily: Collection<CoinDailyDoc>;
}

/** one admin change to the app settings */
export interface AdminAuditDoc {
  _id: ObjectId;
  by: ObjectId | null;
  /** the admin's display name then */
  byName: string | null;
  /** room: an admin closed a live room or removed someone from it */
  action: 'settings' | 'room';
  changes: string[];
  at: Date;
}

/** counters for one game on one IST day; never names or account IDs (uniques are HyperLogLog registers) */
export interface GameDailyDoc {
  /** "YYYY-MM-DD:kind" */
  _id: string;
  day: string;
  kind: GameKind;
  created?: number;
  started?: number;
  finished?: number;
  stopped?: number;
  abandoned?: number;
  minutes?: number;
  rematches?: number;
  seats?: number;
  botSeats?: number;
  players?: Record<string, number>;
  hours?: Record<string, number>;
  forfeits?: Partial<Record<ForfeitReason, number>>;
  /** HyperLogLog registers by index (only those above 0) */
  hll?: Record<string, number>;
}

/** coins in and out on one IST day, by reason */
export interface CoinDailyDoc {
  /** YYYY-MM-DD */
  _id: string;
  in?: Partial<Record<CoinReason, number>>;
  out?: Partial<Record<CoinReason, number>>;
}

/** one saved set of lobby settings (RoomPreset); names are unique per account and game, case-insensitively */
export interface PresetDoc {
  _id: ObjectId;
  userId: ObjectId;
  game: GameKind;
  name: string;
  /** lower-case name, for the unique index */
  key: string;
  config: GameConfig;
  bots: number;
  updatedAt: Date;
}

/** one private message between two friends; the newest DM_KEEP per pair are kept */
export interface MessageDoc {
  _id: ObjectId;
  /** both user ids sorted and joined, as in FriendDoc */
  pair: string;
  from: ObjectId;
  to: ObjectId;
  text: string;
  at: Date;
  read: boolean;
  /** whose Support thread this belongs to: that player sees it there (never in a chat under an admin's id); missing: a friends' or admins' chat */
  sup?: ObjectId;
  /** one message passed on to every admin: the copies share this id, and the player sees it once */
  fan?: ObjectId;
}

/** one ranked season: when it starts and ends, and who asked for it */
export interface SeasonDoc {
  _id: number;
  startsAt: Date;
  /** set when the next season starts */
  endsAt: Date | null;
  /** the admin who asked for it; null for the first season */
  scheduledBy: ObjectId | null;
  scheduledAt: Date;
}

/** who performed an admin action */
export interface Actor {
  userId: ObjectId | null;
  via: 'admin' | 'api_key';
}

/** one pair of accounts' games together (finished, 15 seconds or more, both seated as people); a is the lower id */
export interface RivalTallyDoc {
  /** both ids sorted and joined, like a friendship's pair */
  _id: string;
  a: ObjectId;
  b: ObjectId;
  games: number;
  aAhead: number;
  bAhead: number;
  /** times a caught b lying, and b caught a */
  aCaught: number;
  bCaught: number;
}

/** an account's chess ratings: one Glicko-2 rating per perf (perfs never played are missing) */
export interface ChessRatingDoc {
  /** the account's id */
  _id: ObjectId;
  perfs: Partial<Record<ChessPerf, ChessRating>>;
  /** ids of the last rated games applied, so a game never counts twice */
  applied: string[];
  /** bumped with every write; writes are guarded on it */
  rev: number;
}

/** a finished chess game; userIds lists the accounts that still keep it (each keeps its newest CHESS_GAMES_KEEP) */
export interface ChessGameDoc {
  _id: ObjectId;
  userIds: ObjectId[];
  variant: ChessVariant;
  time: string;
  speed: ChessSpeed;
  perf: ChessPerf;
  rated: boolean;
  players: { w: ChessGamePlayer; b: ChessGamePlayer };
  result: { winner: ChessColor | null; reason: ChessEndReason };
  plies: number;
  opening: { eco: string; name: string } | null;
  initialFen: string;
  moves: string[];
  /** older games only: newer ones get it rebuilt from the moves when read (pgnOf in services/chess.ts) */
  pgn?: string;
  roomCode: string;
  startedAt: Date;
  endedAt: Date;
}

/** a cup: its view without the live parts (now, tables, entrants' online), plus the server's own fields */
export interface CupDoc extends Omit<CupView, 'id' | 'now' | 'tables' | 'entrants' | 'members'> {
  _id: string;
  entrants: Omit<CupEntrant, 'online'>[];
  /** account ids by side, in seat order */
  members: Record<string, string[]>;
  /** bumped with every write; writes are guarded on it */
  rev: number;
  /** room game ids already counted (newest last, at most CUP_APPLIED_KEEP) */
  applied: string[];
  updatedAt: Date;
  /** MongoDB deletes the cup at this time (60 days after it ended); null while it runs */
  purgeAt: Date | null;
  /** every entrant's account id ("my cups") */
  entrantIds: string[];
  /** when the runner has work due for this cup (deadlines, expiry); null: none */
  nextAt: number | null;
  /** the champion's stats and trophies were written */
  crowned?: boolean;
  /** some of `prizes` still have to be paid (tried again at boot and on the regular check) */
  prizeDue?: boolean;
  /** when a game of this cup last finished (idle end) */
  lastGameAt?: number | null;
  /** everyone was told it starts soon, and (open cups) that it's time to meet */
  reminded?: boolean;
  met?: boolean;
  /** open cups: past closing time, so no new games are made; those on finish first */
  closing?: boolean;
  /** open cups: people the host took out (they can't come back in) */
  removed?: string[];
  /** cup voice: the host's switches (missing: watchers can talk, nobody muted) */
  voice?: { watchTalk: boolean; muted: string[] };
  /** entries held for this cup by account: the entry's id on the account (UserDoc.cupEntries) and its coins (missing: free entry) */
  paid?: Record<string, { id: string; coins: number }>;
  /** entries on their way out, tried again until each is done: coins to give for one (the whole entry back, a part of the pot, or 0) */
  settle?: CupSettleDoc[];
}

/** one entry to settle: whose, its id on the account, what they get for it, and why it goes back (missing: it went into the pot) */
export interface CupSettleDoc {
  user: string;
  entry: string;
  coins: number;
  back?: CupEntryEvent['why'];
}
