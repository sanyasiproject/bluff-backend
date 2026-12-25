import type { Switches } from './switches.js';
import type { GameStatsService } from './services/gameStats.js';
import type { ChessFinish, ChessSettlement } from './services/chess.js';
import type { Award, Card, ChessPerf, ChessRatingBadge, CoinResult, GameConfig, GameLooks, GameReplay, InviteEvent, LifetimeStats, LudoLookChoice, PlayReveal, Rank, RankDivisionId, SazaBadge, ShopLookKind } from './types.js';
import type { BetResult, Habits, PlayerStats } from './tableTypes.js';
// game-facing shapes live in tableTypes.ts (pure, shared with the apps' offline rules)
export type { Habits, BetResult, PlayerStats, TableGame, GameEvent, GomokuEvent, UtttEvent, WordHuntEvent, CarromGameEvent, BombEvent, SeaEvent, ChessEvent, FruitEvent, SpikesEvent, SnakesEvent, DartsEvent, DotsEvent, ColorWarEvent, RmcsEvent, LudoEvent, MissionCounts } from './tableTypes.js';

/** one of a player's plays this game with the true cards (server only); open: it never stood or was called (still waiting, or cut off by a walk-out or End game) */
export interface LoggedPlay extends PlayReveal {
  open: boolean;
  /** hid at least one card that doesn't back up the claim (the Kismat card does) */
  lie: boolean;
  /** had a Card Shield, so nobody could call it */
  shielded: boolean;
}

// Server-only shapes, never sent to clients as-is
export interface Member {
  id: string;
  /** secret used to rejoin the same seat; never broadcast */
  token: string;
  name: string;
  socketId: string | null;
  lastSeen: number;
  /** no seat: joined mid-game, the room already had 5 players, or chose to watch */
  watching: boolean;
  /** chose to watch in the lobby; stays a watcher until they switch back, even when a seat frees up */
  watchByChoice: boolean;
  /** 2v2 slot 0-3 (🔵 0 & 2, 🟠 1 & 3); null when not in a team slot */
  slot: number | null;
  /** shared seats lobby: the side they sit on (0 = first seat); null when watching or pairs are off (missing on older saves) */
  side?: number | null;
  /** account id when logged in; null for guests */
  userId: string | null;
  /** coin balance as last seen (display only); null for guests */
  coins: number | null;
  /** null for guests */
  username: string | null;
  /** account level as last seen; null for guests */
  level: number | null;
  /** lifetime stats read when they joined, so bots can size up the player without the database; null for guests and bots */
  stats: LifetimeStats | null;
  /** played by the server */
  bot: boolean;
  /** chosen avatar ("face.bg"); null for guests, bots and accounts that haven't picked one */
  avatar: string | null;
  /** card back everyone sees on this member's cards; the classic one for guests and bots */
  back: string;
  /** table theme everyone sees on this member's seat; classic green for guests and bots */
  table: string;
  /** how they really play Bluff, from their past games; read at join for the bots, never sent to anyone. Null for guests and bots */
  habits: Habits | null;
  /** lobby: said they're ready to start (the host starts once every other person is ready) */
  ready: boolean;
  /** their app has the Ready button; people on older apps always count as ready */
  hasReady: boolean;
  /** their app knows the Bluff twists (Kismat card, Seedhi); a twist game waits for older apps to update */
  hasTwists: boolean;
  /** their app has Rang and Crazy 7 power cards; such a game waits for older apps to update */
  hasRang: boolean;
  /** registry games their app knows (handshake auth.games); such a game waits for older apps to update */
  games: string[];
  /** their app shows shared seats (handshake auth.pairs); a game with a shared seat waits for older apps to update (missing: no) */
  hasPairs?: boolean;
  /** their app shows what games and messages cost (handshake auth.coins); people on older apps pay nothing (missing: no) */
  hasCoins?: boolean;
  /** their app has the paid extras and two dice (handshake auth.extras; missing: no) */
  hasExtras?: boolean;
  /** Ludo looks they picked on their phone (ludo:look); their gotis and dice show like this for everyone */
  ludoLook: LudoLookChoice;
  /** their picks for every other game with looks (game:looks, sanitised); resolved against their level when a view is made */
  gameLooks: GameLooks;
  /** Bluff's saza badge in this room: the last player wears it until they win a game here */
  saza: SazaBadge | null;
  /** shop looks they rent, each with the time it runs out (read at join and when they buy or switch) */
  shop: ShopWear;
  /** this season's division and points, read at join and updated after each ranked game; null for guests and bots */
  rank: RankBadge | null;
  /** games won in a row, read at join and updated after each game; 0 for guests and bots */
  streak: number;
  /** an admin who came in from the Admin section (admin:watch): may hide and show themselves, and sees every hand in the card games; server only (missing: no) */
  adminSeat?: boolean;
  /** a hidden admin: kept in Room.unseen, never in Room.members, so they exist for nobody else; server only (missing: no) */
  hidden?: boolean;
}

/** a division and rank points, as shown on seats and lobby rows */
export interface RankBadge {
  division: RankDivisionId;
  points: number;
}

/** shop looks worn, each with when its rental runs out (ms); null: none of that kind */
export type ShopWear = Record<ShopLookKind, { id: string; until: number } | null>;

/** how a player looks to others at the table */
export interface PlayerLook {
  avatar: string | null;
  back: string;
  table: string;
  /** missing: leave the shop looks as they are */
  shop?: ShopWear;
  /** a new display name (own or admin rename); missing: unchanged */
  name?: string;
}

/** the account behind a logged-in member */
export interface MemberAccount {
  userId: string;
  username: string;
  coins: number | null;
  level: number | null;
  stats: LifetimeStats | null;
  avatar: string | null;
  back: string;
  table: string;
  habits: Habits | null;
  /** missing: none (tests and older callers) */
  shop?: ShopWear;
  /** missing: Bronze 0 for a logged-in player (tests and older callers) */
  rank?: RankBadge | null;
  /** games won in a row; missing: 0 */
  streak?: number;
}

/** someone asking to watch a game in progress; the host lets them in or not */
export interface WatchRequest {
  id: string;
  name: string;
  account: MemberAccount | null;
  socketId: string;
  /** the account, or a guest's network and name, for the wait before asking again */
  key: string;
  /** asked through a friend (Friends, Online now): that friend's member id answers; missing: the host does */
  askedOf?: string;
  /** they asked to watch rather than take a seat */
  watch?: boolean;
}

/** logged-in account attached to a socket */
export interface SocketUser {
  id: string;
  username: string;
  displayName: string;
}

export interface GameRecordPlayer {
  memberId: string;
  userId: string | null;
  name: string;
  place: number | null;
  loser: boolean;
  /** removed by the host mid-game: pays nothing, wins nothing */
  kicked: boolean;
  /** 1st place, or on the winning team */
  won: boolean;
  bot: boolean;
  stats: PlayerStats;
  /** their secret mission card this game and whether they did it; null for bots */
  secret: { id: string; done: boolean } | null;
  /** shared seats: the seat's index in the game's order, so partners aren't counted as rivals; missing when nobody shared it */
  side?: number;
  /** 2v2: which team they were on (0 or 1) */
  team?: number;
  /** walked out: left, offline too long, or gave up (last in rank) */
  left?: boolean;
  /** their phone was offline when the record was made */
  offline?: boolean;
}

/** a finished (or stopped) game, ready to be saved */
export interface GameRecord {
  roomCode: string;
  config: GameConfig;
  status: 'finished' | 'ended_early';
  startedAt: Date;
  endedAt: Date;
  players: GameRecordPlayer[];
  awards: Award[];
  /** bets on bluff calls, by member id */
  bets: BetResult[];
  /** Bluff: how many times each player caught another lying, by member id */
  catches: { by: string; of: string; n: number }[];
  /** step-by-step replay; null when nothing was recorded */
  replay?: GameReplay | null;
  /** one id per game: the save that claims it settles it, a second save of the same game is skipped */
  gameId?: string;
  /** stakes held at the start, by user id (escrow); missing: nothing was held */
  held?: Record<string, number>;
  /** a staked game a player ended before anyone finished 1st: every held stake is lost (removed players still get theirs back) */
  stakesLost?: boolean;
  /** the player (member id) who stopped the game for everyone: last in rank; missing when it finished, or an admin, an error or an empty room ended it */
  stoppedBy?: string;
  /** the game's price each account paid at the start, by user id; missing: it was free */
  fees?: Record<string, number>;
  /** coins the game gives each person with an account who plays it to the end, as it was at Start; missing: none */
  give?: number;
  /** the price goes back to everyone who paid it: the game was stopped in its first FEE_BACK_SEC seconds, or by a server error */
  feeBack?: boolean;
}

/** optional server features wired in by server.ts (accounts, coins, friends) */
export interface SocketHooks {
  resolveUser?: (token: string) => Promise<SocketUser | null>;
  /** current balance, level and lifetime stats by user id */
  getAccounts?: (userIds: string[]) => Promise<Map<string, AccountInfo>>;
  /** saves the game, moves stake coins, pays daily game rewards; resolves with each player's coin change */
  onGameEnd?: (record: GameRecord) => Promise<CoinResult[]>;
  areFriends?: (a: string, b: string) => Promise<boolean>;
  /** false when an admin turned guest play off: guests can't create or join rooms */
  guestsAllowed?: () => boolean;
  /** a friend invite to an offline friend's phones; resolves with how many took it (0: none turned on, or switched off) */
  pushInvite?: (toUserId: string, invite: InviteEvent) => Promise<number>;
  /** invite notifications are set up and an admin has them on */
  pushInvitesOn?: () => boolean;
  /** the app opened or closed on an account (its first connection came or its last went): saved as their last online time; resolves with the one before */
  markSeen?: (userId: string) => Promise<Date | null>;
  /** ids of an account's friends (accepted requests only) */
  friendIdsOf?: (userId: string) => Promise<string[]>;
  /** moves coins to a friend within the daily gift limit; throws GameError with a reason players can read */
  giftCoins?: (fromUserId: string, toUserId: string, amount: number) => Promise<GiftResult>;
  /** chess: each account's rating badge in one perf (seats at the start) */
  chessBadges?: (userIds: string[], perf: ChessPerf) => Promise<Map<string, ChessRatingBadge>>;
  /** chess: stores a finished game and moves ratings when rated */
  onChessEnd?: (finish: ChessFinish) => Promise<ChessSettlement>;
  /** remote switches: disabled games, maintenance, option defaults; missing: everything on */
  switches?: Switches;
  /** game analytics counters; missing: nothing counted */
  gameStats?: GameStatsService;
  /** takes a staked game's stake from each account at the start; resolves with the ids that couldn't pay (the rest are given back) */
  holdStakes?: (hold: StakeHold) => Promise<string[]>;
  /** gives back stakes held for a game that didn't start */
  releaseStakes?: (hold: StakeHold) => Promise<void>;
  /** takes a game's price from each account as it starts; resolves with the ids that couldn't pay (the rest are given back) */
  takeFees?: (fee: StakeHold) => Promise<string[]>;
  /** gives back the price of a game that didn't start, or a removed player's; resolves with the coins given back */
  returnFees?: (fee: StakeHold) => Promise<number | void>;
  /** takes the price of a message or an extra (the ledger's reason); resolves with the coins left, or null when there aren't enough */
  payTalk?: (userId: string, coins: number, why?: 'chat' | 'extras') => Promise<number | null>;
  /** gives back the price of a message that wasn't sent, or an extra that came too late */
  returnTalk?: (userId: string, coins: number, why?: 'chat' | 'extras') => Promise<void>;
  /** the login token is an admin's right now (admin Rooms' Watch); missing: nobody is */
  isAdmin?: (token: string) => Promise<boolean>;
  /** cups (src/cups): the runner and its match-room hooks; missing on a server without accounts */
  cups?: import('./cups/model.js').CupHooks;
}

/** a staked game's stake held from each account at the start */
export interface StakeHold {
  room: string;
  gameId: string;
  userIds: string[];
  amount: number;
}

/** what a room needs to know about an account */
export interface AccountInfo {
  coins: number;
  level: number;
  stats: LifetimeStats;
  avatar: string | null;
  back: string;
  table: string;
  /** null until they've played a Bluff game with an account */
  habits: Habits | null;
  shop: ShopWear;
  rank: RankBadge;
  /** games won in a row */
  streak: number;
}

/** balances after a gift between friends */
export interface GiftResult {
  fromCoins: number;
  giftLeft: number;
  toCoins: number;
}

export interface PlayRecord {
  id: string;
  playerId: string;
  cards: Card[];
  rank: Rank;
  /** 🔒 Card Shield: can't be called or peeked at */
  shielded?: boolean;
}
