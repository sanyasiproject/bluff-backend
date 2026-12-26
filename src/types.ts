// Shapes shared with the client. Keep in sync with bluff-frontend/src/types.ts
import type { ChessVariant } from './chess/variants.js';
import type { ChessEndReason, Color as ChessColor } from './chess/position.js';
import type { CarromCoin, CarromSide } from './carrom/board.js';
import type { CarromEvent } from './carrom/physics.js';
export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'] as const;
export type Rank = (typeof RANKS)[number];

/** a card's value for the final ranking: A 1, 2 2 … 10 10, J 11, Q 12, K 13 */
export const cardValue = (c: { rank: Rank }): number => RANKS.indexOf(c.rank) + 1;
/** total value of a hand; less is better */
export const handValue = (cards: { rank: Rank }[]): number => cards.reduce((n, c) => n + cardValue(c), 0);

/** a card backs up a claim when it is the claimed rank, or the game's Kismat rank (wild) */
export const backsClaim = (card: { rank: Rank }, claim: Rank, kismat: Rank | null): boolean => card.rank === claim || (kismat !== null && card.rank === kismat);

/** Seedhi: after a claim, the next may be one rank below, the same, or one above (A and K wrap round) */
export function seedhiClaims(last: Rank): Rank[] {
  const i = RANKS.indexOf(last);
  return [RANKS[(i + RANKS.length - 1) % RANKS.length], last, RANKS[(i + 1) % RANKS.length]];
}

/** ranks the next play may claim: any to open a round; then the round's rank, or with Seedhi the last claim's neighbours */
export function claimsAllowed(roundRank: Rank | null, seedhi: boolean): readonly Rank[] {
  if (roundRank === null) return RANKS;
  return seedhi ? seedhiClaims(roundRank) : [roundRank];
}

export const SUITS = ['S', 'H', 'D', 'C'] as const;
export type Suit = (typeof SUITS)[number];

export interface Card {
  id: string;
  rank: Rank;
  suit: Suit;
}

/** all: every card of the challenged play is turned over; one: the caller picks one card to turn over */
export type BluffRule = 'all' | 'one';

/** coins each player puts in; 0 = free game. Up to 10 lakh */
export const STAKES = [0, 50, 100, 250, 500, 1_000, 5_000, 10_000, 50_000, 100_000, 500_000, 1_000_000] as const;

/** a stake can be at most this many percent of what the poorest person at the table has */
export const STAKE_SHARE = 60;
/** the highest stake a table can play for when its poorest person has this many coins */
export const stakeCapFor = (coins: number): number => STAKES.reduce<number>((cap, s) => (s * 100 <= coins * STAKE_SHARE ? s : cap), 0);

/** rescue coins: an account with fewer than `below` gets `coins`, at most `perDay` times per IST day */
export const RESCUE = { below: 1_000, coins: 1_000, perDay: 3 } as const;
/** rescue coins just paid (GET /api/me, and the coins:rescue event after a game); left: how many more today */
export interface RescuePaid {
  coins: number;
  left: number;
}

/** a player may call bluff this many times in a row; playing or passing their turn resets it */
export const MAX_BLUFF_CALLS_IN_A_ROW = 2;

/** daily rewards, counted per India (IST) calendar day */
export const LOGIN_BONUS = 200;
/** login streak: the daily login reward by streak day (day 1 = LOGIN_BONUS); after day 7 the week starts again, the streak count keeps going */
export const LOGIN_STREAK_REWARDS = [LOGIN_BONUS, 250, 300, 400, 500, 650, 1_000] as const;
/** the login reward for a streak of this many days in a row (1 = first day) */
export const loginRewardOf = (streak: number): number => LOGIN_STREAK_REWARDS[(Math.max(1, streak) - 1) % LOGIN_STREAK_REWARDS.length];

/** the daily spin wheel's slices, in wheel order (one free spin per IST day); the server picks the slice */
export const SPIN_PRIZES: readonly { kind: 'coins' | 'xp'; amount: number }[] = [
  { kind: 'coins', amount: 100 },
  { kind: 'xp', amount: 50 },
  { kind: 'coins', amount: 250 },
  { kind: 'coins', amount: 500 },
  { kind: 'xp', amount: 100 },
  { kind: 'coins', amount: 1_000 },
  { kind: 'coins', amount: 2_500 },
  { kind: 'coins', amount: 10_000 },
];

/** what one daily spin gave */
export interface SpinResponse {
  /** slice of SPIN_PRIZES the wheel stops on */
  index: number;
  prize: { kind: 'coins' | 'xp'; amount: number };
  user: PublicUser;
  /** a lucky spin: a 500+ coin prize after a run of small ones */
  lucky?: boolean;
}

/** the friend spin's slices, in wheel order, all equally likely: given for each friend you bring who really plays */
export const FRIEND_SPIN_PRIZES: readonly number[] = [500, 1_000, 500, 2_500, 500, 1_000, 500, 5_000];

/** bringing a friend: the friend's sure coins after a first real game, then your friend spin after this many real games on this many days */
export const FRIEND_REWARD = { welcome: 1_000, games: 5, days: 2, monthMax: 10 } as const;

/** what one friend spin gave */
export interface FriendSpinResponse {
  /** slice of FRIEND_SPIN_PRIZES the wheel stops on */
  index: number;
  coins: number;
  user: PublicUser;
}

/** someone who signed up with my link, and how far they've got */
export interface BroughtFriend {
  id: string;
  name: string;
  avatar: string | null;
  /** real games with other people so far (at most FRIEND_REWARD.games) and the days they were on */
  games: number;
  days: number;
  /** my friend spin for them was given */
  done: boolean;
}

/** GET /api/me/invites */
export interface MyInvitesResponse {
  /** newest first */
  friends: BroughtFriend[];
  /** friend spins waiting for me */
  spins: number;
  /** friend spins I can still earn this month (IST) */
  monthLeft: number;
}

/** a friend I brought has played enough: my friend spin is ready */
export interface FriendSpinEvent {
  name: string;
  spins: number;
}

/** turn timer (a room setting): default seconds each turn shows; after missesToAway timed-out turns in a row a player is away and gets awaySec */
export const TURN_TIMER = { turnSec: 30, awaySec: 8, missesToAway: 2 } as const;
/** turn lengths the host can pick */
export const TURN_SECONDS = [15, 30, 45] as const;
export type TurnSeconds = (typeof TURN_SECONDS)[number];
/** a win streak shows on seats and lobby rows from this many wins in a row */
export const WIN_STREAK_SHOWN = 3;
/** daily game rewards (IST day): reaching this many finished games today pays these coins once */
export const DAILY_GAME_REWARDS: readonly { games: number; coins: number }[] = [
  { games: 1, coins: 100 },
  { games: 3, coins: 300 },
  { games: 5, coins: 500 },
  { games: 10, coins: 1_000 },
  { games: 20, coins: 2_000 },
  { games: 50, coins: 5_000 },
];

/** shorter games don't count towards the daily rewards, missions, league, rivals or ranked, so quick games can't farm coins */
export const MIN_REWARD_GAME_SEC = 15;
/** the same rule in words, for the apps' texts */
export const MIN_REWARD_GAME_LABEL = '15 seconds';

/** most peeks a room can allow per player per game */
export const MAX_PEEKS = 3;
/** most Card Shields a room can allow per player per game */
export const MAX_CARD_SHIELDS = 3;
/** a Card Shield covers a play of up to this many cards */
export const SHIELD_MAX_CARDS = 2;

/** coins a caller can bet on a bluff call (never more than the room's stake) */
export const BET_STEPS = [50, 100, 250, 500, 1_000, 5_000, 10_000, 50_000, 100_000, 500_000] as const;

/** which game a room plays */
export type GameKind = 'bluff' | 'crazy7' | 'rang' | 'ludo' | 'snakes' | 'rmcs' | 'darts' | 'dots' | 'colorwar' | 'fruit' | 'spikes' | 'chess' | 'carrom' | 'bomb' | 'seabattle' | 'gomoku' | 'uttt' | 'wordhunt' | 'sikka' | 'goti' | 'kanche' | 'bingo' | 'nava' | 'rasta' | 'ank' | 'tapu' | 'sprint' | 'nim' | 'wythoff' | 'fibnim' | 'grundy' | 'staircase' | 'coinrow' | 'stonerow' | 'chomp' | 'domineering' | 'aaina' | 'khazana' | 'barsaat' | 'hadd' | 'hawa' | 'jhoomar' | 'khotasikka' | 'bandar' | 'mirchi' | 'raatbazaar' | 'hissa' | 'imli' | 'dhoop' | 'mela';

/** how well Bluff bots play; the host picks it in the lobby (Crazy 7 bots always play their best) */
export const BOT_LEVELS = ['normal', 'hard', 'expert'] as const;
export type BotLevel = (typeof BOT_LEVELS)[number];

export const BOT_LEVEL_NAMES: Record<BotLevel, string> = { normal: 'Normal', hard: 'Hard', expert: 'Expert' };

/** with bots at the table the stake can be at most this, by bot level (bots have no coins of their own): Normal bots play only free games */
export const BOT_STAKE_CAPS: Record<BotLevel, number> = { normal: 0, hard: 100, expert: 1_000 };

/** chess bots' strength is opts.level (1–8): levels 1–3 count as Normal, 4–5 as Hard, 6+ as Expert */
export const chessBotStakeLevel = (level: number): BotLevel => (level <= 3 ? 'normal' : level <= 5 ? 'hard' : 'expert');

/** the bot level that sets a table's stake cap: Crazy 7 bots always play their best, so they count as expert; chess goes by opts.level (default 3) */
export const stakeLevelOf = (config: { game?: GameKind; botLevel?: BotLevel; opts?: Record<string, string | number | boolean> }): BotLevel =>
  config.game === 'crazy7' || config.game === 'rang'
    ? 'expert'
    : config.game === 'chess'
      ? chessBotStakeLevel(Number(config.opts?.level ?? 3) || 3)
      : (config.botLevel ?? 'expert');

/** the most a table with bots may stake */
export const botStakeCap = (config: { game?: GameKind; botLevel?: BotLevel; opts?: Record<string, string | number | boolean> }): number => BOT_STAKE_CAPS[stakeLevelOf(config)] ?? BOT_STAKE_CAPS.expert;

/** Crazy 7: cards dealt to each player */
export const CRAZY7_HAND_SIZES = [5, 7] as const;
/** Crazy 7: the most cards a player may pick in one turn (the room setting goes from 1 to this) */
export const CRAZY7_MAX_PICKS = 7;
/** Crazy 7: cards the next player must pick for each 7 */
export const SEVEN_PENALTY = 2;
/** Crazy 7 with power cards: cards the next player must pick for each 2 (answered by a 2 or a 7 with Stack 7s on) */
export const TWO_PENALTY = 2;

/** Rang: our own colour-card game. Four colours, numbers 0–9 and action cards */
export const RANG_COLORS = ['red', 'blue', 'green', 'yellow'] as const;
export type RangColor = (typeof RANG_COLORS)[number];
export const RANG_VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2', 'wild', 'wild4'] as const;
export type RangValue = (typeof RANG_VALUES)[number];
/** a Rang card; wild and wild4 have no colour of their own */
export interface RangCard {
  id: string;
  color: RangColor | null;
  value: RangValue;
}
/** Rang: cards dealt to each player by default, and the sizes the host can pick (config.rangHand) */
export const RANG_HAND_SIZE = 7;
export const RANG_HAND_SIZES = [5, 7, 10] as const;
/** Rang: game time in minutes, the choices (config.rangTime); 0 = no limit */
export const RANG_TIMES = [0, 3, 5] as const;
/** Rang: cards picked for forgetting "last card", the choices (config.rangMissed) */
export const RANG_MISSED_PENALTIES = [1, 2, 4] as const;
/** Rang: the most cards a player may pick in one turn while looking for one that fits (the room setting goes from 1 to this) */
export const RANG_MAX_PICKS = 7;
/** Rang: cards picked for forgetting to say last card */
export const RANG_MISSED_PENALTY = 2;
/** Rang: a card's points for the final ranking: numbers their face value, Skip, Reverse and +2 20, wilds 50 (lower is better) */
export const rangPoints = (c: Pick<RangCard, 'value'>): number =>
  /^[0-9]$/.test(c.value) ? Number(c.value) : c.value === 'wild' || c.value === 'wild4' ? 50 : 20;
/** Rang: total points of a hand; lower is better */
export const rangHandPoints = (cards: Pick<RangCard, 'value'>[]): number => cards.reduce((n, c) => n + rangPoints(c), 0);

export interface GameConfig {
  /** registry games (GAME_CATALOG options): each game's own settings by GameOptionSpec.id; parseConfig keeps known ids and choices only (older apps don't send it) */
  opts?: Record<string, string | number | boolean>;
  /** Bluff (default) or Crazy 7; older apps don't send it */
  game: GameKind;
  decks: 1 | 2;
  bluffRule: BluffRule;
  stake: number;
  /** peeks per player per game (0 = off): secretly look at one card of the last play */
  peeks: number;
  /** coin games only: callers may bet coins on their bluff call */
  bets: boolean;
  /** 2 vs 2: exactly 4 players, partners sit opposite */
  teams: boolean;
  /** shared seats: people pair up, up to 2 per side, and either partner makes the side's moves (turn-based games only; not with 2v2 teams or cup matches). Default off */
  pairs: boolean;
  /** Crazy 7: cards dealt to each player */
  handSize: 5 | 7;
  /** Crazy 7: cards a player may pick in one turn (the first one is automatic when nothing matches) */
  maxPicks: number;
  /** Crazy 7: a 7 can be answered with another 7, passing a bigger pick on */
  stack7: boolean;
  /** Bluff: how well the bots play (older apps don't send it: expert) */
  botLevel: BotLevel;
  /** Bluff: the last player wears a silly badge until they win a game in this room (older apps don't send it: off) */
  saza: boolean;
  /** Bluff: no lie reveal when the game ends (older apps don't send it: off, so the lies are shown) */
  secretLies: boolean;
  /** both games: live voice for logged-in seated players (older apps don't send it: on) */
  voice: boolean;
  /** Bluff: a random rank is drawn at the deal and its cards are wild, backing up any claim (older apps don't send it: off) */
  kismat: boolean;
  /** Bluff: after the opener each claim is the same rank, one below or one above the last claim (older apps don't send it: off) */
  seedhi: boolean;
  /** both games: each turn has TURN_TIMER.turnSec; when it runs out the server plays a safe move (older apps don't send it: off) */
  turnTimer: boolean;
  /** turn timer: seconds a turn shows, one of TURN_SECONDS (older apps don't send it: 30) */
  turnSec: TurnSeconds;
  /** Crazy 7: power cards J (change suit), 8 (skip), A (reverse) and 2 (pick 2) (older apps don't send it: off) */
  c7Power: boolean;
  /** Rang: most cards picked in one turn while looking for one that fits, 1 to RANG_MAX_PICKS (older apps don't send it: 1) */
  rangPicks: number;
  /** Rang: a +2 may be answered with a +2 or +4, and a +4 with a +4; the next player picks the total (older apps don't send it: on) */
  rangStack: boolean;
  /** Rang: the player hit by a +4 may challenge it; played while holding the colour in play, its player picks 4 instead; played fairly, the challenger picks 6 (older apps don't send it: on) */
  rangChallenge: boolean;
  /** Rang: a 7 swaps hands with a player of your choice, a 0 passes every hand on in the direction of play (older apps don't send it: off) */
  rangSwap: boolean;
  /** Rang: a picked card that fits is played at once (a wild names the colour held most, a 7 swaps with the fewest cards) (older apps don't send it: off) */
  rangForce: boolean;
  /** Rang: cards dealt to each player, one of RANG_HAND_SIZES (older apps don't send it: 7) */
  rangHand: 5 | 7 | 10;
  /** Rang: cards picked for forgetting "last card", one of RANG_MISSED_PENALTIES (older apps don't send it: 2) */
  rangMissed: 1 | 2 | 4;
  /** Rang: game time in minutes (0 = no limit); when it runs out everyone is ranked by the points they hold, fewest first (older apps don't send it: 0) */
  rangTime: 0 | 3 | 5;
  /** Rang: put down 2 or more number cards of the same number in one go; the first must fit, the last one's colour is next (older apps don't send it: off) */
  rangDoubles: boolean;
  /** Bluff: Card Shields per player per game (0 = off): a shielded play of up to SHIELD_MAX_CARDS can't be called or peeked (older apps don't send it: 0) */
  shields: number;
}

/** one lie nobody caught, turned face-up when the game ends */
export interface LieReveal {
  playerId: string;
  /** what they said: as many of this rank as there are cards */
  rank: Rank;
  /** what they really put down, in tap order */
  cards: Card[];
  /** someone called it, but the card turned over was real */
  survivedCall: boolean;
  /** 🔒 under a Card Shield: nobody could call it */
  shielded?: boolean;
}

/** one play in the game-over reveal: what was said and the real cards */
export interface PlayReveal {
  rank: Rank;
  /** in tap order */
  cards: Card[];
  /** someone called it */
  called: boolean;
  /** the call turned over a fake */
  caught: boolean;
}

/** game over with the lie reveal on: every play one player made, in order, and the cards they still held */
export interface PlayerPlays {
  plays: PlayReveal[];
  hand: Card[];
}

/** Bluff's lie reveal at game over: the boldest lies that got away, and how much each player lied */
export interface LieRecap {
  /** the boldest uncaught lies, most fake cards first (a few at most) */
  lies: LieReveal[];
  /** every lie that got away, including those not listed */
  uncaught: number;
  /** each player's name, plays, lies and lies caught this game, in seat order (named even after leaving the room) */
  players: { playerId: string; name: string; plays: number; lies: number; caught: number }[];
}

/** Saza for the loser: the badges the winner picks from (the loser gets one at random first) */
export const SAZA_BADGES = [
  { id: 'joker', name: 'Joker', emoji: '🤡' },
  { id: 'murga', name: 'Murga', emoji: '🐔' },
  { id: 'kachua', name: 'Kachua', emoji: '🐢' },
  { id: 'aloo', name: 'Aloo', emoji: '🥔' },
  { id: 'bandar', name: 'Bandar', emoji: '🐒' },
  { id: 'mirchi', name: 'Mirchi', emoji: '🌶️' },
] as const;

export type SazaBadge = (typeof SAZA_BADGES)[number]['id'];

/** the catalog entry for a saza id, or null */
export const sazaOf = (id: string | null | undefined) => SAZA_BADGES.find((b) => b.id === id) ?? null;

/** one move at a Rang table, for seat labels and animations */
export interface RangMove {
  /** goes up by one with every move */
  id: number;
  kind: 'play' | 'pick' | 'penalty' | 'pass' | 'call' | 'missed' | 'shuffle' | 'challenge';
  playerId: string | null;
  /** the card played */
  card: RangCard | null;
  /** cards picked */
  count: number;
  /** play: the colour named with a wild; null otherwise */
  color?: RangColor | null;
  /** play with doubles: every card put down, in order (the last one is on top) */
  cards?: RangCard[];
  /** play: Force play put down the card just picked */
  forced?: boolean;
  /** play: the player skipped, or swapped with (7-0); challenge: who played the +4 */
  targetId?: string | null;
  /** challenge: the +4 was played while holding the colour in play */
  guilty?: boolean;
}

/** the Rang table as one seat sees it */
export interface RangView {
  /** my cards (RoomView.hand stays empty in Rang) */
  hand: RangCard[];
  top: RangCard | null;
  /** a few cards under the top, oldest first */
  under: RangCard[];
  /** the colour to match: the top card's, or the one named with a wild */
  color: RangColor | null;
  pileCount: number;
  deckCount: number;
  /** 1 clockwise (seat order), -1 after a Reverse */
  dir: 1 | -1;
  /** cards the player on turn must pick because of +2 / +4 (0 = none) */
  penalty: number;
  /** the +2/+4 cards that make up the penalty, oldest first (e.g. [2, 2, 4, 4] for 12) */
  chain: number[];
  /** game time on: ms left when this view was made; null with no limit */
  msLeft: number | null;
  /** the game ended because its time ran out */
  timedOut: boolean;
  /** cards the player on turn has picked this turn, and the most allowed (config.rangPicks) */
  picks: number;
  maxPicks: number;
  /** my cards that can go on the pile now; empty when it isn't my turn */
  playable: string[];
  canPick: boolean;
  canPass: boolean;
  canCall: boolean;
  /** I was hit by a single +4 and may challenge it */
  canChallenge: boolean;
  /** cards I picked this turn */
  picked: string[];
  called: string[];
  missed: string[];
  atRisk: string | null;
  last: RangMove | null;
  /** goes up by one each time a turn starts */
  turn: number;
  /** something automatic is about to happen to the player on turn */
  auto: boolean;
  /** who put the top card down; null for the starting card */
  topBy: string | null;
  /** people without a seat see every hand; null for seated players */
  watch: Record<string, RangCard[]> | null;
  /** 2v2: my partner's cards (only ever sent to their partner); null otherwise. Older servers don't send it */
  partner?: RangCard[] | null;
}

/** one move at a Crazy 7 table, for seat labels and animations */
export interface Crazy7Move {
  /** goes up by one with every move */
  id: number;
  kind: 'play' | 'pick' | 'penalty' | 'pass' | 'call' | 'missed' | 'shuffle';
  playerId: string | null;
  /** the card played */
  card: Card | null;
  /** cards picked */
  count: number;
}

/** the Crazy 7 part of a room view; everything here is public except the my-turn fields */
export interface Crazy7View {
  /** top card of the pile: the next card must match its suit or number */
  top: Card | null;
  /** a few cards under the top, oldest first */
  under: Card[];
  pileCount: number;
  deckCount: number;
  /** cards the player on turn must pick because of 7s (0 = none) */
  penalty: number;
  /** cards the player on turn has picked this turn */
  picks: number;
  /** my cards that can go on the pile now; empty when it isn't my turn */
  playable: string[];
  /** I may pick a card now (or take the 7 penalty) */
  canPick: boolean;
  /** I may end my turn now (only after picking) */
  canPass: boolean;
  /** I may say "last card" now */
  canCall: boolean;
  /** cards I picked this turn */
  picked: string[];
  /** players who said "last card" */
  called: string[];
  /** players who forgot: they pick 1 and miss their next turn */
  missed: string[];
  /** went down to one card without saying it; still time to say it */
  atRisk: string | null;
  last: Crazy7Move | null;
  /** goes up by one each time a turn starts, even when the same player gets it again */
  turn: number;
  /** something automatic is about to happen to the player on turn (a pick when nothing matches, a pass, a penalty) */
  auto: boolean;
  /** who put the top card down; null for the starting card */
  topBy: string | null;
  /** power cards: the suit named with a J, which the next card must follow; null otherwise */
  wish: Suit | null;
  /** power cards: 1 in seat order, -1 after an A */
  dir: 1 | -1;
}

export type Phase = 'lobby' | 'playing' | 'over';

/** host's "get ready" buzz: once every this many ms (room:nudge → room:nudged to everyone not ready) */
export const NUDGE_COOLDOWN_MS = 10_000;

export const REACTIONS = ['😂', '🤥', '👀', '🔥', '😱', '👏', '🤡', '😎'] as const;

export const QUICK_MESSAGES = [
  'Bluff hai! 🤥',
  'Sach bol raha hoon 😇',
  'Pakka? 🤨',
  'Jaldi chal bhai! ⏰',
  'Chehra bata raha hai, jhooth hai 👀',
  'Itne saare? Pakka jhooth 🤣',
  'Mujhe sab pata hai 🧐',
  'Main toh seedha-saadha hoon 😇',
  'Nice try 😏',
  'Ab tu gaya 😈',
  'Bhai tu toh gaya kaam se 💀',
  'Bach gaya! 😅',
  'Trust me 😉',
  'Soch le, phir mat bolna 😏',
  'Chal jhooth mat bol 🙄',
  'Sab mile hue hain kya? 🕵️',
  'Kya chaal hai! 🔥',
  'Aaj meri raat hai 😎',
  'Patte dekh ke rona aa gaya 😭',
  'Kismat kharab hai yaar 🤦',
  'Hasna mana hai 🤐',
  'Sorry yaar 🙏',
  'Bas kar bhai 😂',
  'Chai break? ☕',
  'Ek aur round! 🔁',
  'GG 🎉',
] as const;

/** Ludo's own emoji and quick lines (LUDO_CHAT); spoken aloud at the table */
export const LUDO_REACTIONS = ['🎲', '🥺', '😈', '😭', '🙏', '🔥', '😂', '👏'] as const;
export const LUDO_QUICK_MESSAGES = [
  'Please mera goti mat kaato 🥺',
  "Please don't cut my goti 🥺",
  'Six de do bhagwan 🙏',
  'Bas ek six chahiye 🤞',
  'Chakka! 🎲',
  'Kaat diya! 😈',
  'Sorry, kaatna pada 😅',
  'Hehe, phir se kaat diya 😜',
  'Arre yaar, mera goti! 😭',
  'Dosti mein kaat diya? 💔',
  'Bach ke rehna 👀',
  'Agli baari tu gaya 😏',
  'Main safe hoon 😎',
  'Ghar pahunch gaya 🏠',
  'Bas ek ghar aur! 🏁',
  'Kya kismat hai! 🍀',
  'Jaldi roll karo ⏰',
  'Nice move! 👏',
  'Team up karein? 🤝',
  'Main jeet raha hoon 🏆',
  'GG 🎉',
  'Ek aur game! 🔁',
] as const;

/** how a spoken line should feel: the app bends pitch and speed to match */
export type VoiceMood = 'plead' | 'sad' | 'happy' | 'excited' | 'cheeky' | 'calm';
/** what the voice says for each LUDO_QUICK_MESSAGES line (same order): Hindi lines in Devanagari so a Hindi voice reads them naturally */
export const LUDO_QUICK_VOICE: readonly QuickLine[] = [
  { say: 'प्लीज़, मेरी गोटी मत काटो ना!', lang: 'hi', mood: 'plead' },
  { say: "Please don't cut my goti!", lang: 'en', mood: 'plead' },
  { say: 'छक्का दे दो भगवान!', lang: 'hi', mood: 'plead' },
  { say: 'बस एक छक्का चाहिए!', lang: 'hi', mood: 'plead' },
  { say: 'छक्का!', lang: 'hi', mood: 'excited' },
  { say: 'काट दिया!', lang: 'hi', mood: 'cheeky' },
  { say: 'सॉरी, काटना पड़ा!', lang: 'hi', mood: 'cheeky' },
  { say: 'हीहीही, फिर से काट दिया!', lang: 'hi', mood: 'cheeky' },
  { say: 'अरे यार, मेरी गोटी!', lang: 'hi', mood: 'sad' },
  { say: 'दोस्ती में काट दिया?', lang: 'hi', mood: 'sad' },
  { say: 'बच के रहना!', lang: 'hi', mood: 'cheeky' },
  { say: 'अगली बारी तू गया!', lang: 'hi', mood: 'cheeky' },
  { say: 'मैं सेफ़ हूँ!', lang: 'hi', mood: 'happy' },
  { say: 'घर पहुँच गया!', lang: 'hi', mood: 'excited' },
  { say: 'बस एक घर और!', lang: 'hi', mood: 'excited' },
  { say: 'क्या किस्मत है!', lang: 'hi', mood: 'happy' },
  { say: 'जल्दी रोल करो ना!', lang: 'hi', mood: 'calm' },
  { say: 'नाइस मूव!', lang: 'hi', mood: 'happy' },
  { say: 'टीम अप करें?', lang: 'hi', mood: 'calm' },
  { say: 'मैं जीत रहा हूँ!', lang: 'hi', mood: 'excited' },
  { say: 'जी जी! अच्छा खेले!', lang: 'hi', mood: 'happy' },
  { say: 'एक और गेम!', lang: 'hi', mood: 'excited' },
];

/** one spoken quick line: the words the voice reads, its language and how it should feel */
export interface QuickLine {
  say: string;
  lang: 'hi' | 'en';
  mood: VoiceMood;
}

/** a table's emoji and quick lines; voice (same order as messages) where the lines are spoken aloud */
export interface ChatSet {
  reactions: readonly string[];
  messages: readonly string[];
  voice?: readonly QuickLine[];
}

/** builds a spoken set from [line, words to say, mood] rows; Devanagari words are read in Hindi */
function spokenSet(reactions: readonly string[], rows: readonly (readonly [string, string, VoiceMood])[]): ChatSet {
  return {
    reactions,
    messages: rows.map((r) => r[0]),
    voice: rows.map(([, say, mood]) => ({ say, lang: /[ऀ-ॿ]/.test(say) ? 'hi' : 'en', mood })),
  };
}

/** Bluff: the shared lists, unchanged */
export const BLUFF_CHAT: ChatSet = { reactions: REACTIONS, messages: QUICK_MESSAGES };

/** Ludo: its own lists and voice, unchanged */
export const LUDO_CHAT: ChatSet = { reactions: LUDO_REACTIONS, messages: LUDO_QUICK_MESSAGES, voice: LUDO_QUICK_VOICE };

export const SNAKES_CHAT: ChatSet = spokenSet(
  ['🎲', '🐍', '🪜', '😱', '😭', '🙏', '😂', '👏'],
  [
    ['Seedhi mil gayi! 🪜', 'सीढ़ी मिल गई!', 'excited'],
    ['Saanp ne kaat liya 🐍', 'साँप ने काट लिया!', 'sad'],
    ['Phir se saanp! 😭', 'फिर से साँप!', 'sad'],
    ['Saanp se bach gaya 😅', 'साँप से बच गया!', 'happy'],
    ['Seedhi de do bhagwan 🙏', 'सीढ़ी दे दो भगवान!', 'plead'],
    ['Chakka chahiye 🤞', 'छक्का चाहिए!', 'plead'],
    ['Bas 100 tak pahunchna hai 💯', 'बस सौ तक पहुँचना है!', 'calm'],
    ['99 pe saanp? Sach mein? 😱', 'निन्यानवे पे साँप? सच में?', 'sad'],
    ['Upar se seedha neeche 📉', 'ऊपर से सीधा नीचे!', 'sad'],
    ['Haha, neeche bhej diya 😈', 'हाहा, नीचे भेज दिया!', 'cheeky'],
    ['Mujhe kyun neeche bheja? 😭', 'मुझे क्यों नीचे भेजा?', 'sad'],
    ['Bach ke, saanp aa raha hai 👀', 'बच के, साँप आ रहा है!', 'cheeky'],
    ['Saanp mera dost hai 😎', 'साँप मेरा दोस्त है!', 'cheeky'],
    ['Ek seedhi aur, phir jeet 🏁', 'एक सीढ़ी और, फिर जीत!', 'excited'],
    ['Kya kismat hai! 🍀', 'क्या किस्मत है!', 'happy'],
    ['Jaldi roll karo ⏰', 'जल्दी रोल करो ना!', 'calm'],
    ['Nice roll! 👏', 'Nice roll!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const RMCS_CHAT: ChatSet = spokenSet(
  ['👑', '🧠', '🕵️', '👮', '😇', '😱', '😂', '👏'],
  [
    ['Main Raja hoon 👑', 'मैं राजा हूँ!', 'excited'],
    ['Is baar Raja main 🤞', 'इस बार राजा मैं!', 'plead'],
    ['Raja ka hukum hai 📜', 'राजा का हुक्म है!', 'calm'],
    ['Mantri ji, soch ke 🧠', 'मंत्री जी, सोच के!', 'calm'],
    ['Chor kaun hai? 🕵️', 'चोर कौन है?', 'cheeky'],
    ['Pakad liya! 👮', 'पकड़ लिया!', 'excited'],
    ['Galat pakda! 😂', 'ग़लत पकड़ा!', 'cheeky'],
    ['Main Chor nahi hoon 😇', 'मैं चोर नहीं हूँ!', 'plead'],
    ['Chor bach gaya 😅', 'चोर बच गया!', 'happy'],
    ['Chehra dekh, Chor wahi hai 👀', 'चेहरा देख, चोर वही है!', 'cheeky'],
    ['Sipahi hazir hai 🫡', 'सिपाही हाज़िर है!', 'happy'],
    ['Mantri fail ho gaya 🤦', 'मंत्री फ़ेल हो गया!', 'sad'],
    ['Phir se Chor mila 😭', 'फिर से चोर मिला!', 'sad'],
    ['Kya acting hai! 🎭', 'क्या एक्टिंग है!', 'happy'],
    ['Chit kholo jaldi ⏰', 'चिट खोलो जल्दी!', 'calm'],
    ['Points dekh lo 💰', 'पॉइंट्स देख लो!', 'cheeky'],
    ['Main jeet raha hoon 🏆', 'मैं जीत रहा हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const DARTS_CHAT: ChatSet = spokenSet(
  ['🎯', '🔥', '😱', '😭', '💪', '🙏', '😂', '👏'],
  [
    ['Bull! 🎯', 'Bull!', 'excited'],
    ['Treble twenty! 🔥', 'Treble twenty!', 'excited'],
    ['180! 🤯', 'One hundred and eighty!', 'excited'],
    ['Checkout! ✅', 'चेकआउट!', 'excited'],
    ['Bas double chahiye 🙏', 'बस डबल चाहिए!', 'plead'],
    ['Bust ho gaya 😭', 'बस्ट हो गया!', 'sad'],
    ['Haath kaanp gaya 🫨', 'हाथ काँप गया!', 'sad'],
    ['Seedha nishana 💪', 'सीधा निशाना!', 'happy'],
    ['Aim pakka tha 😎', 'एम पक्का था!', 'cheeky'],
    ['Board pe toh maaro 😂', 'बोर्ड पे तो मारो!', 'cheeky'],
    ['Deewar pe maara kya? 🧱', 'दीवार पे मारा क्या?', 'cheeky'],
    ['Score dekh ke dar lag raha hai 😱', 'स्कोर देख के डर लग रहा है!', 'cheeky'],
    ['Ek aur dart, ek aur chance 🤞', 'एक और डार्ट, एक और चांस!', 'calm'],
    ['Jaldi phenko ⏰', 'जल्दी फेंको!', 'calm'],
    ['Nice throw! 👏', 'Nice throw!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const DOTS_CHAT: ChatSet = spokenSet(
  ['📦', '✏️', '😈', '😭', '🧠', '😬', '😂', '👏'],
  [
    ['Box mera! 📦', 'बॉक्स मेरा!', 'excited'],
    ['Ek aur box! ➕', 'एक और बॉक्स!', 'happy'],
    ['Saare box mere 😎', 'सारे बॉक्स मेरे!', 'excited'],
    ['Chain de di, thanks 😈', 'चेन दे दी, थैंक्स!', 'cheeky'],
    ['Arre, chain de di 😭', 'अरे, चेन दे दी!', 'sad'],
    ['Lambi chain aa rahi hai 👀', 'लंबी चेन आ रही है!', 'cheeky'],
    ['Teesri line mat lagana 🙅', 'तीसरी लाइन मत लगाना!', 'plead'],
    ['Safe line khatam 😬', 'सेफ़ लाइन ख़त्म!', 'sad'],
    ['Trap bichha diya 🪤', 'जाल बिछा दिया!', 'cheeky'],
    ['Soch ke line kheench ✏️', 'सोच के लाइन खींच!', 'calm'],
    ['Dimaag lagao 🧠', 'दिमाग़ लगाओ!', 'calm'],
    ['Kya chaal hai! 🔥', 'क्या चाल है!', 'happy'],
    ['Jaldi line lagao ⏰', 'जल्दी लाइन लगाओ!', 'calm'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const COLORWAR_CHAT: ChatSet = spokenSet(
  ['🎨', '💥', '😈', '😭', '🔥', '😱', '😂', '👏'],
  [
    ['Burst! 💥', 'बर्स्ट!', 'excited'],
    ['Chain reaction! 🔥', 'Chain reaction!', 'excited'],
    ['Abhi phatega 💣', 'अभी फटेगा!', 'cheeky'],
    ['Mera rang chha gaya 🎨', 'मेरा रंग छा गया!', 'excited'],
    ['Mera rang mat lo 🥺', 'मेरा रंग मत लो ना!', 'plead'],
    ['Rang badal gaya 😱', 'रंग बदल गया!', 'sad'],
    ['Poora board mera 😎', 'पूरा बोर्ड मेरा!', 'cheeky'],
    ['Saaf kar diya 🧹', 'साफ़ कर दिया!', 'cheeky'],
    ['Arre, sab gaya 😭', 'अरे, सब गया!', 'sad'],
    ['Bas ek dot bacha hai 😬', 'बस एक डॉट बचा है!', 'sad'],
    ['Wapas aa gaya 💪', 'वापस आ गया!', 'happy'],
    ['Kone se shuru 🧠', 'कोने से शुरू!', 'calm'],
    ['Jaldi tap karo ⏰', 'जल्दी टैप करो!', 'calm'],
    ['Nice burst! 👏', 'Nice burst!', 'happy'],
    ['Main jeet raha hoon 🏆', 'मैं जीत रहा हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const FRUIT_CHAT: ChatSet = spokenSet(
  ['🍉', '⚔️', '🧲', '😱', '😭', '🔥', '😂', '👏'],
  [
    ['Kaat diya! 🍉', 'काट दिया!', 'excited'],
    ['Pehle maine kaata 😎', 'पहले मैंने काटा!', 'cheeky'],
    ['Talwar tez hai ⚔️', 'तलवार तेज़ है!', 'cheeky'],
    ['Talwar phisal gayi 🤦', 'तलवार फिसल गई!', 'sad'],
    ['Magnet se bacho 🧲', 'मैग्नेट से बचो!', 'calm'],
    ['Magnet laga, haath dheema 🐢', 'मैग्नेट लगा, हाथ धीमा!', 'sad'],
    ['Bas ek pal late 😭', 'बस एक पल लेट!', 'sad'],
    ['Galat waqt pe chala diya 😅', 'ग़लत वक़्त पे चला दिया!', 'sad'],
    ['Ruko, ruko... ab! ⏳', 'रुको, रुको... अब!', 'calm'],
    ['Aankh mat jhapkana 👀', 'आँख मत झपकाना!', 'cheeky'],
    ['Kya reflex hai! 🔥', 'क्या रिफ़्लेक्स है!', 'happy'],
    ['Fruit salad bana diya 🥗', 'फ्रूट सलाद बना दिया!', 'cheeky'],
    ['Nice slice! 👏', 'Nice slice!', 'happy'],
    ['Main jeet raha hoon 🏆', 'मैं जीत रहा हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const SPRINT_CHAT: ChatSet = spokenSet(
  ['🏎️', '💨', '🛢️', '🚧', '😱', '😂', '🏁', '👏'],
  [
    ['Full speed! 💨', 'पूरी रफ़्तार!', 'excited'],
    ['Raasta chhodo! 🏎️', 'रास्ता छोड़ो!', 'cheeky'],
    ['Tel pe phisal gaya 🛢️', 'तेल पे फिसल गया!', 'sad'],
    ['Gaddha dikha nahi 😭', 'गड्ढा दिखा नहीं!', 'sad'],
    ['Cone uda diya 🚧', 'कोन उड़ा दिया!', 'cheeky'],
    ['Pakad ke dikhao! 😎', 'पकड़ के दिखाओ!', 'cheeky'],
    ['Bas thoda aur! 🏁', 'बस थोड़ा और!', 'excited'],
    ['Kya race thi! 🔥', 'क्या रेस थी!', 'happy'],
    ['Power bacha ke rakho ⚡', 'पावर बचा के रखो!', 'calm'],
    ['Lane badlo! ↕️', 'लेन बदलो!', 'excited'],
    ['Main aage hoon! 😎', 'मैं आगे हूँ!', 'cheeky'],
    ['Peeche se aa raha hoon 👀', 'पीछे से आ रहा हूँ!', 'cheeky'],
    ['Finish line dikh gayi! 🏁', 'फ़िनिश लाइन दिख गई!', 'excited'],
    ['Aaj toh jeet pakki 💪', 'आज तो जीत पक्की!', 'cheeky'],
    ['Bahut tez ho tum! 👏', 'बहुत तेज़ हो तुम!', 'happy'],
    ['Ek galti, sab khatam 😭', 'एक ग़लती, सब ख़त्म!', 'sad'],
    ['GG 🎉', 'जी जी! अच्छी रेस!', 'happy'],
    ['Ek aur game! 🔁', 'एक और रेस!', 'excited'],
  ],
);

export const SPIKES_CHAT: ChatSet = spokenSet(
  ['📦', '🏃', '😱', '😅', '💀', '🛡️', '😂', '👏'],
  [
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Spikes aa rahe hain! 😱', 'स्पाइक्स आ रहे हैं!', 'excited'],
    ['Bhaago! 🏃', 'भागो!', 'excited'],
    ['Crate ke peeche chhupo 📦', 'क्रेट के पीछे छुपो!', 'calm'],
    ['Mera crate hai, hato 😤', 'मेरा क्रेट है, हटो!', 'cheeky'],
    ['Deewar se door! 🧱', 'दीवार से दूर!', 'plead'],
    ['Beech mein raho 🎯', 'बीच में रहो!', 'calm'],
    ['Spike lag gaya 💀', 'स्पाइक लग गया!', 'sad'],
    ['Bas ek jaan bachi hai 💔', 'बस एक जान बची है!', 'sad'],
    ['Kone mein phans gaya 😭', 'कोने में फँस गया!', 'sad'],
    ['Shield mil gayi 🛡️', 'शील्ड मिल गई!', 'happy'],
    ['Kya bachav tha! 🔥', 'क्या बचाव था!', 'happy'],
    ['Aakhri tak tikunga 💪', 'आख़िरी तक टिकूँगा!', 'cheeky'],
    ['Agli baari tu gaya 😏', 'अगली बारी तू गया!', 'cheeky'],
    ['Nice dodge! 👏', 'Nice dodge!', 'happy'],
    ['Main jeet raha hoon 🏆', 'मैं जीत रहा हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const CHESS_CHAT: ChatSet = spokenSet(
  ['♟️', '♛', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['Check! ♚', 'चेक!', 'excited'],
    ['Checkmate! 🏁', 'चेकमेट!', 'excited'],
    ['Wazir gaya 😭', 'वज़ीर गया!', 'sad'],
    ['Free ka mohra, thanks 😈', 'फ्री का मोहरा, थैंक्स!', 'cheeky'],
    ['Kya chaal hai! 🔥', 'क्या चाल है!', 'happy'],
    ['Yeh nahi socha tha 😱', 'यह नहीं सोचा था!', 'sad'],
    ['Soch ke chalo 🤔', 'सोच के चलो!', 'calm'],
    ['Ghoda aa raha hai 🐴', 'घोड़ा आ रहा है!', 'cheeky'],
    ['Raja bachao 👑', 'राजा बचाओ!', 'plead'],
    ['Draw kar lein? 🤝', 'ड्रॉ कर लें?', 'calm'],
    ['Time kam hai ⏰', 'टाइम कम है!', 'plead'],
    ['Jaldi chalo ⏰', 'जल्दी चलो ना!', 'calm'],
    ['Opening yaad hai 📖', 'ओपनिंग याद है!', 'cheeky'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const CARROM_CHAT: ChatSet = spokenSet(
  ['⚪', '⚫', '🔴', '🎯', '😱', '😭', '😂', '👏'],
  [
    ['Seedha pocket mein! 🎯', 'सीधा पॉकेट में!', 'excited'],
    ['Queen meri! 👑', 'क्वीन मेरी!', 'excited'],
    ['Queen cover karo! 🔴', 'क्वीन कवर करो!', 'plead'],
    ['Cover ho gayi 😎', 'कवर हो गई!', 'happy'],
    ['Queen wapas chali gayi 😭', 'क्वीन वापस चली गई!', 'sad'],
    ['Striker andar gaya 🤦', 'स्ट्राइकर अंदर गया!', 'sad'],
    ['Foul! 🚫', 'फ़ाउल!', 'cheeky'],
    ['Kya cut maara! 🔥', 'क्या कट मारा!', 'happy'],
    ['Rebound se gaya 😮', 'रिबाउंड से गया!', 'excited'],
    ['Halka haath rakho 🤏', 'हल्का हाथ रखो!', 'calm'],
    ['Zor se maaro 💪', 'ज़ोर से मारो!', 'cheeky'],
    ['Mera coin mat giraao 🥺', 'मेरा कोइन मत गिराओ!', 'plead'],
    ['Thanks for the coin 😈', 'कोइन के लिए थैंक्स!', 'cheeky'],
    ['Partner, sambhal lo 🤝', 'पार्टनर, संभाल लो!', 'plead'],
    ['Jaldi maaro ⏰', 'जल्दी मारो!', 'calm'],
    ['Nice shot! 👏', 'Nice shot!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const BOMB_CHAT: ChatSet = spokenSet(
  ['💣', '🔥', '💥', '😱', '😅', '🧠', '😂', '👏'],
  [
    ['Le, pakad! 💣', 'ले, पकड़!', 'cheeky'],
    ['Bomb mere paas mat bhejo 🙏', 'बम मेरे पास मत भेजो!', 'plead'],
    ['Jaldi, jaldi! ⏰', 'जल्दी, जल्दी!', 'excited'],
    ['Phatne wala hai! 😱', 'फटने वाला है!', 'excited'],
    ['BOOM! 💥', 'बूम!', 'excited'],
    ['Mere haath mein phat gaya 😭', 'मेरे हाथ में फट गया!', 'sad'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Galat button daba diya 🤦', 'ग़लत बटन दबा दिया!', 'sad'],
    ['Dimaag tez hai 🧠', 'दिमाग़ तेज़ है!', 'cheeky'],
    ['Itna aasaan sawaal? 😏', 'इतना आसान सवाल?', 'cheeky'],
    ['Dhuaan nikal raha hai 🔥', 'धुआँ निकल रहा है!', 'calm'],
    ['Bas ek dil bacha hai 💔', 'बस एक दिल बचा है!', 'sad'],
    ['Aakhri tak tikunga 💪', 'आख़िरी तक टिकूँगा!', 'cheeky'],
    ['Kya speed hai! ⚡', 'क्या स्पीड है!', 'happy'],
    ['Nice pass! 👏', 'Nice pass!', 'happy'],
    ['Main jeet raha hoon 🏆', 'मैं जीत रहा हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const SEABATTLE_CHAT: ChatSet = spokenSet(
  ['🚢', '💥', '🌊', '🎯', '😱', '😭', '😂', '👏'],
  [
    ['Hit! 💥', 'हिट!', 'excited'],
    ['Dooba diya! 🚢', 'डुबा दिया!', 'excited'],
    ['Paani mein gaya 🌊', 'पानी में गया!', 'cheeky'],
    ['Mera jahaaz! 😭', 'मेरा जहाज़!', 'sad'],
    ['Mujhe mat maaro 🙏', 'मुझे मत मारो!', 'plead'],
    ['Radar on 📡', 'रडार ऑन!', 'calm'],
    ['Torpedo chhoda! 🚀', 'टॉरपीडो छोड़ा!', 'excited'],
    ['Teen gole ek saath 💣', 'तीन गोले एक साथ!', 'excited'],
    ['Pata chal gaya kahaan ho 👀', 'पता चल गया कहाँ हो!', 'cheeky'],
    ['Mera bedaa chhupa hai 😎', 'मेरा बेड़ा छुपा है!', 'cheeky'],
    ['Bas ek jahaaz bacha 😬', 'बस एक जहाज़ बचा!', 'sad'],
    ['Seedha nishana 🎯', 'सीधा निशाना!', 'happy'],
    ['Soch ke chalao 🧠', 'सोच के चलाओ!', 'calm'],
    ['Jaldi fire karo ⏰', 'जल्दी फ़ायर करो!', 'calm'],
    ['Nice shot! 👏', 'Nice shot!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const GOMOKU_CHAT: ChatSet = spokenSet(
  ['⚫', '⚪', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['Paanch ho gaye! 🏆', 'पाँच हो गए!', 'excited'],
    ['Chaar khule hain 😱', 'चार खुले हैं!', 'excited'],
    ['Rok diya! 🛑', 'रोक दिया!', 'cheeky'],
    ['Teen ki line ban rahi hai 👀', 'तीन की लाइन बन रही है!', 'calm'],
    ['Mera raasta mat roko 🙏', 'मेरा रास्ता मत रोको!', 'plead'],
    ['Kahin se bhi aa jaaunga 😎', 'कहीं से भी आ जाऊँगा!', 'cheeky'],
    ['Do taraf se khatra 🔥', 'दो तरफ़ से ख़तरा!', 'excited'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Tirchhi line! ↗️', 'तिरछी लाइन!', 'happy'],
    ['Soch ke rakho 🧠', 'सोच के रखो!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Kis ko rokun? 🤔', 'किस को रोकूँ?', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const UTTT_CHAT: ChatSet = spokenSet(
  ['❌', '⭕', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['Yeh board mera! ❌', 'यह बोर्ड मेरा!', 'excited'],
    ['Wahan mat bhejo 🙏', 'वहाँ मत भेजो!', 'plead'],
    ['Free move mil gaya 😎', 'फ़्री मूव मिल गया!', 'happy'],
    ['Free move mat do 🤦', 'फ़्री मूव मत दो!', 'calm'],
    ['Wahin bhej diya 😈', 'वहीं भेज दिया!', 'cheeky'],
    ['Bade board pe line 🔥', 'बड़े बोर्ड पे लाइन!', 'excited'],
    ['Beech wala board chahiye 🎯', 'बीच वाला बोर्ड चाहिए!', 'calm'],
    ['Board bhar gaya, kisi ka nahi 😮', 'बोर्ड भर गया, किसी का नहीं!', 'calm'],
    ['Yeh chaal nahi dekhi 😭', 'यह चाल नहीं देखी!', 'sad'],
    ['Do board aur 👀', 'दो बोर्ड और!', 'cheeky'],
    ['Soch ke chalo 🧠', 'सोच के चलो!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const WORDHUNT_CHAT: ChatSet = spokenSet(
  ['🔤', '📖', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['Lamba word mila! 🔥', 'लंबा वर्ड मिला!', 'excited'],
    ['Sirf mere paas hai 😎', 'सिर्फ़ मेरे पास है!', 'cheeky'],
    ['Yeh word hota hai? 🤔', 'यह वर्ड होता है?', 'calm'],
    ['Dictionary dekho 📖', 'डिक्शनरी देखो!', 'cheeky'],
    ['Ek bhi nahi mil raha 😭', 'एक भी नहीं मिल रहा!', 'sad'],
    ['Kitne words ho gaye? 👀', 'कितने वर्ड्स हो गए?', 'calm'],
    ['Q kahan lagaun? 😅', 'क्यू कहाँ लगाऊँ?', 'plead'],
    ['Kya grid hai! 😱', 'क्या ग्रिड है!', 'excited'],
    ['Wahi word mera bhi tha 😤', 'वही वर्ड मेरा भी था!', 'sad'],
    ['Aankhen khol ke dhundho 👁️', 'आँखें खोल के ढूँढो!', 'cheeky'],
    ['Time khatam hone wala hai ⏰', 'टाइम ख़त्म होने वाला है!', 'excited'],
    ['Thoda time aur do 🙏', 'थोड़ा टाइम और दो!', 'plead'],
    ['Spelling bhool gaya 🤦', 'स्पेलिंग भूल गया!', 'sad'],
    ['Word master! 🧠', 'वर्ड मास्टर!', 'happy'],
    ['Nice word! 👏', 'नाइस वर्ड!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

/** lines every mind game's chat set starts with; each game adds its own (sets stay separate objects per game) */
const MIND_BASE: readonly (readonly [string, string, VoiceMood])[] = [
  ['Soch ke chalo 🧠', 'सोच के चलो!', 'calm'],
  ['Yeh chaal pakki thi 😎', 'यह चाल पक्की थी!', 'cheeky'],
  ['Fas gaye! 😱', 'फँस गए!', 'excited'],
  ['Ab bachna mushkil 🔥', 'अब बचना मुश्किल!', 'cheeky'],
  ['Achhi chaal 👏', 'अच्छी चाल!', 'happy'],
  ['Jaldi karo 🙏', 'जल्दी करो!', 'plead'],
  ['Hisaab laga raha hoon 🤔', 'हिसाब लगा रहा हूँ...', 'calm'],
  ['Galti ho gayi 😭', 'ग़लती हो गई!', 'sad'],
  ['Chaal samajh gaya 👀', 'चाल समझ गया!', 'cheeky'],
  ['Pattern dikh gaya 🔍', 'पैटर्न दिख गया!', 'excited'],
  ['Bas ek chaal aur ☝️', 'बस एक चाल और!', 'calm'],
  ['Wah, dimaag! 🧠', 'वाह, दिमाग़!', 'happy'],
  ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
  ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
];
const mindSet = (reactions: readonly string[], own: readonly (readonly [string, string, VoiceMood])[]): ChatSet => spokenSet([...reactions], [...MIND_BASE, ...own]);

export const NIM_CHAT: ChatSet = mindSet(['🪙', '🧠', '🤔', '😎', '😱', '👏', '😂', '🙏'], [
  ['Aakhri sikka mera 🪙', 'आख़िरी सिक्का मेरा!', 'excited'],
  ['Ek dher khaali 🫙', 'एक ढेर ख़ाली!', 'calm'],
  ['XOR zero kar diya 😎', 'एक्स-ओ-आर ज़ीरो कर दिया!', 'cheeky'],
]);
export const WYTHOFF_CHAT: ChatSet = mindSet(['👑', '🪙', '🧠', '😎', '😱', '👏', '😂', '🙏'], [
  ['Dono se utha liya 👑', 'दोनों से उठा लिया!', 'cheeky'],
  ['Thanda khaana mila 🧊', 'ठंडा ख़ाना मिला!', 'calm'],
  ['Golden ratio! ✨', 'गोल्डन रेशियो!', 'excited'],
]);
export const FIBNIM_CHAT: ChatSet = mindSet(['🌀', '🔢', '🧠', '😎', '😱', '👏', '😂', '🙏'], [
  ['Dugna tak hi 🌀', 'दुगना तक ही!', 'calm'],
  ['Fibonacci yaad hai? 🔢', 'फ़िबोनाची याद है?', 'cheeky'],
  ['Kam liya, chaal hai 😏', 'कम लिया, चाल है!', 'cheeky'],
]);
export const GRUNDY_CHAT: ChatSet = mindSet(['✂️', '🪙', '🧠', '😎', '😱', '👏', '😂', '🙏'], [
  ['Barabar nahi chalega ✂️', 'बराबर नहीं चलेगा!', 'calm'],
  ['Do-do bach gaye 😅', 'दो-दो बच गए!', 'plead'],
  ['Ab koi split nahi 🔒', 'अब कोई स्प्लिट नहीं!', 'excited'],
]);
export const STAIRCASE_CHAT: ChatSet = mindSet(['🪜', '🪙', '🧠', '😎', '😱', '👏', '😂', '🙏'], [
  ['Neeche aao 🪜', 'नीचे आओ!', 'cheeky'],
  ['Seedhi saaf 🧹', 'सीढ़ी साफ़!', 'happy'],
  ['Odd steps dekho 👀', 'ऑड स्टेप देखो!', 'calm'],
]);
export const COINROW_CHAT: ChatSet = mindSet(['↔️', '🪙', '💰', '😎', '😱', '👏', '😂', '🙏'], [
  ['Kinaara mera ↔️', 'किनारा मेरा!', 'cheeky'],
  ['Bada sikka gaya 😭', 'बड़ा सिक्का गया!', 'sad'],
  ['Total dekho 💰', 'टोटल देखो!', 'excited'],
]);
export const STONEROW_CHAT: ChatSet = mindSet(['🪨', '📈', '💰', '😎', '😱', '👏', '😂', '🙏'], [
  ['Dugne tak lo 🪨', 'दुगने तक लो!', 'calm'],
  ['M badh gaya 📈', 'एम बढ़ गया!', 'excited'],
  ['Saare dher mere 😎', 'सारे ढेर मेरे!', 'cheeky'],
]);
export const CHOMP_CHAT: ChatSet = mindSet(['🍫', '☠️', '🧠', '😎', '😱', '👏', '😂', '🙏'], [
  ['Zeher tumhara ☠️', 'ज़हर तुम्हारा!', 'cheeky'],
  ['Ek bite aur 🍫', 'एक बाइट और!', 'happy'],
  ['Kona bacha lo 🙏', 'कोना बचा लो!', 'plead'],
]);
export const DOMINEERING_CHAT: ChatSet = mindSet(['🟦', '🟧', '🧠', '😎', '😱', '👏', '😂', '🙏'], [
  ['Jagah khatam 🟦', 'जगह ख़त्म!', 'excited'],
  ['Meri line mat roko 🙏', 'मेरी लाइन मत रोको!', 'plead'],
  ['Bas ek jagah bachi 😅', 'बस एक जगह बची!', 'calm'],
]);
export const AAINA_CHAT: ChatSet = mindSet(['🪞', '✨', '🔦', '😎', '😱', '🤔', '👏', '😂'], [
  ['Roshni meri! ✨', 'रोशनी मेरी!', 'excited'],
  ['Meri roshni mat todo 🙏', 'मेरी रोशनी मत तोड़ो!', 'plead'],
  ['Sheesha ghuma diya 🪞', 'शीशा घुमा दिया!', 'cheeky'],
  ['Ab dekho kamaal 🔦', 'अब देखो कमाल!', 'excited'],
]);
export const KHAZANA_CHAT: ChatSet = mindSet(['💰', '🗺️', '🚙', '🤔', '😎', '😱', '👏', '😂'], [
  ['Khazana mera! 💰', 'ख़ज़ाना मेरा!', 'excited'],
  ['Sach bolo 🙏', 'सच बोलो!', 'plead'],
  ['Tumhara tip samajh gaya 🤔', 'तुम्हारा टिप समझ गया!', 'calm'],
  ['Galat khoda! 😂', 'ग़लत खोदा!', 'cheeky'],
]);

export const BARSAAT_CHAT: ChatSet = mindSet(['🌧️', '💧', '⛰️', '🤔', '😎', '😱', '👏', '😂'], [
  ['Paani mera! 💧', 'पानी मेरा!', 'excited'],
  ['Meri ghaati mat chhedo 🙏', 'मेरी घाटी मत छेड़ो!', 'plead'],
  ['Baandh bandh gaya 🧱', 'बाँध बँध गया!', 'cheeky'],
  ['Barsaat aane do 🌧️', 'बरसात आने दो!', 'calm'],
]);
export const HADD_CHAT: ChatSet = mindSet(['🚩', '🏰', '⚔️', '🤔', '😎', '😱', '👏', '😂'], [
  ['Yeh zameen meri! 🚩', 'यह ज़मीन मेरी!', 'excited'],
  ['Meri hadd mein mat aao 🙏', 'मेरी हद में मत आओ!', 'plead'],
  ['Takra gaye! 💥', 'टकरा गए!', 'cheeky'],
  ['Pakki deewar 🏰', 'पक्की दीवार!', 'calm'],
]);
export const HAWA_CHAT: ChatSet = mindSet(['🎈', '🌬️', '🏘️', '🤔', '😎', '😱', '👏', '😂'], [
  ['Hawa mere saath hai 🌬️', 'हवा मेरे साथ है!', 'excited'],
  ['Mera gaon mat chheeno 🙏', 'मेरा गाँव मत छीनो!', 'plead'],
  ['Udd gaya balloon 😂', 'उड़ गया बैलून!', 'cheeky'],
  ['Upar chalo ⬆️', 'ऊपर चलो!', 'calm'],
]);
export const JHOOMAR_CHAT: ChatSet = mindSet(['📿', '✂️', '💎', '🤔', '😎', '😱', '👏', '😂'], [
  ['Sab gir gaya! ✂️', 'सब गिर गया!', 'excited'],
  ['Mera dhaaga mat kaato 🙏', 'मेरा धागा मत काटो!', 'plead'],
  ['Tokri bhar gayi 🧺', 'टोकरी भर गई!', 'cheeky'],
  ['Abhi latka hai 😅', 'अभी लटका है!', 'calm'],
]);
export const KHOTASIKKA_CHAT: ChatSet = mindSet(['⚖️', '🪙', '🕵️', '🤔', '😎', '😱', '👏', '😂'], [
  ['Pakad liya! 🕵️', 'पकड़ लिया!', 'excited'],
  ['Mera sikka asli hai 🙏', 'मेरा सिक्का असली है!', 'plead'],
  ['Kaanta jhuk gaya ⚖️', 'काँटा झुक गया!', 'calm'],
  ['Galat sikka chuna 😂', 'ग़लत सिक्का चुना!', 'cheeky'],
]);
export const BANDAR_CHAT: ChatSet = mindSet(['🐒', '🥭', '🍌', '🤔', '😎', '😱', '👏', '😂'], [
  ['Bandar aaya! 🐒', 'बंदर आया!', 'excited'],
  ['Bachao bachao 🙏', 'बचाओ बचाओ!', 'plead'],
  ['Kela le lo 🍌', 'केला ले लो!', 'cheeky'],
  ['Aam mere 🥭', 'आम मेरे!', 'calm'],
]);
export const MIRCHI_CHAT: ChatSet = mindSet(['🌶️', '⛏️', '🧺', '🤔', '😎', '😱', '👏', '😂'], [
  ['Mirchi lag gayi! 🌶️', 'मिर्ची लग गई!', 'excited'],
  ['Wahan mat khodo 🙏', 'वहाँ मत खोदो!', 'plead'],
  ['Fasal ghar pahunchi 🧺', 'फ़सल घर पहुँची!', 'calm'],
  ['Khaali haath? 😏', 'ख़ाली हाथ?', 'cheeky'],
]);
export const RAATBAZAAR_CHAT: ChatSet = mindSet(['🏮', '🛒', '🏃', '🤔', '😎', '😱', '👏', '😂'], [
  ['Dukaan khul gayi! 🏮', 'दुकान खुल गई!', 'excited'],
  ['Meri dukaan chhodo 🙏', 'मेरी दुकान छोड़ो!', 'plead'],
  ['Pehle pahuncha 🏃', 'पहले पहुँचा!', 'cheeky'],
  ['Waqt kam hai ⏰', 'वक़्त कम है!', 'calm'],
]);
export const HISSA_CHAT: ChatSet = mindSet(['🔪', '🥭', '🧺', '🤔', '😎', '😱', '👏', '😂'], [
  ['Mera hissa! 🧺', 'मेरा हिस्सा!', 'excited'],
  ['Barabar kaato 🙏', 'बराबर काटो!', 'plead'],
  ['Sabse achha tukda 😎', 'सबसे अच्छा टुकड़ा!', 'cheeky'],
  ['Bacha hua mera 🤷', 'बचा हुआ मेरा!', 'calm'],
]);
export const IMLI_CHAT: ChatSet = mindSet(['🫘', '🕳️', '🌰', '🤔', '😎', '😱', '👏', '😂'], [
  ['Saare daane mere! 🫘', 'सारे दाने मेरे!', 'excited'],
  ['Woh gaddha chhodo 🙏', 'वह गड्ढा छोड़ो!', 'plead'],
  ['Aakhri daana gira 😂', 'आख़िरी दाना गिरा!', 'cheeky'],
  ['Gin ke chalo 🤔', 'गिन के चलो!', 'calm'],
]);
export const DHOOP_CHAT: ChatSet = mindSet(['☀️', '🌥️', '🗼', '🤔', '😎', '😱', '👏', '😂'], [
  ['Dhoop meri! ☀️', 'धूप मेरी!', 'excited'],
  ['Chhaon mat daalo 🙏', 'छाँव मत डालो!', 'plead'],
  ['Tower bik gaya 💰', 'टावर बिक गया!', 'cheeky'],
  ['Shaam ho rahi hai 🌇', 'शाम हो रही है!', 'calm'],
]);
export const MELA_CHAT: ChatSet = mindSet(['🎪', '🍢', '🪙', '🤔', '😎', '😱', '👏', '😂'], [
  ['Meri dukaan lag gayi! 🎪', 'मेरी दुकान लग गई!', 'excited'],
  ['Thodi jagah do 🙏', 'थोड़ी जगह दो!', 'plead'],
  ['Raasta band 😏', 'रास्ता बंद!', 'cheeky'],
  ['Mela abhi baaki hai 🍢', 'मेला अभी बाक़ी है!', 'calm'],
]);

export const SIKKA_CHAT: ChatSet = spokenSet(
  ['🪙', '🟡', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['Line ban gayi! 🏆', 'लाइन बन गई!', 'excited'],
    ['Upar wala khaana mat do 🙏', 'ऊपर वाला खाना मत दो!', 'plead'],
    ['Rok diya! 🛑', 'रोक दिया!', 'cheeky'],
    ['Teen ho gaye 👀', 'तीन हो गए!', 'calm'],
    ['Do taraf se khatra 🔥', 'दो तरफ़ से ख़तरा!', 'excited'],
    ['Beech ka khaana mera 😎', 'बीच का खाना मेरा!', 'cheeky'],
    ['Tirchhi line! ↗️', 'तिरछी लाइन!', 'happy'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Sikka gira diya 🪙', 'सिक्का गिरा दिया!', 'calm'],
    ['Soch ke giraao 🧠', 'सोच के गिराओ!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Jodi zindabad 🤝', 'जोड़ी ज़िंदाबाद!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const GOTI_CHAT: ChatSet = spokenSet(
  ['⚪', '⚫', '👑', '🔥', '😱', '🤔', '😭', '👏'],
  [
    ['Kood gaya! 🦘', 'कूद गया!', 'excited'],
    ['Do ek saath! 🔥', 'दो एक साथ!', 'excited'],
    ['Raja ban gaya 👑', 'राजा बन गया!', 'happy'],
    ['Khaana padega 😈', 'खाना पड़ेगा!', 'cheeky'],
    ['Jaal bichha diya 🕸️', 'जाल बिछा दिया!', 'cheeky'],
    ['Meri goti mat khao 🙏', 'मेरी गोटी मत खाओ!', 'plead'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Peeche se bhi kaat sakte hain 👀', 'पीछे से भी काट सकते हैं!', 'calm'],
    ['Draw karein? 🤝', 'ड्रॉ करें?', 'calm'],
    ['Abhi nahi, khelte hain 😎', 'अभी नहीं, खेलते हैं!', 'cheeky'],
    ['Soch ke chalo 🧠', 'सोच के चलो!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const KANCHE_CHAT: ChatSet = spokenSet(
  ['🔮', '🟢', '🔥', '😱', '🤔', '😭', '😂', '🎁'],
  [
    ['Jam gaya! 🔒', 'जम गया!', 'excited'],
    ['Gift ke liye thanks 🎁', 'गिफ़्ट के लिए थैंक्स!', 'cheeky'],
    ['Arre, gift de diya 🤦', 'अरे, गिफ़्ट दे दिया!', 'sad'],
    ['Khatra! Mat jhukao 🙏', 'ख़तरा! मत झुकाओ!', 'plead'],
    ['Rasta band kar diya 🛑', 'रास्ता बंद कर दिया!', 'cheeky'],
    ['Kaunsi taraf jhukaun? 🤔', 'कौन सी तरफ़ झुकाऊँ?', 'calm'],
    ['Kanche lud gaye 😂', 'कंचे लुढ़क गए!', 'happy'],
    ['Do group ek saath! 🔥', 'दो ग्रुप एक साथ!', 'excited'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Aakhri chakkar! ⏳', 'आख़िरी चक्कर!', 'excited'],
    ['Soch ke jhukao 🧠', 'सोच के झुकाओ!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const BINGO_CHAT: ChatSet = spokenSet(
  ['🔢', '🎱', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['BINGO! 🎉', 'बिंगो!', 'excited'],
    ['Ek line aur 👀', 'एक लाइन और!', 'excited'],
    ['Mera number bolo 🙏', 'मेरा नंबर बोलो!', 'plead'],
    ['Yeh number kisne bola? 😭', 'यह नंबर किसने बोला?', 'sad'],
    ['Seedhi line ban gayi ➖', 'सीधी लाइन बन गई!', 'happy'],
    ['Tirchhi line! ↗️', 'तिरछी लाइन!', 'happy'],
    ['Sab kat gaye mere 😂', 'सब कट गए मेरे!', 'happy'],
    ['Grid jamaa li 😎', 'ग्रिड जमा ली!', 'cheeky'],
    ['Jaldi bolo ⏰', 'जल्दी बोलो!', 'calm'],
    ['Soch ke bolo 🧠', 'सोच के बोलो!', 'calm'],
    ['Kismat ka khel 🍀', 'किस्मत का खेल!', 'calm'],
    ['Bas ek number chahiye 😱', 'बस एक नंबर चाहिए!', 'excited'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice call! 👏', 'नाइस कॉल!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const NAVA_CHAT: ChatSet = spokenSet(
  ['⚪', '⚫', '🔥', '😱', '🤔', '😭', '😈', '👏'],
  [
    ['Teen ki line! 🔥', 'तीन की लाइन!', 'excited'],
    ['Goti utha li 😈', 'गोटी उठा ली!', 'cheeky'],
    ['Meri goti mat uthao 🙏', 'मेरी गोटी मत उठाओ!', 'plead'],
    ['Rasta band 🛑', 'रास्ता बंद!', 'cheeky'],
    ['Ab udne ka time ✈️', 'अब उड़ने का टाइम!', 'excited'],
    ['Do line ek saath! 😱', 'दो लाइन एक साथ!', 'excited'],
    ['Chakki chal rahi hai 🔄', 'चक्की चल रही है!', 'happy'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Soch ke chalo 🧠', 'सोच के चलो!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const RASTA_CHAT: ChatSet = spokenSet(
  ['🧱', '🏃', '🔥', '😱', '🤔', '😭', '😈', '👏'],
  [
    ['Deewar laga di 🧱', 'दीवार लगा दी!', 'cheeky'],
    ['Rasta mat roko 🙏', 'रास्ता मत रोको!', 'plead'],
    ['Lamba ghoomna padega 😂', 'लंबा घूमना पड़ेगा!', 'cheeky'],
    ['Kood gaya! 🦘', 'कूद गया!', 'excited'],
    ['Bas do kadam 🏁', 'बस दो कदम!', 'excited'],
    ['Deewarein khatam 😭', 'दीवारें ख़त्म!', 'sad'],
    ['Bhool-bhulaiya bana di 🌀', 'भूल-भुलैया बना दी!', 'happy'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Soch ke chalo 🧠', 'सोच के चलो!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const ANK_CHAT: ChatSet = spokenSet(
  ['🧮', '🎯', '🔥', '😱', '🤔', '😭', '😂', '👏'],
  [
    ['Bilkul exact! 🎯', 'बिल्कुल एग्ज़ैक्ट!', 'excited'],
    ['Bas thoda sa door 😭', 'बस थोड़ा सा दूर!', 'sad'],
    ['Yeh target hota hi nahi 🤔', 'यह टारगेट होता ही नहीं!', 'calm'],
    ['Dimaag ghoom gaya 😵', 'दिमाग़ घूम गया!', 'sad'],
    ['Guna karo, phir ghatao ✖️', 'गुणा करो, फिर घटाओ!', 'calm'],
    ['Sabse pehle maine kiya 😎', 'सबसे पहले मैंने किया!', 'cheeky'],
    ['Calculator kahan hai? 😂', 'कैलकुलेटर कहाँ है?', 'happy'],
    ['Thoda time aur do 🙏', 'थोड़ा टाइम और दो!', 'plead'],
    ['Maths ka master 🧠', 'मैथ्स का मास्टर!', 'happy'],
    ['Time khatam hone wala hai ⏰', 'टाइम ख़त्म होने वाला है!', 'excited'],
    ['Kya tareeka hai! 😱', 'क्या तरीका है!', 'excited'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice answer! 👏', 'नाइस आंसर!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const TAPU_CHAT: ChatSet = spokenSet(
  ['🏝️', '🌊', '🔥', '😱', '🤔', '😭', '😈', '👏'],
  [
    ['Tapu doob gaya 🌊', 'टापू डूब गया!', 'cheeky'],
    ['Mera rasta mat dubao 🙏', 'मेरा रास्ता मत डुबाओ!', 'plead'],
    ['Ghir gaye! 😈', 'घिर गए!', 'cheeky'],
    ['Ek hi tile bachi 😱', 'एक ही टाइल बची!', 'excited'],
    ['Beech mein raho 🧭', 'बीच में रहो!', 'calm'],
    ['Kahan jaun? 😭', 'कहाँ जाऊँ?', 'sad'],
    ['Akela tapu, mera 😎', 'अकेला टापू, मेरा!', 'cheeky'],
    ['Yeh toh dekha hi nahi 😭', 'यह तो देखा ही नहीं!', 'sad'],
    ['Soch ke chalo 🧠', 'सोच के चलो!', 'calm'],
    ['Jaldi chalo ⏰', 'जल्दी चलो!', 'calm'],
    ['Phans gaye 😈', 'फँस गए!', 'cheeky'],
    ['Bach gaya! 😅', 'बच गया!', 'happy'],
    ['Nice move! 👏', 'नाइस मूव!', 'happy'],
    ['Main aage hoon 🏆', 'मैं आगे हूँ!', 'excited'],
    ['GG 🎉', 'जी जी! अच्छा खेले!', 'happy'],
    ['Ek aur game! 🔁', 'एक और गेम!', 'excited'],
  ],
);

export const CRAZY7_CHAT: ChatSet = {
  reactions: ['7️⃣', '🃏', '😈', '😭', '🔥', '😱', '😂', '👏'],
  messages: [
    'Saat aaya! 7️⃣',
    'Colour badlo 🎨',
    'Mera colour hi chalega 😎',
    'Last card! ☝️',
    'Last card bola kya? 👀',
    'Bhool gaya last card 😂',
    'Le, +2 😈',
    'Wapas +2! 🔁',
    'Kitne patte uthaun? 😭',
    'Haath bhar gaya 🤦',
    'Skip! ⏭️',
    'Ulta ghoom gaya 🔄',
    'Kya chaal hai! 🔥',
    'Bach gaya! 😅',
    'Nice try 😏',
    'Jaldi chal bhai! ⏰',
    'Aaj meri raat hai 🌙',
    'GG 🎉',
    'Ek aur round! 🔁',
  ],
};

export const RANG_CHAT: ChatSet = {
  reactions: ['🎨', '🃏', '😈', '😭', '🤨', '🔥', '😂', '👏'],
  messages: [
    'Rang badal diya 🎨',
    'Mera rang chalega 😎',
    'Last card! ☝️',
    'Last card bhool gaya? 😂',
    'Le, +4 😈',
    'Wapas de diya! 🔁',
    'Sar pe +4 aa gaya 🤯',
    'Haath bhar gaya 😭',
    'Haath khaali hone wala hai 🖐️',
    'Pakka +4 sahi tha? 🤨',
    'Pakad liya! 👀',
    'Mere paas aur rang nahi tha 😇',
    'Check kar lo 😉',
    'Skip! ⏭️',
    'Ulta chalo 🔄',
    'Kya chaal hai! 🔥',
    'Jaldi chal bhai! ⏰',
    'Aaj meri raat hai 🌙',
    'GG 🎉',
    'Ek aur round! 🔁',
  ],
};

/** every table's own emoji and quick lines */
const CHAT_SETS: Record<GameKind, ChatSet> = {
  bluff: BLUFF_CHAT,
  crazy7: CRAZY7_CHAT,
  rang: RANG_CHAT,
  ludo: LUDO_CHAT,
  snakes: SNAKES_CHAT,
  rmcs: RMCS_CHAT,
  darts: DARTS_CHAT,
  dots: DOTS_CHAT,
  colorwar: COLORWAR_CHAT,
  fruit: FRUIT_CHAT,
  spikes: SPIKES_CHAT,
  chess: CHESS_CHAT,
  carrom: CARROM_CHAT,
  bomb: BOMB_CHAT,
  seabattle: SEABATTLE_CHAT,
  gomoku: GOMOKU_CHAT,
  uttt: UTTT_CHAT,
  wordhunt: WORDHUNT_CHAT,
  sikka: SIKKA_CHAT,
  goti: GOTI_CHAT,
  kanche: KANCHE_CHAT,
  bingo: BINGO_CHAT,
  nava: NAVA_CHAT,
  rasta: RASTA_CHAT,
  ank: ANK_CHAT,
  tapu: TAPU_CHAT,
  sprint: SPRINT_CHAT,
  nim: NIM_CHAT,
  wythoff: WYTHOFF_CHAT,
  fibnim: FIBNIM_CHAT,
  grundy: GRUNDY_CHAT,
  staircase: STAIRCASE_CHAT,
  coinrow: COINROW_CHAT,
  stonerow: STONEROW_CHAT,
  chomp: CHOMP_CHAT,
  domineering: DOMINEERING_CHAT,
  aaina: AAINA_CHAT,
  khazana: KHAZANA_CHAT,
  barsaat: BARSAAT_CHAT,
  hadd: HADD_CHAT,
  hawa: HAWA_CHAT,
  jhoomar: JHOOMAR_CHAT,
  khotasikka: KHOTASIKKA_CHAT,
  bandar: BANDAR_CHAT,
  mirchi: MIRCHI_CHAT,
  raatbazaar: RAATBAZAAR_CHAT,
  hissa: HISSA_CHAT,
  imli: IMLI_CHAT,
  dhoop: DHOOP_CHAT,
  mela: MELA_CHAT,
};

/** the emoji and quick lines a table uses (no game yet: Bluff's) */
export function chatSetOf(game: GameKind | undefined | null): ChatSet {
  return (game && CHAT_SETS[game]) || BLUFF_CHAT;
}

/** quick lines are spoken aloud at these tables (no announcer there, so the voice is free); each has voice lines */
const SPOKEN_GAMES: readonly GameKind[] = ['ludo', 'snakes', 'rmcs', 'darts', 'dots', 'colorwar', 'fruit', 'spikes', 'chess', 'carrom', 'bomb', 'seabattle', 'gomoku', 'uttt', 'wordhunt', 'sikka', 'goti', 'kanche', 'bingo', 'nava', 'rasta', 'ank', 'tapu', 'sprint', 'nim', 'wythoff', 'fibnim', 'grundy', 'staircase', 'coinrow', 'stonerow', 'chomp', 'domineering', 'aaina', 'khazana', 'barsaat', 'hadd', 'hawa', 'jhoomar', 'khotasikka', 'bandar', 'mirchi', 'raatbazaar', 'hissa', 'imli', 'dhoop', 'mela'];
export const speaksQuickChat = (game: GameKind | undefined | null): boolean => !!game && SPOKEN_GAMES.includes(game);

export type ChatKind = 'reaction' | 'message';

/** index points into the table's chatSetOf lists (each game has its own), so no free text ever goes through the server */
export interface ChatEvent {
  from: string;
  kind: ChatKind;
  index: number;
  /** 'pile': a reaction dropped on the last play (long-press the pile); otherwise it floats up the screen */
  on?: 'pile';
}

/** live voice: the most a connection message (offer or answer, with its network routes) may be */
export const RTC_MAX_SDP = 32 * 1024;

/** what the server tells a phone that joins live voice: how to reach the others (STUN, and TURN when the server has one) */
export interface LiveVoiceJoin {
  iceServers: { urls: string | string[]; username?: string; credential?: string }[];
}

/** a live voice connection message, passed from one seated player to another; the server never keeps it */
export interface RtcSignal {
  from: string;
  sdp: { type: 'offer' | 'answer'; sdp: string };
}

/** cup voice: one voice for everyone who opened a cup (players and watchers), across its match rooms and its page; never mixed with another cup */
export interface CupVoicePerson {
  /** account id */
  id: string;
  name: string;
  /** matches PublicPlayer.username, so seats show who talks and personal mutes apply */
  username: string;
  avatar: string | null;
  /** plays in the cup (else watching) */
  player: boolean;
  host: boolean;
  mic: boolean;
  /** the host turned this person's mic off for the cup */
  muted: boolean;
}

/** who is in a cup's voice (event cup:voiceState, and cup:voice's answer) */
export interface CupVoiceState {
  cupId: string;
  people: CupVoicePerson[];
  /** watchers may turn their mic on (the host's switch; on by default) */
  watchTalk: boolean;
  hostId: string;
}

/** cup:voice's answer: how to reach the others, and who is in */
export interface CupVoiceJoin extends LiveVoiceJoin {
  state: CupVoiceState | null;
}

/** a cup voice connection message from one account to another (event cup:rtc); the server never keeps it */
export interface CupRtcSignal {
  cupId: string;
  from: string;
  sdp: { type: 'offer' | 'answer'; sdp: string };
}

/** the most mics on at once in one cup's voice (phones send to each other directly); listening has no limit */
export const CUP_VOICE_MAX_MICS = 10;

/** what people see when cup voice refuses something */
export const CUP_VOICE_TEXT = {
  full: `${CUP_VOICE_MAX_MICS} mics are on already. Try again when someone turns theirs off`,
  muted: 'The host turned your mic off in this cup',
  watchers: 'The host lets only players talk in this cup',
  logIn: 'Log in to talk',
  notIn: 'Turn cup voice on first',
  gone: 'They left the cup voice',
  hostOnly: 'Only the host can do that',
} as const;

/** emoji a player throws at someone in the room; everyone sees it fly across. New ones go at the end: the index is what's sent */
export const THROWS = [
  '🌹', '💋', '👏', '🎉', '😂', '🍅', '🥚', '💣', '😡', '🪓',
  '🩴', '👊', '💩', '🎂', '🍻', '😱', '🥺', '🙏', '😝', '🤡',
] as const;

/** a thrown emoji: member ids in the room, index into THROWS */
export interface ThrowEvent {
  from: string;
  to: string;
  index: number;
  /** one of several sent together: it takes off this many ms later (older apps start them all at once) */
  delay?: number;
  /** all: thrown at everyone; back: an answer to a throw */
  pack?: 'all' | 'back';
}

/** game:peeked (Bluff, shared seats): a partner peeked for our seat; the card goes to the seat's other people only */
export interface SeatPeekEvent {
  /** the member who peeked */
  by: string;
  playId: string;
  cardIndex: number;
  card: Card;
}

/** amounts one gift can be, and the most a player can give away in total per IST day */
export const GIFT_STEPS = [10, 25, 50, 100] as const;
export const DAILY_GIFT_LIMIT = 100;

/** coins given between two people in the same room (member ids), so everyone sees them fly */
export interface GiftEvent {
  from: string;
  to: string;
  amount: number;
}

/** tells whoever got the coins, wherever they are */
export interface GiftReceived {
  fromName: string;
  amount: number;
}

/** coins:back: a game's price came back to an account that isn't at its table any more (removed, or it ended in its first minute after they left) */
export interface CoinsBackEvent {
  game: GameKind;
  coins: number;
}

/** table themes: the felt a player plays on, and the seat box everyone else sees around their name; some unlock with level */
export const TABLE_THEMES = [
  { id: 'classic', name: 'Classic green', emoji: '🟢', level: 1 },
  { id: 'royal', name: 'Royal blue', emoji: '🔵', level: 2 },
  { id: 'wood', name: 'Wooden', emoji: '🪵', level: 4 },
  { id: 'midnight', name: 'Midnight', emoji: '🌙', level: 8 },
  { id: 'maroon', name: 'Maroon velvet', emoji: '🍷', level: 12 },
  { id: 'emerald', name: 'Emerald gold', emoji: '✨', level: 18 },
  { id: 'galaxy', name: 'Galaxy', emoji: '🌌', level: 28 },
  { id: 'saffron', name: 'Saffron', emoji: '🧡', level: 6 },
  { id: 'lagoon', name: 'Lagoon', emoji: '🏝️', level: 14 },
  { id: 'diwali', name: 'Diwali lights', emoji: '🪔', level: 24 },
  { id: 'monsoon', name: 'Monsoon', emoji: '🌧️', level: 32 },
  { id: 'champion', name: 'Champion', emoji: '🏆', level: 36 },
  { id: 'rail', name: 'Green rail', emoji: '🎱', level: 10 },
  { id: 'lattice', name: 'Royal lattice', emoji: '💠', level: 16 },
  { id: 'planks', name: 'Wood planks', emoji: '🪚', level: 20 },
  { id: 'moonlit', name: 'Moonlit night', emoji: '🌛', level: 22 },
  { id: 'velvet', name: 'Velvet sheen', emoji: '🎭', level: 26 },
  { id: 'goldweave', name: 'Gold weave', emoji: '🧵', level: 30 },
  { id: 'nebula', name: 'Nebula', emoji: '🪐', level: 34 },
] as const;

/** the table of guests, bots and players who haven't picked one */
export const DEFAULT_TABLE_THEME = 'classic';

/** the catalog entry for a table id, or null */
export const tableThemeOf = (id: string | null | undefined) => TABLE_THEMES.find((t) => t.id === id) ?? null;

/** card backs: everyone at the table sees a player's face-down cards in that player's back; some unlock with level */
export const CARD_BACKS = [
  { id: 'classic', name: 'Classic red', emoji: '🟥', level: 1 },
  { id: 'ocean', name: 'Ocean blue', emoji: '🌊', level: 2 },
  { id: 'paisley', name: 'Paisley', emoji: '🌼', level: 4 },
  { id: 'neon', name: 'Neon', emoji: '💡', level: 8 },
  { id: 'gold', name: 'Royal gold', emoji: '👑', level: 12 },
  { id: 'mandala', name: 'Mandala', emoji: '🪷', level: 18 },
  { id: 'diamond', name: 'Diamond', emoji: '💎', level: 24 },
  { id: 'legend', name: 'Legend', emoji: '🏆', level: 38 },
  { id: 'rangoli', name: 'Rangoli', emoji: '🎨', level: 6 },
  { id: 'peacock', name: 'Peacock', emoji: '🦚', level: 16 },
  { id: 'kite', name: 'Kite festival', emoji: '🪁', level: 22 },
  { id: 'cosmic', name: 'Cosmic', emoji: '🌠', level: 32 },
  { id: 'maharaja', name: 'Maharaja', emoji: '🐘', level: 40 },
  { id: 'rosette', name: 'Red rosette', emoji: '🏵️', level: 10 },
  { id: 'anchor', name: 'Anchor blue', emoji: '⚓', level: 14 },
  { id: 'teardrop', name: 'Paisley drop', emoji: '💧', level: 20 },
  { id: 'bolt', name: 'Neon bolt', emoji: '⚡', level: 26 },
  { id: 'crown', name: 'Gold crown', emoji: '🤴', level: 28 },
  { id: 'lotus', name: 'Lotus', emoji: '🌸', level: 30 },
  { id: 'gem', name: 'Cut gem', emoji: '🔷', level: 34 },
  { id: 'laurel', name: 'Laurel', emoji: '🌿', level: 36 },
] as const;

/** the back of guests, bots and players who haven't picked one */
export const DEFAULT_CARD_BACK = 'classic';

/** the catalog entry for a back id, or null */
export const cardBackOf = (id: string | null | undefined) => CARD_BACKS.find((b) => b.id === id) ?? null;

/** avatar faces a player can pick, shown big on a coloured background; some unlock with level. New ones go at the end */
export const AVATAR_FACES = [
  { id: 'fox', emoji: '🦊', level: 1 },
  { id: 'tiger', emoji: '🐯', level: 1 },
  { id: 'panda', emoji: '🐼', level: 1 },
  { id: 'cat', emoji: '🐱', level: 1 },
  { id: 'dog', emoji: '🐶', level: 1 },
  { id: 'monkey', emoji: '🐵', level: 1 },
  { id: 'frog', emoji: '🐸', level: 1 },
  { id: 'penguin', emoji: '🐧', level: 1 },
  { id: 'cool', emoji: '😎', level: 1 },
  { id: 'cowboy', emoji: '🤠', level: 1 },
  { id: 'robot', emoji: '🤖', level: 1 },
  { id: 'ghost', emoji: '👻', level: 1 },
  { id: 'lion', emoji: '🦁', level: 3 },
  { id: 'unicorn', emoji: '🦄', level: 3 },
  { id: 'koala', emoji: '🐨', level: 3 },
  { id: 'ninja', emoji: '🥷', level: 5 },
  { id: 'wizard', emoji: '🧙', level: 5 },
  { id: 'vampire', emoji: '🧛', level: 5 },
  { id: 'alien', emoji: '👽', level: 8 },
  { id: 'hero', emoji: '🦸', level: 8 },
  { id: 'wolf', emoji: '🐺', level: 8 },
  { id: 'dragon', emoji: '🐲', level: 12 },
  { id: 'eagle', emoji: '🦅', level: 12 },
  { id: 'joker', emoji: '🃏', level: 18 },
  { id: 'king', emoji: '🤴', level: 18 },
  { id: 'queen', emoji: '👸', level: 18 },
  { id: 'fire', emoji: '🔥', level: 25 },
  { id: 'diamond', emoji: '💎', level: 25 },
  { id: 'crown', emoji: '👑', level: 40 },
  { id: 'owl', emoji: '🦉', level: 2 },
  { id: 'octopus', emoji: '🐙', level: 4 },
  { id: 'sloth', emoji: '🦥', level: 6 },
  { id: 'peacock', emoji: '🦚', level: 10 },
  { id: 'elephant', emoji: '🐘', level: 14 },
  { id: 'shark', emoji: '🦈', level: 16 },
  { id: 'genie', emoji: '🧞', level: 22 },
  { id: 'mermaid', emoji: '🧜', level: 28 },
  { id: 'astronaut', emoji: '🧑‍🚀', level: 32 },
  { id: 'trex', emoji: '🦖', level: 45 },
] as const;

/** character avatars: girls and boys, drawn in the app (lib/characters.ts); some are doing something (waving, on the phone). New ones go at the end */
export const AVATAR_CHARACTERS = [
  { id: 'aarav', kind: 'boy', level: 1 },
  { id: 'diya', kind: 'girl', level: 1 },
  { id: 'kabir', kind: 'boy', level: 1 },
  { id: 'zoya', kind: 'girl', level: 1 },
  { id: 'rohan', kind: 'boy', level: 1 },
  { id: 'meera', kind: 'girl', level: 1 },
  { id: 'ayaan', kind: 'boy', level: 1 },
  { id: 'sara', kind: 'girl', level: 1 },
  { id: 'priya', kind: 'girl', level: 1 },
  { id: 'karan', kind: 'boy', level: 1 },
  { id: 'neha', kind: 'girl', level: 1 },
  { id: 'sam', kind: 'boy', level: 1 },
  { id: 'fatima', kind: 'girl', level: 1 },
  { id: 'vikram', kind: 'boy', level: 3 },
  { id: 'anaya', kind: 'girl', level: 3 },
  { id: 'riya', kind: 'girl', level: 3 },
  { id: 'aman', kind: 'boy', level: 3 },
  { id: 'arjun', kind: 'boy', level: 5 },
  { id: 'tara', kind: 'girl', level: 5 },
  { id: 'pooja', kind: 'girl', level: 5 },
  { id: 'rahul', kind: 'boy', level: 5 },
  { id: 'nia', kind: 'girl', level: 8 },
  { id: 'yash', kind: 'boy', level: 8 },
  { id: 'nikhil', kind: 'boy', level: 8 },
  { id: 'anjali', kind: 'girl', level: 8 },
  { id: 'raj', kind: 'boy', level: 12 },
  { id: 'ishita', kind: 'girl', level: 12 },
  { id: 'veer', kind: 'boy', level: 12 },
  { id: 'dev', kind: 'boy', level: 15 },
  { id: 'kiara', kind: 'girl', level: 15 },
  { id: 'aditya', kind: 'boy', level: 20 },
  { id: 'myra', kind: 'girl', level: 20 },
  { id: 'ishaan', kind: 'boy', level: 30 },
  { id: 'sana', kind: 'girl', level: 30 },
] as const;

/** avatar backgrounds; the colours live in the app (lib/avatars.ts) */
export const AVATAR_BACKGROUNDS = [
  { id: 'sunset', level: 1 },
  { id: 'ocean', level: 1 },
  { id: 'forest', level: 1 },
  { id: 'grape', level: 1 },
  { id: 'candy', level: 1 },
  { id: 'fire', level: 4 },
  { id: 'ice', level: 4 },
  { id: 'night', level: 6 },
  { id: 'gold', level: 10 },
  { id: 'galaxy', level: 20 },
  { id: 'rainbow', level: 30 },
  { id: 'mint', level: 2 },
  { id: 'peacock', level: 14 },
  { id: 'aurora', level: 40 },
] as const;

/** an emoji face or a character */
export type AvatarFace = (typeof AVATAR_FACES)[number] | (typeof AVATAR_CHARACTERS)[number];

/** "<face or character>.<background>", e.g. "fox.sunset" or "priya.ocean"; parts that don't exist (an older or newer app) count as no avatar */
export function parseAvatar(value: string | null | undefined): { face: AvatarFace; bg: (typeof AVATAR_BACKGROUNDS)[number] } | null {
  if (typeof value !== 'string') return null;
  const [faceId, bgId] = value.split('.');
  const face: AvatarFace | undefined = AVATAR_FACES.find((f) => f.id === faceId) ?? AVATAR_CHARACTERS.find((c) => c.id === faceId);
  const bg = AVATAR_BACKGROUNDS.find((b) => b.id === bgId);
  return face && bg ? { face, bg } : null;
}

export interface WatcherView {
  id: string;
  name: string;
  /** chosen avatar ("face.bg"); null shows the first letter */
  avatar: string | null;
  connected: boolean;
  /** for friend requests; null for guests */
  username: string | null;
  /** account level; null for guests */
  level: number | null;
  /** chose to watch, rather than waiting for a free seat */
  byChoice: boolean;
  /** in live voice (watchers may talk while RoomView.watchTalk is on); missing from older servers: false */
  live?: boolean;
  /** in live voice with the mic on */
  mic?: boolean;
}

/** sent only to watchers: every hand and the real cards of the last play */
export interface WatchView {
  hands: Record<string, Card[]>;
  lastPlayCards: Card[] | null;
}

export interface Award {
  emoji: string;
  title: string;
  playerIds: string[];
  detail: string;
}

export interface PublicPlayer {
  id: string;
  /** in a game with shared seats, the seat owner's entry carries the side's name ("Asha & Ravi") */
  name: string;
  /** shared seats: the other members playing this seat (on the seat owner's entry; empty or missing otherwise) */
  partners?: string[];
  /** chosen avatar ("face.bg"); null shows the first letter (guests, bots, not picked yet) */
  avatar: string | null;
  /** their card back (CARD_BACKS id): everyone sees their face-down cards in it */
  back: string;
  /** their table theme (TABLE_THEMES id): everyone sees their seat box in it */
  table: string;
  cardCount: number;
  /** game over: total value of the cards still held (A 1 … K 13), which ranks those who didn't finish; null while playing */
  handValue: number | null;
  connected: boolean;
  place: number | null;
  /** logged in (can play staked games) */
  registered: boolean;
  /** coin balance as last seen by the server; null for guests */
  coins: number | null;
  /** for friend requests; null for guests */
  username: string | null;
  /** account level; null for guests */
  level: number | null;
  /** a bot the server plays; never has an account */
  bot: boolean;
  /** lobby: ready to start; the host, bots and people on older apps always count as ready */
  ready: boolean;
  /** the saza badge they wear in this room (Bluff's last player, until they win here); null when none or Saza is off */
  saza: SazaBadge | null;
  /** shop looks they rent (aura, win burst, entry flash); missing from older servers */
  shop?: ShopLook;
  /** in live voice right now: logged in, seated, connected and the host's voice switch on (missing from older servers) */
  live?: boolean;
  /** in live voice with the mic on; in it with this false: only listening (missing from older servers) */
  mic?: boolean;
  /** this season's division and points (logged-in people; refreshed after each ranked game); null for guests and bots */
  rank?: { division: RankDivisionId; points: number } | null;
  /** turn timer on and they let 2 turns in a row run out: their turns get the short away timer until they move again (missing from older servers) */
  away?: boolean;
  /** games won in a row (logged-in people; refreshed after each game); 0 for guests and bots (missing from older servers) */
  streak?: number;
  /** their Ludo looks: their gotis and dice show like this for everyone; the host's board is the table's (missing from older servers) */
  ludoLook?: LudoLookChoice;
  /** their looks in the room's current game (GAME_LOOKS; every slot filled, locked picks back to the free design); missing from older servers: use defaultGameLook */
  look?: GameLookChoice;
  /** offline mid-game: ms left before their held seat forfeits (as of this view); null when connected or not held (missing from older servers) */
  seatMsLeft?: number | null;
}

/** how one player's coins changed when a game ended */
export interface CoinResult {
  playerId: string;
  /** stake won or lost */
  change: number;
  /** daily games reward this game reached, 0 if none */
  bonus: number;
  coins: number | null;
  level: number | null;
  /** games counted today including this one; null for guests */
  gamesToday: number | null;
  /** this game counted towards today's games (finished, long enough, not removed) */
  counted: boolean;
  /** coins won (+) or lost (-) on bluff-call bets */
  bets: number;
  /** XP this game earned (the game itself only: missionsDone and secretXp come on top); 0 for guests, stopped games and removed players */
  xp: number;
  /** daily and weekly missions this game finished; their coins and XP are already added */
  missionsDone: { id: string; coins: number; xp: number }[];
  /** bonus XP from this game's secret mission card (0 when not done or the game didn't count) */
  secretXp: number;
  /** extra XP from a shop XP boost, already in stats.bonusXp (missing from older servers) */
  boostXp?: number;
  /** extra coins from a shop coin boost on the daily ladder and missions, already in coins (missing from older servers) */
  boostCoins?: number;
  /**
   * a rated game's rank points before and after, the division shown now, and what held the change back: the daily cap, 0 points
   * (floor), paying back losses held off earlier, a Rank Shield used up, or the division kept by its 50-point protection (grace); null otherwise
   */
  rank: { before: number; after: number; division: RankDivisionId; held: 'cap' | 'floor' | 'debt' | 'shield' | 'grace' | null } | null;
  /** games won in a row after this game; null for guests and games that didn't finish (missing from older servers) */
  winStreak?: number | null;
  /** season pass XP this game gave (games that count, wins and missions finished); missing from older servers */
  passXp?: number;
  /** a new player's sure coins for joining with a friend's link, paid by their first real game (already in coins) */
  welcome?: { coins: number; from: string };
  /** rescue coins paid because this game left the account low (already in coins); missing: none */
  rescue?: RescuePaid;
  /** coins this game gave me for playing it to the end (already in coins); missing: none */
  give?: number;
  /** what this game cost me to play (its price, taken at the start; the stake is in change); missing: nothing, or it came back */
  fee?: number;
  /** the game ended in its first FEE_BACK_SEC seconds (or the server stopped it), so its price came back; missing: it didn't */
  feeBack?: number;
}

export interface LastPlayView {
  id: string;
  playerId: string;
  count: number;
  rank: Rank;
  /** 🔒 Card Shield: nobody can call or peek at it */
  shielded: boolean;
}

export interface RevealView {
  playId: string;
  callerId: string;
  playerId: string;
  rank: Rank;
  /** null for cards that stayed face down (rule "one") */
  cards: (Card | null)[];
  pickedIndex: number | null;
  bluff: boolean;
  loserId: string;
  pileCount: number;
  /** coins the caller bet on this call; the loser of the call pays it when the game ends */
  bet: number;
}

export interface RoomView {
  /** the game seat I play for: my own id, or my side's owner when I share a seat; null when watching (missing from older servers) */
  seatId?: string | null;
  /** shared seats on: member ids per side in seat order, owner first (lobby: as they will sit); null otherwise */
  sides?: string[][] | null;
  /** shared seats in a game: the people playing a seat who aren't its entry in players (their own name, avatar, live voice); empty otherwise (missing from older servers) */
  mates?: WatcherView[];
  code: string;
  meId: string;
  hostId: string;
  /** the co-host's member id (COHOST): one person the host picked who may choose the game and its rules in the lobby; null or missing: nobody */
  coHostId?: string | null;
  /** only in the view of an admin who came in from the Admin section (ADMIN_WATCH): whether everyone can see them now */
  adminWatch?: { shown: boolean };
  /** goes up with every change of the room's settings; apps send the one they saw with room:config, room:start and room:rematch (missing from older servers) */
  configRev?: number;
  phase: Phase;
  config: GameConfig;
  /** coins each player pays when a game starts in this room now, on top of any stake; missing: free (cup matches, older servers) */
  fee?: number;
  /** coins each person with an account gets for playing a game in this room now to its end; missing: none */
  give?: number;
  /** the stake of the next game, once this one is over and someone's coins brought it down; missing: config.stake */
  nextStake?: number;
  /** an extra I can buy in this game right now (missing: none, or an older server) */
  extra?: ExtraOffer;
  players: PublicPlayer[];
  /** people in the room without a seat in the current game */
  watchers: WatcherView[];
  turnId: string | null;
  /** turn timer: ms left on this turn's clock when the view was made; null when the timer is off or nobody's clock runs (missing from older servers) */
  turnMsLeft?: number | null;
  /** the server's Date.now() when this view was built, so apps can correct the phone's clock (missing from older servers) */
  now?: number;
  /** every game is ranked: its result moves rank points once 2 or more logged-in people play it, not all on one side (lobby: would they now?). False: only bots or guests to beat (missing from older servers) */
  ranked?: boolean;
  /** Stop would place me last in rank: I'm still playing, and someone else has finished or still plays too (missing: no) */
  stopCostsRank?: true;
  /** a staked table or a cup match: dropping out or stopping a game counts as a forfeit and the turn timer is always on (missing from older servers) */
  strict?: boolean;
  /** a staked table before anyone finished 1st (not rated chess): Stop ends the game for everyone and every player loses the stake (missing from older servers) */
  stopEndsAll?: boolean;
  /** the rank the next play follows: the round's rank, or with Seedhi the last claim; null when a round is about to open */
  roundRank: Rank | null;
  /** Bluff with the Kismat card on: this game's wild rank, shown to everyone; null otherwise */
  kismat: Rank | null;
  pileCount: number;
  /** Bluff: who played each of the top cards of the pile (up to 7, bottom to top), so they show in that player's back */
  pileTopBy: string[];
  lastPlay: LastPlayView | null;
  passedIds: string[];
  reveal: RevealView | null;
  hand: Card[];
  loserId: string | null;
  /** everyone who lost: the last player with cards, or all but 1st when the host ended the game */
  loserIds: string[];
  /** the host ended the game once someone had won */
  endedEarly: boolean;
  /** filled once the game is over */
  awards: Award[];
  /** null for seated players, so they never receive anyone else's cards */
  watch: WatchView | null;
  /** coin changes once the finished game is saved; null until then or for free guest games */
  coinResults: CoinResult[] | null;
  /** game ended because too few players were left (after kicks); no coins moved */
  stopped: boolean;
  /** how many more times I can call bluff before I must play or pass */
  bluffCallsLeft: number;
  /** peeks I have left this game */
  peeksLeft: number;
  /** Card Shields I have left this game */
  shieldsLeft: number;
  /** most I can bet on a bluff call right now (0 when bets are off) */
  betLimit: number;
  /** 2v2 partners by member id (in the lobby: who would pair up), or null */
  teams: [string[], string[]] | null;
  /** who won: 1st place, or both partners of the winning team */
  winnerIds: string[];
  /** 2v2 lobby: member id in each of the 4 slots (🔵 0 & 2, 🟠 1 & 3), null when empty */
  slots: (string | null)[] | null;
  /** 2v2 lobby: open requests to swap places */
  swapAsks: { fromId: string; toId: string }[];
  /** 2v2 game: my partner's cards (only ever sent to their partner) */
  partnerHand: Card[] | null;
  /** host only: people asking to watch the game in progress */
  /** people waiting for me to let them in: through me as their friend, or (host) mid-game watchers; watch: they asked to watch */
  watchRequests: { id: string; name: string; registered: boolean; level: number | null; watch?: boolean; viaFriend?: boolean }[];
  /** players who used Leave game in this game: they lost and still pay the stake */
  leftPlayers: { id: string; name: string; registered: boolean; level: number | null }[];
  /** the Crazy 7 table while a Crazy 7 game is on, else null */
  crazy7: Crazy7View | null;
  /** the Rang table while a Rang game is on, else null */
  rang: RangView | null;
  /** a registry game's table (Ludo and every game after it) while it's on, else null (missing from older servers) */
  plugged?: PluggedView | null;
  /** game over with Saza on: who wears the new badge, and the winner who may still swap it; null otherwise */
  sazaPick: { loserId: string; winnerId: string } | null;
  /** a Bluff game is over: its lies, unless the host keeps them secret; null otherwise (never while the game runs) */
  lieRecap: LieRecap | null;
  /** my secret mission card this game; null for bots, watchers and in the lobby */
  secret: SecretView | null;
  /** game over: each person's secret mission card, turned over (not players the host removed), named even after leaving; empty while the game runs */
  secrets: { playerId: string; name: string; id: string; done: boolean }[];
  /** the room is locked with a PIN (missing from older servers) */
  locked?: boolean;
  /** host only: the room's PIN; null for everyone else or when unlocked (missing from older servers) */
  pin?: string | null;
  /** the remove vote running now; null when none (missing from older servers) */
  vote?: RemoveVoteView | null;
  /** watchers may type in room chat, send quick chat and emoji, and talk in live voice; the host turns it off or on any time with room:watchTalk (default on; missing from older servers: chat only, no voice) */
  watchTalk?: boolean;
  /** a cup match room: which cup and match, the series score and the result once decided; null for every other room (missing from older servers) */
  cupMatch?: CupMatchLink | null;
}

// ---------- Cups: tournaments that live outside rooms (src/cups on the server, shared engine in src/cups/engine) ----------

/** knockout (lose and you're out), league (points table, then playoffs), groups then a knockout, or open (join any time until it closes, play whoever is free, the best CUPS.openBest games count) */
export type CupFormat = 'knockout' | 'league' | 'groups' | 'open';
/** after a league: none (the table's top wins), final (1st v 2nd), ladder3 (2nd v 3rd, then the winner v 1st), semis4 (1v4, 2v3, final),
 *  ipl4 (Qualifier 1: 1v2, Eliminator: 3v4, Qualifier 2: loser Q1 v winner Eliminator, final), table3 / table4 (one final game of the top 3 or 4; solo only) */
export type CupPlayoff = 'none' | 'final' | 'ladder3' | 'semis4' | 'ipl4' | 'table3' | 'table4';
/** league points: classic (one v one: win 3, draw 1; bigger games: 1st 3, 2nd 2, 3rd 1) or winner (only 1st scores: 3, a shared 1st 1 each) */
export type CupPointsRule = 'classic' | 'winner';
/** which game each match plays: one for the whole cup, one per phase, take turns through the list, or a surprise from the list for every match */
export type CupGameMode = 'one' | 'phase' | 'rotate' | 'surprise';
/** the trophy drawn for the cup (looks only) */
export type CupTrophyLook = 'gold' | 'silver' | 'diamond' | 'kalash';
/** the named cup a format gives: Knockout Cup, Tables Cup (knockout games of 3–4), League Shield (points table), Grand Cup (groups), Open Cup (open) */
export type CupKind = 'knockout' | 'tables' | 'league' | 'groups' | 'open';
/** how hard a cup was to win, from players and the champion's wins (cupTier in the engine) */
export type CupTier = 'bronze' | 'silver' | 'gold' | 'legend';
export type CupStatus = 'lobby' | 'running' | 'done' | 'ended';

/** a game a cup plays, with that game's own catalog options (ids as in GAME_CATALOG options; missing: the game's defaults) */
export interface CupGamePick {
  game: GameKind;
  opts?: Record<string, string>;
}

export interface CupGamesPlan {
  mode: CupGameMode;
  /** 'one': list[0]; 'rotate' and 'surprise': the whole list (only games that fit a match's size are picked) */
  list: CupGamePick[];
  /** 'phase': index into list by phase key (cupPhases in the engine); a missing phase plays list[0] */
  byPhase?: Record<string, number>;
}

/** everything the host picks when making a cup */
export interface CupSettings {
  name: string;
  trophy: CupTrophyLook;
  format: CupFormat;
  /** pairs: every side is a team of 2, and every match is team against team */
  teams: boolean;
  /** team cups: Pair up, so each team shares one seat in a game for 2 (either partner may play; cupPairsFits); games that can't be shared play the usual way. Older cups: missing (off) */
  pairs?: boolean;
  /** most sides that can join: players, or teams when teams is on */
  maxSides: number;
  games: CupGamesPlan;
  /** knockout: sides in each game (solo 2 to 4; teams always 2) */
  koSize: number;
  /** knockout games of 3 or 4: how many go on from each game (1 or 2) */
  koAdvance: number;
  /** knockout games of 3 or 4: once 4 or fewer are left, semi-finals and the final are one against one */
  koDuelFinals: boolean;
  /** one-against-one knockout and playoff matches before the final: best of 1 or 3 */
  bestOf: number;
  /** the final (one against one): best of 1, 3 or 5 */
  finalBestOf: number;
  /** a match for 3rd place between the two semi-final losers (one-against-one semi-finals only) */
  thirdPlace: boolean;
  /** league and groups: sides in each game (solo 2 to 5, or 0: everyone in one game when they fit; teams always 2) */
  leagueSize: number;
  /** league and groups: rounds (matchdays); every side plays (at most) once a round; 0: Auto (everyone meets about once, at most CUPS.maxRounds) */
  rounds: number;
  points: CupPointsRule;
  /** league: what comes after the table */
  playoff: CupPlayoff;
  /** groups: 2 or 4 groups */
  groupCount: number;
  /** groups: 1 or 2 go on from each group */
  groupAdvance: number;
  /** random: names drawn at the start; host: the host places everyone (cup:seeds) */
  draw: 'random' | 'host';
  /** minutes to turn up once a match is ready (CUPS.turnUpChoices); 0: no limit, the host decides */
  turnUpMin: number;
  /** when it starts by itself (ms since 1970); null or missing: the host starts it. Open cups: the time everyone is asked to come */
  startAt?: number | null;
  /** open cups: when the table closes (ms since 1970) */
  closeAt?: number | null;
  /** friends of the people in it see it on their Home and can join; missing: yes */
  findable?: boolean;
  /** coins each player pays to come in, all of it for the winners on top of the prizes; 0 or missing: free entry. Set when the cup is made */
  entry?: number;
}

export type CupStageKind = 'knockout' | 'league' | 'group' | 'playoff';

/** a part of the cup: the knockout, the league table, one group (A to D) or the playoffs */
export interface CupStageView {
  /** 'ko', 'league', 'gA'..'gD', 'po' */
  id: string;
  kind: CupStageKind;
  name: string;
  /** league and groups: how many go on from the table (0: none, the table only ranks); knockout and playoffs: 0 */
  cut: number;
  done: boolean;
  /** the table is ranked by points per game because sides played different numbers of games */
  byAverage?: boolean;
}

/** where a still-empty spot in a match comes from: a place in another match (1 = winner, 2 = runner-up or loser), or a rank in a finished table */
export type CupSrc = { match: string; place: number } | { stage: string; rank: number };

export interface CupSlot {
  /** side id: an account id (solo) or a team id ('t1'..); null until known */
  side: string | null;
  src: CupSrc | null;
}

export type CupMatchStatus = 'waiting' | 'ready' | 'live' | 'done';
/** played; walkover (the others left or didn't turn up); bye (alone, a free pass); toss (a tie settled by the cup's coin); void (nobody turned up) */
export type CupHow = 'played' | 'walkover' | 'bye' | 'toss' | 'void';

/** one game of a match, by side: places best first, ties share a place */
export interface CupGameResult {
  places: string[][];
  at: number;
  /** the room game's id: each game counts once */
  gameId: string;
  /** team cups: points each side made in this game (summed places, or board wins) */
  pts?: Record<string, number>;
  /** how long it took, in seconds (missing: older games) */
  sec?: number;
  /** account ids that walked out of it before its end (missing: nobody, or an older game) */
  quit?: string[];
}

/** one room of a match: most matches have one; team cups with a 2-player game play two boards at once, then maybe a decider (board 3) */
export interface CupTable {
  board: number;
  /** account ids expected at this table, in seat order (2v2: team A at seats 0 and 2) */
  players: string[];
  /** the room's code once someone opened it */
  room: string | null;
  status: 'waiting' | 'live' | 'done';
  /** this table's last result by side */
  places: string[][] | null;
  /** the room game this table is waiting on (results from any other game are ignored); set by the server when a game starts */
  gameId?: string | null;
  /** account ids seated and connected in the room right now (server) */
  here?: string[];
  /** its finished game: seconds it took, and the account ids that walked out of it */
  sec?: number;
  quit?: string[];
}

export interface CupMatchView {
  /** 'm1'.. */
  id: string;
  stage: string;
  /** knockout round or matchday inside its stage, from 0 */
  round: number;
  /** "Match 7": its number across the whole cup */
  no: number;
  /** "Semi-final 1", "Group A · Day 2", "Qualifier 1", "Final" */
  label: string;
  /** the phase key that picks its game ('final', 'semi', 'league', 'groups', 'playoffs', 'r1'..) */
  phase: string;
  slots: CupSlot[];
  /** how many go on (knockout and playoffs); 0 for league and group games */
  advance: number;
  /** best of 1, 3 or 5 (one against one only) */
  bestOf: number;
  /** null until picked (surprise games are picked when the match is ready) */
  game: CupGamePick | null;
  status: CupMatchStatus;
  games: CupGameResult[];
  /** series wins (best of 3 / 5) or board points by side */
  score: Record<string, number>;
  result: { places: string[][]; how: CupHow } | null;
  tables: CupTable[];
  /** turn-up deadline while ready (ms since 1970); null: no limit */
  deadline: number | null;
  readyAt: number | null;
  /** games played again so far (draws at the cut, stopped games) */
  replays: number;
  /** sides that didn't play this match (didn't turn up, left the cup, or lost to the host's walkover): placed last, no points; missing: none */
  absent?: string[];
  /** why the match can't go on right now ("Paused: Ludo is switched off"); null when it can (server) */
  hold?: string | null;
  /** games of this match that ended early or were aborted; after CUPS.maxStops the coin decides */
  stops?: number;
  /** a tie at a knockout cut: sides already through, the tied sides playing again, and the spots left for them */
  tiebreak?: { through: string[]; tied: string[]; spots: number } | null;
}

/** the cup's moving parts, worked by the shared engine */
export interface CupCore {
  settings: CupSettings;
  /** every side in draw order */
  sides: string[];
  /** sides out for leaving: their matches ahead are walkovers */
  gone: string[];
  stages: CupStageView[];
  matches: CupMatchView[];
  /** side id of the winner once there is one */
  championId: string | null;
  /** places 1 to 3 once the cup is done; ties share a place */
  podium: string[][];
  /** a fixed random order of every side: the coin for table ties no rule settles */
  tossOrder: string[];
  /** account ids by side, in seat order (solo: [id]; team: [captain, partner]) */
  members?: Record<string, string[]>;
  /** open cups: past closing time with the last game over, so the table is final */
  closed?: boolean;
}

export interface CupEntrant {
  /** account id */
  id: string;
  name: string;
  /** login name (display names can repeat) */
  username?: string;
  avatar: string | null;
  level: number | null;
  joinedAt: number;
  /** team id in team cups; null until teams are made */
  team: string | null;
  /** left the cup (out from then on) */
  left: boolean;
  /** has the app open right now */
  online: boolean;
  /** their entry is in the pot, so coming back costs nothing (missing: free entry, or it went back) */
  paid?: boolean;
}

export interface CupTeamView {
  /** 't1'.. */
  id: string;
  name: string;
  emoji: string;
  color: string;
  members: [string, string];
}

/** one row of a league or group table */
export interface CupRow {
  side: string;
  rank: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  /** 1st and 2nd places (games of 3 or more) */
  firsts: number;
  seconds: number;
  points: number;
  /** last 5 results, oldest first: 'W', 'D', 'L', or a place like '2' in bigger games */
  form: string[];
  /** placed by the cup's coin after every other tie-break */
  toss: boolean;
  /** inside the cut (goes on once the table is done) */
  goesOn: boolean;
  /** open cups: games really played to the end (CUPS.openMin of them put a player in the running) */
  real?: number;
}

export interface CupFeedItem {
  at: number;
  kind: 'start' | 'ready' | 'result' | 'walkover' | 'bye' | 'replay' | 'toss' | 'left' | 'champion' | 'ended' | 'join' | 'time';
  text: string;
  match?: string;
}

/** a cup as everyone following it sees it (cup:update) */
export interface CupView extends CupCore {
  id: string;
  /** 5 letters to join with (CUPS.codeLength) */
  code: string;
  hostId: string;
  status: CupStatus;
  entrants: CupEntrant[];
  teams: CupTeamView[];
  /** league and group tables by stage id, worked out by the server */
  tables: Record<string, CupRow[]>;
  /** newest first, at most CUPS.feedKeep */
  feed: CupFeedItem[];
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  /** the host's next cup with the same rules (cup:again) */
  nextCode: string | null;
  /** why it ended before a champion ('host', 'idle', 'lobby') */
  endedWhy: string | null;
  /** the coins this finished cup gave, by account (missing: still on, or a cup from before prizes) */
  prizes?: CupPrize[];
  /** the entries paid in, all for the winners (missing: free entry, or they went back) */
  pot?: number;
  /** a lobby with a start time: when it starts by itself; null: it waits for more players (or the host) */
  goAt?: number | null;
  /** open cups: who wants a game now and since when, longest first */
  waiting?: { id: string; at: number }[];
  /** open cups: the people waiting get a table at this time even if it isn't full (null: nobody to seat yet) */
  seatAt?: number | null;
  /** server time when this view was made, for countdowns */
  now: number;
}

/** due: on its way; paid: on the account; limit: over the day's CUP_PRIZE_DAILY, so not paid; gone: the account no longer exists */
export type CupPrizeState = 'due' | 'paid' | 'limit' | 'gone';

/** one person's prize from a finished cup */
export interface CupPrize {
  /** account id */
  id: string;
  /** 1 to 3; 0: the finish prize (CUP_FINISH_PRIZE) */
  place: number;
  /** the prize itself; 0: only a part of the entries (a cup too small for prizes) */
  coins: number;
  state: CupPrizeState;
  /** their part of the entries, on top of coins and outside the day's limit (missing: free entry) */
  pot?: number;
}

/** to every app of a winner once their prize is settled (cup:prize) */
export interface CupPrizeEvent {
  cupId: string;
  code: string;
  name: string;
  /** 1 to 3; 0: the finish prize */
  place: number;
  coins: number;
  /** false: over the day's limit, so coins weren't paid */
  paid: boolean;
  /** their part of the entries, always paid (missing: free entry) */
  pot?: number;
}

/** an entry came back, to every open app of its account (cup:entry): they left before it started (unplayed: before a first game of an open cup), the host took them out, or the cup ended without a winner */
export interface CupEntryEvent {
  cupId: string;
  code: string;
  name: string;
  coins: number;
  why: 'left' | 'removed' | 'ended' | 'unplayed';
}

/** a cup in a list (GET /api/me/cups) */
export interface CupCard {
  id: string;
  code: string;
  name: string;
  trophy: CupTrophyLook;
  /** the named cup (missing from older servers) */
  kind?: CupKind;
  format: CupFormat;
  teams: boolean;
  status: CupStatus;
  sides: number;
  maxSides: number;
  games: GameKind[];
  hostName: string;
  championName: string | null;
  /** where I stand in it: 'ready' (my match is ready), 'playing', 'waiting', 'out', 'champion', 'lobby'; null when I'm not in it */
  mine: 'ready' | 'playing' | 'waiting' | 'out' | 'champion' | 'lobby' | null;
  /** my next match: its label and join deadline (null: no limit); null when none */
  next?: { label: string; deadline: number | null } | null;
  /** sides the prize counts right now (missing from older servers and cups without a prize) */
  prizeSides?: number;
  /** coins I won in it (my part of the entries too) */
  won?: number;
  /** coins to come in (missing: free entry) */
  entry?: number;
  /** the entries paid in so far (missing: free entry) */
  pot?: number;
  /** when it starts by itself, or an open cup's meeting time (null or missing: none) */
  startAt?: number | null;
  /** open cups: when it closes */
  closeAt?: number | null;
  /** open cups: how many people want a game right now */
  waiting?: number;
  /** a friend's cup on my Home: the friend who is in it */
  friend?: { name: string; avatar: string | null };
  /** one cup by its code (GET /api/cups/:code): the first few people in it, first names only (people see it before they log in) */
  people?: { name: string; avatar: string | null }[];
  updatedAt: number;
}

/** admin 🏆 Cups: one cup in the lobby or running, with how far its matches are */
export interface AdminCupRow extends CupCard {
  /** matches being played right now */
  liveMatches: number;
  doneMatches: number;
  totalMatches: number;
}

/** GET /api/admin/cups */
export interface AdminCupsResponse {
  at: string;
  cups: AdminCupRow[];
}

export interface MyCupsResponse {
  cups: CupCard[];
  trophies: CupTrophy[];
  /** cup prizes paid to me today (IST), out of CUP_PRIZE_DAILY */
  prizesToday?: number;
  /** cups my friends are in that I can join now, soonest first (missing from older servers) */
  friends?: CupCard[];
}

/** a cup won, kept on the account (newest first, at most CUPS.trophiesKeep) */
export interface CupTrophy {
  cupId: string;
  name: string;
  trophy: CupTrophyLook;
  format: CupFormat;
  sides: number;
  teams: boolean;
  /** the partner's name in a team cup */
  partner: string | null;
  at: number;
  /** the named cup and how hard it was to win (older trophies: missing) */
  kind?: CupKind;
  tier?: CupTier;
  /** players in the cup (teams count both) and matches the champion won */
  players?: number;
  wins?: number;
}

/** a named cup shown on a player's profile, at the best tier they won it */
export interface FeaturedCup {
  kind: CupKind;
  teams: boolean;
  tier: CupTier;
}

/** a named cup's key on shelves and in featured picks: "knockout:solo", "league:team" */
export const cupShelfKey = (kind: CupKind, teams: boolean): string => `${kind}:${teams ? 'team' : 'solo'}`;

/** to every app of the players: their match is ready (cup:ready) */
export interface CupReadyEvent {
  cupId: string;
  code: string;
  name: string;
  match: { id: string; label: string; game: GameKind | null };
  deadline: number | null;
}

/** a friend asks you into their cup (cup:invited) */
export interface CupInviteEvent {
  cupId: string;
  code: string;
  name: string;
  fromId: string;
  fromName: string;
  /** coins to come in (missing: free entry) */
  entry?: number;
}

/** to every app of the people in a cup: it starts soon, or it's time to meet (cup:soon) */
export interface CupSoonEvent {
  cupId: string;
  code: string;
  name: string;
  /** the start (open cups: the meeting time) */
  at: number;
  open: boolean;
}

/** someone in an open cup wants a game and nobody was free (cup:call) */
export interface CupCallEvent {
  cupId: string;
  code: string;
  name: string;
  fromId: string;
  fromName: string;
}

/** to every app of a player when their cups change: matches ready to play and cups waiting in the lobby (cup:mine) */
export interface CupMineEvent {
  ready: number;
  lobby: number;
}

/** RoomView.cupMatch: this room plays a cup match */
export interface CupMatchLink {
  cupId: string;
  code: string;
  name: string;
  trophy: CupTrophyLook;
  /** the named cup (missing from older servers) */
  kind?: CupKind;
  matchId: string;
  label: string;
  /** 0 for a one-room match; 1 and 2 for the two boards of a team match, 3 for its decider */
  board: number;
  bestOf: number;
  /** series wins so far by side name (best of 3 / 5), or board points */
  score: { name: string; wins: number }[];
  /** account ids expected in this room */
  players: string[];
  /** the expected players with their seat in this room (member id once seated) and whether they're here and connected */
  expected?: { id: string; name: string; avatar: string | null; member: string | null; here: boolean }[];
  /** turn-up deadline while waiting for players (ms since 1970); null: no limit */
  deadline: number | null;
  /** the match is settled: who goes on, in words ("Ravi wins the Semi-final"); null while it's on */
  decided: string | null;
  /** the next game of this match starts at this time (series, replays); null when none is coming */
  nextGameAt: number | null;
}

/** cups' limits, shared by the app and the server */
export const CUPS = {
  minSolo: 3,
  maxSolo: 16,
  minTeams: 2,
  maxTeams: 8,
  maxRounds: 10,
  nameMax: 32,
  codeLength: 5,
  /** minutes to join a ready match: 0 = no limit; 5 together now, 120 over the day, 1440 over a few days */
  turnUpChoices: [0, 3, 5, 10, 120, 1440],
  /** unfinished cups one account may host / be in */
  hostLimit: 2,
  memberLimit: 6,
  /** draws or ties at the cut played again before the coin decides */
  maxReplays: 2,
  /** games of one match that may end early or abort before the coin decides */
  maxStops: 2,
  feedKeep: 30,
  trophiesKeep: 30,
  /** named cups a player can show on their profile */
  featuredMax: 3,
  /** open cups: this many of a player's best games count, this many real games put them in the running, and this many is the most they may play */
  openBest: 5,
  openMin: 3,
  openMax: 20,
  /** open cups: minutes from now they must stay open at least, and hours at most */
  openShortest: 20,
  openLongest: 24,
  /** the smallest entry a host can ask (the biggest: CoinPrices.cupEntryMax) */
  entryMin: 10,
  /** a start time can be this many days ahead; everyone in the cup is reminded this many minutes before */
  startAheadDays: 7,
  remindMin: 15,
} as const;

/** cup prizes: 1st place's coins by people playing, from CUP_PRIZE_MIN up to CUPS.maxSolo; each step is bigger than the one before (2nd and 3rd: cupPrizes in the engine) */
export const CUP_PRIZE_FIRST: readonly number[] = [17_000, 20_000, 24_000, 30_000, 39_000, 50_000, 63_000, 78_000, 95_000, 115_000, 140_000, 170_000, 205_000, 250_000];
/** the fewest people who win a prize */
export const CUP_PRIZE_MIN = 3;
/** cup prizes one account can be paid in a day (IST), so cups can't be farmed */
export const CUP_PRIZE_DAILY = 3;
/** the finish prize: everyone who played their games to the end without a top place (cupFinishers in the engine), in cups that give prizes */
export const CUP_FINISH_PRIZE = 1_000;
/** finish prizes one account can be paid in a day (IST); they don't use up CUP_PRIZE_DAILY */
export const CUP_FINISH_DAILY = 3;

/** team names and colours in team cups, in order */
export const CUP_TEAM_LOOKS: readonly { name: string; emoji: string; color: string }[] = [
  { name: 'Team Sher', emoji: '🦁', color: '#ff8a3d' },
  { name: 'Team Baaz', emoji: '🦅', color: '#2fb8ff' },
  { name: 'Team Haathi', emoji: '🐘', color: '#8b5cff' },
  { name: 'Team Cheetah', emoji: '🐆', color: '#ffc93c' },
  { name: 'Team Mor', emoji: '🦚', color: '#22c58b' },
  { name: 'Team Naag', emoji: '🐍', color: '#ff4fa3' },
  { name: 'Team Bhaalu', emoji: '🐻', color: '#c8875a' },
  { name: 'Team Bagh', emoji: '🐯', color: '#ff5252' },
];

/** the trophies a host can pick */
export const CUP_TROPHIES: readonly { id: CupTrophyLook; name: string }[] = [
  { id: 'gold', name: 'Gold Cup' },
  { id: 'silver', name: 'Silver Star' },
  { id: 'diamond', name: 'Diamond Cup' },
  { id: 'kalash', name: 'Kalash' },
];

/** the named cups, in the order shelves show them */
export const CUP_KINDS: readonly CupKind[] = ['knockout', 'tables', 'league', 'groups', 'open'];
export const CUP_KIND_NAMES: Record<CupKind, string> = { knockout: 'Knockout Cup', tables: 'Tables Cup', league: 'League Shield', groups: 'Grand Cup', open: 'Open Cup' };
/** trophy tiers, weakest first */
export const CUP_TIERS: readonly CupTier[] = ['bronze', 'silver', 'gold', 'legend'];
export const CUP_TIER_NAMES: Record<CupTier, string> = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold', legend: 'Legend' };
/** lowest score for each tier; score = players + 2 × matches the champion won */
export const CUP_TIER_MIN: Record<CupTier, number> = { bronze: 0, silver: 10, gold: 16, legend: 22 };

/** room notes and refusals for the host's watcher talk switch */
export const WATCH_TALK_TEXT = {
  on: (host: string) => `🗣️ ${host} let watchers talk`,
  off: (host: string) => `🤐 ${host} muted watchers`,
  refused: 'The host muted watchers',
} as const;

export type Role = 'user' | 'admin';

/** lifetime numbers stored on an account */
export interface LifetimeStats {
  gamesPlayed: number;
  wins: number;
  losses: number;
  bluffs: number;
  bluffsCaught: number;
  goodCalls: number;
  wrongCalls: number;
  cardsPickedUp: number;
  /** plays made (counted since bots came; older games aren't in it) */
  plays: number;
  /** plays by others this player could have called bluff on */
  chances: number;
  /** of gamesPlayed, how many were Crazy 7 (Bluff bots read only Bluff games) */
  crazy7Games: number;
  /** of gamesPlayed, how many were Rang (older accounts: missing) */
  rangGames?: number;
  /** per game: played, won and the game's own counters, counted from Game Baithak on (older accounts: missing) */
  perGame?: Partial<Record<GameKind, GameTally>>;
  /** XP from missions and secret mission cards (older accounts: 0) */
  bonusXp: number;
  /** cups played to the end, and cups won (older accounts: missing) */
  cupsPlayed?: number;
  cupsWon?: number;
  /** cups won by named cup (older accounts: missing) */
  cupKinds?: Partial<Record<CupKind, number>>;
  /** hard missions finished, a mark on the profile (missing: none) */
  hardMissions?: number;
}

/** XP from each finished game: playing it, winning, catching a liar, and each bluff nobody caught; missions add bonusXp */
export const XP_RULES = { game: 20, win: 50, goodCall: 5, cleanBluff: 3 } as const;

export function xpOf(s: LifetimeStats): number {
  return (
    s.gamesPlayed * XP_RULES.game +
    s.wins * XP_RULES.win +
    s.goodCalls * XP_RULES.goodCall +
    Math.max(0, s.bluffs - s.bluffsCaught) * XP_RULES.cleanBluff +
    (s.bonusXp ?? 0)
  );
}

/** what a daily or weekly mission counts, from each finished game of MIN_REWARD_GAME_SEC or more (logged in, not removed) */
export type MissionCounter =
  /** games finished, either game */
  | 'games'
  /** games won (a 2v2 team win counts) */
  | 'wins'
  /** Bluff: calls that turned over a fake */
  | 'goodCalls'
  /** Bluff: lies nobody caught */
  | 'cleanBluffs'
  /** Crazy 7 games finished */
  | 'crazy7Games'
  /** Crazy 7 games won */
  | 'crazy7Wins'
  /** Crazy 7: 7s played */
  | 'sevens'
  /** games finished with an accepted friend at the table */
  | 'friendGames'
  /** secret mission cards done */
  | 'secrets'
  /** Bluff games won */
  | 'bluffWins'
  /** Bluff: lies told (plays with a fake in them), caught or not */
  | 'bluffs'
  /** games whose result moved rank points finished, and won */
  | 'rankedGames'
  | 'rankedWins'
  /** 2 vs 2 games won */
  | 'teamWins'
  /** games won with an accepted friend at the table */
  | 'friendWins'
  /** Crazy 7: "last card" said in time */
  | 'lastCalls'
  /** Crazy 7: a waiting 7 answered with your own 7 */
  | 'stacks'
  /** Rang games finished, and won */
  | 'rangGames'
  | 'rangWins'
  /** Ludo games finished and won, gotis knocked off, gotis home, sixes rolled */
  | 'ludoGames'
  | 'ludoWins'
  | 'ludoKills'
  | 'ludoHome'
  | 'ludoSixes';

export type MissionPeriod = 'daily' | 'weekly';

export interface MissionDef {
  id: string;
  period: MissionPeriod;
  emoji: string;
  title: string;
  counter: MissionCounter;
  goal: number;
  coins: number;
  xp: number;
  /** needs a real friend at the table; each day's and each week's set is dealt with exactly one (a swap may change that) */
  social: boolean;
}

/** 3 missions a day and 3 a week, each set with one social mission; daily ones start again at IST midnight, weekly ones on Monday */
export const MISSIONS: readonly MissionDef[] = [
  { id: 'd-games3', period: 'daily', emoji: '🎴', title: 'Finish 3 games', counter: 'games', goal: 3, coins: 150, xp: 30, social: false },
  { id: 'd-win1', period: 'daily', emoji: '🏆', title: 'Win a game', counter: 'wins', goal: 1, coins: 200, xp: 40, social: false },
  { id: 'd-catch2', period: 'daily', emoji: '🕵️', title: 'Catch 2 liars in Bluff', counter: 'goodCalls', goal: 2, coins: 150, xp: 30, social: false },
  { id: 'd-sneak3', period: 'daily', emoji: '😎', title: 'Get 3 lies past everyone in Bluff', counter: 'cleanBluffs', goal: 3, coins: 150, xp: 30, social: false },
  { id: 'd-ludogames2', period: 'daily', emoji: '🎲', title: 'Finish 2 games of Ludo', counter: 'ludoGames', goal: 2, coins: 150, xp: 30, social: false },
  { id: 'd-ludokills3', period: 'daily', emoji: '💥', title: 'Knock off 3 gotis in Ludo', counter: 'ludoKills', goal: 3, coins: 200, xp: 40, social: false },
  { id: 'd-ludosixes8', period: 'daily', emoji: '🎯', title: 'Roll 8 sixes in Ludo', counter: 'ludoSixes', goal: 8, coins: 150, xp: 30, social: false },
  { id: 'd-ranggames2', period: 'daily', emoji: '🌈', title: 'Finish 2 games of Rang', counter: 'rangGames', goal: 2, coins: 150, xp: 30, social: false },
  { id: 'd-c7games2', period: 'daily', emoji: '7️⃣', title: 'Finish 2 games of Crazy 7', counter: 'crazy7Games', goal: 2, coins: 150, xp: 30, social: false },
  { id: 'd-sevens3', period: 'daily', emoji: '🃏', title: 'Play 3 sevens in Crazy 7', counter: 'sevens', goal: 3, coins: 150, xp: 30, social: false },
  { id: 'd-secret1', period: 'daily', emoji: '🤫', title: 'Complete a secret mission', counter: 'secrets', goal: 1, coins: 150, xp: 30, social: false },
  { id: 'd-friend1', period: 'daily', emoji: '👯', title: 'Finish a game with a friend', counter: 'friendGames', goal: 1, coins: 200, xp: 40, social: true },
  { id: 'd-friend2', period: 'daily', emoji: '👯', title: 'Finish 2 games with friends', counter: 'friendGames', goal: 2, coins: 250, xp: 50, social: true },
  { id: 'd-games5', period: 'daily', emoji: '🔥', title: 'Finish 5 games', counter: 'games', goal: 5, coins: 250, xp: 50, social: false },
  { id: 'd-wins3', period: 'daily', emoji: '🏆', title: 'Win 3 games', counter: 'wins', goal: 3, coins: 350, xp: 60, social: false },
  { id: 'd-bluffwin1', period: 'daily', emoji: '😏', title: 'Win a game of Bluff', counter: 'bluffWins', goal: 1, coins: 200, xp: 40, social: false },
  { id: 'd-lies6', period: 'daily', emoji: '🤥', title: 'Tell 6 lies in Bluff', counter: 'bluffs', goal: 6, coins: 150, xp: 30, social: false },
  { id: 'd-catch5', period: 'daily', emoji: '🔍', title: 'Catch 5 liars in Bluff', counter: 'goodCalls', goal: 5, coins: 250, xp: 50, social: false },
  { id: 'd-ranked2', period: 'daily', emoji: '🏅', title: 'Finish 2 ranked games', counter: 'rankedGames', goal: 2, coins: 250, xp: 50, social: false },
  { id: 'd-teamwin1', period: 'daily', emoji: '🤝', title: 'Win a 2 vs 2 game', counter: 'teamWins', goal: 1, coins: 200, xp: 40, social: false },
  { id: 'd-lastcall2', period: 'daily', emoji: '📢', title: 'Say last card in time twice in Crazy 7', counter: 'lastCalls', goal: 2, coins: 150, xp: 30, social: false },
  { id: 'd-stack1', period: 'daily', emoji: '🔁', title: 'Answer a 7 with your own 7', counter: 'stacks', goal: 1, coins: 200, xp: 40, social: false },
  { id: 'd-friendwin1', period: 'daily', emoji: '🥳', title: 'Win a game with a friend at the table', counter: 'friendWins', goal: 1, coins: 300, xp: 50, social: true },
  { id: 'w-games15', period: 'weekly', emoji: '🎴', title: 'Finish 15 games', counter: 'games', goal: 15, coins: 1_000, xp: 150, social: false },
  { id: 'w-wins5', period: 'weekly', emoji: '🏆', title: 'Win 5 games', counter: 'wins', goal: 5, coins: 1_200, xp: 200, social: false },
  { id: 'w-catch10', period: 'weekly', emoji: '🕵️', title: 'Catch 10 liars in Bluff', counter: 'goodCalls', goal: 10, coins: 1_000, xp: 150, social: false },
  { id: 'w-sneak12', period: 'weekly', emoji: '😎', title: 'Get 12 lies past everyone in Bluff', counter: 'cleanBluffs', goal: 12, coins: 1_000, xp: 150, social: false },
  { id: 'w-ludowins3', period: 'weekly', emoji: '🎲', title: 'Win 3 games of Ludo', counter: 'ludoWins', goal: 3, coins: 1_000, xp: 150, social: false },
  { id: 'w-ludohome20', period: 'weekly', emoji: '🏠', title: 'Bring 20 gotis home in Ludo', counter: 'ludoHome', goal: 20, coins: 1_000, xp: 150, social: false },
  { id: 'w-rangwins3', period: 'weekly', emoji: '🌈', title: 'Win 3 games of Rang', counter: 'rangWins', goal: 3, coins: 1_000, xp: 150, social: false },
  { id: 'w-c7wins3', period: 'weekly', emoji: '7️⃣', title: 'Win 3 games of Crazy 7', counter: 'crazy7Wins', goal: 3, coins: 1_000, xp: 150, social: false },
  { id: 'w-secret5', period: 'weekly', emoji: '🤫', title: 'Complete 5 secret missions', counter: 'secrets', goal: 5, coins: 1_000, xp: 150, social: false },
  { id: 'w-friend5', period: 'weekly', emoji: '👯', title: 'Finish 5 games with friends', counter: 'friendGames', goal: 5, coins: 1_200, xp: 200, social: true },
  { id: 'w-games40', period: 'weekly', emoji: '🔥', title: 'Finish 40 games', counter: 'games', goal: 40, coins: 2_500, xp: 400, social: false },
  { id: 'w-wins15', period: 'weekly', emoji: '🏆', title: 'Win 15 games', counter: 'wins', goal: 15, coins: 3_000, xp: 500, social: false },
  { id: 'w-bluffwins8', period: 'weekly', emoji: '😏', title: 'Win 8 games of Bluff', counter: 'bluffWins', goal: 8, coins: 2_000, xp: 300, social: false },
  { id: 'w-lies40', period: 'weekly', emoji: '🤥', title: 'Tell 40 lies in Bluff', counter: 'bluffs', goal: 40, coins: 1_200, xp: 200, social: false },
  { id: 'w-catch25', period: 'weekly', emoji: '🔍', title: 'Catch 25 liars in Bluff', counter: 'goodCalls', goal: 25, coins: 2_000, xp: 300, social: false },
  { id: 'w-sneak30', period: 'weekly', emoji: '🗿', title: 'Get 30 lies past everyone in Bluff', counter: 'cleanBluffs', goal: 30, coins: 2_000, xp: 300, social: false },
  { id: 'w-ranked10', period: 'weekly', emoji: '🏅', title: 'Finish 10 ranked games', counter: 'rankedGames', goal: 10, coins: 2_000, xp: 300, social: false },
  { id: 'w-rankedwins5', period: 'weekly', emoji: '🎖️', title: 'Win 5 ranked games', counter: 'rankedWins', goal: 5, coins: 2_500, xp: 400, social: false },
  { id: 'w-teamwins3', period: 'weekly', emoji: '🤝', title: 'Win 3 games of 2 vs 2', counter: 'teamWins', goal: 3, coins: 1_500, xp: 250, social: false },
  { id: 'w-c7games10', period: 'weekly', emoji: '🌀', title: 'Finish 10 games of Crazy 7', counter: 'crazy7Games', goal: 10, coins: 1_200, xp: 200, social: false },
  { id: 'w-stacks5', period: 'weekly', emoji: '🔁', title: 'Answer 5 sevens with your own 7', counter: 'stacks', goal: 5, coins: 1_200, xp: 200, social: false },
  { id: 'w-friend15', period: 'weekly', emoji: '👯', title: 'Finish 15 games with friends', counter: 'friendGames', goal: 15, coins: 2_000, xp: 300, social: true },
  { id: 'w-friendwins5', period: 'weekly', emoji: '🥳', title: 'Win 5 games with a friend at the table', counter: 'friendWins', goal: 5, coins: 2_500, xp: 400, social: true },
];

/** missions in each day's set and in each week's set */
export const MISSIONS_PER_SET = 4;

/** the hard missions: one is on offer each week, the same for everyone. Bought with coins (CoinPrices.hardMission), HARD_MISSION_DAYS to finish it, XP only */
export const HARD_MISSIONS: readonly MissionDef[] = [
  { id: 'h-wins30', period: 'weekly', emoji: '🏆', title: 'Win 30 games', counter: 'wins', goal: 30, coins: 0, xp: 3_000, social: false },
  { id: 'h-games80', period: 'weekly', emoji: '🔥', title: 'Finish 80 games', counter: 'games', goal: 80, coins: 0, xp: 3_000, social: false },
  { id: 'h-friendwins12', period: 'weekly', emoji: '🥳', title: 'Win 12 games with a friend at the table', counter: 'friendWins', goal: 12, coins: 0, xp: 3_000, social: true },
  { id: 'h-friends30', period: 'weekly', emoji: '👯', title: 'Finish 30 games with friends', counter: 'friendGames', goal: 30, coins: 0, xp: 3_000, social: true },
];
/** a bought hard mission runs this many days; the next one can be bought after that */
export const HARD_MISSION_DAYS = 7;

/** the catalogue entry for a mission id, or null (a hard one too) */
export const missionOf = (id: string | null | undefined) => MISSIONS.find((m) => m.id === id) ?? HARD_MISSIONS.find((m) => m.id === id) ?? null;

/** MissionsResponse.hard: the hard mission I bought, else the one on offer this week */
export interface HardMissionView {
  /** a HARD_MISSIONS id */
  id: string;
  /** coins to start it (0: switched off, only a running one shows) */
  price: number;
  /** bought: it ends then, and the next can be bought (ISO); null: not bought */
  endsAt: string | null;
  progress: number;
  /** reached the goal; its XP was added right then */
  done: boolean;
}

/** one of a player's current missions */
export interface MissionView {
  id: string;
  /** counted so far, at most the goal */
  progress: number;
  /** reached the goal; its coins and XP were added right then */
  done: boolean;
}

/** GET /api/me/missions and the swap: today's and this week's missions */
export interface MissionsResponse {
  daily: MissionView[];
  weekly: MissionView[];
  /** today's free swap of one unfinished mission is still there */
  rerollLeft: boolean;
  /** when today's set and this week's set start again (ISO time) */
  dailyResetAt: string;
  weeklyResetAt: string;
  /** missing: switched off, or an older server */
  hard?: HardMissionView;
}

/** POST /api/me/missions/hard, body { price } as the app showed it: buys this week's hard mission; coins: what I have left */
export type HardMissionResponse = MissionsResponse & { coins: number };

/** a secret mission card: one per person per game, dealt at random when the game starts, revealed at game over */
export interface SecretMissionDef {
  id: string;
  game: GameKind;
  emoji: string;
  title: string;
  /** how it counts, in one line */
  how: string;
  goal: number;
}

export const SECRET_MISSIONS: readonly SecretMissionDef[] = [
  { id: 'catch2', game: 'bluff', emoji: '🕵️', title: 'Catch 2 liars', how: 'Two bluff calls that turn over a fake', goal: 2 },
  { id: 'sneak2', game: 'bluff', emoji: '😎', title: 'Get 2 lies past everyone', how: 'Two plays with a fake in them that stand or survive a call', goal: 2 },
  { id: 'bigLie', game: 'bluff', emoji: '🎭', title: 'Get a lie of 3 or more cards past everyone', how: 'One play of 3 or more cards with a fake in it that stands or survives a call', goal: 1 },
  { id: 'bait', game: 'bluff', emoji: '🪤', title: 'Get called on the truth', how: 'Put down only real cards and have someone call bluff on them', goal: 1 },
  { id: 'bigDrop', game: 'bluff', emoji: '🃏', title: 'Put down 4 cards in one go', how: '4 or more cards in one play, truth or lie', goal: 1 },
  { id: 'sevens2', game: 'crazy7', emoji: '7️⃣', title: 'Play two 7s', how: 'Any two 7s; one that answers a 7 counts too', goal: 2 },
  { id: 'stack7', game: 'crazy7', emoji: '🔁', title: 'Answer a 7 with your own 7', how: 'When a 7 makes you pick, play your own 7 instead (only dealt with Stack 7s on)', goal: 1 },
  { id: 'lastCard', game: 'crazy7', emoji: '📢', title: 'Say last card in time', how: 'Tap 📢 Last card before anyone else moves', goal: 1 },
  { id: 'rgStack', game: 'rang', emoji: '➕', title: 'Answer a +2 or +4 with your own', how: 'When a +2 or +4 makes you pick, stack your own instead (only dealt with stacking on)', goal: 1 },
  { id: 'rgWilds', game: 'rang', emoji: '🌈', title: 'Play two wilds', how: 'Any two Wild or Wild +4 cards', goal: 2 },
  { id: 'rgLast', game: 'rang', emoji: '📢', title: 'Say last card in time', how: 'Tap 📢 Last card before anyone else moves', goal: 1 },
];

/** the catalogue entry for a secret mission id, or null */
export const secretMissionOf = (id: string | null | undefined) => SECRET_MISSIONS.find((m) => m.id === id) ?? null;

/** bonus XP for a secret mission card done in a game that counts (logged in, finished, MIN_REWARD_GAME_SEC or more) */
export const SECRET_XP = 25;

/** my own secret mission card while the game runs (and at its end) */
export interface SecretView {
  id: string;
  /** counted so far from my own game, at most the goal */
  progress: number;
  done: boolean;
}

/** points a game gives in the weekly friends league (never coins); only games of MIN_REWARD_GAME_SEC or more with 2+ logged-in people count */
export const LEAGUE_POINTS = { game: 1, win: 10, goodCall: 3, cleanBluff: 2 } as const;

/** each week's side titles: most points, most liars caught, most lies nobody caught */
export const LEAGUE_CROWNS = [
  { id: 'champion', emoji: '👑', title: 'Champion of the week', stat: 'points' },
  { id: 'cid', emoji: '🕵️', title: 'CID of the week', stat: 'goodCalls' },
  { id: 'jhootha', emoji: '🤥', title: 'Jhootha No. 1', stat: 'cleanBluffs' },
] as const;
export type LeagueCrownId = (typeof LEAGUE_CROWNS)[number]['id'];

/** one player's week in the league */
export interface LeagueStats {
  points: number;
  games: number;
  wins: number;
  goodCalls: number;
  cleanBluffs: number;
}

export interface LeagueRow extends LeagueStats {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  level: number;
  /** 1-based place on this board; ties share a place */
  place: number;
  me: boolean;
}

/** one week's board: me and my friends who played that week (hidden friends left out), best first */
export interface LeagueBoard {
  /** the IST Monday the week started (YYYY-MM-DD) */
  week: string;
  rows: LeagueRow[];
  /** who holds each crown (ties share it); a crown nobody scored for is left out */
  crowns: { id: LeagueCrownId; userIds: string[]; value: number }[];
}

/** GET /api/me/league */
export interface LeagueResponse {
  thisWeek: LeagueBoard;
  /** last week's final board; null when nobody on it played */
  lastWeek: LeagueBoard | null;
  /** when this week ends (ISO time, Monday 00:00 IST) */
  resetAt: string;
  /** I'm left off my friends' boards (I still see mine) */
  hidden: boolean;
}

/** the Dosti meter: finished games together; levels never go down */
export const DOSTI_LEVELS = [
  { level: 1, games: 1, name: 'Hi-Hello' },
  { level: 2, games: 5, name: 'Dost' },
  { level: 3, games: 15, name: 'Pakke Dost' },
  { level: 4, games: 40, name: 'Jigri Yaar' },
  { level: 5, games: 100, name: 'Jaan se Pyaare' },
] as const;

/** the Dosti level for a number of games together, or null before the first */
export const dostiOf = (games: number) => [...DOSTI_LEVELS].reverse().find((d) => games >= d.games) ?? null;

/** decided games (one finished ahead of the other) needed before a Rival or Nemesis tag shows */
export const RIVAL_MIN_GAMES = 10;

/** my record against one friend, from our saved games together */
export interface RivalRecord {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  level: number;
  /** finished games together: the Dosti meter */
  games: number;
  /** games I finished ahead of them, and they of me; games where neither was ahead aren't in either */
  ahead: number;
  behind: number;
  /** times I caught them lying, and they caught me (counted since this came in) */
  iCaught: number;
  theyCaught: number;
  /** rival: a close record; nemesis: they finish ahead most of the time; null until RIVAL_MIN_GAMES decided games */
  tag: 'rival' | 'nemesis' | null;
}

/** GET /api/me/rivals: every friend I've finished a game with, most games first */
export interface RivalsResponse {
  records: RivalRecord[];
}

/** ranked divisions by rank points; you keep showing one until you're RANK_PROTECTION points below its start */
export const RANK_DIVISIONS = [
  // tiers: equal steps shown as Gold 1, Gold 2… (1 is the lowest); display only, points and protection work per division
  // how much a win and a loss move points in each division is server-only (services/ranked.ts), never sent to apps
  { id: 'bronze', name: 'Bronze', emoji: '🥉', min: 0, tiers: 3 },
  { id: 'silver', name: 'Silver', emoji: '🥈', min: 300, tiers: 3 },
  { id: 'gold', name: 'Gold', emoji: '🥇', min: 700, tiers: 4 },
  { id: 'platinum', name: 'Platinum', emoji: '💠', min: 1_200, tiers: 4 },
  { id: 'diamond', name: 'Diamond', emoji: '💎', min: 1_800, tiers: 5 },
  { id: 'badshah', name: 'Bluff Badshah', emoji: '👑', min: 2_500, tiers: 1 },
] as const;

/** where each tier of a division starts, lowest first (one entry for a division without tiers) */
export function tierStarts(id: RankDivisionId): number[] {
  const i = RANK_DIVISIONS.findIndex((d) => d.id === id);
  const d = RANK_DIVISIONS[i];
  const end = RANK_DIVISIONS[i + 1]?.min ?? d.min;
  return Array.from({ length: d.tiers }, (_, t) => Math.ceil(d.min + ((end - d.min) * t) / d.tiers));
}

/** the tier (1 is the lowest) for these points in the division shown; under its start (its protection) counts as tier 1; null without tiers */
export function rankTier(points: number, id: RankDivisionId): number | null {
  const starts = tierStarts(id);
  if (starts.length < 2) return null;
  let tier = 1;
  starts.forEach((at, t) => points >= at && (tier = t + 1));
  return tier;
}

/** "Gold 2", or "Bluff Badshah" for a division without tiers */
export function rankName(points: number, id: RankDivisionId): string {
  const d = RANK_DIVISIONS.find((x) => x.id === id) ?? RANK_DIVISIONS[0];
  const tier = rankTier(points, d.id);
  return tier === null ? d.name : `${d.name} ${tier}`;
}

/** the next tier or division up from here, and the points where it starts; null at the top */
export function nextRankStep(points: number, id: RankDivisionId): { name: string; emoji: string; at: number } | null {
  const i = RANK_DIVISIONS.findIndex((d) => d.id === id);
  const d = RANK_DIVISIONS[i];
  const higher = tierStarts(d.id).find((at) => at > points);
  if (higher !== undefined) return { name: rankName(higher, d.id), emoji: d.emoji, at: higher };
  const up = RANK_DIVISIONS[i + 1];
  return up ? { name: rankName(up.min, up.id), emoji: up.emoji, at: up.min } : null;
}

/** points can fall this far below a division's start before the division shown drops to the one below */
export const RANK_PROTECTION = 50;
export type RankDivisionId = (typeof RANK_DIVISIONS)[number]['id'];

/** the division for some rank points */
export const divisionOf = (points: number) => [...RANK_DIVISIONS].reverse().find((d) => points >= d.min) ?? RANK_DIVISIONS[0];

/** a new season starts everyone this many divisions below where they ended the last one (never below 0) */
export const RANK_SEASON_DROP = 1.5;

/** an admin's new season starts this many days after they ask for it */
export const SEASON_START_DELAY_DAYS = 7;

/** a season normally runs about a month; from this day on the admin's button reminds them to start the next one */
export const SEASON_REMIND_DAY = 23;

/** one finished season of a player's, for their history */
export interface SeasonResult {
  season: number;
  division: RankDivisionId;
  points: number;
  games: number;
  wins: number;
}

/** my ranked standing this season */
export interface RankView {
  season: number;
  points: number;
  division: RankDivisionId;
  /** the start of the division shown; points may go RANK_PROTECTION below it before that division drops */
  floor: number;
  games: number;
  wins: number;
  /** today's change so far (no limit) */
  today: number;
  /** when this season started, and when the next one starts once an admin asked for it (ISO); null when not known or not asked */
  startedAt?: string | null;
  nextAt?: string | null;
  /** earlier seasons played, newest first (missing from older servers) */
  history?: SeasonResult[];
}

/** XP needed to reach a level: each level needs 100 more than the last (0, 100, 300, 600, 1000…) */
export const xpForLevel = (level: number) => 50 * (level - 1) * level;

export function levelOf(s: LifetimeStats): number {
  const xp = xpOf(s);
  let level = 1;
  while (xp >= xpForLevel(level + 1)) level++;
  return level;
}

/** account data the API returns; never includes the password hash */
export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  /** when this player may change their own name again (ISO); null: now. The first change is free, then one every NAME_CHANGE_DAYS; admins any time (missing from older servers) */
  nameChangeAt?: string | null;
  /** an admin turned a password reset code on for this account (still usable): Profile shows Change password with the code (missing from older servers: off) */
  resetCodeOn?: boolean;
  /** when this account last asked the admins for a password change (ISO), null if never; another ask waits PASSWORD_REQUEST_EVERY_H (missing from older servers) */
  /** since POST /api/me/contact: its last message to the admins of any kind; the next one may go PASSWORD_REQUEST_EVERY_H hours later */
  passwordRequestAt?: string | null;
  /** messages to the admins this account may still send today, 0 to CONTACT_PER_DAY (missing from older servers) */
  contactLeft?: number;
  /** chosen avatar ("face.bg"); null shows the first letter */
  avatar: string | null;
  /** chosen card back (CARD_BACKS id); null until picked (shown as the classic back) */
  cardBack: string | null;
  /** chosen table theme (TABLE_THEMES id); null until picked (shown as classic green) */
  tableTheme: string | null;
  role: Role;
  coins: number;
  stats: LifetimeStats;
  createdAt: string;
  /** coins this player can still give friends today */
  giftLeft: number;
  /** games whose practice tutorial this account has finished or skipped */
  tutorials: GameKind[];
  /** games this account starred: the home list shows them first, most played by me first (missing from older servers) */
  favGames?: GameKind[];
  /** this season's ranked standing; everyone starts at Bronze (older servers send null before a ranked game) */
  rank: RankView | null;
  /** days in a row this player opened the app (login streak); 0 before the first (missing from older servers) */
  loginStreak?: number;
  /** used today's free spin (missing from older servers) */
  spunToday?: boolean;
  /** rescue coins still to get today (RESCUE.perDay a day; missing from older servers) */
  rescuesLeft?: number;
  /** friend spins waiting: one for each friend I brought who has played enough (missing from older servers) */
  friendSpins?: number;
  /** I came through a friend's link: the sure coins my first real game with someone pays; null once paid or without a link (missing from older servers) */
  welcomeGift?: { coins: number; from: string } | null;
  /** cups won, newest first (missing from older servers) */
  trophies?: CupTrophy[];
  /** named cups pinned to show on the profile, in the order picked (empty: none picked; missing from older servers) */
  featuredCups?: FeaturedCup[];
}

export interface AuthResponse {
  token: string;
  user: PublicUser;
  /** daily login bonus just added (0 if already claimed today) */
  bonus: number;
  /** a sign-up through a friend's link: who gets a friend request from me (missing without one) */
  invitedBy?: string;
}

export interface MyGameStats {
  bluffs: number;
  caught: number;
  goodCalls: number;
  wrongCalls: number;
  pickedUp: number;
  /** Crazy 7 and Rang: cards picked from the deck (older games: missing) */
  picks?: number;
}

export interface GameSummary {
  id: string;
  roomCode: string;
  endedAt: string;
  durationSec: number;
  status: 'finished' | 'ended_early';
  /** older games are Bluff */
  game: GameKind;
  decks: 1 | 2;
  stake: number;
  place: number | null;
  won: boolean;
  lost: boolean;
  kicked: boolean;
  /** stake won (+) or lost (-) */
  coinChange: number;
  bonus: number;
  my: MyGameStats | null;
  myAwards: { emoji: string; title: string }[];
  players: { name: string; place: number | null; loser: boolean; guest: boolean; kicked: boolean; bot: boolean }[];
  /** a step-by-step replay was saved (missing on older servers) */
  hasReplay?: boolean;
}

/** saved games are cleared after this many days (stats and totals on the account stay) */
export const GAME_HISTORY_DAYS = 30;
/** games per page in the game history lists */
export const GAME_PAGE_SIZE = 10;

/** one page of a player's saved games, newest first (GET /api/me/games, /api/admin/users/:id/games) */
export interface GamePage {
  games: GameSummary[];
  /** saved games matching the filter */
  total: number;
  /** the page sent, 1 = newest; lowered to the last page when older games were cleared meanwhile */
  page: number;
  size: number;
  /** the filter used, null = every game */
  game: GameKind | null;
  /** saved games per game (whatever the filter), most first */
  byGame: { game: GameKind; count: number }[];
}

/** extra numbers for the player's own profile page */
export interface ProfileOverview {
  /** place by coins among all accounts, 1 = most coins */
  coinRank: number;
  players: number;
  friends: number;
  /** today's daily login reward already received */
  loginBonusToday: boolean;
  /** games counted towards today's game rewards */
  gamesToday: number;
}

/** what an admin sees about an account */
export interface AdminUser extends PublicUser {
  /** the last password sign-in (a phone stays signed in for weeks, so this can be old while they play daily) */
  lastLoginAt: string | null;
  /** the app is open on some device right now (missing from older servers) */
  online?: boolean;
  /** when the app was last open (ISO), else the last sign-in; null while online or if never seen (missing from older servers) */
  lastSeen?: string | null;
  blocked: boolean;
  /** a forgot-password reset code is on until then (ISO); null or missing: off */
  resetCodeUntil?: string | null;
  /** the account was deleted by an admin (personal data erased, login blocked) */
  deleted?: boolean;
}

export type AuditAction = 'coins' | 'make_admin' | 'update' | 'password' | 'gift' | 'settings' | 'shop' | 'friends' | 'delete';

/** forgot password: an admin turns a 6-digit code on for one account; it lasts `hours`, and `tries` wrong codes end it */
/** since 2026-12-25 `tries` is per network (that network is then refused, the code stays); `maxTries` wrong codes in all end it */
export const RESET_CODE = { digits: 6, hours: 24, tries: 5, maxTries: 50 } as const;

/**
 * asking the admins for a password change: Profile → Settings (logged in: POST /api/me/password-request, no body) or the
 * Forgot password screen (logged out: POST /auth/password-request with PasswordRequestBody). Every admin gets a private
 * message from that account in a support chat (see SupportChat); one ask per account every PASSWORD_REQUEST_EVERY_H hours.
 * The logged-out answer never says whether the username exists.
 */
export const PASSWORD_REQUEST_EVERY_H = 24;
export const PASSWORD_REQUEST_TEXT = '🔑 Please help me change my password.';
/** the logged-out ask: anyone can send it for any username, so it says so, and it has its own once-a-day mark on the account */
export const PASSWORD_FORGOT_TEXT = "🔑 Password help, sent WITHOUT logging in (anyone who knows the username can send this): I forgot my password and can't log in.";
export interface PasswordRequestBody {
  username: string;
}
export interface PasswordRequestResponse {
  ok: true;
  /** logged in only: when the next ask is possible (ISO) */
  nextAt?: string;
}

/**
 * login tries per username (the lower-cased text typed, real account or not): `tries` wrong ones in `windowMin` minutes, then
 * 429 LOGIN_GUARD_TEXT without a look at the password; a login clears it. `alertAt` tries that didn't log in on one IST day:
 * the account gets LOGIN_ALERT_TEXT as a notice in its Support thread, once a day
 */
export const LOGIN_GUARD = { tries: 5, windowMin: 15, alertAt: 15 } as const;
export const LOGIN_GUARD_TEXT = (minutes: number) => `Too many wrong tries for this account. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}`;
export const LOGIN_ALERT_TEXT =
  "⚠️ Someone tried to log in to your account many times today. If it wasn't you, ask the admins for a reset code: Profile → Settings → Request password change.";

/** POST /api/admin/users/:id/reset-code body: on makes a new code (any old one ends), off deletes it */
export interface AdminResetCodeBody {
  on: boolean;
}

/** POST /api/admin/users/:id/reset-code answer: the code is shown once, to send on WhatsApp; both null when turned off */
export interface AdminResetCodeResponse {
  code: string | null;
  until: string | null;
}

/** POST /api/auth/reset body (rate limited like login); success answers AuthResponse (logged in) */
export interface ResetPasswordBody {
  username: string;
  code: string;
  password: string;
}

/**
 * opening the other app (Wide ↔ Upright) with the same login and seat: the app being left puts a random key in the link after
 * "#" and tells the server what it stands for; the app that opens swaps it, once, within HANDOFF_SECONDS
 */
export const HANDOFF_SECONDS = 120;
/** 32 random bytes as base64url */
export const HANDOFF_KEY = /^[\w-]{43}$/;
export const HANDOFF_GONE = 'This link was used already or is too old';

/** a seat held in the app being left: what room:rejoin needs, and the name sitting there */
export interface HandoffSeat {
  code: string;
  token: string;
  name: string;
}

/** POST /api/auth/handoff body, from the app being left; its login comes in the header (a guest needs a seat) */
export interface HandoffBody {
  key: string;
  seat?: HandoffSeat | null;
}

/** POST /api/auth/handoff/use answer (body { key }), to the app that opens; its own login, if any, comes in the header */
export interface HandoffResponse {
  /** a login of its own for this app; null when it already has that account's, or a guest came over */
  login: AuthResponse | null;
  /** this app was logged in to the same account already */
  same: boolean;
  /** the account this app is logged in to, if any (two can share a name, never a username), and the room it sits in */
  here: { name: string; username: string; room: string | null } | null;
  seat: HandoffSeat | null;
}

/** forgot-password texts; errors never tell whether the username exists or has a code */
export const RESET_TEXT = {
  wrong: 'Wrong username or code',
  audit: 'Password reset with an admin code',
  made: (until: string) => `Reset code made, valid until ${until}`,
  off: 'Reset code turned off',
  adminOnly: "Admins can't use reset codes",
} as const;

/** POST /api/admin/users/:id body extra: lockName with a new displayName holds it for NAME_CHANGE_DAYS (the player can't change it back) */
export interface AdminUserChangeBody {
  displayName?: string;
  username?: string;
  role?: Role;
  blocked?: boolean;
  lockName?: boolean;
}

/** POST /api/admin/users/:id answer; warning when the new name has a blocked word (an admin rename is never refused for it) */
export interface AdminUserChangeResponse {
  user: AdminUser;
  warning?: string;
}

/** POST /api/admin/users/:id/delete body: the account's current username, typed to confirm */
export interface AdminDeleteBody {
  confirm: string;
}

/** a deleted account: username deleted_<last 6 of its id>, this display name */
export const DELETED_NAME = 'Deleted player';
export const DELETE_TEXT = {
  confirm: 'Type the username to confirm',
  self: "You can't delete your own account",
  admin: "Admin accounts can't be deleted. Make them a player first",
  audit: 'Account deleted, personal data erased',
} as const;

/** after a player changes their own display name, the next change waits this long */
export const NAME_CHANGE_DAYS = 60;

/** sent on every connection (and to a guest who is turned away), so the app never depends on one HTTP check */
export interface ServerInfo {
  /** the server has accounts (a database) */
  accounts: boolean;
  /** guests may create and join rooms */
  guestsAllowed: boolean;
  /** friend invites reach offline phones as notifications (set up on the server and switched on by an admin) */
  pushInvites: boolean;
}

/** switches an admin can flip for the whole app */
export interface AppSettings {
  /** false: everyone must log in to create or join a room */
  guestsAllowed: boolean;
  /** the ranked season now on; an admin starts a new one (older documents: 1) */
  rankedSeason: number;
  /** when the season now on started (ISO); null if not known */
  rankedSeasonStartedAt?: string | null;
  /** when the next season starts, once an admin asked for it (ISO); null otherwise */
  nextSeasonAt?: string | null;
  /** friend invites go to offline friends as phone notifications; an admin can switch it off */
  pushInvites: boolean;
  /** remote switches per game (every GameKind is present; missing in the document: on, shown, catalog NEW) */
  games: Record<GameKind, GameSwitch>;
  /** a message on top of Home; null: none */
  banner: AppBanner | null;
  /** maintenance: no new rooms (rejoins still work) and a card on Home */
  maintenance: AppMaintenance;
  /** room chat, quick chat and private messages on or off (missing in older documents: all on) */
  chat: AppChat;
  /** blocked words for names, room chat and DMs (admin only, never in PublicSettings; missing: none) */
  blockedWords?: string[];
  /** what games, messages and cup entries cost (missing from older servers) */
  coins?: CoinRules;
  /** the admin who last changed it, and when; null if never changed */
  updatedBy: string | null;
  updatedAt: string | null;
}

/** one admin change to an account */
export interface AuditEntry {
  id: string;
  action: AuditAction;
  /** the admin's display name; null when done with the admin key */
  by: string | null;
  amount?: number;
  balanceAfter?: number;
  reason?: string;
  /** what changed, e.g. "Name: Ravi → Ravi K" */
  detail?: string;
  createdAt: string;
}

/** admin changes per page on a user's admin page */
export const HISTORY_PAGE_SIZE = 10;

/** everything the admin page for one user shows */
export interface AdminUserDetail {
  user: AdminUser;
  games: GameSummary[];
  /** first page of saved games with the totals for paging (older servers leave it out) */
  gamePage?: GamePage;
  /** first page of admin changes, newest first */
  history: AuditEntry[];
  /** all admin changes, for the page count */
  historyTotal: number;
  friends: number;
  /** devices currently logged in */
  activeSessions: number;
}

/** admin Stats: rooms open now for one game */
export interface AdminRoomsOfGame {
  kind: GameKind;
  playing: number;
  /** in the lobby or back after a game */
  lobby: number;
}

/** admin Stats: what is happening right now, from the server's memory */
export interface AdminNowStats {
  /** open connections, people and guests */
  sockets: number;
  /** distinct logged-in accounts with the app open */
  users: number;
  /** guest connections */
  guests: number;
  rooms: { total: number; playing: number; lobby: number; byGame: AdminRoomsOfGame[] };
  /** people seated at tables (not bots, not watchers) */
  players: number;
  watchers: number;
  bots: number;
  /** rooms saved in live_rooms and not open here (nobody has rejoined yet) */
  savedRoomsWaiting: number;
}

/** admin Stats: one IST day */
export interface AdminDayStats {
  /** IST day, YYYY-MM-DD */
  day: string;
  /** finished games, all games */
  games: number;
  /** finished games of the 14 days' top 5 games (AdminStats.topKinds) */
  byGame: Partial<Record<GameKind, number>>;
  newAccounts: number;
  /** accounts that played that day (today: played or opened the app) */
  active: number;
}

/** admin Stats: counts only, never names, emails or addresses (GET /api/admin/stats) */
export interface AdminStats {
  /** when this answer was made (ISO) */
  at: string;
  /** when the database part was read (ISO); it is kept for ADMIN_STATS_CACHE_SEC */
  dbAt: string;
  now: AdminNowStats;
  today: {
    /** IST day, YYYY-MM-DD */
    day: string;
    finished: number;
    finishedByGame: Partial<Record<GameKind, number>>;
    /** games stopped before the end */
    stopped: number;
    newAccounts: number;
    /** distinct accounts that played or opened the app today */
    active: number;
    /** coins taken and paid in finished staked games */
    coinsWon: number;
    coinsLost: number;
  };
  /** the last 14 IST days, oldest first; the last one is today */
  days: AdminDayStats[];
  /** the 5 most played games over the 14 days, most first (the keys of AdminDayStats.byGame) */
  topKinds: GameKind[];
  totals: {
    accounts: number;
    /** saved games (old ones are cleared after GAME_KEEP_DAYS) */
    games: number;
    /** finished games over the last 7 IST days, top 5 */
    topGames7d: { kind: GameKind; games: number }[];
    chessRated7d: number;
  };
  /** database space against the free plan, read with the database part; older servers leave it out (shown as unknown) */
  space?: AdminDbSpace;
  server: {
    startedAt: string;
    uptimeSec: number;
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    node: string;
    /** RENDER_GIT_COMMIT, short; null when not set */
    commit: string | null;
    /** rooms brought back from live_rooms since start */
    roomsRestored: number;
    /** unexpected errors caught by safe() since start */
    caughtErrors: number;
    /** the most open connections from one network right now */
    maxSocketsPerIp: number;
  };
}

/** seconds the database part of admin Stats is kept */
export const ADMIN_STATS_CACHE_SEC = 60;
/** days in the admin Stats chart */
export const ADMIN_STATS_DAYS = 14;

/** the free MongoDB plan's room for data + indexes (MB): the admin space meter's limit */
export const DB_SPACE_LIMIT_MB = 512;
/** the space meter turns to the warning colour above this share of the limit (%) */
export const DB_SPACE_WARN_PCT = 80;

/** admin Stats: one collection's share of the database space */
export interface AdminCollectionSpace {
  name: string;
  /** data + index bytes */
  bytes: number;
}

/** admin Stats: how full the database is (MongoDB dbStats, bytes) */
export interface AdminDbSpace {
  /** DB_SPACE_LIMIT_MB in bytes */
  limitBytes: number;
  /** null when the server refused dbStats (permissions or plan limits): shown as unknown */
  stats: {
    /** dataBytes + indexBytes: what the free plan counts */
    usedBytes: number;
    dataBytes: number;
    indexBytes: number;
    /** on disk, compressed */
    storageBytes: number;
    /** documents in every collection */
    objects: number;
  } | null;
  /** the biggest collections by data + index bytes, most first; null when the server refused per-collection stats */
  top: AdminCollectionSpace[] | null;
}

// ---------- admin live rooms ----------
/** admin Rooms: one seat at an open room (never a token or PIN) */
export interface AdminRoomSeat {
  /** member id, for POST /api/admin/rooms/:code/remove */
  id: string;
  name: string;
  /** null for guests and bots */
  accountId: string | null;
  bot: boolean;
  host: boolean;
  /** the app is connected now */
  connected: boolean;
  /** let several turns run out in a row (turn timer) */
  away: boolean;
}

/** admin Rooms: one room open on the server now */
export interface AdminRoomRow {
  code: string;
  game: GameKind;
  phase: Phase;
  stake: number;
  /** 2 or more logged-in people play: the result moves rank points */
  ranked: boolean;
  /** locked with a PIN (the PIN itself is never sent) */
  locked: boolean;
  /** when the room was opened (ISO); null for rooms from before this was kept */
  openedAt: string | null;
  /** when the running or last game started (ISO); null in a fresh lobby */
  startedAt: string | null;
  watchers: number;
  seats: AdminRoomSeat[];
  /** who is watching, in the order they came (missing from older servers: the count only) */
  watcherList?: AdminRoomWatcher[];
}

/** admin Rooms: one person watching an open room (removed with POST /api/admin/rooms/:code/remove, like a seat) */
export interface AdminRoomWatcher {
  /** member id, for POST /api/admin/rooms/:code/remove */
  id: string;
  name: string;
  /** null for guests */
  accountId: string | null;
  /** the app is connected now */
  connected: boolean;
  /** chose to watch; false: waiting for a free seat */
  byChoice: boolean;
}

/** GET /api/admin/rooms: playing first, then the rest, newest first */
export interface AdminRoomsResponse {
  at: string;
  rooms: AdminRoomRow[];
}

/** POST /api/admin/rooms/:code/remove body */
export interface AdminRemoveBody {
  playerId: string;
}

/** room:kicked payload: by the host, a vote, or an admin (closed the room or removed this player) */
export interface RoomKickedEvent {
  code: string;
  /** removed by a remove vote */
  vote?: boolean;
  /** vote: minutes before they may join this room again (REMOVE_VOTE.banMs) */
  banMin?: number;
  /** vote mid-game when nothing is at stake: counted as their forfeit (with a stake, in a cup or when rank points move: a plain kick, nothing paid) */
  forfeit?: boolean;
  admin?: 'closed' | 'removed';
  /** a cup closed this match room: what to tell the player ("The host ended the cup") */
  cup?: string;
}

/** what a removed player is told (apps add the Hindi) */
export const KICKED_TEXT = {
  host: (code: string) => `You were removed from room ${code} by the host`,
  vote: (code: string, min: number) => `The room voted you out of room ${code}. You can come back in ${min} minutes`,
  forfeit: 'It counts as a forfeit in this game',
} as const;

/** what players see when an admin closes their room or removes them */
export const ADMIN_ROOM_TEXT = {
  closed: 'This room was closed by an admin.',
  removed: 'An admin removed you from this room.',
} as const;

/** the admin Rooms list reads the server again this often while open */
export const ADMIN_ROOMS_REFRESH_MS = 10_000;

/** one person on an account's friend list, as an admin sees it */
export interface AdminFriend {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  /** when the request was sent or the friendship accepted (ISO) */
  since: string | null;
}

/** GET /api/admin/users/:id/friends: friends, open requests both ways, and the friend bans */
export interface AdminFriendsResponse {
  friends: AdminFriend[];
  /** requests waiting for this account to answer */
  incoming: AdminFriend[];
  /** requests this account sent */
  outgoing: AdminFriend[];
  /** people this account may never be friends with (set by an admin, both ways) */
  blocked: AdminFriend[];
  /** true: this account can't send or accept any friend request (friends it already has stay) */
  friendBan: boolean;
}

export interface FriendView {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  online: boolean;
  /** when they were last online (ISO); null while online, for requests, or if never seen */
  lastSeen: string | null;
  level: number;
  /** already in a room: 'here' is the room I'm in; such friends can't be invited */
  inRoom: 'here' | 'other' | null;
  /** their room's stage when it's another room: lobby or over (join or watch), playing (ask the host to watch) */
  roomPhase: Phase | null;
  /** I starred this friend: favourites come first in my list (only my own star; missing from older servers) */
  favourite?: boolean;
}

/** a player found by name in the Friends search */
export interface PlayerSearchResult {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  level: number;
  /** null unless they're already a friend */
  online: boolean | null;
  /** when a friend was last online (ISO); null while online, if never seen, or for anyone who isn't a friend */
  lastSeen: string | null;
  /** how they relate to me */
  status: 'friend' | 'sent' | 'incoming' | 'none';
}

/** what anyone logged in can see about a player: name, level and game record, nothing private */
export interface PublicProfile {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  level: number;
  joinedAt: string;
  /** null unless they're a friend (or me) */
  online: boolean | null;
  /** when a friend was last online (ISO); null while online, if never seen, or for anyone who isn't a friend */
  lastSeen: string | null;
  stats: LifetimeStats;
  /** how they relate to me */
  status: 'me' | 'friend' | 'sent' | 'incoming' | 'none';
  /** this season's division and rank points; everyone starts at Bronze (older servers send null before a ranked game) */
  rank: { division: RankDivisionId; points: number } | null;
  /** earlier seasons they played, newest first (missing from older servers) */
  seasons?: SeasonResult[];
  /** their shop aura while it runs; null when none (missing from older servers) */
  aura?: string | null;
  /** cups they won, newest first (missing from older servers) */
  trophies?: CupTrophy[];
  /** named cups they pinned to show, in their order (empty: none picked, so apps show their best; missing from older servers) */
  featuredCups?: FeaturedCup[];
}

export interface FriendsResponse {
  /** my favourites first, then online friends, then by name */
  friends: FriendView[];
  /** requests waiting for me to accept */
  incoming: FriendView[];
  /** requests I sent */
  outgoing: FriendView[];
}

/** a friend's app just opened after a while away; sent to their friends who are online */
export interface FriendOnlineEvent {
  id: string;
  name: string;
  username: string;
  /** chosen avatar ("face.bg"); null shows the first letter */
  avatar: string | null;
}

/** a friend asking you to join their room */
export interface InviteEvent {
  fromId: string;
  fromName: string;
  code: string;
  /** the room's game, so the invite and its notification can name it (missing from older servers) */
  game?: GameKind;
  /** the host invited to a room locked with a PIN: the PIN, so the friend joins in one tap (missing otherwise) */
  pin?: string;
}

export type AnnounceKind ='play' | 'pass' | 'bluff' | 'round' | 'finish' | 'over' | 'room';

export interface Announcement {
  id: number;
  kind: AnnounceKind;
  text: string;
  /** someone forfeited the game: who and why, so apps can say it in their own words (missing from older servers) */
  forfeit?: ForfeitNote;
  /** the server stopped this game after an unexpected error; no coins moved (missing from older servers) */
  error?: boolean;
  /** a remove vote started, passed or failed, so apps can say it in their own words (VOTE_TEXT; missing from older servers) */
  vote?: VoteNote;
}

// ---------- fair play and server restarts ----------

/** a seat whose phone dropped mid-game is held this long (ms), then it forfeits; staked tables and cup matches use strictMs */
export const SEAT_GRACE = { ms: 90_000, strictMs: 60_000 } as const;

/** staked tables and cup matches run a turn timer of this many seconds even when the host turned it off */
export const STRICT_TURN_SEC = 30;

/** why a player forfeited: left the table, stayed offline past the held seat, or stopped a staked game */
export type ForfeitReason = 'left' | 'offline' | 'stopped' | 'removed';

export interface ForfeitNote {
  playerId: string;
  name: string;
  reason: ForfeitReason;
}

/** what the announcer says for each forfeit, in English and Hindi */
export const FORFEIT_TEXT: Record<ForfeitReason, { en: (name: string) => string; hi: (name: string) => string }> = {
  left: { en: (n) => `${n} left the game and forfeits it`, hi: (n) => `${n} game chhod gaye, unki haar` },
  offline: { en: (n) => `${n} was offline too long and forfeits the game`, hi: (n) => `${n} bahut der offline rahe, unki haar` },
  stopped: { en: (n) => `${n} stopped a staked game, which counts as a forfeit`, hi: (n) => `${n} ne staked game roka, isliye unki haar` },
  removed: { en: (n) => `${n} was voted out and forfeits the game`, hi: (n) => `${n} ko vote se hataya gaya, unki haar` },
};

// ---------- private rooms: PIN, presets and the remove vote ----------

/** a room PIN is exactly 4 digits */
export const ROOM_PIN_PATTERN = /^[0-9]{4}$/;
/** wrong PINs one network may send before it waits lockMs */
export const PIN_GUESSES = { max: 5, lockMs: 10 * 60_000 } as const;
/** room:join errors, so apps know to ask for the PIN (needed) or ask again (wrong) */
export const PIN_TEXT = {
  needed: 'This room needs a PIN',
  wrong: 'Wrong PIN',
  locked: 'Too many wrong PINs. Try again in 10 minutes',
} as const;

/**
 * remove vote: open for ms, the host can be voted out only with minPeople or more seated people, the same target waits cooldownMs, a removed player stays out banMs;
 * once every voter said yes to remove a non-host, the host has approveMs to approve (no answer: not removed)
 */
export const REMOVE_VOTE = { ms: 30_000, approveMs: 30_000, minPeople: 3, cooldownMs: 2 * 60_000, banMs: 10 * 60_000 } as const;

/** the remove vote running in the room (RoomView.vote); voters are seated, connected people (never watchers, bots or the target) */
export interface RemoveVoteView {
  /** member id of the player who may be removed */
  target: string;
  /** member id of who started it (their yes is counted) */
  by: string;
  yes: number;
  no: number;
  /** yes votes needed: every voter (a non-host target: every voter but the host; the host as target: every other seated person) */
  needed: number;
  /** server time the vote (or, while awaitingHost, the host's answer) runs out */
  endsAt: number;
  /** I may vote: seated, connected, not the target (and not the host when the target isn't the host) */
  canVote: boolean;
  /** my vote so far; null when I haven't voted */
  myVote: boolean | null;
  /** everyone said yes; the host now approves or declines with room:voteApprove before endsAt (missing from older servers: false) */
  awaitingHost?: boolean;
  /** the target is the host: passes on every other seated person's yes, then the host role moves on (missing from older servers: false) */
  hostTarget?: boolean;
}

/** started, passed (removed), failed (a no or time up), approve (all said yes, waiting for the host), declined (the host said no or didn't answer) */
export type VoteOutcome = 'started' | 'passed' | 'failed' | 'approve' | 'declined';

export interface VoteNote {
  outcome: VoteOutcome;
  /** member id of the target */
  target: string;
  targetName: string;
  byName: string;
}

/** what the announcer says for each remove vote step, in English and Hindi */
export const VOTE_TEXT: Record<VoteOutcome, { en: (target: string, by: string) => string; hi: (target: string, by: string) => string }> = {
  started: { en: (t, b) => `${b} started a vote to remove ${t}`, hi: (t, b) => `${b} ne ${t} ko hatane ke liye vote shuru kiya` },
  passed: { en: (t) => `The vote passed: ${t} was removed`, hi: (t) => `Vote pass hua: ${t} ko hata diya gaya` },
  failed: { en: (t) => `The vote to remove ${t} failed`, hi: (t) => `${t} ko hatane ka vote fail hua` },
  approve: { en: (t) => `Everyone voted to remove ${t}. Waiting for the host`, hi: (t) => `Sabne ${t} ko hatane ka vote diya. Host ka intezaar` },
  declined: { en: (t) => `The host kept ${t} in the room`, hi: (t) => `Host ne ${t} ko room mein rakha` },
};

/** a ranked game nobody has moved in for this long: the host may remove the player holding it up */
export const RANK_KICK_WAIT_MS = 2 * 60_000;

/** remove vote and host kick refusals (GameError texts) */
export const VOTE_ERROR_TEXT = {
  hostStarts: "You're the host. Use Remove instead",
  watcher: 'Only players can start a vote',
  watcherVote: 'Only players can vote',
  hostTwo: 'The host can be voted out only when 3 or more people are playing',
  /** since 2026-12-25 the host is never voted out, whatever the table */
  hostNever: "The host can't be voted out",
  notWaiting: 'No vote is waiting for you',
  strictKick: "The host can't remove a player from this game while it runs",
  /** a ranked game (Room.ranked): only someone holding it up (RANK_KICK_WAIT_MS) */
  rankedKick: 'This game counts for rank. You can remove a player only when nobody has moved for 2 minutes. Someone offline is out after 90 seconds',
  lastCards: 'Their last cards are still in play. Call them or let them stand first',
} as const;

/** may I start a remove vote on targetId (the server checks again): I'm seated and not the host, the target is another person, none running; the host only with minPeople+ seated people */
export function canStartRemoveVote(view: Pick<RoomView, 'meId' | 'hostId' | 'players' | 'watchers' | 'vote' | 'mates'>, targetId: string): boolean {
  if (view.vote || targetId === view.meId || view.meId === view.hostId) return false;
  const seated = view.players.filter((p) => !p.bot);
  // a partner on a shared seat (in mates, not players) counts as seated too
  const mates = view.mates ?? [];
  if (!seated.some((p) => p.id === view.meId) && !mates.some((m) => m.id === view.meId)) return false;
  const target = view.players.find((p) => p.id === targetId) ?? mates.find((m) => m.id === targetId) ?? view.watchers.find((w) => w.id === targetId);
  if (!target || ('bot' in target && target.bot)) return false;
  // the host is never voted out (VOTE_ERROR_TEXT.hostNever)
  return targetId !== view.hostId;
}

/**
 * an admin who opens a room from the Admin section (socket `admin:watch`) is HIDDEN: no room note, in nobody's player or watcher
 * list or count, no "left" or "offline" lines, not in voice, and their friends don't see them in a room. They see what a watcher
 * sees, and every hand in Bluff, Crazy 7 and Rang at staked tables and in cups too. While hidden they can't chat, throw, vote,
 * swap or sit down (ADMIN_WATCH_TEXT.first). `admin:show` with AdminShowBody makes them a normal watcher everyone sees (and hides
 * them again). An admin who joins a room the usual way is a normal player or watcher: none of this applies.
 */
export interface AdminShowBody {
  on: boolean;
}
export const ADMIN_WATCH_TEXT = {
  hidden: '🕵️ You are hidden. Nobody in this room can see you',
  shown: '👀 Everyone can see you are watching',
  show: 'Show me to everyone',
  hide: 'Hide me again',
  first: 'You are hidden here. Turn on "Show me to everyone" first',
} as const;

/** Stop while a game runs: the host, or (the host offline for HOST_AWAY_STOP_SEC) someone still playing it; never a watcher */
export const HOST_AWAY_STOP_SEC = 60;
export const STOP_TEXT = {
  playersOnly: 'Only someone playing can end the game',
  hostAway: (sec: number) => `The host is away. You can end the game in ${sec}s`,
} as const;
/** a game that counts for rank (RoomView.ranked) always has a turn timer, like staked tables: the room's turnSec when the host turned it on, else STRICT_TURN_SEC */
export const RANKED_TIMER_TEXT = 'This game counts for rank, so every turn has a timer';

/**
 * the co-host: ONE person in the room, picked by the host (socket `room:cohost` with CoHostBody), who may choose the game and
 * change its rules in the lobby with room:config, like the host, but never the settings in COHOST_LOCKED, never Start, bots, the
 * PIN or other people. The co-host may pass the role to another person or give it up; the host may take it back or move it any
 * time. It ends by itself when that person leaves, is removed or becomes the host. Never in a cup's match room.
 * Two people changing settings at once: room:config carries the `rev` (RoomView.configRev) its sender saw; a change made on an
 * older one by someone who isn't the last changer is refused with COHOST_TEXT.stale. Start and Play again carry `rev` too and
 * are refused with COHOST_TEXT.staleStart when the settings changed since. Older apps send no rev and are never refused for it.
 */
export const COHOST = { name: 'Co-host', icon: '🎮', can: 'can pick the game and its rules' } as const;
/** settings only the host changes */
export const COHOST_LOCKED: readonly (keyof GameConfig)[] = ['stake', 'bets', 'botLevel', 'voice'];
export interface CoHostBody {
  /** who gets the role; null: nobody (the host takes it back, the co-host gives it up) */
  memberId: string | null;
}
export const COHOST_TEXT = {
  made: (name: string) => `🎮 ${name} is the co-host now: they can pick the game and its rules`,
  ended: (name: string) => `${name} is no longer the co-host`,
  hostOnly: 'Only the host can do this',
  locked: 'Only the host can change the stake, bets, bots and voice',
  notYours: 'Only the host or the co-host can change the game and its rules',
  pick: 'Pick a person in this room',
  cup: 'A cup match has no co-host',
  stale: 'The settings just changed. Look again, then tap once more',
  staleStart: 'The settings just changed. Check them, then tap Start again',
} as const;
/** may this member change the game and its rules now: the host, or the co-host (the app shows the controls; the server checks again) */
export const canSetGame = (view: Pick<RoomView, 'meId' | 'hostId' | 'coHostId'>): boolean => view.meId === view.hostId || (!!view.coHostId && view.meId === view.coHostId);

/** saved room settings per account: at most PRESETS_PER_GAME per game, names up to PRESET_NAME_MAX characters */
export const PRESETS_PER_GAME = 5;
export const PRESET_NAME_MAX = 24;

/** one saved set of lobby settings (GET/POST /api/me/presets) */
export interface RoomPreset {
  id: string;
  name: string;
  game: GameKind;
  /** the room settings as sent with room:config (game, opts, turn timer, teams, bot level, stake ...) */
  config: GameConfig;
  /** bots the host seats with it (0 = none) */
  bots: number;
  /** ISO time it was last saved */
  updatedAt: string;
}

export interface PresetsResponse {
  presets: RoomPreset[];
}

/** said when the server stops a game after an unexpected error */
export const GAME_ERROR_TEXT = {
  en: 'Something went wrong with this game, so it was stopped. No coins moved',
  hi: 'Is game mein kuch gadbad hui, isliye game roka gaya. Coins nahi kate',
} as const;

/** refused Stop with a stake, in a cup or in rated chess, for someone not playing in it any more */
export const STRICT_STOP_TEXT = 'This game plays to the end';

/** sent to every connection just before the server restarts (a deploy); apps rejoin their room once it's back */
export interface ServerRestarting {
  /** server time it was sent */
  at: number;
  text: string;
}

export const SERVER_RESTART_TEXT = {
  en: 'Server is restarting, your game will continue in a moment',
  hi: 'Server restart ho raha hai, aapka game thodi der mein chalu hoga',
} as const;

// ---------- coin shop: every item is rented for a day or a week, never owned ----------

/** xp: more XP per game · coins: more coins from the daily ladder and missions · aura: animated seat box, card backs and profile card · win: a burst everyone sees when you win · entry: a flash when you join a table · shield: a one-use card that stops a ranked loss */
export type ShopKind = 'xp' | 'coins' | 'aura' | 'win' | 'entry' | 'shield';

/** the shop slots a player shows to others: one of each, from their active rentals */
export type ShopLookKind = 'aura' | 'win' | 'entry';

export interface ShopItem {
  id: string;
  kind: ShopKind;
  emoji: string;
  name: string;
  desc: string;
  price: number;
  /** how long one buy lasts; buying it again while it runs adds this much more. 0: a one-use card, not a rental */
  days: 0 | 1 | 7;
  /** xp and coins: the multiplier (1.5 = +50%) */
  mult?: number;
}

export const SHOP_ITEMS: readonly ShopItem[] = [
  { id: 'xp-d15', kind: 'xp', emoji: '⚡', name: 'XP Spark', desc: '1.25x XP from games for a day', price: 500, days: 1, mult: 1.25 },
  { id: 'xp-d2', kind: 'xp', emoji: '🔥', name: 'XP Blaze', desc: '1.5x XP from games for a day', price: 1_200, days: 1, mult: 1.5 },
  { id: 'xp-d3', kind: 'xp', emoji: '💎', name: 'XP Diamond', desc: '2x XP from games for a day', price: 3_000, days: 1, mult: 2 },
  { id: 'xp-w15', kind: 'xp', emoji: '⚡', name: 'XP Spark week', desc: '1.25x XP from games for 7 days', price: 2_500, days: 7, mult: 1.25 },
  { id: 'xp-w2', kind: 'xp', emoji: '🔥', name: 'XP Blaze week', desc: '1.5x XP from games for 7 days', price: 6_000, days: 7, mult: 1.5 },
  { id: 'coins-w25', kind: 'coins', emoji: '🪙', name: 'Coin Magnet', desc: '+25% coins from the daily games ladder and missions for 7 days', price: 2_000, days: 7, mult: 1.25 },
  { id: 'shield', kind: 'shield', emoji: '🛡️', name: 'Rank Shield', desc: 'Your next ranked loss costs no rank points. Used up on that loss', price: 300, days: 0 },
  { id: 'aura-lightning', kind: 'aura', emoji: '⚡', name: 'Lightning', desc: 'Electric bolts crackle round your seat, cards and profile', price: 3_000, days: 7 },
  { id: 'aura-aurora', kind: 'aura', emoji: '🌌', name: 'Aurora', desc: 'Northern lights flow inside your seat, cards and profile', price: 2_500, days: 7 },
  { id: 'aura-fire', kind: 'aura', emoji: '🔥', name: 'Inferno', desc: 'Flames lick round your seat, cards and profile', price: 3_000, days: 7 },
  { id: 'aura-galaxy', kind: 'aura', emoji: '✨', name: 'Galaxy', desc: 'Stars drift through your seat, cards and profile', price: 3_500, days: 7 },
  { id: 'aura-gold', kind: 'aura', emoji: '👑', name: 'Royal Gold', desc: 'A gold shine sweeps over your seat, cards and profile', price: 5_000, days: 7 },
  { id: 'win-fireworks', kind: 'win', emoji: '🎆', name: 'Fireworks', desc: 'Fireworks burst for everyone when you win', price: 1_500, days: 7 },
  { id: 'win-goldrain', kind: 'win', emoji: '💰', name: 'Gold rain', desc: 'Coins rain down for everyone when you win', price: 2_000, days: 7 },
  { id: 'win-thunder', kind: 'win', emoji: '🌩️', name: 'Thunder', desc: 'Lightning strikes the table when you win', price: 2_000, days: 7 },
  { id: 'entry-spotlight', kind: 'entry', emoji: '🔦', name: 'Spotlight', desc: 'A spotlight and your name when you join a table', price: 1_000, days: 7 },
  { id: 'entry-thunder', kind: 'entry', emoji: '⚡', name: 'Thunder entry', desc: 'A lightning flash and your name when you join a table', price: 1_500, days: 7 },
];

export const shopItemOf = (id: string | null | undefined) => SHOP_ITEMS.find((i) => i.id === id) ?? null;

/** Rank Shields one account can hold */
export const MAX_SHIELDS = 5;

/** a running rental */
export interface ShopRental {
  id: string;
  /** ISO time it runs out */
  until: string;
}

/** GET /api/me/shop and every shop change */
export interface ShopResponse {
  coins: number;
  /** rentals still running, soonest to end first */
  active: ShopRental[];
  /** what others see, from the active rentals; null when none is on */
  wearing: Record<ShopLookKind, string | null>;
  /** Rank Shields held, each used up by one ranked loss (missing from older servers) */
  shields?: number;
}

/** shop looks one player shows to others at a table (null: none on) */
export interface ShopLook {
  aura: string | null;
  win: string | null;
  entry: string | null;
}

// ---------- game replay: a finished game step by step (GET /api/me/games/:id/replay) ----------

/** steps kept per game; later moves overwrite the last step so the end still shows */
export const REPLAY_MAX_STEPS = 800;
/** a saved game keeps its replay this many days; then only the result stays */
export const REPLAY_KEEP_DAYS = 7;

/** one seat in a replay, in table order */
export interface ReplayPlayer {
  id: string;
  name: string;
  bot: boolean;
}

/** Bluff: the play on top of the pile (cards only when the room showed lies) */
export interface ReplayClaim {
  playerId: string;
  count: number;
  rank: Rank;
  /** the real cards; missing when the room kept lies secret */
  cards?: Card[];
  /** 🔒 under a Card Shield */
  shielded?: boolean;
}

/** one moment of the game: the start, then one per move */
export interface ReplayStep {
  /** what the table heard for this move */
  lines: string[];
  turnId: string | null;
  /** cards each player holds, in `players` order */
  counts: number[];
  pile: number;
  /** Bluff: the last claim still on the pile */
  claim?: ReplayClaim | null;
  /** Bluff: a bluff call in this step */
  call?: { callerId: string; playerId: string; caught: boolean } | null;
  /** Crazy 7: the face-up card */
  top?: Card | null;
  /** Rang: the face-up card and the colour to match */
  rangTop?: RangCard | null;
  rangColor?: RangColor | null;
}

/** a saved game's replay */
export interface GameReplay {
  game: GameKind;
  players: ReplayPlayer[];
  steps: ReplayStep[];
  /** Bluff plays carry their real cards */
  cards: boolean;
  /** some middle moves were not kept (very long game) */
  truncated?: boolean;
  /** Bluff: the Kismat rank, wild this game (it backs any claim) */
  wild?: Rank | null;
}

/** GET /api/me/games/:id/replay */
export interface ReplayResponse extends GameReplay {
  id: string;
  status: 'finished' | 'ended_early';
  startedAt: string;
  endedAt: string;
}

// ---------- private messages between friends ----------

/** longest message, after trimming */
export const DM_MAX_LENGTH = 300;
/** messages per history page */
export const DM_PAGE_SIZE = 50;
/** days a private message is kept; MongoDB deletes older ones by itself (TTL index on messages.at) */
export const DM_KEEP_DAYS = 180;

/** one private message; also the socket event `dm`, sent to both people's open apps */
export interface DirectMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  /** ISO time sent */
  at: string;
  read: boolean;
}

/** GET /api/friends/:id/messages: oldest first */
export interface DmHistoryResponse {
  messages: DirectMessage[];
  /** older messages are left to load */
  more: boolean;
}

/** GET /api/friends/unread: messages I haven't read, from current friends and support chats */
export interface DmUnreadResponse {
  total: number;
  /** friend id → count; friends with none are left out */
  byFriend: Record<string, number>;
  /** support chat person id → count (missing from older servers) */
  bySupport?: Record<string, number>;
}

/**
 * support chats: private messages between an admin and a player who aren't friends. A password-change request opens
 * one with every admin; an admin can also start one with anyone. The player can write back while one is open
 * (SUPPORT_OPEN_DAYS since the request or the admin's last message). They use the same message routes, events and
 * DirectMessage as friends' chats; GET /api/friends/support lists them
 */
export const SUPPORT_OPEN_DAYS = 7;
export interface SupportChat {
  /** the other person */
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  /** the other person is an admin (for a player: their admins; for an admin: false unless both are admins) */
  admin: boolean;
  /** the newest message, null if none yet */
  last: DirectMessage | null;
  /** messages from them I haven't read */
  unread: number;
  /** the player's open password request (ISO), null if none: admins see it as a 🔑 Password tag */
  passwordRequestAt: string | null;
  /** the player can still write back (open); admins can always write */
  open: boolean;
}
/** GET /api/friends/support: newest first */
export interface SupportChatsResponse {
  chats: SupportChat[];
}

/**
 * since 2026-12-25 a player never learns who the admins are: in place of a chat per admin they have ONE chat with the id
 * SUPPORT_ID (username 'support', displayName SUPPORT_NAME, avatar null, admin true). Its thread (GET /api/friends/support/messages)
 * merges what they sent the admins (each message once, `to: 'support'`), every admin's messages to them and the game's own
 * notices (both `from: 'support'`); unread is `bySupport: { support: n }`; the `dm`, `dm:read` and `dm:deleted` events to their
 * apps say 'support' where an admin's id would be. Admins keep their chat per player; their own 'support' chat holds only notices.
 * A player writes with POST /api/me/contact: one message per account every PASSWORD_REQUEST_EVERY_H hours, whatever it is about
 * (the old POST /api/me/password-request and the reply box POST /api/friends/support/messages count as the same message)
 */
export const SUPPORT_ID = 'support';
export const SUPPORT_NAME = 'Support';
export type ContactKind = 'password' | 'report' | 'other';
export const CONTACT_KINDS: readonly ContactKind[] = ['password', 'report', 'other'];
/** how each kind starts when the admins read it */
export const CONTACT_START: Record<ContactKind, string> = { password: '🔑 Password help: ', report: '🚩 Report: ', other: '💬 Message: ' };
/** shortest contact text, after trimming; the longest is DM_MAX_LENGTH */
export const CONTACT_MIN_LENGTH = 3;
export const CONTACT_TEXT = {
  kind: 'Pick what your message is about',
  short: `Write at least ${CONTACT_MIN_LENGTH} characters`,
} as const;
/** POST /api/me/contact body; text may be left out only for 'password' */
export interface ContactBody {
  kind: ContactKind;
  text?: string;
}
/** POST /api/me/contact answer: when the next one may be sent (ISO) and the message as my Support thread shows it (null for an admin) */
export interface ContactResponse {
  ok: true;
  nextAt: string;
  message: DirectMessage | null;
  /** messages to the admins this account may still send today (CONTACT_PER_DAY; missing from older servers) */
  left?: number;
}

/**
 * since 2026-12-26 a player may write to the admins CONTACT_PER_DAY times an IST day, whatever it is about: POST /api/me/contact
 * (a password request is kind 'password'), the old POST /api/me/password-request and a reply in their Support chat
 * (POST /api/friends/support/messages) all count together. PublicUser.contactLeft says how many are left today; past the limit
 * the answer is 429 CONTACT_LIMIT_TEXT. The logged-out "forgot password" ask keeps its own once in PASSWORD_REQUEST_EVERY_H hours.
 *
 * Everything players write lands in ONE inbox shared by all admins, Admin → Queries: one thread per player with the player's
 * details, what they wrote (each message once), every admin's answers with that admin's name, and the game's own notices.
 * Any admin answers from there; the player sees the answer from "Support", never the admin's name.
 *   GET  /api/admin/queries?before=<ISO>            → AdminQueriesResponse (newest first, ADMIN_QUERIES_PAGE a page)
 *   GET  /api/admin/queries/:userId?before=<ISO>    → AdminQueryThreadResponse (oldest first, DM_PAGE_SIZE a page)
 *   POST /api/admin/queries/:userId/reply  AdminQueryReplyBody → { message: AdminQueryMessage }
 * `waiting`: the last word in the thread is the player's, so somebody should answer. When a player writes or an admin answers,
 * every admin's open apps get the socket event ADMIN_QUERIES_EVENT (no data: fetch again).
 */
export const CONTACT_PER_DAY = 5;
export const CONTACT_LIMIT_TEXT = `You can write to the admins ${CONTACT_PER_DAY} times a day. Try again tomorrow`;
export const ADMIN_QUERIES_PAGE = 30;
export const ADMIN_QUERIES_EVENT = 'admin:queries';
export interface AdminQueryUser {
  id: string;
  username: string;
  displayName: string;
  avatar: string | null;
  level: number;
  coins: number;
  /** when the account was made (ISO) */
  createdAt: string;
  blocked: boolean;
  /** an admin's reset code is on for this account right now */
  resetCode: boolean;
}
export interface AdminQueryMessage {
  id: string;
  /** the player, an admin (adminName says who) or the game's own notice */
  from: 'player' | 'admin' | 'game';
  adminName: string | null;
  text: string;
  /** ISO */
  at: string;
}
export interface AdminQuery {
  user: AdminQueryUser;
  last: AdminQueryMessage;
  /** the player wrote last: nobody has answered yet */
  waiting: boolean;
  /** what the player's last message was about; null when it can't be told (a plain reply) */
  kind: ContactKind | null;
}
export interface AdminQueriesResponse {
  queries: AdminQuery[];
  /** threads waiting for an answer, over all pages */
  waiting: number;
  more: boolean;
}
export interface AdminQueryThreadResponse {
  user: AdminQueryUser;
  messages: AdminQueryMessage[];
  more: boolean;
}
export interface AdminQueryReplyBody {
  text: string;
}

/** socket event `dm:read`, sent to both people: reader read everything the other sent them */
export interface DmReadEvent {
  reader: string;
  other: string;
}

/** socket event `dm:deleted`, sent to both people: the sender deleted this message for both of them */
export interface DmDeletedEvent {
  id: string;
  /** the sender */
  from: string;
  to: string;
}

/** socket event `dm:cleared`, sent to both people: the friendship ended, so every message between them was deleted */
export interface DmClearedEvent {
  /** who removed the friendship */
  by: string;
  other: string;
}

// ---------- season pass: a free reward track for the ranked season now on (its own cycles while none is booked), claimed tier by tier or all at once ----------

/** pass XP from one game that counts (both games), a win on top, and each daily or weekly mission it finished */
export const PASS_XP = { game: 20, win: 20, mission: 30 } as const;
/** pass XP for each tier */
export const PASS_TIER_XP = 100;
/** coins given instead of a Rank Shield tier when the player already holds MAX_SHIELDS */
export const PASS_SHIELD_COINS = 750;
/** with no ranked season booked the pass runs back-to-back cycles this many days long from the season's start, a season's usual month */
export const PASS_CYCLE_DAYS = SEASON_REMIND_DAY + SEASON_START_DELAY_DAYS;

/** one tier's reward: coins, bonus level XP, or one Rank Shield (amount 1) */
export interface PassReward {
  kind: 'coins' | 'xp' | 'shield';
  amount: number;
}

/** the track, tier 1 first: coins growing along it, some bonus XP, a shield every 5th tier and big coin prizes at 10, 20 and 30 */
export const PASS_TIERS: readonly PassReward[] = [
  { kind: 'coins', amount: 100 },
  { kind: 'coins', amount: 120 },
  { kind: 'xp', amount: 50 },
  { kind: 'coins', amount: 150 },
  { kind: 'shield', amount: 1 },
  { kind: 'coins', amount: 180 },
  { kind: 'coins', amount: 200 },
  { kind: 'xp', amount: 75 },
  { kind: 'coins', amount: 220 },
  { kind: 'coins', amount: 1_000 },
  { kind: 'coins', amount: 250 },
  { kind: 'coins', amount: 270 },
  { kind: 'xp', amount: 100 },
  { kind: 'coins', amount: 300 },
  { kind: 'shield', amount: 1 },
  { kind: 'coins', amount: 330 },
  { kind: 'coins', amount: 350 },
  { kind: 'xp', amount: 125 },
  { kind: 'coins', amount: 380 },
  { kind: 'coins', amount: 2_000 },
  { kind: 'coins', amount: 400 },
  { kind: 'coins', amount: 430 },
  { kind: 'xp', amount: 150 },
  { kind: 'coins', amount: 460 },
  { kind: 'shield', amount: 1 },
  { kind: 'coins', amount: 500 },
  { kind: 'coins', amount: 530 },
  { kind: 'xp', amount: 200 },
  { kind: 'coins', amount: 570 },
  { kind: 'coins', amount: 5_000 },
];

/** tiers reached with this much pass XP (0 to PASS_TIERS.length) */
export const passTierOf = (xp: number): number => Math.min(PASS_TIERS.length, Math.floor(Math.max(0, xp) / PASS_TIER_XP));

/** one tier on the track */
export interface PassTierView {
  /** 1 to PASS_TIERS.length */
  tier: number;
  reward: PassReward;
  reached: boolean;
  claimed: boolean;
}

/** GET /api/me/pass */
export interface PassResponse {
  /** the ranked season the pass runs in; a new season starts it again */
  season: number;
  /** the pass's cycle in that season: 0 from the season's start, then one more every PASS_CYCLE_DAYS while no season is booked; a new cycle starts the pass again (missing from older servers) */
  cycle?: number;
  /** ISO times this pass started and ends: a booked season's start, else its cycle's end (older servers: null until a season is booked) */
  startedAt: string | null;
  endsAt: string | null;
  /** pass XP in this pass */
  xp: number;
  /** tiers reached */
  tier: number;
  tiers: PassTierView[];
  /** reached tiers not claimed yet */
  claimable: number;
}

/** POST /api/me/pass/claim: the pass after the claim, what it gave (coins instead of a shield when they held MAX_SHIELDS), and the account */
export interface PassClaimResponse {
  pass: PassResponse;
  got: PassReward;
  /** a shield tier paid coins because they already held MAX_SHIELDS */
  shieldSwapped: boolean;
  user: PublicUser;
}

/** POST /api/me/pass/claim-all: the pass after it, the tiers it paid, what they gave together, and the account */
export interface PassClaimAllResponse {
  pass: PassResponse;
  /** the tiers just paid, lowest first */
  tiers: number[];
  coins: number;
  xp: number;
  shields: number;
  /** shield tiers that paid coins (already in `coins`) because they held MAX_SHIELDS */
  shieldsSwapped: number;
  user: PublicUser;
}

// ---- room chat: one message list per room, kept in memory while the room exists ----

/** messages a room keeps (the oldest go first) */
export const ROOM_CHAT_MAX = 500;
/** told to someone whose chat lines, emoji or seat moves come too fast */
export const CHAT_SLOW_TEXT = 'Too many messages. Wait a few seconds';
export const SEAT_SLOW_TEXT = 'Too many changes. Wait a few seconds';
/** told to the people of a lobby that a full server closed */
export const IDLE_ROOM_TEXT = 'This room was closed: the server is full and nobody had used it for a while';
/** longest typed room message, in characters */
export const ROOM_CHAT_LENGTH = 200;

/** one line in a room's chat: typed, or a Quick Chat line */
export interface RoomMessage {
  id: number;
  /** sender's member id */
  from: string;
  /** sender's name when they sent it (kept after they leave) */
  name: string;
  /** sender's username, for muting; null for guests */
  username: string | null;
  text: string;
  /** ms since epoch */
  at: number;
  /** a Quick Chat line (also shown as the usual bubble) */
  quick: boolean;
  /** a big message ('big' shows it across the screen): newer apps give it no bubble */
  big?: boolean;
}

// ─── Game Baithak: the game catalog and registry games ───────────────────────────────

/** the app's name, shown on the splash, home and page titles */
export const APP_NAME = 'Game Baithak';

/** games built on the game registry (one folder per game on each side); Bluff, Crazy 7 and Rang are wired by hand */
export const PLUGGED_GAMES = ['ludo', 'snakes', 'rmcs', 'darts', 'dots', 'colorwar', 'fruit', 'spikes', 'chess', 'carrom', 'bomb', 'seabattle', 'gomoku', 'uttt', 'wordhunt', 'sikka', 'goti', 'kanche', 'bingo', 'nava', 'rasta', 'ank', 'tapu', 'sprint', 'nim', 'wythoff', 'fibnim', 'grundy', 'staircase', 'coinrow', 'stonerow', 'chomp', 'domineering', 'aaina', 'khazana', 'barsaat', 'hadd', 'hawa', 'jhoomar', 'khotasikka', 'bandar', 'mirchi', 'raatbazaar', 'hissa', 'imli', 'dhoop', 'mela'] as const;
export type PluggedKind = (typeof PLUGGED_GAMES)[number];
export const isPlugged = (k: GameKind | undefined | null): k is PluggedKind => (PLUGGED_GAMES as readonly string[]).includes(k ?? '');

export type GameCategory = 'cards' | 'board' | 'party' | 'arcade' | 'mind';
export const GAME_CATEGORIES: { id: GameCategory; name: string; emoji: string }[] = [
  { id: 'cards', name: 'Cards', emoji: '🃏' },
  { id: 'board', name: 'Board', emoji: '🎲' },
  { id: 'party', name: 'Party', emoji: '🎉' },
  { id: 'arcade', name: 'Arcade', emoji: '🕹️' },
  { id: 'mind', name: 'Mind', emoji: '🧠' },
];

/** one setting a registry game shows in the lobby; the app draws it as a row of choices */
export interface GameOptionSpec {
  id: string;
  label: string;
  hint?: string;
  /** extra: this choice costs each player that extra's price on top of the game's, and is open on its days only (extraOpen). Only for rooms: never in a cup, offline or as an admin's default */
  choices: { value: string | number | boolean; label: string; hint?: string; extra?: ExtraKind }[];
  default: string | number | boolean;
  /** shown only while another option has this value */
  when?: { id: string; value: string | number | boolean };
}

/** a game in the catalog: the home grid, lobby picker and profile read it */
export interface GameInfo {
  kind: GameKind;
  name: string;
  emoji: string;
  tagline: string;
  category: GameCategory;
  minPlayers: number;
  maxPlayers: number;
  /** 2v2 partners possible */
  teams: boolean;
  bots: boolean;
  /** played all at once in real time (no turns): seats can't be shared */
  realtime?: boolean;
  /** shows a NEW badge on the home grid */
  isNew?: boolean;
  /** tile colours: [from, to] */
  colors: [string, string];
  /** registry games only: lobby settings, stored in GameConfig.opts */
  options: GameOptionSpec[];
}

// ─── Chess: variants, time controls, perfs, catalog ────────────────────────────────────

/** the chess library's names (src/chess/, the same files in every repo) */
export type { ChessVariant, ChessColor, ChessEndReason };

export const CHESS_VARIANT_IDS: readonly ChessVariant[] = ['standard', 'chess960', 'crazyhouse', 'kingOfTheHill', 'threeCheck', 'antichess', 'atomic', 'horde', 'racingKings'];

/** time controls as "minutes+increment seconds"; 'none' is untimed (friends only, never rated) */
export const CHESS_TIMES = ['1+0', '2+1', '3+0', '3+2', '5+0', '5+3', '10+0', '10+5', '15+10', '30+0', '30+20', 'none'] as const;
export type ChessTime = (typeof CHESS_TIMES)[number];
export type ChessSpeed = 'bullet' | 'blitz' | 'rapid' | 'classical' | 'untimed';

/** a time control's clock in ms; null when untimed */
export function chessClockOf(time: string): { initialMs: number; incMs: number } | null {
  const m = /^(\d+)\+(\d+)$/.exec(time);
  return m ? { initialMs: Number(m[1]) * 60_000, incMs: Number(m[2]) * 1000 } : null;
}

/** Lichess's speed from the estimated game time: minutes×60 + 40×increment seconds */
export function chessSpeedOf(time: string): ChessSpeed {
  const c = chessClockOf(time);
  if (!c) return 'untimed';
  const est = c.initialMs / 1000 + 40 * (c.incMs / 1000);
  return est < 180 ? 'bullet' : est < 480 ? 'blitz' : est < 1500 ? 'rapid' : 'classical';
}

/** a rating pool: Standard by speed, every other variant one pool for all speeds */
export type ChessPerf = 'bullet' | 'blitz' | 'rapid' | 'classical' | Exclude<ChessVariant, 'standard'>;
export const CHESS_PERFS: readonly { id: ChessPerf; name: string; icon: string }[] = [
  { id: 'bullet', name: 'Bullet', icon: '🚀' },
  { id: 'blitz', name: 'Blitz', icon: '⚡' },
  { id: 'rapid', name: 'Rapid', icon: '🐇' },
  { id: 'classical', name: 'Classical', icon: '🐢' },
  { id: 'chess960', name: 'Chess960', icon: '🎲' },
  { id: 'crazyhouse', name: 'Crazyhouse', icon: '🏠' },
  { id: 'kingOfTheHill', name: 'King of the Hill', icon: '⛰️' },
  { id: 'threeCheck', name: 'Three-check', icon: '3️⃣' },
  { id: 'antichess', name: 'Antichess', icon: '🙃' },
  { id: 'atomic', name: 'Atomic', icon: '☢️' },
  { id: 'horde', name: 'Horde', icon: '🐜' },
  { id: 'racingKings', name: 'Racing Kings', icon: '🏁' },
];
export const isChessPerf = (v: unknown): v is ChessPerf => CHESS_PERFS.some((p) => p.id === v);

/** the pool a game counts in; untimed Standard reads as classical (untimed games are never rated) */
export function chessPerfOf(variant: ChessVariant, time: string): ChessPerf {
  if (variant !== 'standard') return variant;
  const s = chessSpeedOf(time);
  return s === 'untimed' ? 'classical' : s;
}

/** Glicko-2 (Glickman), like Lichess but everyone starts at 800 */
export const CHESS_START_RATING = 800;
export const CHESS_START_RD = 500;
export const CHESS_START_VOL = 0.09;
export const CHESS_MAX_RD = 500;
export const CHESS_MIN_RD = 45;
/** a rating shows "?" while its RD is above this; provisional ratings stay off the leaderboard */
export const CHESS_PROVISIONAL_RD = 110;
export const chessProvisional = (rd: number): boolean => rd > CHESS_PROVISIONAL_RD;
/** "814" or "800?" */
export const chessRatingText = (r: { r: number; rd: number }): string => `${Math.round(r.r)}${chessProvisional(r.rd) ? '?' : ''}`;

/** bot levels 1–8 (like Lichess's AI levels) with their rough strength */
export const CHESS_BOT_LEVELS: readonly { level: number; elo: number; label: string }[] = [
  { level: 1, elo: 800, label: '≈ 800' },
  { level: 2, elo: 1000, label: '≈ 1000' },
  { level: 3, elo: 1200, label: '≈ 1200' },
  { level: 4, elo: 1400, label: '≈ 1400' },
  { level: 5, elo: 1600, label: '≈ 1600' },
  { level: 6, elo: 1800, label: '≈ 1800' },
  { level: 7, elo: 2000, label: '≈ 2000' },
  { level: 8, elo: 2200, label: '≈ 2200+' },
];

const CHESS_TIME_HINT: Record<ChessSpeed, string> = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical', untimed: 'No clock, never rated' };

export const CHESS_CATALOG: GameInfo = {
  kind: 'chess', name: 'Chess', emoji: '♟️', tagline: 'Nine variants, real clocks, ratings from 800', category: 'board', minPlayers: 2, maxPlayers: 2, teams: false, bots: true, isNew: true, colors: ['#5d4037', '#c8a165'],
  options: [
    { id: 'variant', label: 'Variant', default: 'standard', choices: [
      { value: 'standard', label: 'Standard', hint: 'Classic chess' },
      { value: 'chess960', label: 'Chess960', hint: 'Back rank shuffled, 960 starts' },
      { value: 'crazyhouse', label: 'Crazyhouse', hint: 'Drop the pieces you capture' },
      { value: 'kingOfTheHill', label: 'King of the Hill', hint: 'Bring your king to the centre' },
      { value: 'threeCheck', label: 'Three-check', hint: 'Give check three times' },
      { value: 'antichess', label: 'Antichess', hint: 'Captures are forced, lose everything to win' },
      { value: 'atomic', label: 'Atomic', hint: 'Captures explode nearby pieces' },
      { value: 'horde', label: 'Horde', hint: '36 pawns against a full army' },
      { value: 'racingKings', label: 'Racing Kings', hint: 'Race your king to the 8th rank' },
    ] },
    { id: 'time', label: 'Time', default: '10+0', choices: CHESS_TIMES.map((t) => ({ value: t, label: t === 'none' ? 'Untimed' : t, hint: CHESS_TIME_HINT[chessSpeedOf(t)] })) },
    { id: 'color', label: 'Host plays', default: 'random', choices: [
      { value: 'random', label: 'Random' },
      { value: 'white', label: 'White' },
      { value: 'black', label: 'Black' },
    ] },
    { id: 'level', label: 'Bot level', default: 3, choices: CHESS_BOT_LEVELS.map((l) => ({ value: l.level, label: `Level ${l.level}`, hint: l.label })) },
  ],
};

export const LUDO_MODES = ['classic', 'quick', 'timed', 'master'] as const;
export type LudoMode = (typeof LUDO_MODES)[number];

export const GAME_CATALOG: readonly GameInfo[] = [
  { kind: 'barsaat', name: 'Barsaat', emoji: '🌧️', tagline: 'Dig or pile one square in secret. The monsoon decides who owns each valley', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#1565c0', '#2e7d32'],
    options: [
      { id: 'mode', label: 'Mode', default: 'nadi', choices: [{ value: 'nadi', label: 'Nadi Chor', hint: 'Squares that drain to your coast score' }, { value: 'baandh', label: 'Baandh', hint: 'Your fields score the water standing on them' }] },
    ] },
  { kind: 'hadd', name: 'Hadd', emoji: '🚩', tagline: 'One piece each: claim, fortify or raid, all at once', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#6d4c41', '#f9a825'], options: [] },
  { kind: 'hawa', name: 'Hawa Ka Rukh', emoji: '🎈', tagline: "Balloons can't steer. Pick the wind, win the villages", category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#0288d1', '#ffb300'], options: [] },
  { kind: 'jhoomar', name: 'Jhoomar', emoji: '📿', tagline: 'Snip a thread by your bead. What falls is yours', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#8e24aa', '#ffd54f'],
    options: [
      { id: 'duel', label: 'Two players', default: 'score', choices: [{ value: 'score', label: 'Basket', hint: 'Same scoring as 3 to 5 players' }, { value: 'lastcut', label: 'Last cut', hint: 'No snip limit, +1 a cut, last cut wins' }] },
    ] },
  { kind: 'khotasikka', name: 'Khota Sikka', emoji: '⚖️', tagline: 'Everyone forges one coin. One balance weighs them all', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#795548', '#ffca28'],
    options: [
      { id: 'expert', label: 'Expert', default: 'off', choices: [{ value: 'off', label: 'Off' }, { value: 'jugaad', label: 'Jugaad', hint: 'Each forger may flip their coin once' }, { value: 'scales', label: 'Three pans', hint: 'Two weighings that name the heaviest or middle pan' }, { value: 'both', label: 'Both' }] },
    ] },
  { kind: 'bandar', name: 'Bandar Aaya!', emoji: '🐒', tagline: 'Monkeys chase the nearest kid. Lure them onto your friends', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#558b2f', '#ff8f00'], options: [] },
  { kind: 'mirchi', name: 'Mirchi Maidan', emoji: '🌶️', tagline: 'Plant chillies, dig the field, carry the crop home', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#c62828', '#33691e'], options: [] },
  { kind: 'raatbazaar', name: 'Raat Bazaar', emoji: '🏮', tagline: 'Open stalls first: each pays its rate for every minute left', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#283593', '#ff7043'],
    options: [
      { id: 'advanced', label: 'Setup stalls', default: false, choices: [{ value: false, label: 'Off' }, { value: true, label: 'On', hint: 'Some stalls take 2 minutes to open but pay double' }] },
      { id: 'markets', label: 'Markets', default: 3, choices: [{ value: 1, label: '1' }, { value: 3, label: '3', hint: 'Scores add up' }] },
    ] },
  { kind: 'hissa', name: 'Hissa', emoji: '🔪', tagline: 'You cut, they choose, you keep the last piece', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#ef6c00', '#7cb342'],
    options: [
      { id: 'split', label: 'Cut', default: 'strip', choices: [{ value: 'strip', label: 'Knives', hint: 'Cut the strip into pieces side by side' }, { value: 'free', label: 'Free split', hint: 'Sort the tiles into any piles' }] },
    ] },
  { kind: 'imli', name: 'Imli Daana', emoji: '🫘', tagline: 'Sow any pit on one shared ring. The last seed captures', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#5d4037', '#a1887f'],
    options: [
      { id: 'games', label: 'Games', default: 'match', choices: [{ value: 'match', label: 'Match', hint: 'One game per player, each starts one' }, { value: 'single', label: 'One game' }] },
    ] },
  { kind: 'dhoop', name: 'Dhoop Chhaon', emoji: '☀️', tagline: 'Build tall, shade rivals, sell before the tariff falls', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#f9a825', '#455a64'], options: [] },
  { kind: 'mela', name: 'Mela Maidan', emoji: '🎪', tagline: 'Rival stalls may never touch. Grab the busy plots', category: 'mind', minPlayers: 2, maxPlayers: 5, teams: true, bots: true, isNew: true, colors: ['#d81b60', '#00897b'],
    options: [
      { id: 'rule', label: 'Rule', default: 'snort', choices: [{ value: 'snort', label: 'Mela', hint: 'Your stalls may touch, rivals may not' }, { value: 'col', label: 'Bikhre', hint: 'Your own stalls may not touch' }, { value: 'ekrang', label: 'Ek Rang', hint: 'No two stalls may touch' }] },
    ] },
  { kind: 'aaina', name: 'Aaina Mahal', emoji: '🪞', tagline: 'Slide the mirrors, bend the light onto your murals', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#5e35b1', '#00acc1'],
    options: [
      { id: 'rounds', label: 'Rounds', default: 8, choices: [{ value: 6, label: '6' }, { value: 8, label: '8' }, { value: 10, label: '10' }] },
      { id: 'mirrors', label: 'Mirrors', default: 'normal', choices: [{ value: 'few', label: 'Fewer', hint: 'Straighter beams' }, { value: 'normal', label: 'Normal' }, { value: 'many', label: 'More', hint: 'Wild bounces' }] },
    ] },
  { kind: 'khazana', name: 'Khazana Khoj', emoji: '💰', tagline: 'Everyone holds one secret tip. Read theirs, dig first', category: 'mind', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#e65100', '#2e7d32'],
    options: [
      { id: 'helper', label: 'Helper', default: true, choices: [{ value: true, label: 'On', hint: 'Shows the cells still possible for you' }, { value: false, label: 'Off', hint: 'Work it all out yourself' }] },
      { id: 'tips', label: 'Tips', default: 'normal', choices: [{ value: 'normal', label: 'Normal' }, { value: 'hard', label: 'Hard', hint: 'Tips can also say where it is not' }] },
    ] },
  { kind: 'nim', name: 'Nim', emoji: '🪙', tagline: 'Piles of coins, your rules. Leave them no good move', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#f9a825', '#6d4c41'],
    options: [
      { id: 'piles', label: 'Piles', default: 3, choices: [{ value: 1, label: '1' }, { value: 2, label: '2' }, { value: 3, label: '3' }, { value: 4, label: '4' }, { value: 5, label: '5' }, { value: 6, label: '6' }] },
      { id: 'size', label: 'Pile size', default: 'medium', choices: [{ value: 'small', label: 'Small', hint: '1 to 7 coins · one pile: 10 to 15' }, { value: 'medium', label: 'Medium', hint: '1 to 12 coins · one pile: 15 to 25' }, { value: 'big', label: 'Big', hint: '5 to 20 coins · one pile: 25 to 40' }] },
      { id: 'take', label: 'Take at most', default: 0, choices: [{ value: 0, label: 'Any', hint: 'Any number · with one pile: up to 3' }, { value: 2, label: '2' }, { value: 3, label: '3' }, { value: 4, label: '4' }, { value: 5, label: '5' }] },
      { id: 'last', label: 'Last coin', default: 'wins', choices: [{ value: 'wins', label: 'Wins', hint: 'Take the last coin to win' }, { value: 'loses', label: 'Loses', hint: 'Whoever takes the last coin loses' }] },
    ] },
  { kind: 'wythoff', name: 'Wythoff', emoji: '👑', tagline: 'Two piles: take from one, or the same from both', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#8e24aa', '#ffb300'],
    options: [
      { id: 'size', label: 'Pile size', default: 'medium', choices: [{ value: 'small', label: 'Small', hint: 'Up to 10' }, { value: 'medium', label: 'Medium', hint: 'Up to 16' }, { value: 'big', label: 'Big', hint: 'Up to 25' }] },
    ] },
  { kind: 'fibnim', name: 'Fibonacci Nim', emoji: '🌀', tagline: 'Take up to twice what they just took', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#00897b', '#1e88e5'],
    options: [
      { id: 'coins', label: 'Coins', default: 'medium', choices: [{ value: 'small', label: 'Few', hint: '15 to 25' }, { value: 'medium', label: 'Medium', hint: '25 to 40' }, { value: 'big', label: 'Many', hint: '40 to 60' }] },
    ] },
  { kind: 'grundy', name: 'Grundy Split', emoji: '✂️', tagline: 'Split a pile into two unequal piles. No split left, you lose', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#c62828', '#ff8f00'],
    options: [
      { id: 'start', label: 'Start', default: 'one', choices: [{ value: 'one', label: 'One pile' }, { value: 'few', label: '2 or 3 piles' }] },
      { id: 'size', label: 'Coins', default: 'medium', choices: [{ value: 'small', label: 'Few', hint: '8 to 12' }, { value: 'medium', label: 'Medium', hint: '12 to 18' }, { value: 'big', label: 'Many', hint: '18 to 25' }] },
    ] },
  { kind: 'staircase', name: 'Staircase Nim', emoji: '🪜', tagline: 'Move coins down the stairs. Make the last move', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#5d4037', '#43a047'],
    options: [
      { id: 'steps', label: 'Steps', default: 5, choices: [{ value: 4, label: '4' }, { value: 5, label: '5' }, { value: 6, label: '6' }] },
      { id: 'coins', label: 'Coins', default: 'few', choices: [{ value: 'few', label: 'Few', hint: '1 to 4 a step' }, { value: 'more', label: 'More', hint: '2 to 7 a step' }] },
    ] },
  { kind: 'coinrow', name: 'Coins in a Row', emoji: '↔️', tagline: 'Take from either end. Biggest total wins', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#fbc02d', '#00838f'],
    options: [
      { id: 'length', label: 'Coins', default: 14, choices: [{ value: 10, label: '10' }, { value: 14, label: '14' }, { value: 18, label: '18' }] },
      { id: 'take', label: 'Take', default: 1, choices: [{ value: 1, label: '1 coin' }, { value: 2, label: '1 or 2', hint: '1 or 2 coins from one end' }] },
      { id: 'values', label: 'Values', default: 'small', choices: [{ value: 'small', label: '1 to 9' }, { value: 'big', label: '1 to 20' }] },
    ] },
  { kind: 'stonerow', name: 'Row of Piles', emoji: '🪨', tagline: 'Take the first piles: up to twice the biggest take so far', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#6a1b9a', '#26a69a'],
    options: [
      { id: 'piles', label: 'Piles', default: 10, choices: [{ value: 8, label: '8' }, { value: 10, label: '10' }, { value: 12, label: '12' }] },
      { id: 'values', label: 'Values', default: 'small', choices: [{ value: 'small', label: '1 to 9' }, { value: 'big', label: '1 to 20' }] },
    ] },
  { kind: 'chomp', name: 'Chomp', emoji: '🍫', tagline: 'Eat the chocolate bar. Whoever eats the poison loses', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#6d4c41', '#d81b60'],
    options: [
      { id: 'board', label: 'Bar', default: '5x6', choices: [{ value: '4x5', label: '4 × 5' }, { value: '5x6', label: '5 × 6' }, { value: '6x7', label: '6 × 7' }, { value: '7x8', label: '7 × 8' }] },
    ] },
  { kind: 'domineering', name: 'Domineering', emoji: '🟦', tagline: 'You lay dominoes down, they lay them across. Last to fit wins', category: 'mind', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#37474f', '#ff7043'],
    options: [
      { id: 'size', label: 'Board', default: 7, choices: [{ value: 6, label: '6 × 6' }, { value: 7, label: '7 × 7' }, { value: 8, label: '8 × 8' }] },
      { id: 'role', label: 'Host lays', default: 'random', when: { id: 'lay', value: 'own' }, choices: [{ value: 'random', label: 'Random' }, { value: 'down', label: 'Down', hint: 'Down moves first' }, { value: 'across', label: 'Across' }] },
      { id: 'lay', label: 'Directions', default: 'own', choices: [{ value: 'own', label: 'Own way', hint: 'One side down ↕, the other across ↔' }, { value: 'both', label: 'Both ways', hint: 'Everyone may lay down or across' }] },
      { id: 'pieces', label: 'Pieces', default: 'dominoes', choices: [{ value: 'dominoes', label: 'Dominoes', hint: 'Only your 1 × 2 domino' }, { value: 'corners', label: '+ L corners', hint: 'Or lay a 3-square L, any way round' }] },
    ] },
  { kind: 'ludo', name: 'Ludo', emoji: '🎲', tagline: 'Roll, race and knock gotis home', category: 'board', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#ff8a3d', '#c2185b'],
    options: [
      { id: 'mode', label: 'Mode', default: 'classic', choices: [
        { value: 'classic', label: 'Classic', hint: 'All 4 gotis home. A 6 opens a goti' },
        { value: 'quick', label: 'Quick', hint: 'Gotis start open. 2 home wins' },
        { value: 'timed', label: 'Timed', hint: 'Most points when time runs out' },
        { value: 'master', label: 'Master', hint: 'No way home before your first kill' },
      ] },
      { id: 'time', label: 'Time', default: 5, when: { id: 'mode', value: 'timed' }, choices: [{ value: 5, label: '5 min' }, { value: 10, label: '10 min' }] },
      { id: 'joda', label: 'Joda', default: false, choices: [{ value: false, label: 'Off', hint: 'Two gotis on one square can still be cut' }, { value: true, label: 'On', hint: "Two of one colour on a square can't be cut" }] },
      { id: 'twoDice', label: 'Dice', default: false, choices: [{ value: false, label: 'One die' }, { value: true, label: 'Two dice', hint: 'Roll two, move two. A double rolls again', extra: 'twoDice' }] },
    ] },
  { kind: 'sikka', name: 'Sikka Line', emoji: '🪙', tagline: 'Drop coins, line them up before anyone else', category: 'board', minPlayers: 2, maxPlayers: 8, teams: true, bots: true, isNew: true, colors: ['#ffb300', '#1565c0'],
    options: [
      { id: 'line', label: 'Line', default: 4, choices: [{ value: 4, label: '4 in a row' }, { value: 5, label: '5 in a row', hint: 'Bigger board, longer game' }] },
      { id: 'board', label: 'Board', default: 'auto', choices: [{ value: 'auto', label: 'Auto', hint: 'Sized for the players and the line' }, { value: 'big', label: 'Bigger', hint: 'One size up' }] },
    ] },
  { kind: 'goti', name: 'Goti Kood', emoji: '🏁', tagline: 'Jump, capture, crown your kings', category: 'board', minPlayers: 2, maxPlayers: 2, teams: false, bots: true, isNew: true, colors: ['#8d6e63', '#212121'],
    options: [
      { id: 'style', label: 'Style', default: 'classic', choices: [
        { value: 'classic', label: 'Classic 8 × 8', hint: 'Men move and capture forward, kings one step' },
        { value: 'russian', label: 'Russian 8 × 8', hint: 'Men capture backward, flying kings' },
        { value: 'international', label: 'International 10 × 10', hint: '20 each, take the most you can' },
      ] },
      { id: 'force', label: 'Must capture', default: true, choices: [{ value: true, label: 'Yes', hint: 'A capture must be taken' }, { value: false, label: 'No', hint: 'You may make a quiet move instead' }] },
      { id: 'color', label: 'Host plays', default: 'random', choices: [{ value: 'random', label: 'Random' }, { value: 'white', label: 'White', hint: 'White moves first' }, { value: 'black', label: 'Black' }] },
    ] },
  { kind: 'kanche', name: 'Kanche Jhatka', emoji: '🔮', tagline: 'Drop a marble, tilt the tray, lock your colour', category: 'board', minPlayers: 2, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#7c4dff', '#00bfa5'],
    options: [
      { id: 'tray', label: 'Tray', default: 7, choices: [{ value: 6, label: 'Small 6 × 6' }, { value: 7, label: 'Classic 7 × 7' }, { value: 8, label: 'Big 8 × 8' }] },
      { id: 'pillars', label: 'Pillars', default: true, choices: [{ value: true, label: 'On', hint: 'Stone pillars stop marbles mid-tray' }, { value: false, label: 'Off', hint: 'An empty tray, wilder rolls' }] },
      { id: 'lockSize', label: 'Lock size', default: 'auto', choices: [{ value: 'auto', label: 'Auto', hint: '4 with 2 players, 3 with 3 or 4' }, { value: 3, label: '3 touching' }, { value: 4, label: '4 touching' }] },
      { id: 'grow', label: 'Grow rule', default: 'touch', choices: [{ value: 'touch', label: 'Touch', hint: 'One loose marble joins your locked group' }, { value: 'pair', label: 'Pair', hint: 'It takes 2 loose marbles together' }] },
      { id: 'marbles', label: 'Marbles', default: 'auto', choices: [{ value: 'fewer', label: 'Fewer', hint: '2 less each' }, { value: 'auto', label: 'Auto' }, { value: 'more', label: 'More', hint: '2 more each' }] },
      { id: 'preview', label: 'Tilt preview', default: true, choices: [{ value: true, label: 'On', hint: 'Ghost marbles and gift warning' }, { value: false, label: 'Off', hint: 'See the roll in your head' }] },
      { id: 'glow', label: 'Khatra glow', default: true, choices: [{ value: true, label: 'On', hint: 'Marbles one tilt from locking glow' }, { value: false, label: 'Off' }] },
    ] },
  { kind: 'bingo', name: 'Bingo', emoji: '🔢', tagline: 'Fill your grid, call numbers, light up B-I-N-G-O', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#ec407a', '#5e35b1'],
    options: [
      { id: 'setup', label: 'Setup time', default: 60, choices: [{ value: 30, label: '30 s' }, { value: 60, label: '60 s' }, { value: 90, label: '90 s' }] },
    ] },
  { kind: 'nava', name: 'Navakankari', emoji: '⭕', tagline: 'Make lines of three, take their gotis', category: 'board', minPlayers: 2, maxPlayers: 2, teams: false, bots: true, isNew: true, colors: ['#a1887f', '#3e2723'],
    options: [
      { id: 'flying', label: 'Flying', default: true, choices: [{ value: true, label: 'On', hint: 'With 3 gotis left, jump to any empty point' }, { value: false, label: 'Off', hint: 'Always slide to a next point' }] },
      { id: 'doubleMill', label: 'Two lines at once', default: 1, choices: [{ value: 1, label: 'Take 1' }, { value: 2, label: 'Take 2', hint: 'Two lines in one move take two gotis' }] },
    ] },
  { kind: 'rasta', name: 'Rasta Rok', emoji: '🧱', tagline: 'Race to the far side, slow rivals with walls', category: 'board', minPlayers: 2, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#8d6e63', '#26a69a'], options: [] },
  { kind: 'ank', name: 'Ank Nishana', emoji: '🧮', tagline: 'Same six numbers for all. Hit the target', category: 'party', minPlayers: 2, maxPlayers: 8, teams: false, realtime: true, bots: true, isNew: true, colors: ['#00897b', '#f9a825'],
    options: [
      { id: 'time', label: 'Round', default: 60, choices: [{ value: 45, label: '45 s' }, { value: 60, label: '60 s' }, { value: 90, label: '90 s' }] },
      { id: 'large', label: 'Big numbers', default: 'mix', choices: [{ value: 'mix', label: 'Mix', hint: '1 or 2 big numbers each round' }, { value: 1, label: '1 big' }, { value: 2, label: '2 big' }] },
    ] },
  { kind: 'tapu', name: 'Tapu', emoji: '🏝️', tagline: 'Step, sink a tile, be the last one who can move', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#29b6f6', '#2e7d32'],
    options: [
      { id: 'size', label: 'Island', default: 7, choices: [{ value: 7, label: '7 × 7' }, { value: 8, label: '8 × 8', hint: 'More tiles, longer game' }] },
    ] },
  { kind: 'snakes', name: 'Saanp Seedhi', emoji: '🐍', tagline: 'Climb the ladders, dodge the snakes', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#43a047', '#f9a825'],
    options: [
      { id: 'exact', label: 'Finish', default: true, choices: [{ value: true, label: 'Exact roll', hint: 'Land on 100 exactly or bounce back' }, { value: false, label: 'Any roll', hint: 'Reach 100 or more' }] },
      { id: 'six', label: 'Start', default: true, choices: [{ value: true, label: 'Need a 6', hint: 'Roll a 6 to step onto the board' }, { value: false, label: 'Go straight', hint: 'Start moving from the first roll' }] },
      { id: 'bonus', label: 'Sixes', default: true, choices: [{ value: true, label: 'Roll again', hint: 'A 6 gives another roll; three 6s lose the turn' }, { value: false, label: 'One roll', hint: 'One roll a turn' }] },
      { id: 'bite', label: 'Bite', default: true, choices: [{ value: true, label: 'On', hint: 'Land on a player and send them back 5' }, { value: false, label: 'Off', hint: 'Players can share a square' }] },
    ] },
  { kind: 'rmcs', name: 'Raja Mantri Chor Sipahi', emoji: '👑', tagline: 'Find the Chor before he gets away', category: 'party', minPlayers: 4, maxPlayers: 4, teams: false, bots: true, isNew: true, colors: ['#8e24aa', '#ff7043'],
    options: [{ id: 'rounds', label: 'Rounds', default: 5, choices: [{ value: 5, label: '5 rounds' }, { value: 10, label: '10 rounds' }] }] },
  { kind: 'spikes', name: 'Spike Attack', emoji: '🔺', tagline: 'Dodge the spikes, keep your 3 lives', category: 'arcade', minPlayers: 2, maxPlayers: 4, teams: false, realtime: true, bots: true, isNew: true, colors: ['#ff1744', '#651fff'],
    options: [
      { id: 'size', label: 'Arena', default: 8, choices: [{ value: 5, label: '5 × 5' }, { value: 6, label: '6 × 6' }, { value: 8, label: '8 × 8' }, { value: 10, label: '10 × 10' }] },
      { id: 'speed', label: 'Speed', default: 'normal', choices: [{ value: 'normal', label: 'Normal', hint: '3 second warnings to start' }, { value: 'fast', label: 'Fast', hint: '2 second warnings to start' }] },
    ] },
  { kind: 'sprint', name: 'Sadak Sprint', emoji: '🏎️', tagline: 'Three lanes, one finish line. Dodge and race', category: 'arcade', minPlayers: 2, maxPlayers: 4, teams: false, realtime: true, bots: true, isNew: true, colors: ['#ffb300', '#e53935'],
    options: [
      { id: 'mode', label: 'Race', default: 'normal', choices: [{ value: 'normal', label: 'Normal', hint: 'Just dodge: no cans, no Nitro' }, { value: 'powers', label: 'Super powers', hint: 'Cans give Shield, Jump, Turbo or Nitro' }] },
      { id: 'length', label: 'Length', default: 'normal', choices: [{ value: 'short', label: 'Short', hint: 'About 45 seconds' }, { value: 'normal', label: 'Normal', hint: 'About a minute' }, { value: 'long', label: 'Long', hint: 'About 90 seconds' }] },
      { id: 'traffic', label: 'Road', default: 'normal', choices: [{ value: 'normal', label: 'Normal' }, { value: 'heavy', label: 'Busy', hint: 'More cones, oil and potholes' }] },
    ] },
  { kind: 'fruit', name: 'Fruit Slice Duel', emoji: '🍉', tagline: 'Fastest sword takes the fruit. Never cut the magnet!', category: 'arcade', minPlayers: 2, maxPlayers: 4, teams: false, realtime: true, bots: true, isNew: true, colors: ['#ff5252', '#00c853'],
    options: [{ id: 'rounds', label: 'Rounds', default: 15, choices: [{ value: 15, label: '15 items' }, { value: 25, label: '25 items' }] }] },
  { kind: 'darts', name: 'Darts', emoji: '🎯', tagline: 'Count down from 301, land exactly on zero', category: 'arcade', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#263238', '#d32f2f'],
    options: [
      { id: 'start', label: 'Start at', default: 301, choices: [{ value: 301, label: '301' }, { value: 501, label: '501' }] },
      { id: 'darts', label: 'Darts a turn', default: 1, choices: [
        { value: 1, label: '1', hint: 'One dart, then the next player' },
        { value: 2, label: '2' },
        { value: 3, label: '3', hint: 'Classic: three darts a turn' },
      ] },
    ] },
  { kind: 'colorwar', name: 'Colour Wars', emoji: '🎨', tagline: 'Grow dots, burst and take over the board', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#00b0ff', '#ff4081'],
    options: [{ id: 'size', label: 'Board', default: 8, choices: [{ value: 5, label: '5 × 5' }, { value: 7, label: '7 × 7' }, { value: 8, label: '8 × 8' }, { value: 10, label: '10 × 10' }] }] },
  { kind: 'dots', name: 'Dots and Boxes', emoji: '⬛', tagline: 'Draw lines, close boxes, steal the board', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#3949ab', '#26c6da'],
    options: [{ id: 'size', label: 'Board', default: 8, choices: [{ value: 4, label: '4 × 4', hint: '6 × 6 with 6 or more players' }, { value: 5, label: '5 × 5', hint: '6 × 6 with 6 or more players' }, { value: 6, label: '6 × 6' }, { value: 8, label: '8 × 8' }, { value: 10, label: '10 × 10' }] }] },
  { kind: 'carrom', name: 'Carrom', emoji: '⚪', tagline: 'Flick the striker, pocket your coins, cover the queen', category: 'board', minPlayers: 2, maxPlayers: 4, teams: true, bots: true, isNew: true, colors: ['#d7b27a', '#7b2d1a'],
    options: [
      { id: 'mode', label: 'Mode', default: 'classic', choices: [
        { value: 'classic', label: 'Classic', hint: 'Your colour only, cover the queen. 4 play as 2v2' },
        { value: 'freestyle', label: 'Points', hint: 'Any coin scores: white 20, black 10, queen 50. Most points wins' },
      ] },
      { id: 'length', label: 'Length', default: 'quick', choices: [
        { value: 'quick', label: 'Quick', hint: 'One board' },
        { value: 'full', label: 'Full', hint: 'Classic: first to 25. Points: 3 boards' },
      ] },
    ] },
  { kind: 'seabattle', name: 'Sea Battle', emoji: '🚢', tagline: 'Hide your fleet, hunt everyone else’s', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#0277bd', '#1a237e'],
    options: [{ id: 'powers', label: 'Powers', default: 'on', choices: [
      { value: 'on', label: 'On', hint: 'Sink a ship to earn Radar, Salvo or Torpedo' },
      { value: 'off', label: 'Off', hint: 'Plain shots only' },
    ] }] },
  { kind: 'bomb', name: 'Bomb Pass', emoji: '💣', tagline: 'Solve it fast, pass the bomb before it blows', category: 'arcade', minPlayers: 2, maxPlayers: 8, teams: false, realtime: true, bots: true, isNew: true, colors: ['#ff6d00', '#3e2723'],
    options: [
      { id: 'hearts', label: 'Hearts', default: 3, choices: [{ value: 2, label: '2 hearts' }, { value: 3, label: '3 hearts' }] },
      { id: 'speed', label: 'Fuse', default: 'normal', choices: [{ value: 'normal', label: 'Normal', hint: '12 to 30 seconds' }, { value: 'fast', label: 'Fast', hint: '8 to 20 seconds' }] },
    ] },
  { kind: 'gomoku', name: 'Five in a Row', emoji: '⚫', tagline: 'Line up five stones before anyone else', category: 'board', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, isNew: true, colors: ['#c58b4a', '#3e2723'], options: [] },
  { kind: 'uttt', name: 'Ultimate Tic-Tac-Toe', emoji: '❌', tagline: 'Nine boards in one. Every move sends your rival', category: 'board', minPlayers: 2, maxPlayers: 2, teams: false, bots: true, isNew: true, colors: ['#26a69a', '#283593'], options: [] },
  { kind: 'wordhunt', name: 'Word Grid Hunt', emoji: '🔤', tagline: 'Trace words in the letter grid, all at once', category: 'party', minPlayers: 2, maxPlayers: 8, teams: false, realtime: true, bots: true, isNew: true, colors: ['#ffb300', '#6d4c41'],
    options: [
      { id: 'grid', label: 'Grid', default: 4, choices: [{ value: 4, label: '4 × 4', hint: 'Words of 3+ letters' }, { value: 5, label: '5 × 5', hint: 'Words of 4+ letters' }] },
      { id: 'time', label: 'Round', default: 120, choices: [{ value: 90, label: '1.5 min' }, { value: 120, label: '2 min' }, { value: 180, label: '3 min' }] },
    ] },
  CHESS_CATALOG,
  { kind: 'bluff', name: 'Bluff', emoji: '🃏', tagline: 'Lie with a straight face, catch the liars', category: 'cards', minPlayers: 2, maxPlayers: 8, teams: true, bots: true, colors: ['#2e7d32', '#004d40'], options: [] },
  { kind: 'crazy7', name: 'Crazy 7', emoji: '7️⃣', tagline: 'Match suit or number, 7s make them pick', category: 'cards', minPlayers: 2, maxPlayers: 8, teams: false, bots: true, colors: ['#6a1b9a', '#283593'], options: [] },
  { kind: 'rang', name: 'Rang', emoji: '🌈', tagline: 'Colour cards, wilds and +4s', category: 'cards', minPlayers: 2, maxPlayers: 8, teams: true, bots: true, colors: ['#e53935', '#1e88e5'], options: [] },
];

export const gameInfo = (k: GameKind | undefined | null): GameInfo => GAME_CATALOG.find((g) => g.kind === (k ?? 'bluff')) ?? GAME_CATALOG.find((g) => g.kind === 'bluff')!;

// ─── Seats at a table: rooms up to 8, strict tables (stake, cup) up to 5 ──────────────────────

/** most game seats at an online table without a stake or a cup (a game whose catalog allows that many) */
export const MAX_SEATS = 8;
/** most game seats at a cup match, a Pair up table (sides) and one-phone play */
export const MAX_SEATS_STRICT = 5;

/** what can lower a table's seats below the game's own maxPlayers; teams is the raw config switch */
export interface SeatRules {
  /** 2v2 on (counts for games with teams) */
  teams?: boolean;
  /** Pair up on (counts for turn-based games, not with 2v2) */
  pairs?: boolean;
  /** a cup match room */
  cup?: boolean;
  /** one-phone play (offline) */
  offline?: boolean;
}

/** the switches a room's config sets; cup: the room is a cup match */
export const seatRulesOf = (config: Pick<GameConfig, 'teams' | 'pairs'>, cup = false): SeatRules => ({ teams: !!config.teams, pairs: !!config.pairs, cup });

/** whether Pair up really shares seats under these rules (turn-based games, not with 2v2) */
export function seatPairsOn(game: GameKind | undefined | null, rules: SeatRules = {}): boolean {
  const info = gameInfo(game);
  const teams = !!rules.teams && info.teams;
  return !!rules.pairs && !rules.offline && pairsAllowed(info) && !teams;
}

/** whether the table is strict about seats: a cup match, Pair up or one-phone play seat at most MAX_SEATS_STRICT */
export function seatStrict(game: GameKind | undefined | null, rules: SeatRules = {}): boolean {
  return !!rules.cup || !!rules.offline || seatPairsOn(game, rules);
}

/** game seats at a table: 2v2 exactly 4; else the game's maxPlayers, at most MAX_SEATS_STRICT on strict tables and MAX_SEATS otherwise. With Pair up these are sides */
export function seatLimitOf(game: GameKind | undefined | null, rules: SeatRules = {}): number {
  const info = gameInfo(game);
  if (rules.teams && info.teams) return 4;
  return Math.min(info.maxPlayers, seatStrict(game, rules) ? MAX_SEATS_STRICT : MAX_SEATS);
}

/** people who can sit at a table: its game seats, two to a seat with Pair up */
export function seatCapOf(game: GameKind | undefined | null, rules: SeatRules = {}): number {
  const seats = seatLimitOf(game, rules);
  return seatPairsOn(game, rules) ? seats * 2 : seats;
}

/** "2–8 players" / "4 players" for a range of seats */
export const playersRangeText = (min: number, max: number): string => (min === max ? `${max} players` : `${min}–${max} players`);

/** a registry game's option, or its default when unset or not one of its choices */
export function gameOpt<T extends string | number | boolean>(config: Pick<GameConfig, 'game' | 'opts'>, id: string): T {
  const spec = gameInfo(config.game).options.find((o) => o.id === id);
  const v = config.opts?.[id];
  if (spec && spec.choices.some((c) => c.value === v)) return v as T;
  return (spec?.default ?? v) as T;
}

/** a registry game's table, by game; every new registry game adds a variant */
export type PluggedView =
  | { kind: 'ludo'; ludo: LudoView }
  | { kind: 'snakes'; snakes: SnakesView }
  | { kind: 'rmcs'; rmcs: RmcsView }
  | { kind: 'darts'; darts: DartsView }
  | { kind: 'dots'; dots: DotsView }
  | { kind: 'colorwar'; colorwar: ColorWarView }
  | { kind: 'fruit'; fruit: FruitView }
  | { kind: 'spikes'; spikes: SpikesView }
  | { kind: 'chess'; chess: ChessView }
  | { kind: 'carrom'; carrom: CarromView }
  | { kind: 'bomb'; bomb: BombView }
  | { kind: 'seabattle'; seabattle: SeaView }
  | { kind: 'gomoku'; gomoku: GomokuView }
  | { kind: 'uttt'; uttt: UtttView }
  | { kind: 'wordhunt'; wordhunt: WordHuntView }
  | { kind: 'sikka'; sikka: SikkaView }
  | { kind: 'goti'; goti: GotiView }
  | { kind: 'kanche'; kanche: KancheView }
  | { kind: 'bingo'; bingo: BingoView }
  | { kind: 'nava'; nava: NavaView }
  | { kind: 'rasta'; rasta: RastaView }
  | { kind: 'ank'; ank: AnkView }
  | { kind: 'tapu'; tapu: TapuView }
  | { kind: 'sprint'; sprint: SprintView }
  | { kind: 'nim'; nim: NimView }
  | { kind: 'wythoff'; wythoff: WythoffView }
  | { kind: 'fibnim'; fibnim: FibNimView }
  | { kind: 'grundy'; grundy: GrundyView }
  | { kind: 'staircase'; staircase: StaircaseView }
  | { kind: 'coinrow'; coinrow: CoinRowView }
  | { kind: 'stonerow'; stonerow: StoneRowView }
  | { kind: 'chomp'; chomp: ChompView }
  | { kind: 'domineering'; domineering: DomineeringView }
  | { kind: 'aaina'; aaina: AainaView }
  | { kind: 'khazana'; khazana: KhazanaView }
  | { kind: 'barsaat'; barsaat: BarsaatView }
  | { kind: 'hadd'; hadd: HaddView }
  | { kind: 'hawa'; hawa: HawaView }
  | { kind: 'jhoomar'; jhoomar: JhoomarView }
  | { kind: 'khotasikka'; khotasikka: KhotaSikkaView }
  | { kind: 'bandar'; bandar: BandarView }
  | { kind: 'mirchi'; mirchi: MirchiView }
  | { kind: 'raatbazaar'; raatbazaar: RaatBazaarView }
  | { kind: 'hissa'; hissa: HissaView }
  | { kind: 'imli'; imli: ImliView }
  | { kind: 'dhoop'; dhoop: DhoopView }
  | { kind: 'mela'; mela: MelaView };

/** a registry game's move, sent with game:move */
export type PluggedMove =
  | { kind: 'ludo'; move: LudoMoveInput }
  | { kind: 'snakes'; move: SnakesMoveInput }
  | { kind: 'rmcs'; move: RmcsMoveInput }
  | { kind: 'darts'; move: DartsMoveInput }
  | { kind: 'dots'; move: DotsMoveInput }
  | { kind: 'colorwar'; move: ColorWarMoveInput }
  | { kind: 'fruit'; move: FruitMoveInput }
  | { kind: 'spikes'; move: SpikesMoveInput }
  | { kind: 'chess'; move: ChessMoveInput }
  | { kind: 'carrom'; move: CarromMoveInput }
  | { kind: 'bomb'; move: BombMoveInput }
  | { kind: 'seabattle'; move: SeaMoveInput }
  | { kind: 'gomoku'; move: GomokuMoveInput }
  | { kind: 'uttt'; move: UtttMoveInput }
  | { kind: 'wordhunt'; move: WordHuntMoveInput }
  | { kind: 'sikka'; move: SikkaMoveInput }
  | { kind: 'goti'; move: GotiMoveInput }
  | { kind: 'kanche'; move: KancheMoveInput }
  | { kind: 'bingo'; move: BingoMoveInput }
  | { kind: 'nava'; move: NavaMoveInput }
  | { kind: 'rasta'; move: RastaMoveInput }
  | { kind: 'ank'; move: AnkMoveInput }
  | { kind: 'tapu'; move: TapuMoveInput }
  | { kind: 'sprint'; move: SprintMoveInput }
  | { kind: 'nim'; move: NimMoveInput }
  | { kind: 'wythoff'; move: WythoffMoveInput }
  | { kind: 'fibnim'; move: FibNimMoveInput }
  | { kind: 'grundy'; move: GrundyMoveInput }
  | { kind: 'staircase'; move: StaircaseMoveInput }
  | { kind: 'coinrow'; move: CoinRowMoveInput }
  | { kind: 'stonerow'; move: StoneRowMoveInput }
  | { kind: 'chomp'; move: ChompMoveInput }
  | { kind: 'domineering'; move: DomineeringMoveInput }
  | { kind: 'aaina'; move: AainaMoveInput }
  | { kind: 'khazana'; move: KhazanaMoveInput }
  | { kind: 'barsaat'; move: BarsaatMoveInput }
  | { kind: 'hadd'; move: HaddMoveInput }
  | { kind: 'hawa'; move: HawaMoveInput }
  | { kind: 'jhoomar'; move: JhoomarMoveInput }
  | { kind: 'khotasikka'; move: KhotaSikkaMoveInput }
  | { kind: 'bandar'; move: BandarMoveInput }
  | { kind: 'mirchi'; move: MirchiMoveInput }
  | { kind: 'raatbazaar'; move: RaatBazaarMoveInput }
  | { kind: 'hissa'; move: HissaMoveInput }
  | { kind: 'imli'; move: ImliMoveInput }
  | { kind: 'dhoop'; move: DhoopMoveInput }
  | { kind: 'mela'; move: MelaMoveInput };

/** per-account numbers for one game (stats.perGame[kind]); counters are the game's own (Ludo: kills, home, sixes, killed) */
export type GameTally = { played: number; wins: number } & Partial<Record<string, number>>;

// ─── Ludo ──────────────────────────────────────────────────────────────────────────────

/** goti colours in turn order, clockwise from the top left */
export const LUDO_COLORS = ['red', 'green', 'yellow', 'blue'] as const;
export type LudoColor = (typeof LUDO_COLORS)[number];
export const LUDO_COLOR_HEX: Record<LudoColor, string> = { red: '#e53935', green: '#43a047', yellow: '#fdd835', blue: '#1e88e5' };
/** the colours used for 2, 3 and 4 players (2 sit opposite) */
export const LUDO_SEAT_COLORS: Record<2 | 3 | 4, LudoColor[]> = { 2: ['red', 'yellow'], 3: ['red', 'green', 'yellow'], 4: ['red', 'green', 'yellow', 'blue'] };

/** squares on the shared ring */
export const LUDO_RING = 52;
/** a goti's progress: -1 in its base, 0..50 on the ring from its own start square, 51..55 its home lane, 56 home */
export const LUDO_BASE = -1;
export const LUDO_LAST_RING = 50;
export const LUDO_HOME = 56;
export const LUDO_TOKENS = 4;
/** Quick mode: gotis home to win */
export const LUDO_QUICK_HOME = 2;
/** ring squares nobody can be knocked off: each colour's start and the star 8 squares on */
export const LUDO_SAFE_RING = [0, 8, 13, 21, 26, 34, 39, 47] as const;
/** Timed mode points: each square moved, a kill, a goti home; a goti knocked off loses the squares it had moved */
export const LUDO_POINTS = { step: 1, kill: 20, home: 15 } as const;

/** where each colour's start square sits on the ring */
export const ludoStartOf = (c: LudoColor): number => LUDO_COLORS.indexOf(c) * 13;
/** ring square of a goti on the ring, else null (base, lane, home) */
export const ludoRingOf = (c: LudoColor, progress: number): number | null =>
  progress >= 0 && progress <= LUDO_LAST_RING ? (ludoStartOf(c) + progress) % LUDO_RING : null;
export const ludoIsSafe = (ring: number): boolean => (LUDO_SAFE_RING as readonly number[]).includes(ring);
/** joda house rule (opts.joda): 2+ of one seat's gotis on a plain ring square, which a single rival goti can't cut */
export function ludoJodaAt(seat: Pick<LudoSeat, 'color' | 'tokens'>, ring: number): boolean {
  if (ludoIsSafe(ring)) return false;
  let n = 0;
  for (const p of seat.tokens) if (ludoRingOf(seat.color, p) === ring) n++;
  return n >= 2;
}

/** the 15×15 board: [col, row], row 0 at the top. The ring, starting at red's start square */
export const LUDO_RING_CELLS: readonly [number, number][] = [
  [1, 6], [2, 6], [3, 6], [4, 6], [5, 6],
  [6, 5], [6, 4], [6, 3], [6, 2], [6, 1], [6, 0],
  [7, 0],
  [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5],
  [9, 6], [10, 6], [11, 6], [12, 6], [13, 6], [14, 6],
  [14, 7],
  [14, 8], [13, 8], [12, 8], [11, 8], [10, 8], [9, 8],
  [8, 9], [8, 10], [8, 11], [8, 12], [8, 13], [8, 14],
  [7, 14],
  [6, 14], [6, 13], [6, 12], [6, 11], [6, 10], [6, 9],
  [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  [0, 7],
  [0, 6],
];
/** each colour's home lane, squares 51..55 */
export const LUDO_LANE_CELLS: Record<LudoColor, readonly [number, number][]> = {
  red: [[1, 7], [2, 7], [3, 7], [4, 7], [5, 7]],
  green: [[7, 1], [7, 2], [7, 3], [7, 4], [7, 5]],
  yellow: [[13, 7], [12, 7], [11, 7], [10, 7], [9, 7]],
  blue: [[7, 13], [7, 12], [7, 11], [7, 10], [7, 9]],
};
/** the four spots in each base (centres, so halves) */
export const LUDO_BASE_CELLS: Record<LudoColor, readonly [number, number][]> = {
  red: [[1.5, 1.5], [3.5, 1.5], [1.5, 3.5], [3.5, 3.5]],
  green: [[10.5, 1.5], [12.5, 1.5], [10.5, 3.5], [12.5, 3.5]],
  yellow: [[10.5, 10.5], [12.5, 10.5], [10.5, 12.5], [12.5, 12.5]],
  blue: [[1.5, 10.5], [3.5, 10.5], [1.5, 12.5], [3.5, 12.5]],
};
/** home: the centre triangle of each colour (centre point) */
export const LUDO_HOME_CELLS: Record<LudoColor, [number, number]> = { red: [6.4, 7], green: [7, 6.4], yellow: [7.6, 7], blue: [7, 7.6] };

/** the board square ([col, row], cell centre at +0.5) of a goti; token picks its base spot */
export function ludoCellOf(c: LudoColor, progress: number, token = 0): [number, number] {
  if (progress <= LUDO_BASE) {
    const [x, y] = LUDO_BASE_CELLS[c][token % LUDO_TOKENS];
    return [x - 0.5, y - 0.5];
  }
  if (progress <= LUDO_LAST_RING) return [...LUDO_RING_CELLS[ludoRingOf(c, progress)!]] as [number, number];
  if (progress < LUDO_HOME) return [...LUDO_LANE_CELLS[c][progress - LUDO_LAST_RING - 1]] as [number, number];
  const [x, y] = LUDO_HOME_CELLS[c];
  return [x - 0.5, y - 0.5];
}

/** the squares a goti passes through from one progress to the next, for a hop-by-hop animation (excludes from, includes to); a goti leaving base goes straight to its start */
export function ludoPath(c: LudoColor, from: number, to: number): [number, number][] {
  if (from <= LUDO_BASE) return [ludoCellOf(c, 0)];
  const out: [number, number][] = [];
  for (let p = from + 1; p <= to; p++) out.push(ludoCellOf(c, p));
  return out;
}

export interface LudoSeat {
  playerId: string;
  color: LudoColor;
  /** progress of each of the 4 gotis (see LUDO_BASE / LUDO_HOME) */
  tokens: number[];
  kills: number;
  /** gotis home */
  home: number;
  /** finishing place once out, else null */
  place: number | null;
  /** Timed mode: points so far; 0 in the other modes */
  score: number;
  /** Master mode: has made a kill, so the home lane is open */
  unlocked: boolean;
}

/** what a player does on their turn: roll, or move a goti by the roll (two dice: die says by which one, 0 or 1) */
export type LudoMoveInput = { type: 'roll' } | { type: 'move'; token: number; die?: 0 | 1 };

/** Ludo with two dice (opts.twoDice): both are rolled together and each one moves a goti, the same one or another, in any order */
export interface LudoTwoDice {
  /** this roll's two numbers; null before the first roll of a turn */
  dice: [number, number] | null;
  /** which of them have moved a goti already */
  used: [boolean, boolean];
  /** gotis the player on turn may move by each die now (empty: not rolled, used, or none can) */
  movable: [number[], number[]];
}

/** one goti move, for animation and the announcer; seq goes up by one each move */
export interface LudoLastMove {
  seq: number;
  playerId: string;
  color: LudoColor;
  token: number;
  from: number;
  to: number;
  roll: number;
  /** gotis knocked back to base by this move */
  captured: { playerId: string; color: LudoColor; token: number; from: number }[];
  /** the goti reached home */
  home: boolean;
  /** the move earned another roll (6, kill or home) */
  bonus: boolean;
}

/** the Ludo table as one seat sees it (Ludo has no secrets: everyone sees the same) */
export interface LudoView {
  mode: LudoMode;
  seats: LudoSeat[];
  turnId: string | null;
  /** the turn's dice: the last roll shown, null before the first roll of a turn */
  dice: number | null;
  /** goes up with every roll, so the app rolls the dice again even for the same number */
  rollSeq: number;
  /** the player on turn has rolled and must pick a goti */
  rolled: boolean;
  /** gotis the player on turn may move with this roll (empty before rolling) */
  movable: number[];
  /** sixes rolled in a row this turn (3 loses the turn) */
  sixes: number;
  /** whose gotis the turn player moves: their own, or their partner's once all of theirs are home (2v2) */
  movesFor: string | null;
  last: LudoLastMove | null;
  /** Timed mode: when the game ends (ms since epoch); null otherwise */
  endsAt: number | null;
  /** 2v2: partners (red+yellow vs green+blue), else null */
  teams: [string[], string[]] | null;
  /** every kill so far, oldest first, for the game-over kill recap */
  kills: { by: string; victim: string; at: number }[];
  /** the joda house rule is on (missing from older servers) */
  joda?: boolean;
  /** two dice; missing with one die. dice then shows the one used last, movable the gotis either die can move, sixes the doubles in a row */
  two?: LudoTwoDice;
}

/** Ludo stats counters kept per account in stats.perGame.ludo */
export const LUDO_TALLIES = ['kills', 'killed', 'home', 'sixes'] as const;

// ─── Ludo looks (shared by both apps, so everyone sees the same thing) ───────────────────

/** a Ludo look: unlocked at a level; both apps draw every id */
export interface LudoLookDef {
  id: string;
  name: string;
  emoji: string;
  level: number;
}
/** boards: the host's board is the table's board for everyone */
export const LUDO_BOARD_LOOKS: readonly LudoLookDef[] = [
  { id: 'classic', name: 'Classic', emoji: '🎲', level: 1 },
  { id: 'wood', name: 'Sheesham', emoji: '🪵', level: 3 },
  { id: 'neon', name: 'Neon', emoji: '💡', level: 6 },
  { id: 'night', name: 'Raat', emoji: '🌙', level: 8 },
  { id: 'royal', name: 'Mahal', emoji: '👑', level: 10 },
];
/** goti styles: each player's own gotis, seen by everyone */
export const LUDO_GOTI_LOOKS: readonly LudoLookDef[] = [
  { id: 'glossy', name: 'Glossy', emoji: '♟️', level: 1 },
  { id: 'marble', name: 'Marble', emoji: '🔮', level: 4 },
  { id: 'gem', name: 'Gem', emoji: '💎', level: 8 },
  { id: 'metal', name: 'Metal', emoji: '🥇', level: 12 },
  { id: 'crown', name: 'Raja', emoji: '👑', level: 18 },
];
/** dice skins: the dice shows the skin of the player whose turn it is */
export const LUDO_DICE_LOOKS: readonly LudoLookDef[] = [
  { id: 'ivory', name: 'Ivory', emoji: '🎲', level: 1 },
  { id: 'ruby', name: 'Ruby', emoji: '♦️', level: 2 },
  { id: 'neon', name: 'Neon', emoji: '💡', level: 5 },
  { id: 'gold', name: 'Sona', emoji: '✨', level: 7 },
  { id: 'jade', name: 'Jade', emoji: '🟢', level: 10 },
];
export type LudoLookKind = 'board' | 'goti' | 'dice';
export const LUDO_LOOKS: Record<LudoLookKind, readonly LudoLookDef[]> = { board: LUDO_BOARD_LOOKS, goti: LUDO_GOTI_LOOKS, dice: LUDO_DICE_LOOKS };
export interface LudoLookChoice {
  board: string;
  goti: string;
  dice: string;
}
export const DEFAULT_LUDO_LOOK: LudoLookChoice = { board: 'classic', goti: 'glossy', dice: 'ivory' };

/** a look id kept only when it exists and the level unlocks it, else the first (free) one */
export function ludoLookOk(kind: LudoLookKind, id: unknown, level: number): string {
  const list = LUDO_LOOKS[kind];
  return (list.find((l) => l.id === id && l.level <= level) ?? list[0]).id;
}

// ─── Game looks ("My looks"): designs for every other game, unlocked by level; each player picks what to show ───
// Ludo and Saanp Seedhi use the Ludo looks above; Bluff, Crazy 7 and Rang use card backs and table themes.
// keepsColour: the colour that tells players or sides apart (seat colours, black/white, X/O, teams) never changes;
// those designs change only shape, pattern, finish, outline or emblem. Without it, colours may change too, but never
// into a colour that means something in that game (coins, the queen, hit/miss marks, found words).

/** one design, unlocked at `level` (level 1: everyone, guests and bots too) */
export interface GameLookDef {
  id: string;
  name: string;
  emoji: string;
  level: number;
}
/** something a player can dress in a game; the first design is the default */
export interface GameLookSlot {
  slot: string;
  name: string;
  /** who sees it: 'mine' everyone, on my own pieces; 'turn' everyone, while it's my turn (my shot, my bomb); 'self' only me (my own card, grid or tiles) */
  shows: 'mine' | 'turn' | 'self';
  /** designs keep the colour that tells players apart (see above) */
  keepsColour: boolean;
  looks: readonly GameLookDef[];
}
const look = (id: string, name: string, emoji: string, level: number): GameLookDef => ({ id, name, emoji, level });
export const GAME_LOOKS: Partial<Record<GameKind, readonly GameLookSlot[]>> = {
  chess: [{ slot: 'pieces', name: 'Pieces', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '♟️', 1), look('carved', 'Carved', '🪵', 4), look('marble', 'Marble', '🏛️', 9), look('royal', 'Shahi', '👑', 16)] }],
  goti: [{ slot: 'pieces', name: 'Gotis', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '⚫', 1), look('ringed', 'Ringed', '⭕', 3), look('gem', 'Gem', '💎', 8), look('crown', 'Raja', '👑', 15)] }],
  nava: [{ slot: 'gotis', name: 'Gotis', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '⚪', 1), look('pebble', 'Pebble', '🪨', 3), look('shell', 'Seep', '🐚', 8), look('gem', 'Gem', '💎', 15)] }],
  sikka: [{ slot: 'coin', name: 'Coins', shows: 'mine', keepsColour: true, looks: [look('plain', 'Plain', '🪙', 1), look('anna', 'Anna', '🏵️', 4), look('star', 'Star', '⭐', 9), look('mohur', 'Mohur', '👑', 16)] }],
  gomoku: [{ slot: 'stones', name: 'Stones', shows: 'mine', keepsColour: true, looks: [look('smooth', 'Smooth', '⚫', 1), look('glass', 'Glass', '🔮', 4), look('pebble', 'River pebble', '🪨', 9), look('pearl', 'Pearl', '🦪', 16)] }],
  uttt: [{ slot: 'marks', name: 'Marks', shows: 'mine', keepsColour: true, looks: [look('clean', 'Clean', '✏️', 1), look('brush', 'Brush', '🖌️', 3), look('crayon', 'Crayon', '🖍️', 8), look('neon', 'Neon', '💡', 14)] }],
  kanche: [{ slot: 'marbles', name: 'Marbles', shows: 'mine', keepsColour: true, looks: [look('glass', 'Glass', '🔮', 1), look('swirl', 'Swirl', '🌀', 4), look('cat', "Cat's eye", '👁️', 9), look('galaxy', 'Galaxy', '🌌', 16)] }],
  rasta: [{ slot: 'pawn', name: 'Pawn', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '♟️', 1), look('scooter', 'Scooter', '🛵', 4), look('truck', 'Truck', '🚚', 9), look('jeep', 'Jeep', '🚙', 15)] }],
  tapu: [{ slot: 'pawn', name: 'Pawn', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '♟️', 1), look('boat', 'Naav', '⛵', 4), look('turtle', 'Kachhua', '🐢', 9), look('crown', 'Raja', '👑', 15)] }],
  colorwar: [{ slot: 'dots', name: 'Dots', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '🔴', 1), look('bubble', 'Bubble', '🫧', 3), look('star', 'Star', '⭐', 8), look('heart', 'Dil', '❤️', 14)] }],
  dots: [{ slot: 'boxes', name: 'Boxes', shows: 'mine', keepsColour: true, looks: [look('solid', 'Solid', '⬛', 1), look('stripes', 'Stripes', '🦓', 3), look('polka', 'Polka', '🔵', 8), look('checks', 'Checks', '🏁', 14)] }],
  spikes: [{ slot: 'player', name: 'Player', shows: 'mine', keepsColour: true, looks: [look('classic', 'Classic', '🙂', 1), look('cat', 'Billi', '🐱', 4), look('robot', 'Robot', '🤖', 9), look('king', 'Raja', '👑', 16)] }],
  sprint: [
    { slot: 'car', name: 'Car', shows: 'mine', keepsColour: true, looks: [look('hatch', 'Hatchback', '🚗', 1), look('sedan', 'Sedan', '🚘', 4), look('jeep', 'Jeep', '🚙', 9), look('sports', 'Sports', '🏎️', 15)] },
    { slot: 'decal', name: 'Stickers', shows: 'mine', keepsColour: true, looks: [look('plain', 'Plain', '⬜', 1), look('stripes', 'Racing stripes', '🏁', 3), look('flames', 'Flames', '🔥', 8), look('stars', 'Stars', '⭐', 13)] },
  ],
  fruit: [{ slot: 'sword', name: 'Sword', shows: 'mine', keepsColour: true, looks: [look('katana', 'Classic', '🗡️', 1), look('talwar', 'Talwar', '⚔️', 4), look('bijli', 'Bijli', '⚡', 9), look('gold', 'Sona', '✨', 16)] }],
  darts: [{ slot: 'flights', name: 'Dart flights', shows: 'mine', keepsColour: true, looks: [look('standard', 'Standard', '🎯', 1), look('kite', 'Kite', '🪁', 3), look('heart', 'Dil', '💘', 8), look('feather', 'Feather', '🪶', 14)] }],
  carrom: [{ slot: 'striker', name: 'Striker', shows: 'turn', keepsColour: false, looks: [look('classic', 'Classic', '⚪', 1), look('wood', 'Sheesham', '🪵', 3), look('steel', 'Steel', '⚙️', 8), look('galaxy', 'Galaxy', '🌌', 15)] }],
  bomb: [{ slot: 'bomb', name: 'Bomb', shows: 'turn', keepsColour: false, looks: [look('classic', 'Classic', '💣', 1), look('patakha', 'Patakha', '🧨', 4), look('nariyal', 'Nariyal', '🥥', 9), look('robo', 'Robo bomb', '🤖', 15)] }],
  seabattle: [{ slot: 'ships', name: 'Ships', shows: 'mine', keepsColour: false, looks: [look('navy', 'Navy grey', '⚓', 1), look('wood', 'Wooden', '🪵', 4), look('pirate', 'Pirate', '🏴‍☠️', 9), look('royal', 'Shahi', '👑', 16)] }],
  rmcs: [{ slot: 'chit', name: 'Chit', shows: 'mine', keepsColour: false, looks: [look('paper', 'Plain paper', '📄', 1), look('notebook', 'Notebook', '📓', 3), look('parchment', 'Parchment', '📜', 8), look('lifafa', 'Lifafa', '✉️', 14)] }],
  bingo: [{ slot: 'marker', name: 'Marker', shows: 'self', keepsColour: false, looks: [look('ink', 'Ink', '🖊️', 1), look('star', 'Star', '⭐', 3), look('heart', 'Dil', '💖', 8), look('fire', 'Aag', '🔥', 14)] }],
  ank: [{ slot: 'tiles', name: 'Number tiles', shows: 'self', keepsColour: false, looks: [look('classic', 'Classic', '🔢', 1), look('wood', 'Wooden', '🪵', 3), look('slate', 'Slate', '🪨', 8), look('gold', 'Sona', '✨', 14)] }],
  wordhunt: [{ slot: 'tiles', name: 'Letter tiles', shows: 'self', keepsColour: false, looks: [look('classic', 'Classic', '🔤', 1), look('wood', 'Wooden', '🪵', 3), look('kagaz', 'Kagaz', '📄', 8), look('neon', 'Neon', '💡', 14)] }],
};

/** a player's picks for one game: slot → design id */
export type GameLookChoice = Record<string, string>;
/** a player's picks for any number of games (sent as `game:looks`) */
export type GameLooks = Partial<Record<GameKind, GameLookChoice>>;

/** a design id kept only when it exists and the level unlocks it, else the slot's first (free) one; '' for an unknown slot */
export function gameLookOk(kind: GameKind, slot: string, id: unknown, level: number): string {
  const s = GAME_LOOKS[kind]?.find((x) => x.slot === slot);
  if (!s) return '';
  return (s.looks.find((l) => l.id === id && l.level <= level) ?? s.looks[0]).id;
}
/** every slot of a game filled from a player's picks (unknown slots dropped, locked designs back to the free one); {} for a game without looks */
export function gameLookChoice(kind: GameKind, picks: unknown, level: number): GameLookChoice {
  const raw = picks && typeof picks === 'object' ? (picks as Record<string, unknown>) : {};
  const out: GameLookChoice = {};
  for (const s of GAME_LOOKS[kind] ?? []) out[s.slot] = gameLookOk(kind, s.slot, raw[s.slot], level);
  return out;
}
/** the default look of a game (every slot's free design) */
export const defaultGameLook = (kind: GameKind): GameLookChoice => gameLookChoice(kind, null, 1);
/** bots dress up too: a fixed pick per bot and slot among designs up to `BOT_LOOK_LEVEL`, so tables show what can be unlocked */
export const BOT_LOOK_LEVEL = 9;
export function botGameLook(kind: GameKind, botId: string): GameLookChoice {
  const out: GameLookChoice = {};
  for (const s of GAME_LOOKS[kind] ?? []) {
    const open = s.looks.filter((l) => l.level <= BOT_LOOK_LEVEL);
    let h = 0;
    for (const ch of `${botId}:${s.slot}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    out[s.slot] = open[h % open.length].id;
  }
  return out;
}
/** the designs a level-up from `from` to `to` unlocks, game by game (for the "New look unlocked" pop-up) */
export function gameLooksUnlocked(from: number, to: number): { kind: GameKind; slot: string; look: GameLookDef }[] {
  const out: { kind: GameKind; slot: string; look: GameLookDef }[] = [];
  for (const [kind, slots] of Object.entries(GAME_LOOKS) as [GameKind, readonly GameLookSlot[]][]) {
    for (const s of slots) for (const l of s.looks) if (l.level > from && l.level <= to) out.push({ kind, slot: s.slot, look: l });
  }
  return out;
}

// ─── Saanp Seedhi (snakes and ladders) ───────────────────────────────────────────────────

/** squares 1..100 on a 10×10 board; square 1 bottom-left, rows snake back and forth, 100 top-left */
export const SNAKES_GOAL = 100;
/** snake heads → tails (our own layout) */
export const SNAKES: Readonly<Record<number, number>> = { 17: 7, 54: 34, 62: 19, 64: 60, 87: 36, 93: 73, 95: 75, 98: 79 };
/** ladder feet → tops (our own layout) */
export const LADDERS: Readonly<Record<number, number>> = { 2: 38, 4: 14, 9: 31, 21: 42, 28: 84, 51: 67, 72: 91, 80: 99 };
/** squares a bitten player falls back (bite rule) */
export const SNAKES_BITE_BACK = 5;
/** player colours in seat order (the last 4 for tables of more than 4) */
export const SNAKES_COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'white'] as const;
export type SnakesColor = (typeof SNAKES_COLORS)[number];

/** [col, row] of a square on the 10×10 board, row 0 at the top (0 = off the board: null) */
export function snakesCellOf(square: number): [number, number] | null {
  if (square < 1 || square > SNAKES_GOAL) return null;
  const i = square - 1;
  const rowFromBottom = Math.floor(i / 10);
  const inRow = i % 10;
  const col = rowFromBottom % 2 === 0 ? inRow : 9 - inRow;
  return [col, 9 - rowFromBottom];
}

export interface SnakesSeat {
  playerId: string;
  color: SnakesColor;
  /** 0 = not on the board yet, 1..100 */
  pos: number;
  /** finishing place once at 100, else null */
  place: number | null;
  ladders: number;
  snakes: number;
  bites: number;
}

/** one turn's movement, for animation: step from → landed, then slide along a snake or ladder to → to */
export interface SnakesLastMove {
  seq: number;
  playerId: string;
  roll: number;
  from: number;
  /** where the dice count ended (after any bounce off 100) */
  landed: number;
  /** final square after a snake or ladder */
  to: number;
  /** rolled past 100 with the exact rule: walked to 100 and back */
  bounced: boolean;
  via: { kind: 'snake' | 'ladder'; from: number; to: number } | null;
  /** players this move bit, sent back SNAKES_BITE_BACK squares (bite rule) */
  bitten: { playerId: string; from: number; to: number }[];
  /** the move earned another roll (a 6 with the bonus rule) */
  bonus: boolean;
}

export interface SnakesView {
  seats: SnakesSeat[];
  turnId: string | null;
  dice: number | null;
  /** goes up with every roll, so the app rolls the dice again even for the same number */
  rollSeq: number;
  /** sixes rolled in a row this turn (3 lose the turn with the bonus rule) */
  sixes: number;
  last: SnakesLastMove | null;
  rules: { exact: boolean; six: boolean; bonus: boolean; bite: boolean };
}

/** Saanp Seedhi has one move: roll (the token moves by itself) */
export type SnakesMoveInput = { type: 'roll' };

// ─── Raja Mantri Chor Sipahi ──────────────────────────────────────────────────────────────

export const RMCS_ROLES = ['raja', 'mantri', 'chor', 'sipahi'] as const;
export type RmcsRole = (typeof RMCS_ROLES)[number];
/** points on each chit; a wrong guess swaps the Mantri's and the Chor's points for that round */
export const RMCS_POINTS: Record<RmcsRole, number> = { raja: 1000, mantri: 800, sipahi: 500, chor: 0 };
export const RMCS_NAMES: Record<RmcsRole, string> = { raja: 'Raja', mantri: 'Mantri', chor: 'Chor', sipahi: 'Sipahi' };
export const RMCS_EMOJI: Record<RmcsRole, string> = { raja: '👑', mantri: '🧐', chor: '🦹', sipahi: '👮' };
/** seconds people get to open their chit before it opens by itself */
export const RMCS_OPEN_SEC = 8;

/**
 * a round: 'open' — everyone opens their chit (each sees only their own; the Raja shows himself);
 * 'guess' — the Mantri points at one of the two others as the Chor;
 * 'result' — every chit is shown and points added; the next round starts by itself
 */
export type RmcsPhase = 'open' | 'guess' | 'result';

export interface RmcsRound {
  round: number;
  roles: Record<string, RmcsRole>;
  /** who the Mantri pointed at; null if time ran out (counts as wrong) */
  guess: string | null;
  correct: boolean;
  /** points each player got this round */
  points: Record<string, number>;
}

export interface RmcsView {
  /** 1-based round number, and how many in the game */
  round: number;
  rounds: number;
  phase: RmcsPhase;
  /** my own chit this round (null for watchers until result) */
  myRole: RmcsRole | null;
  /** chits everyone can see: the Raja once opened, the Mantri once guessing starts, every chit at result */
  shown: Record<string, RmcsRole>;
  /** who has opened their chit */
  opened: string[];
  /** when the open or guess step ends by itself (ms since epoch) */
  endsAt: number | null;
  /** totals so far */
  scores: Record<string, number>;
  /** the round just finished (result phase and after), newest last */
  history: RmcsRound[];
}

/** open my chit; the Mantri guesses who the Chor is */
export type RmcsMoveInput = { type: 'open' } | { type: 'guess'; target: string };

// ─── shared by the arcade and board party games ───────────────────────────────────────────

/** player colours in seat order (Dots and Boxes, Colour Wars, Fruit, Spikes, Darts) */
export const PARTY_COLORS = ['#ff5252', '#40c4ff', '#69f0ae', '#ffd740'] as const;

/** seat colours for tables of up to MAX_SEATS: PARTY_COLORS, then purple (the 5-seat games' 5th), orange, pink and white */
export const PARTY_COLORS_8 = [...PARTY_COLORS, '#c58cff', '#ffab40', '#ff80ab', '#e0e0e0'] as const;

// ─── Darts (301 / 501 countdown) ──────────────────────────────────────────────────────────

/** numbers round the board, clockwise from the top */
export const DART_NUMBERS = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5] as const;
/** ring radii as a share of the board's scoring radius (1 = outer edge of the double ring); arcade-wide so 2x and 3x can be hit on a phone */
export const DART_RINGS = { bull: 0.07, outerBull: 0.16, trebleIn: 0.54, trebleOut: 0.64, doubleIn: 0.86, doubleOut: 1 } as const;
/** the most darts a turn; the host picks 1 to 3 (`opts.darts`, default 1; DartsView.perTurn) */
export const DARTS_PER_TURN = 3;
export const DARTS_TURN_CHOICES = [1, 2, 3] as const;

export type DartRing = 'bull' | 'outerBull' | 'single' | 'treble' | 'double' | 'miss';
/** what a dart at (x, y) scores; x right, y up, board centre (0,0), scoring radius 1 */
export function dartScore(x: number, y: number): { ring: DartRing; number: number; score: number } {
  const r = Math.hypot(x, y);
  if (r <= DART_RINGS.bull) return { ring: 'bull', number: 25, score: 50 };
  if (r <= DART_RINGS.outerBull) return { ring: 'outerBull', number: 25, score: 25 };
  if (r > DART_RINGS.doubleOut) return { ring: 'miss', number: 0, score: 0 };
  // angle clockwise from straight up; each number spans 18°, 20 centred on the top
  const deg = ((Math.atan2(x, y) * 180) / Math.PI + 360 + 9) % 360;
  const number = DART_NUMBERS[Math.floor(deg / 18)];
  if (r >= DART_RINGS.doubleIn) return { ring: 'double', number, score: number * 2 };
  if (r >= DART_RINGS.trebleIn && r <= DART_RINGS.trebleOut) return { ring: 'treble', number, score: number * 3 };
  return { ring: 'single', number, score: number };
}

export interface DartThrow {
  seq: number;
  playerId: string;
  /** where it landed (after the hand's shake), board units */
  x: number;
  y: number;
  ring: DartRing;
  number: number;
  score: number;
  /** 1..perTurn in the turn (1 in a bull-off) */
  dart: number;
  /** went below 0: the turn's darts don't count and the turn ends */
  bust: boolean;
  /** a bull-off dart: how far it landed from the centre (board units, 3 decimals); scores and points left don't change */
  dist?: number;
}

/**
 * fair turns: everyone throws once a round, always starting from the same seat. Hitting zero waits for the round to
 * finish, so everyone gets the same number of turns; players who hit zero in the same round then have a bull-off:
 * one dart each at the centre, closest places higher (exact ties throw again)
 */
export interface DartsBullOff {
  /** the tied players, in throwing order */
  ids: string[];
  /** this bull-off's darts so far, in order (each with `dist`) */
  thrown: DartThrow[];
  /** the best place it decides (the others follow in order) */
  place: number;
  /** 1 for the first throw, 2+ when some were still tied and throw again */
  round: number;
}

export interface DartsView {
  start: 301 | 501;
  /** darts a turn (1–3, the host's pick) */
  perTurn: number;
  /** the turn round, from 1 */
  round: number;
  /** hit zero this round, waiting for the round to finish before being placed */
  waiting: string[];
  /** players who hit zero in the same round throw one dart each at the bull; null when none (turnId is the thrower) */
  bullOff: DartsBullOff | null;
  /** points left per player */
  left: Record<string, number>;
  turnId: string | null;
  /** darts thrown this turn so far */
  thrown: DartThrow[];
  /** points left when this turn began (a bust goes back to it) */
  turnStart: number;
  last: DartThrow | null;
  /** finishing order so far */
  places: Record<string, number>;
}

/** aim at (x, y) in board units where the wobbling reticle was released; the server adds a small shake (a bull-off dart too) */
export type DartsMoveInput = { type: 'throw'; x: number; y: number };

// ─── Dots and Boxes ───────────────────────────────────────────────────────────────────────

/** with this many players or more the board is at least DOTS_MANY_SIZE boxes a side */
export const DOTS_MANY = 6;
export const DOTS_MANY_SIZE = 6;

/** the board for opts.size (4, 5, 6, 8 or 10; else 5) and the players: 6 or more get at least 6 × 6 */
export function dotsSizeOf(size: unknown, players: number): number {
  const picked = [4, 5, 6, 8, 10].includes(Number(size)) ? Number(size) : 5;
  return players >= DOTS_MANY ? Math.max(DOTS_MANY_SIZE, picked) : picked;
}

/**
 * a board of size×size boxes has (size+1)×(size+1) dots. Lines are numbered: first the horizontal ones,
 * row by row ((size+1) rows of size), then the vertical ones (size rows of size+1)
 */
export const dotsLineCount = (size: number): number => 2 * size * (size + 1);
export function dotsLineAt(size: number, line: number): { dir: 'h' | 'v'; row: number; col: number } {
  const h = size * (size + 1);
  if (line < h) return { dir: 'h', row: Math.floor(line / size), col: line % size };
  const v = line - h;
  return { dir: 'v', row: Math.floor(v / (size + 1)), col: v % (size + 1) };
}
/** the four lines round box (row, col) */
export function dotsBoxLines(size: number, row: number, col: number): [number, number, number, number] {
  const h = size * (size + 1);
  return [row * size + col, (row + 1) * size + col, h + row * (size + 1) + col, h + row * (size + 1) + col + 1];
}
/** boxes (row * size + col) that a line borders */
export function dotsBoxesOf(size: number, line: number): number[] {
  const { dir, row, col } = dotsLineAt(size, line);
  const out: number[] = [];
  if (dir === 'h') {
    if (row > 0) out.push((row - 1) * size + col);
    if (row < size) out.push(row * size + col);
  } else {
    if (col > 0) out.push(row * size + col - 1);
    if (col < size) out.push(row * size + col);
  }
  return out;
}

export interface DotsView {
  size: number;
  /** line → player who drew it */
  lines: Record<number, string>;
  /** box → player who closed it */
  boxes: Record<number, string>;
  scores: Record<string, number>;
  turnId: string | null;
  /** the last line, and boxes it closed (closing a box gives another turn) */
  last: { seq: number; playerId: string; line: number; closed: number[] } | null;
}
export type DotsMoveInput = { type: 'line'; line: number };

// ─── Colour Wars ──────────────────────────────────────────────────────────────────────────

/** a cell bursts at this many dots: it empties and gives one dot (and its colour) to each neighbour */
export const COLORWAR_BURST = 4;
/** your first move places this many dots on any empty cell */
export const COLORWAR_FIRST = 3;

export interface ColorWarCell {
  owner: string | null;
  dots: number;
}
export interface ColorWarView {
  size: number;
  /** row-major, size × size */
  cells: ColorWarCell[];
  turnId: string | null;
  /** players who still need their first move (it places COLORWAR_FIRST dots on an empty cell) */
  firstMove: string[];
  /** still in the game; out once they hold no cell after their first move */
  alive: string[];
  /** the last tap and its chain, wave by wave (cells that burst in each wave), for the animation */
  last: { seq: number; playerId: string; cell: number; waves: number[][] } | null;
  /** finishing order (out first = last place) */
  places: Record<string, number>;
}
export type ColorWarMoveInput = { type: 'tap'; cell: number };

// ─── Fruit Slice Duel ─────────────────────────────────────────────────────────────────────

export const FRUIT_KINDS = ['apple', 'orange', 'melon', 'banana', 'mango', 'grapes', 'bomb'] as const;
export type FruitKind = (typeof FRUIT_KINDS)[number];
/** Fruit Slice Duel (reaction duel): one item at a time pops up in the middle; everyone has a sword and one Strike button */
export type FruitItemKind = Exclude<FruitKind, 'bomb'> | 'magnet';
/** striking a magnet slows your sword for this many next items */
export const FRUIT_MAGNET_ROUNDS = 2;
/** a slowed sword adds this much to your reaction time */
export const FRUIT_SLOW_MS = 350;
/** reactions faster than this are not human: refused */
export const FRUIT_MIN_REACTION_MS = 110;
/** after the first strike, the server waits this long for slower phones' strikes before naming the winner */
export const FRUIT_COLLECT_MS = 700;
/** an item stays up at most this long; nobody strikes = nobody scores */
export const FRUIT_ITEM_MS = 2500;
/** points for winning each fruit */
export const FRUIT_ITEM_POINTS: Record<Exclude<FruitItemKind, 'magnet'>, number> = { apple: 1, orange: 1, banana: 1, grapes: 2, mango: 2, melon: 3 };

export interface FruitView {
  phase: 'countdown' | 'play' | 'over';
  /** 1-based item number and how many in the game */
  round: number;
  rounds: number;
  /** the item up now (null between items); shownAt is server time — each phone measures reaction from when IT drew the item */
  item: { round: number; kind: FruitItemKind; shownAt: number } | null;
  /** the last item's result: who won it (fastest reaction on a fruit), everyone's reaction (null = no strike), who got slowed by a magnet */
  result: { round: number; kind: FruitItemKind; winner: string | null; reactions: Record<string, number | null>; slowed: string[] } | null;
  scores: Record<string, number>;
  /** items each player's sword stays slow for (magnet) */
  slow: Record<string, number>;
  startsAt: number;
  /** server time when this view was made, so the app can line up its clock */
  now: number;
}
/** strike at item `round`; reaction = ms from when the item appeared on this phone's screen to the tap */
export type FruitMoveInput = { type: 'strike'; round: number; reaction: number };

// ─── Spike Attack ─────────────────────────────────────────────────────────────────────────

export const SPIKES_LIVES = 3;
export type SpikeDir = 'left' | 'right' | 'top' | 'bottom';
/**
 * a spike wall on the way: the whole `dir` side fires at strikeAt. In every row (left/right walls) or column
 * (top/bottom walls) the spikes shoot across until they reach a box, so the squares behind a box are safe
 */
export interface SpikeWarning {
  id: number;
  dir: SpikeDir;
  /** when the warning showed and when the wall strikes (ms since epoch, server clock) */
  warnAt: number;
  strikeAt: number;
}
/** how far a wall from `dir` reaches along each row/column, as the box edge it stops at (arena units from that side; size = all the way) */
export function spikeReach(size: number, boxes: readonly [number, number][], dir: SpikeDir): number[] {
  const out: number[] = [];
  for (let line = 0; line < size; line++) {
    // distance from the wall's side to the near edge of the first box in this line
    let reach = size;
    for (const [c, r] of boxes) {
      const onLine = dir === 'left' || dir === 'right' ? r === line : c === line;
      if (!onLine) continue;
      const along = dir === 'left' ? c : dir === 'right' ? size - 1 - c : dir === 'top' ? r : size - 1 - r;
      reach = Math.min(reach, along);
    }
    out.push(reach);
  }
  return out;
}
/** Spike Attack movement: free, in arena units (the arena is size × size, a player is a circle; boxes are solid) */
export const SPIKES_SPEED = 3.2;
export const SPIKES_RADIUS = 0.32;
export interface SpikesView {
  size: number;
  phase: 'countdown' | 'play' | 'over';
  startsAt: number;
  /** each player's centre [x, y] in arena units (0..size), y 0 at the top */
  pos: Record<string, [number, number]>;
  lives: Record<string, number>;
  /** players hit just now can't be hit again until this time (ms since epoch) */
  safeUntil: Record<string, number>;
  /** box squares [col, row]: solid (nobody walks through) and they stop the spikes; on 8 × 8 and up they shift now and then */
  boxes: [number, number][];
  /** a crate shift on the way: boxesNext[i] is where boxes[i] slides to */
  boxesNext?: [number, number][];
  /** when the crates land on boxesNext (ms since epoch, server clock) */
  boxesAt?: number;
  warnings: SpikeWarning[];
  /** recent wall strikes, for the animation: who they hit */
  strikes: { id: number; dir: SpikeDir; at: number; hit: string[] }[];
  /** finishing order (out first = last place) */
  places: Record<string, number>;
  /** server time when this view was made, so the app can line up its clock */
  now: number;
}
/** where my character is now (sent about 12 times a second while moving); the server checks it against SPIKES_SPEED */
export type SpikesMoveInput = { type: 'move'; x: number; y: number };

// ─── Sadak Sprint ─────────────────────────────────────────────────────────────────────────
// A "ghost race": everyone drives the same road at once. Each phone runs its own car on this one simulation (integers
// only, so every engine gets the same numbers); the server replays each car from its inputs, so nobody can fake a time.
// Cars never touch each other: other players show as ghosts.

/** the race's fixed clock: this many steps a second, counted from startsAt */
export const SPRINT_HZ = 20;
export const SPRINT_LANES = 3;
/** distances in centimetres; a car is this long and its front is at d */
export const SPRINT_CAR = 420;
/** speeds in cm per step (× 0.72 = km/h): cruising by itself (115); Gas keeps adding speed while held, up to 173 (about 2 s);
 * Nitro or Turbo 202; letting go eases back to cruising; and how fast they change */
export const SPRINT_CRUISE = 160;
export const SPRINT_GAS = 240;
export const SPRINT_BOOST = 280;
export const SPRINT_ACCEL = 4;
/** Gas adds this much speed a step above cruising (about 29 km/h a second) */
export const SPRINT_GAS_ACCEL = 2;
export const SPRINT_DECEL = 4;
/** lanes are 100 apart sideways; a lane change moves this much a step */
export const SPRINT_SIDE = 25;
/** nitro fuel 0..100: at the start, used per boosted step, from one can */
export const SPRINT_FUEL_START = 30;
export const SPRINT_FUEL_USE = 2;
export const SPRINT_FUEL_CAN = 40;
/** course length by the room's option (cm) */
export const SPRINT_LENGTHS = { short: 140_000, normal: 200_000, long: 280_000 } as const;
export type SprintLength = keyof typeof SPRINT_LENGTHS;
/** an input may be dated at most this many steps back (the phone's delay); older ones count from then */
export const SPRINT_BACKDATE = 20;
/** once the first car is home, the rest have this long (ms); then the race ends by distance */
export const SPRINT_GRACE_MS = 15_000;
/** the countdown before the lights go green (ms) */
export const SPRINT_COUNTDOWN_MS = 3_000;

/** Normal: obstacles only, no cans and no Nitro; Super powers: cans give a power the moment you drive over one */
export type SprintMode = 'normal' | 'powers';
export type SprintObstacle = 'cone' | 'oil' | 'pit';
/** a can: Nitro fills the tank at once; Shield, Jump and Turbo are kept (one at a time, the newest) and used with the Power button:
 * Shield stops the next obstacle within a few seconds, Jump flies over everything for a moment, Turbo is free top speed */
export type SprintPower = 'nitro' | 'shield' | 'jump' | 'turbo';
export type SprintItemKind = SprintObstacle | SprintPower;
export const SPRINT_POWERS: readonly SprintPower[] = ['nitro', 'shield', 'jump', 'turbo'];
export const isSprintPower = (k: SprintItemKind): k is SprintPower => (SPRINT_POWERS as readonly string[]).includes(k);
/** once used: Jump lasts this many steps (1 s), Turbo this many (2 s), a Shield waits this long (4 s) for an obstacle */
export const SPRINT_JUMP_STEPS = 20;
export const SPRINT_TURBO_STEPS = 40;
export const SPRINT_SHIELD_STEPS = 80;
/** the powers kept for the Power button (Nitro fills the tank at once) */
export type SprintHeld = Exclude<SprintPower, 'nitro'>;
/** something on the road: its lane and where it starts (cm); every item is SPRINT_ITEM long */
export interface SprintItem {
  at: number;
  lane: number;
  kind: SprintItemKind;
}
export const SPRINT_ITEM = 160;
/** what hitting each obstacle does: speed kept (tenths) and steps with no steering */
export const SPRINT_HIT: Record<SprintObstacle, { keep: number; spin: number }> = {
  cone: { keep: 3, spin: 4 },
  pit: { keep: 2, spin: 8 },
  oil: { keep: 4, spin: 20 },
};

/** the race's random numbers: xorshift32 on unsigned 32-bit integers, the same on every engine */
function sprintRand(seed: number): () => number {
  let s = seed >>> 0 || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

/** the road from the race's seed: rows of obstacles (never all lanes), power cans in free lanes (Super powers only), a clear start and finish */
export function sprintTrack(seed: number, length: number, heavy: boolean, powers = false): SprintItem[] {
  const r = sprintRand(seed);
  const items: SprintItem[] = [];
  const kinds: SprintObstacle[] = ['cone', 'cone', 'cone', 'pit', 'pit', 'oil', 'oil'];
  const cans: SprintPower[] = ['nitro', 'nitro', 'nitro', 'shield', 'shield', 'jump', 'jump', 'turbo', 'turbo'];
  let at = 3_500;
  let lastRow = -10_000;
  while (at < length - 2_000) {
    // two obstacles only with room before it to reach the free lane, even from the far side
    const two = at - lastRow >= 2_400 && r() % 100 < (heavy ? 55 : 35);
    const lanes = [0, 1, 2];
    const taken: number[] = [];
    for (let k = 0; k < (two ? 2 : 1); k++) taken.push(lanes.splice(r() % lanes.length, 1)[0]);
    for (const lane of taken) items.push({ at, lane, kind: kinds[r() % kinds.length] });
    if (powers && r() % 100 < (two ? 45 : 20)) items.push({ at, lane: lanes[r() % lanes.length], kind: cans[r() % cans.length] });
    lastRow = at;
    at += (heavy ? 1_600 : 1_900) + (r() % (heavy ? 900 : 1_400));
  }
  return items;
}

/** one car's state after `tick` steps */
export interface SprintCar {
  tick: number;
  /** the front of the car along the road (cm) */
  d: number;
  /** sideways place: lane × 100 once settled */
  x: number;
  /** the lane it's heading for */
  lane: number;
  speed: number;
  fuel: number;
  /** steps left with no steering (oil) */
  spin: number;
  hits: number;
  cans: number;
  /** the power kept for the Power button, or null */
  power: SprintHeld | null;
  /** powers on now, in steps left: a Shield waiting for an obstacle, in the air (Jump), free top speed (Turbo) */
  shield: number;
  jump: number;
  turbo: number;
  /** the first road item not yet reached */
  next: number;
  /** the step the front crossed the line; null while racing */
  finish: number | null;
}
/** where each seat starts (a grid across the lanes): seat order → lane; with 4, two share the middle */
const SPRINT_GRID: Record<number, readonly number[]> = { 1: [1], 2: [0, 2], 3: [0, 1, 2], 4: [0, 2, 1, 1] };
export const sprintStartLane = (seat: number, cars: number): number => (SPRINT_GRID[cars] ?? SPRINT_GRID[4])[seat % 4] ?? 1;
/** a car on the start line; Normal races start with an empty Nitro tank (sprintCar(lane, 0)) */
export const sprintCar = (lane = 1, fuel = SPRINT_FUEL_START): SprintCar => ({ tick: 0, d: 0, x: lane * 100, lane, speed: 0, fuel, spin: 0, hits: 0, cans: 0, power: null, shield: 0, jump: 0, turbo: 0, next: 0, finish: null });
/** the start car for a race type */
export const sprintStartCar = (lane: number, mode: SprintMode): SprintCar => sprintCar(lane, mode === 'powers' ? SPRINT_FUEL_START : 0);

/** one step with the controls as they are: the lane wanted, Nitro held, Gas held, and the Power button pressed on this step */
export function sprintStep(items: readonly SprintItem[], length: number, c: SprintCar, lane: number, boost: boolean, gas = false, use = false): void {
  c.tick++;
  if (use && c.power && c.finish === null) {
    if (c.power === 'shield') c.shield = SPRINT_SHIELD_STEPS + 1;
    else if (c.power === 'jump') c.jump = SPRINT_JUMP_STEPS + 1;
    else c.turbo = SPRINT_TURBO_STEPS + 1;
    c.power = null;
  }
  if (c.spin > 0) c.spin--;
  else c.lane = Math.max(0, Math.min(SPRINT_LANES - 1, lane));
  const tx = c.lane * 100;
  c.x = c.x < tx ? Math.min(tx, c.x + SPRINT_SIDE) : Math.max(tx, c.x - SPRINT_SIDE);
  // Turbo is free top speed; Nitro burns fuel; Gas is faster than cruising; nothing works while spinning on oil
  const free = c.spin === 0 && c.finish === null;
  const turbo = c.turbo > 0 && free;
  const boosting = !turbo && boost && c.fuel > 0 && free;
  if (boosting) c.fuel = Math.max(0, c.fuel - SPRINT_FUEL_USE);
  const target = turbo || boosting ? SPRINT_BOOST : gas && free ? SPRINT_GAS : SPRINT_CRUISE;
  // up to cruising quickly; above it Gas builds speed slowly while held (Nitro and Turbo kick in fast); letting go eases back
  const up = target === SPRINT_GAS && c.speed >= SPRINT_CRUISE ? SPRINT_GAS_ACCEL : SPRINT_ACCEL;
  c.speed = c.speed < target ? Math.min(target, c.speed + up) : Math.max(target, c.speed - SPRINT_DECEL);
  c.d += c.speed;
  // the lane the car sits in now meets every item its front reached this step
  const on = Math.floor((c.x + 50) / 100);
  while (c.next < items.length && items[c.next].at <= c.d) {
    const it = items[c.next++];
    // in the air (Jump) the car passes over everything
    if (it.lane !== on || c.finish !== null || c.jump > 0) continue;
    if (isSprintPower(it.kind)) {
      c.cans++;
      // Nitro fills the tank now; the others are kept for the Power button (the newest replaces the one held)
      if (it.kind === 'nitro') c.fuel = Math.min(100, c.fuel + SPRINT_FUEL_CAN);
      else c.power = it.kind;
    } else if (c.shield > 0) {
      // the shield takes the knock
      c.shield = 0;
    } else {
      const hit = SPRINT_HIT[it.kind];
      c.speed = Math.floor((c.speed * hit.keep) / 10);
      c.spin = Math.max(c.spin, hit.spin);
      c.hits++;
    }
  }
  if (c.jump > 0) c.jump--;
  if (c.turbo > 0) c.turbo--;
  if (c.shield > 0) c.shield--;
  if (c.finish === null && c.d >= length) c.finish = c.tick;
}

/** a control change from step `tick` on; `use` presses the Power button on that one step */
export interface SprintInput {
  tick: number;
  lane: number;
  boost: boolean;
  gas: boolean;
  use: boolean;
}

/** a car at step `to` from its inputs (sorted by tick), starting from `from` (default: the start line) */
export function sprintRun(items: readonly SprintItem[], length: number, inputs: readonly SprintInput[], to: number, from: SprintCar = sprintCar()): SprintCar {
  const c = { ...from };
  // no input yet: the car keeps the lane it's in
  let lane = from.lane;
  let boost = false;
  let gas = false;
  let i = 0;
  while (c.tick < to) {
    // a Power press counts only on its own step (an older one was already played before `from`)
    let use = false;
    while (i < inputs.length && inputs[i].tick <= c.tick) {
      lane = inputs[i].lane;
      boost = inputs[i].boost;
      gas = inputs[i].gas;
      use = use || (inputs[i].use && inputs[i].tick === c.tick);
      i++;
    }
    sprintStep(items, length, c, lane, boost, gas, use);
  }
  return c;
}

/** the race step at a moment (server ms) */
export const sprintTickAt = (startsAt: number, ms: number): number => Math.max(0, Math.floor(((ms - startsAt) * SPRINT_HZ) / 1000));

/** one car as everyone sees it (the server's replay at `tick`) */
export type SprintCarView = Omit<SprintCar, 'next'>;
export interface SprintView {
  phase: 'countdown' | 'race' | 'over';
  /** Normal or Super powers; the road: sprintTrack(seed, length, traffic === 'heavy', mode === 'powers') */
  mode: SprintMode;
  seed: number;
  length: number;
  traffic: 'normal' | 'heavy';
  /** when step 0 starts (server ms; the countdown runs before it) */
  startsAt: number;
  /** the server's race step when this view was made */
  tick: number;
  cars: Record<string, SprintCarView>;
  /** the lane each car started in (sprintStartLane by seat): replays start from sprintStartCar(start[id], mode) */
  start: Record<string, number>;
  /** finishing order (shared on the same step); cars still out there get theirs when the race ends */
  places: Record<string, number>;
  /** once the first car is home: when the race ends for everyone (server ms) */
  endsAt: number | null;
  /** server time when this view was made, so the app can line up its clock */
  now: number;
}
/** my controls from step `tick` on (sent when the lane wanted, Nitro or Gas changes, or with use: true when I press Power) */
export type SprintMoveInput = { type: 'input'; tick: number; lane: number; boost: boolean; gas: boolean; use: boolean };

// ─── Chess: the table, moves, ratings and saved games ─────────────────────────────────

/** one side's rating as shown on a seat */
export interface ChessRatingBadge {
  r: number;
  rd: number;
  /** RD above CHESS_PROVISIONAL_RD: show "?" */
  prov: boolean;
}

export type ChessPockets = { w: Partial<Record<'p' | 'n' | 'b' | 'r' | 'q' | 'k', number>>; b: Partial<Record<'p' | 'n' | 'b' | 'r' | 'q' | 'k', number>> };

/** the chess table; the same for players and watchers (watchers' engine hints are worked out on the phone) */
export interface ChessView {
  variant: ChessVariant;
  /** time control id ('5+3', 'none') */
  time: string;
  speed: ChessSpeed;
  fen: string;
  initialFen: string;
  /** every move so far in UCI (Chess960 castling: king takes own rook; crazyhouse drops 'N@f3') */
  moves: string[];
  sans: string[];
  turn: ChessColor;
  /** the last move in UCI, or null */
  lastMove: string | null;
  /** member ids by colour */
  players: { w: string; b: string };
  /** bot levels by colour (bots only) */
  bots: Partial<Record<ChessColor, number>>;
  /**
   * ms left for each side when runningSince was set (the last move). The side to move is running:
   * left = clock[turn] - (now - runningSince), using the view's `now` to line up phone and server time.
   * runningSince is null until both sides have moved, and once the game is over. Null clock: untimed.
   */
  clock: { w: number; b: number; runningSince: number | null; inc: number } | null;
  /** first moves: the side to move must move by then or the game is aborted (server time); null once both have moved */
  abortAt: number | null;
  /** three-check: checks given by each side */
  checks?: { w: number; b: number };
  /** crazyhouse: pieces in hand */
  pockets?: ChessPockets;
  /** the side to move is in check */
  check: boolean;
  status: 'playing' | 'over';
  result?: { winner: ChessColor | null; reason: ChessEndReason };
  /** a standing draw offer from this side */
  drawOffer?: ChessColor;
  /** a standing takeback request from this side (unrated games only) */
  takebackOffer?: ChessColor;
  /** counts for chess ratings: two logged-in people on a clock, not in a cup */
  rated: boolean;
  perf: ChessPerf;
  /** each person's rating in this perf (filled a moment after the start; none for bots and guests) */
  ratings?: Partial<Record<ChessColor, ChessRatingBadge>>;
  /** rated games, once saved after the end: the change (+14 / -9) */
  ratingDiff?: { w: number; b: number };
  /** saved game id once stored (Profile → Chess and the analysis read it) */
  gameId?: string;
  /** server time when this view was made */
  now: number;
  opening?: { eco: string; name: string };
}

/**
 * game:move for chess. ply must equal moves.length (stale moves are refused).
 * draw: offer true offers or accepts a standing offer, false declines (or withdraws your own).
 * takeback: no accept asks; accept true/false answers the other side's request (unrated games only).
 * abort: only before both sides have moved.
 */
export type ChessMoveInput =
  | { type: 'move'; uci: string; ply: number }
  | { type: 'resign' }
  | { type: 'draw'; offer: boolean }
  | { type: 'takeback'; accept?: boolean }
  | { type: 'abort' }
  | { type: 'claimTimeout' };

/** one perf's Glicko-2 rating and record */
export interface ChessRating {
  r: number;
  rd: number;
  vol: number;
  games: number;
  w: number;
  l: number;
  d: number;
  peak: number;
  /** wins in a row now (0 after a loss or draw) */
  streak: number;
  bestStreak: number;
  /** one point per rated game: [time ms, rating after], oldest first (the newest CHESS_HISTORY_KEEP) */
  history: [number, number][];
  updatedAt: number;
}
export const CHESS_HISTORY_KEEP = 500;

/** a fresh rating for a perf nobody has played yet */
export const chessNewRating = (now = 0): ChessRating => ({
  r: CHESS_START_RATING, rd: CHESS_START_RD, vol: CHESS_START_VOL, games: 0, w: 0, l: 0, d: 0, peak: CHESS_START_RATING, streak: 0, bestStreak: 0, history: [], updatedAt: now,
});

/** GET /api/chess/ratings/me and /api/chess/ratings/:userId: every perf played (missing perfs: chessNewRating) */
export interface ChessRatingsResponse {
  userId: string;
  perfs: Partial<Record<ChessPerf, ChessRating>>;
}

export interface ChessLeaderRow {
  rank: number;
  userId: string;
  username: string;
  displayName: string;
  avatar: string | null;
  r: number;
  rd: number;
  games: number;
}

/** GET /api/chess/leaderboard/:perf: the top 50 non-provisional, plus where I stand (rank null while provisional or unplayed) */
export interface ChessLeaderboard {
  perf: ChessPerf;
  top: ChessLeaderRow[];
  me: { rank: number | null; rating: ChessRating | null } | null;
}

/** one side of a saved game */
export interface ChessGamePlayer {
  userId: string | null;
  name: string;
  /** bot level, for bots */
  bot: number | null;
  /** rated games: rating before and after (unrated: before only, when known) */
  before: number | null;
  after: number | null;
  prov: boolean;
}

/** a saved game as listed (GET /api/chess/games) */
export interface ChessGameSummary {
  id: string;
  variant: ChessVariant;
  time: string;
  speed: ChessSpeed;
  perf: ChessPerf;
  rated: boolean;
  players: { w: ChessGamePlayer; b: ChessGamePlayer };
  result: { winner: ChessColor | null; reason: ChessEndReason };
  plies: number;
  opening: { eco: string; name: string } | null;
  endedAt: number;
}

/** a saved game in full (GET /api/chess/games/:id), enough to replay and analyse */
export interface ChessGameRecord extends ChessGameSummary {
  initialFen: string;
  moves: string[];
  pgn: string;
}

/** how many finished chess games each account keeps */
export const CHESS_GAMES_KEEP = 30;

// ─── Carrom ───────────────────────────────────────────────────────────────────────────────

/** the carrom library's names (src/carrom/, the same files in every repo) */
export type { CarromCoin, CarromSide, CarromEvent };
export type CarromMode = 'classic' | 'freestyle';
export type CarromLength = 'quick' | 'full';
/** time to shoot once the coins have stopped (ms); then a soft straight shot goes */
export const CARROM_TURN_MS = 20_000;
/** Classic full: first to 25 points or the leader after 8 boards. Freestyle full: 3 boards. Freestyle points per coin, foul −10 */
export const CARROM_RULES = { target: 25, maxBoards: 8, freeBoards: 3, queenBonus: 3, points: { w: 20, b: 10, q: 50 }, foul: 10 } as const;
/** striker: the striker dropped; miss: it touched no coin; lastCoin: own last coin pocketed before the queen was covered */
export type CarromFoul = 'striker' | 'miss' | 'lastCoin';
export const CARROM_FOUL_TEXT: Record<CarromFoul, string> = {
  striker: 'Foul: the striker went in',
  miss: 'Foul: the striker touched nothing',
  lastCoin: 'Foul: last coin before the queen was covered',
};

/** one shot as played; animate it with simulate(before, launchOf(side, x, dx, dy, power)) from src/carrom */
export interface CarromShotView {
  seq: number;
  playerId: string;
  side: CarromSide;
  /** the shot as the server played it (the direction normalised and turned into the board) */
  x: number;
  dx: number;
  dy: number;
  power: number;
  /** the coins before the shot */
  before: CarromCoin[];
  /** coin ids that dropped, in order */
  pocketed: string[];
  strikerPocketed: boolean;
  foul: CarromFoul | null;
  /** queen news from this shot: pocketed (cover her next!), covered, or returned to the centre */
  queen: 'pocketed' | 'covered' | 'returned' | null;
  /** coin ids put back on the centre after the rules (a foul's penalty, the queen, a last coin) */
  returned: string[];
  /** Freestyle: points this shot made (a foul's −10 included); Classic: 0 */
  points: number;
  /** the same player shoots again */
  again: boolean;
  /** how long the coins move (ms) */
  ms: number;
  /** played for a player whose time ran out */
  auto: boolean;
}

export interface CarromView {
  mode: CarromMode;
  length: CarromLength;
  /** board number (1-based) and the most boards planned (Classic full may go on while tied) */
  board: number;
  boards: number;
  /** each player's side: 0 bottom, 1 left, 2 top, 3 right on the board; apps turn the board so mine is at the bottom */
  sides: Record<string, CarromSide>;
  /** Classic: each player's colour ('w' broke first); null in Freestyle */
  colors: Record<string, 'w' | 'b'> | null;
  /** Classic 2v2: partners (they sit opposite), else null */
  teams: [string[], string[]] | null;
  /** coins on the board now */
  coins: CarromCoin[];
  /** coin ids each player pocketed this board and keeps, shown near their seat */
  pocketed: Record<string, string[]>;
  /** board: on the board; pending: `by` pocketed her and must cover her; covered: `by` covered her */
  queen: { state: 'board' | 'pending' | 'covered'; by: string | null };
  /** Classic: game points (partners share theirs); Freestyle: points */
  scores: Record<string, number>;
  /** each finished board: who won it and the points it gave */
  results: { board: number; winners: string[]; points: number }[];
  turnId: string | null;
  /** the last shot is still rolling on phones until then (server time); shots before it are refused */
  settleAt: number;
  /** the player up must shoot by then (server time); null when nobody is up */
  deadline: number | null;
  last: CarromShotView | null;
  places: Record<string, number>;
  /** server time when this view was made */
  now: number;
}

/**
 * shoot: x 0..1 along my baseline from my left; (dx, dy) a unit direction in my own frame with my baseline at the
 * bottom: dx to my right, dy > 0 into the board (screen up); power 0..1. The striker may not overlap a coin
 */
export type CarromMoveInput = { type: 'shot'; x: number; dx: number; dy: number; power: number };

// ─── Bomb Pass ────────────────────────────────────────────────────────────────────────────

export const BOMB_TASK_KINDS = ['sum', 'bigger', 'colour', 'odd', 'count', 'arrow'] as const;
export type BombTaskKind = (typeof BOMB_TASK_KINDS)[number];
/** colour task inks and how to draw them */
export const BOMB_INKS = ['red', 'blue', 'green', 'yellow'] as const;
export type BombInk = (typeof BOMB_INKS)[number];
export const BOMB_INK_HEX: Record<BombInk, string> = { red: '#e53935', blue: '#1e88e5', green: '#43a047', yellow: '#fdd835' };
export type BombArrow = 'up' | 'right' | 'down' | 'left';
/** the arrow task's buttons, always in this order */
export const BOMB_ARROWS: readonly BombArrow[] = ['up', 'right', 'down', 'left'];
/** a wrong answer shakes the bomb this long, then a new task comes (ms) */
export const BOMB_SHAKE_MS = 800;
/** the break after a BOOM (ms) */
export const BOMB_BREAK_MS = 3_000;
/** Bomb Pass: a pass answered within this many ms counts as fastest */
export const BOMB_FAST_MS = 1_500;

/**
 * a quick task for the bomb's holder, answered with one tap on a choice. sum: prompt '7 + 8', number choices;
 * bigger: 2 number choices; colour: `word` written in `ink`, tap the ink's name; odd: 4 emoji, one isn't like the
 * others; count: count `dots` (centres in 0..1 of the card); arrow: tap BOMB_ARROWS[i] matching `arrow`
 */
export interface BombTask {
  id: number;
  kind: BombTaskKind;
  prompt: string;
  word?: string;
  ink?: BombInk;
  dots?: [number, number][];
  arrow?: BombArrow;
  choices: string[];
}

export interface BombView {
  phase: 'countdown' | 'play' | 'boom' | 'over';
  /** the first round starts then (server time) */
  startsAt: number;
  round: number;
  speed: 'normal' | 'fast';
  maxHearts: number;
  hearts: Record<string, number>;
  /** who holds the lit bomb (null between rounds) */
  holder: string | null;
  /** 0 calm; 1..3 the last 30% of the hidden fuse, hotter and faster ticking */
  heat: 0 | 1 | 2 | 3;
  /** the holder's task (everyone sees it) */
  task: BombTask | null;
  /** a wrong answer: the bomb shakes until then (server time), then a new task comes */
  shakeUntil: number;
  /** the last pass: who solved it, to whom, and how fast (ms) */
  lastPass: { from: string; to: string; at: number; ms: number } | null;
  /** the last BOOM and whether it put the holder out */
  lastBoom: { playerId: string; at: number; out: boolean } | null;
  /** after a BOOM: when the next round starts (server time) */
  nextAt: number | null;
  /** the player who just went out can pay to come back until then (server time); everyone sees it (missing: nobody) */
  comeback?: { playerId: string; until: number };
  /** finishing order (out first = last place) */
  places: Record<string, number>;
  /** server time when this view was made */
  now: number;
}

/** answer the task with this id by the index of a choice */
export type BombMoveInput = { type: 'answer'; task: number; choice: number };

// ─── Sea Battle ───────────────────────────────────────────────────────────────────────────

export const SEA_SIZE = 10;
/** ship lengths in the fleet */
export const SEA_FLEET = [5, 4, 3, 3, 2] as const;
/** placement time, time per shot (ms), and the most powers one player holds */
export const SEA_PLACE_MS = 60_000;
export const SEA_TURN_MS = 20_000;
export const SEA_MAX_POWERS = 2;
export const SEA_COLS = 'ABCDEFGHIJ';
export type SeaPower = 'radar' | 'salvo' | 'torpedo';
export const SEA_POWERS: readonly SeaPower[] = ['radar', 'salvo', 'torpedo'];

/** a ship by its top-left cell; v: it runs down, else right */
export interface SeaShip {
  x: number;
  y: number;
  len: number;
  v: boolean;
}

/** a ship's cells [x, y] */
export function seaShipCells(s: SeaShip): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < s.len; i++) out.push(s.v ? [s.x, s.y + i] : [s.x + i, s.y]);
  return out;
}

/** why a layout isn't allowed (the fleet's lengths, on the sea, no overlap or touching, not even corners), or null */
export function seaFleetError(ships: readonly SeaShip[]): string | null {
  const want = [...SEA_FLEET].sort().join(',');
  if (ships.map((s) => s.len).sort().join(',') !== want) return 'Place the whole fleet: 5, 4, 3, 3 and 2';
  const taken = new Map<number, number>();
  for (let i = 0; i < ships.length; i++) {
    for (const [x, y] of seaShipCells(ships[i])) {
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= SEA_SIZE || y >= SEA_SIZE) return 'Ships must stay on the sea';
      if (taken.has(y * SEA_SIZE + x)) return 'Ships may not overlap';
      taken.set(y * SEA_SIZE + x, i);
    }
  }
  for (let i = 0; i < ships.length; i++) {
    for (const [x, y] of seaShipCells(ships[i])) {
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const o = taken.get((y + oy) * SEA_SIZE + (x + ox));
          if (x + ox >= 0 && x + ox < SEA_SIZE && o !== undefined && o !== i) return 'Ships may not touch, not even at the corners';
        }
      }
    }
  }
  return null;
}

/** a random legal layout (Shuffle) */
export function seaRandomFleet(rand: () => number = Math.random): SeaShip[] {
  for (;;) {
    const ships: SeaShip[] = [];
    for (const len of SEA_FLEET) {
      for (let tries = 0; tries < 200; tries++) {
        const v = rand() < 0.5;
        const s: SeaShip = { len, v, x: Math.floor(rand() * (v ? SEA_SIZE : SEA_SIZE - len + 1)), y: Math.floor(rand() * (v ? SEA_SIZE - len + 1 : SEA_SIZE)) };
        const next = [...ships, s];
        if (seaLayoutClash(next) === null) {
          ships.push(s);
          break;
        }
      }
    }
    if (ships.length === SEA_FLEET.length) return ships;
  }
}

// a partial layout's clash (overlap or touching), or null
function seaLayoutClash(ships: readonly SeaShip[]): string | null {
  const cells = new Map<number, number>();
  for (let i = 0; i < ships.length; i++) for (const [x, y] of seaShipCells(ships[i])) cells.set(y * SEA_SIZE + x, i);
  for (let i = 0; i < ships.length; i++) {
    for (const [x, y] of seaShipCells(ships[i])) {
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const o = cells.get((y + oy) * SEA_SIZE + (x + ox));
          if (x + ox >= 0 && x + ox < SEA_SIZE && o !== undefined && o !== i) return 'clash';
        }
      }
    }
  }
  return null;
}

export interface SeaShipView extends SeaShip {
  sunk: boolean;
  /** cells of it hit so far */
  hits: number;
}

/** one player's sea as a viewer sees it */
export interface SeaBoardView {
  /** SEA_SIZE × SEA_SIZE cells, index y * SEA_SIZE + x: 0 not shot, 1 miss, 2 hit, 3 part of a sunk ship */
  shots: number[];
  /** the ships this viewer may see: all of their own, anyone else's only once sunk, and every ship once the game is over */
  ships: SeaShipView[];
  /** lengths of the ships still afloat (everyone knows these) */
  afloat: number[];
}

/** one shot or power as played; count (radar) only in the view of the player who scanned */
export interface SeaShotView {
  seq: number;
  by: string;
  target: string;
  kind: 'fire' | 'salvo' | 'torpedo' | 'radar';
  cells: { x: number; y: number; hit: boolean; sunk: boolean }[];
  /** torpedo: its row (cells is empty when it crossed the whole row) */
  row?: number;
  /** radar: the 3 × 3's top-left cell */
  area?: [number, number];
  count?: number;
  /** a power earned by sinking a ship */
  earned: SeaPower | null;
  /** the shooter fires again */
  again: boolean;
  /** the target's last ship went down */
  out: boolean;
  /** played for a player whose time ran out */
  auto: boolean;
}

export interface SeaView {
  phase: 'place' | 'battle' | 'over';
  /** powers are on in this game */
  powers: boolean;
  /** placement ends then (server time) */
  placeEndsAt: number;
  ready: Record<string, boolean>;
  /** every player's sea, hidden ships left out */
  seas: Record<string, SeaBoardView>;
  turnId: string | null;
  /** the shooter must fire by then (server time), else a random shot goes */
  deadline: number | null;
  /** powers each player holds (public) */
  held: Record<string, SeaPower[]>;
  /** my own radar scans: the 3 × 3's top-left on the target's sea and how many unhit ship cells it held */
  radars: { target: string; x: number; y: number; count: number }[];
  last: SeaShotView | null;
  /** finishing order (sunk first = last place) */
  places: Record<string, number>;
  /** server time when this view was made */
  now: number;
}

/**
 * place: my whole layout (no ships: a random one); ready: done placing (places at random if nothing placed).
 * fire / radar (3 × 3 round x, y; doesn't end the turn) / salvo (3 different cells, one sea) / torpedo (a row from the left)
 */
export type SeaMoveInput =
  | { type: 'place'; ships?: SeaShip[] }
  | { type: 'ready' }
  | { type: 'fire'; target: string; x: number; y: number }
  | { type: 'radar'; target: string; x: number; y: number }
  | { type: 'salvo'; target: string; cells: [number, number][] }
  | { type: 'torpedo'; target: string; row: number };

// ─── Five in a Row ────────────────────────────────────────────────────────────────────────

/** board size by players: 15 × 15 for 2, 19 × 19 for 3 or more */
export const gomokuSizeOf = (players: number): number => (players <= 2 ? 15 : 19);
/** stones in a line that win (more also wins) */
export const GOMOKU_WIN = 5;
/** with this many players or more, four in a row wins (seven rivals crowd the board and stop almost every five) */
export const GOMOKU_MANY = 6;
/** stones in a line that win for this many players: five, or four from GOMOKU_MANY players */
export const gomokuWinOf = (players: number): number => (players >= GOMOKU_MANY ? 4 : GOMOKU_WIN);
/** the centre point, where the first stone must go */
export const gomokuCentre = (size: number): number => Math.floor(size / 2) * size + Math.floor(size / 2);

export interface GomokuView {
  size: number;
  /** stones in a line that win: 5, or 4 at a table of GOMOKU_MANY or more (missing: 5) */
  win?: number;
  /** size × size points, index y * size + x: -1 empty, else the seat (index into seats) whose stone it is */
  cells: number[];
  /** players in seat order; a seat's stone colour is PARTY_COLORS_8[seat] */
  seats: string[];
  turnId: string | null;
  /** stones on the board */
  moves: number;
  last: { seq: number; playerId: string; at: number } | null;
  /** once someone makes five: the winning line's points end to end (5 or more) */
  line: number[] | null;
  winner: string | null;
  /** the board filled with no five */
  draw: boolean;
  /** each player's longest line so far (with 3–4 players the rest are placed by it) */
  best: Record<string, number>;
  /** once over: finishing places */
  places: Record<string, number>;
}

/** put a stone on point at (y * size + x) */
export type GomokuMoveInput = { type: 'place'; at: number };

// ─── Ultimate Tic-Tac-Toe ─────────────────────────────────────────────────────────────────

export type UtttMark = 'X' | 'O';
/** a small board: won by X or O, 'draw' (full with no line, counts for nobody), or null (still open) */
export type UtttBoardState = UtttMark | 'draw' | null;
/** the 8 lines of a 3 × 3, row-major indexes */
export const UTTT_LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6],
];

/** the line three of one mark make in nine cells (a small board, or the big board's states), or null */
export function utttLineOf(marks: readonly (string | null)[]): { mark: UtttMark; line: number[] } | null {
  for (const l of UTTT_LINES) {
    const m = marks[l[0]];
    if ((m === 'X' || m === 'O') && marks[l[1]] === m && marks[l[2]] === m) return { mark: m, line: [...l] };
  }
  return null;
}

/** where mark playing (board, cell) sends the opponent: board `cell`, or null for a free move (that board is won or full) */
export function utttSendAfter(cells: readonly (UtttMark | null)[], boards: readonly UtttBoardState[], board: number, cell: number, mark: UtttMark): number | null {
  let target = boards[cell];
  if (board === cell && target === null) {
    const small = cells.slice(board * 9, board * 9 + 9);
    small[cell] = mark;
    target = utttLineOf(small)?.mark ?? (small.every((c) => c !== null) ? 'draw' : null);
  }
  return target === null ? cell : null;
}

export interface UtttView {
  /** 81 cells, index board * 9 + cell (both row-major 0..8 from the top left); null empty */
  cells: (UtttMark | null)[];
  /** the 9 small boards */
  boards: UtttBoardState[];
  /** boards the player to move may play in: the one they were sent to, or every open board on a free move; [] when over */
  active: number[];
  /** who plays X (moves first) and O */
  x: string;
  o: string;
  turnId: string | null;
  moves: number;
  /** the last move; won: it took its small board */
  last: { seq: number; playerId: string; board: number; cell: number; mark: UtttMark; won: boolean } | null;
  /** once won: the 3 boards of the winning big line */
  line: number[] | null;
  winner: string | null;
  /** every board decided or full with no big line */
  draw: boolean;
}

/** put my mark in a cell of a small board */
export type UtttMoveInput = { type: 'place'; board: number; cell: number };

// ─── Word Grid Hunt ───────────────────────────────────────────────────────────────────────

export const WORDHUNT_ROUNDS = 3;
/** grid sizes (opts.grid) and round lengths in seconds (opts.time) */
export const WORDHUNT_SIZES = [4, 5] as const;
export const WORDHUNT_TIMES = [90, 120, 180] as const;
/** the shortest word, by grid size */
export const wordHuntMinLen = (size: number): number => (size >= 5 ? 4 : 3);
/** the countdown before each round and the reveal after it (ms) */
export const WORDHUNT_COUNTDOWN_MS = 3_000;
export const WORDHUNT_REVEAL_MS = 12_000;
/** words one player may send per second */
export const WORDHUNT_RATE = 4;
/** words this long or longer count as long words (stats) */
export const WORDHUNT_LONG = 7;

/** a word's points by its length in letters (Qu is two): 3 and 4: 1, 5: 2, 6: 3, 7: 5, 8+: 11; a word only you found scores double */
export function wordHuntPoints(len: number): number {
  return len >= 8 ? 11 : len === 7 ? 5 : len === 6 ? 3 : len === 5 ? 2 : 1;
}

/** whether two tiles of a size × size grid touch (8 directions) */
export function wordHuntTouches(size: number, a: number, b: number): boolean {
  if (a === b) return false;
  return Math.abs((a % size) - (b % size)) <= 1 && Math.abs(Math.floor(a / size) - Math.floor(b / size)) <= 1;
}

/** the word a path spells, lowercase ('qu' for the Qu tile) */
export const wordHuntWordOf = (grid: readonly string[], path: readonly number[]): string => path.map((i) => grid[i] ?? '').join('');

/**
 * why a word I sent didn't count: again (I already have it), short (below minLen), unknown (not in the dictionary),
 * path (tiles not touching or used twice), late (round over)
 */
export type WordHuntVerdict = 'ok' | 'again' | 'short' | 'unknown' | 'path' | 'late';

/** one of my words this round; points before the unique bonus */
export interface WordHuntFound {
  word: string;
  points: number;
}

/** the server's answer to my last word (seq goes up with each word I send) */
export interface WordHuntTry {
  seq: number;
  word: string;
  path: number[];
  verdict: WordHuntVerdict;
  points: number;
}

/** a word at the reveal; points with the unique bonus */
export interface WordHuntRevealWord {
  word: string;
  points: number;
  unique: boolean;
}

/** everything about a finished round */
export interface WordHuntReveal {
  round: number;
  grid: string[];
  /** every player's words in the order found */
  words: Record<string, WordHuntRevealWord[]>;
  /** each player's points this round */
  points: Record<string, number>;
  /** the round's best word (longest, then most points, then first found) */
  best: { playerId: string; word: string; points: number } | null;
  /** the longest words nobody found (up to 5, from the solver) */
  missed: string[];
  /** words the grid held in all */
  total: number;
}

export interface WordHuntView {
  size: 4 | 5;
  /** shortest word in letters */
  minLen: number;
  /** round length (s) */
  time: number;
  /** size × size tiles, row-major: 'a'..'z' or 'qu'; [] during the countdown (nobody sees it early) */
  grid: string[];
  round: number;
  rounds: number;
  phase: 'countdown' | 'play' | 'reveal' | 'over';
  /** this round's play starts and ends (server time) */
  startsAt: number;
  endsAt: number;
  /** reveal: the next round's countdown starts then; else null */
  nextAt: number | null;
  /** my words this round, oldest first (watchers: []) */
  mine: WordHuntFound[];
  /** my last word's result (watchers: null) */
  lastTry: WordHuntTry | null;
  /** words each player has this round (others' words stay hidden until the reveal) */
  counts: Record<string, number>;
  /** the round just finished (reveal and over), else null */
  reveal: WordHuntReveal | null;
  /** totals over finished rounds */
  scores: Record<string, number>;
  /** once over: finishing places (ties share) */
  places: Record<string, number>;
  /** server time when this view was made */
  now: number;
}

/** a traced word: the tiles in order; round is the round it was traced in */
export type WordHuntMoveInput = { type: 'word'; round: number; path: number[] };

// ─── Remote switches, game analytics, coin economy (admin) ─────────────────────────────

/** one game's remote switch (AppSettings.games) */
export interface GameSwitch {
  /** off: no new rooms or games of it (running games finish); joining an open room by code still works */
  enabled: boolean;
  /** left off Home lists and pickers; still playable by code or invite */
  hidden: boolean;
  /** NEW badge: true/false overrides GAME_CATALOG's isNew; null or missing: the catalog's */
  isNew?: boolean | null;
  /** option defaults merged into a new room's opts (GameConfig.opts ids of this game only) */
  defaults?: GameConfig['opts'];
}

export type BannerKind = 'info' | 'warn';

/** the message on top of Home */
export interface AppBanner {
  /** English text, up to BANNER_MAX characters */
  text: string;
  /** Hindi text; apps in Hindi show it when set */
  textHi?: string;
  kind: BannerKind;
  /** ms since epoch: gone after this; missing: until removed */
  until?: number;
}

export interface AppMaintenance {
  on: boolean;
  /** shown on the Home card; apps have their own words when missing */
  text?: string;
  /** Hindi text for the card */
  textHi?: string;
}

/** chat switches for the whole app (missing in older documents or from older servers: all on) */
export interface AppChat {
  /** typed lines in a room's chat list (room:say) */
  room: boolean;
  /** quick chat at the table: the game's emoji and quick lines (chat:send), bots' too; thrown emoji stay on */
  quick: boolean;
  /** private messages between friends */
  dm: boolean;
  /** live voice in rooms (voice:live, rtc:signal); missing: on. Off: the server refuses voice and apps hide the voice buttons */
  voice?: boolean;
  /** live voice in cup match rooms (only while voice is on too); missing: on. Off: refused in cup rooms and the apps hide the buttons there */
  cupVoice?: boolean;
}

/** blocked words: at most BLOCKED_WORDS_MAX, each 2 to BLOCKED_WORD_LEN characters; only admins ever see the list */
export const BLOCKED_WORDS_MAX = 300;
export const BLOCKED_WORD_LEN = 30;
/** a blocked word in chat or a DM is shown as this */
export const BLOCKED_MASK = '***';
/** a name with a blocked word: refused for players and guests, a warning for admins */
export const BLOCKED_NAME_TEXT = 'Pick another name';
export const BLOCKED_NAME_WARNING = 'This name has a blocked word';

/** longest banner and maintenance text */
export const BANNER_MAX = 200;

/** what every app reads: GET /api/settings (public, cached 60 s) and the socket event `settings:update` */
export interface PublicSettings {
  /** every GameKind; isNew is already resolved against the catalog */
  games: Record<GameKind, { enabled: boolean; hidden: boolean; isNew: boolean; defaults?: GameConfig['opts'] }>;
  /** null when none or past its `until` */
  banner: AppBanner | null;
  maintenance: AppMaintenance;
  /** chat on or off; missing from older servers: all on */
  chat?: AppChat;
  /** the ranked season, for the season strip on Home and in lobbies (missing from older servers) */
  season?: PublicSeason;
  /** games by how many were played by everyone in the last POPULAR_DAYS days, most first (games never played are left out); missing: catalog order */
  popular?: GameKind[];
  /** what games, messages and cup entries cost now; missing (guest-only and older servers): everything is free */
  coins?: CoinPrices;
  /** ISO; null when never changed */
  updatedAt: string | null;
}

/** the days of plays that order Home's games */
export const POPULAR_DAYS = 30;

/** games ordered most played first (PublicSettings.popular); the rest keep their order, after */
export function byPopularity<T extends { kind: GameKind }>(games: T[], popular: GameKind[] | undefined): T[] {
  const pop = popular ?? [];
  const rank = (g: T) => {
    const i = pop.indexOf(g.kind);
    return i < 0 ? pop.length : i;
  };
  return games.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map((x) => x.g);
}

// ---- coin prices: games, messages and cup entries (the coins leave the account and go to nobody; only cup entries go to that cup's winners) ----

/**
 * what else coins buy, each with a price of its own in CoinRules and CoinPrices (0, or missing from an older server: switched off, so its button isn't shown).
 * sound: a sound button; big: words across every screen; throwAll: an emoji at everyone, for each person hit; throwBack: three of what just hit me fly back;
 * comeback: Bomb Pass, back with one heart; rethrow: Darts, that dart again; radar: Sea Battle; twoDice: Ludo with two dice, each player on top of the game's price;
 * hardMission: the week's hard mission
 */
export const EXTRA_KINDS = ['sound', 'big', 'throwAll', 'throwBack', 'comeback', 'rethrow', 'radar', 'twoDice', 'hardMission'] as const;
export type ExtraKind = (typeof EXTRA_KINDS)[number];
/** bought at the table while that game is on: once per player per game, only without a stake and not in a cup */
export const GAME_EXTRAS = ['comeback', 'rethrow', 'radar'] as const;
export type GameExtra = (typeof GAME_EXTRAS)[number];

/** the days in India (0: Sunday) an extra is open; not in it: every day */
export const EXTRA_DAYS: Partial<Record<ExtraKind, readonly number[]>> = { twoDice: [5, 6, 0] };
/** the extra is open today in India */
export function extraOpen(kind: ExtraKind, now = Date.now()): boolean {
  const days = EXTRA_DAYS[kind];
  return !days || days.includes(new Date(now + 330 * 60_000).getUTCDay());
}

/** the sound buttons, by index in 'room:sound' and SoundEvent. Each phone makes them in code, so a new one goes at the end and needs its sound in both apps */
export const SOUNDS = [
  { id: 'dhol', emoji: '🥁', name: 'Dhol' },
  { id: 'drumroll', emoji: '🎪', name: 'Drum roll' },
  { id: 'trombone', emoji: '🎺', name: 'Sad trombone' },
  { id: 'horn', emoji: '🚲', name: 'Cycle horn' },
  { id: 'crickets', emoji: '🦗', name: 'Crickets' },
  { id: 'airhorn', emoji: '📣', name: 'Air horn' },
  { id: 'seeti', emoji: '😙', name: 'Whistle' },
  { id: 'clap', emoji: '👏', name: 'Clapping' },
  { id: 'badumtss', emoji: '😏', name: 'Ba-dum-tss' },
  { id: 'dundun', emoji: '😱', name: 'Dun dun DUN' },
  { id: 'truckhorn', emoji: '🚛', name: 'Truck horn' },
  { id: 'cooker', emoji: '🍲', name: 'Pressure cooker' },
  { id: 'ghanti', emoji: '🔔', name: 'School bell' },
  { id: 'chaching', emoji: '💰', name: 'Cash register' },
  { id: 'buzzer', emoji: '❌', name: 'Wrong answer' },
  { id: 'ladi', emoji: '🧨', name: 'Crackers' },
  { id: 'chhan', emoji: '💃', name: 'Ghungroo' },
] as const;
export type SoundId = (typeof SOUNDS)[number]['id'];
/** one sound at a time in a room: the next one waits this long (ms) */
export const SOUND_GAP_MS = 3_000;
/** a big message: its longest text, how long it stays on every screen, and how long the next one waits (ms) */
export const BIG_MAX = 40;
export const BIG_MS = 3_000;
export const BIG_GAP_MS = 5_000;
/** a throw at me can be answered this long (ms), with this many of the same emoji */
export const THROW_BACK_MS = 10_000;
export const THROW_BACK_COUNT = 3;

/** 'sound': someone tapped a sound button; every phone with its sound on plays SOUNDS[index] */
export interface SoundEvent {
  /** member id */
  from: string;
  name: string;
  index: number;
}

/** 'big': someone's own words across every screen for BIG_MS (they are in the chat list too) */
export interface BigEvent {
  /** member id */
  from: string;
  name: string;
  text: string;
}

/** RoomView.extra: what I can buy in this game right now; its price is PublicSettings.coins[kind] */
export interface ExtraOffer {
  kind: GameExtra;
  /** ms left to decide when this view was made; null: for as long as the offer is there */
  ms: number | null;
}

/** the admin's coin prices (AppSettings.coins); missing parts are COIN_RULES' */
export interface CoinRules extends Record<ExtraKind, number> {
  /** every game is free for now; messages and cup entries keep their prices */
  allFree: boolean;
  /** coins each player pays for one game of the most played game */
  top: number;
  /** ... and of the least played game that still costs coins; the ones between fall step by step */
  low: number;
  /** how many of the games cost coins (percent, most played first); the rest are free */
  share: number;
  /** coins each person with an account gets for playing one game of the least played game to its end, win or lose (0: no game gives coins) */
  giveTop: number;
  /** ... and of the most played game that still gives coins; the ones between fall step by step */
  giveLow: number;
  /** how many of the games give coins (percent, least played first); never one that costs coins, and the ones between are free */
  giveShare: number;
  /** games with a number of their own (above 0: costs that, 0: always free, below 0: gives that); the others follow how much they're played */
  fixed: Partial<Record<GameKind, number>>;
  /** an emoji: sent, dropped on the pile or thrown at someone */
  emoji: number;
  /** a ready line */
  ready: number;
  /** a line someone typed */
  typed: number;
  /** the most a cup's host can ask each player to pay in (0: every cup is free to enter) */
  cupEntryMax: number;
  /** guests play and chat for free; off: what costs coins needs a login */
  guestsFree: boolean;
}

/** the prices until an admin changes them */
export const COIN_RULES: CoinRules = {
  allFree: false, top: 500, low: 50, share: 50, giveTop: 300, giveLow: 50, giveShare: 30, fixed: {}, emoji: 10, ready: 20, typed: 50, cupEntryMax: 10_000, guestsFree: false,
  // dear on purpose: people should think before they tap (an active day earns about 2,000 to 3,500)
  sound: 300, big: 1_500, throwAll: 100, throwBack: 400, comeback: 1_000, rethrow: 500, radar: 1_000, twoDice: 1_500, hardMission: 10_000,
};
/** the most an admin can set: a game, a message, a cup's entry, an extra */
export const COIN_RULES_MAX = { game: 100_000, message: 10_000, cupEntry: 1_000_000, extra: 1_000_000 } as const;
/** a game stopped in its first seconds gives its price back */
export const FEE_BACK_SEC = 60;

/** what things cost now (PublicSettings.coins); extras are missing from older servers */
export interface CoinPrices extends Partial<Record<ExtraKind, number>> {
  /** coins each player pays when a game of this kind starts; games not in it are free */
  games: Partial<Record<GameKind, number>>;
  /** coins each person with an account gets for playing a game of this kind to its end; never a game in `games` (missing: none does, or an older server) */
  gives?: Partial<Record<GameKind, number>>;
  emoji: number;
  ready: number;
  typed: number;
  cupEntryMax: number;
  guestsFree: boolean;
}

/** the amount of game i of n: `top` for the first down to `low` for the last, each step the same part less; the ends exactly as set, the ones between in round tens */
function stepDown(top: number, low: number, i: number, n: number): number {
  const end = Math.max(1, Math.min(low, top));
  return i === 0 ? top : i === n - 1 ? end : Math.max(end, Math.round((top * (end / top) ** (i / (n - 1))) / 10) * 10);
}

/** how many games cost coins by how much they're played (the ones with a number of their own not looked at) */
const paidCount = (rules: CoinRules, games: number, ranked: number): number => (rules.allFree || rules.top === 0 ? 0 : Math.min(Math.round((games * rules.share) / 100), ranked));

/** each game's price: of the games switched on, the most played `share`% cost coins, `top` for the first down to `low` for the last (each step the same part less); the others, and games nobody played, are free */
export function gamePrices(rules: CoinRules, popular: readonly GameKind[], on: (kind: GameKind) => boolean = () => true): Partial<Record<GameKind, number>> {
  if (rules.allFree) return {};
  const games = GAME_CATALOG.map((g) => g.kind).filter(on);
  const ranked = popular.filter((k) => games.includes(k));
  const paid = paidCount(rules, games.length, ranked.length);
  const out: Partial<Record<GameKind, number>> = {};
  ranked.slice(0, paid).forEach((k, i) => (out[k] = stepDown(rules.top, rules.low, i, paid)));
  for (const [k, n] of Object.entries(rules.fixed) as [GameKind, number][]) {
    if (n > 0) out[k] = n;
    else delete out[k];
  }
  return out;
}

/** what each game gives for playing it: of the games switched on, the least played `giveShare`% (the never played first), `giveTop` for the last down to `giveLow`;
 * never one that costs coins, so the two never overlap. Nothing until the plays are counted */
export function gameGives(rules: CoinRules, popular: readonly GameKind[], on: (kind: GameKind) => boolean = () => true): Partial<Record<GameKind, number>> {
  const games = GAME_CATALOG.map((g) => g.kind).filter(on);
  const ranked = popular.filter((k) => games.includes(k));
  const out: Partial<Record<GameKind, number>> = {};
  if (rules.giveTop > 0 && ranked.length > 0) {
    const least = [...ranked, ...games.filter((k) => !ranked.includes(k))].reverse();
    const giving = Math.min(Math.round((games.length * rules.giveShare) / 100), games.length - paidCount(rules, games.length, ranked.length));
    least.slice(0, giving).forEach((k, i) => (out[k] = stepDown(rules.giveTop, rules.giveLow, i, giving)));
  }
  for (const [k, n] of Object.entries(rules.fixed) as [GameKind, number][]) {
    if (n < 0) out[k] = -n;
    else delete out[k];
  }
  return out;
}

/** coins an extra costs now; 0: not on sale (switched off, an older server, or one without accounts) */
export const extraPrice = (p: CoinPrices | null | undefined, kind: ExtraKind): number => p?.[kind] ?? 0;

/** the paid choices picked in these settings (Ludo with two dice) */
export const paidChoices = (config: Pick<GameConfig, 'game' | 'opts'>): ExtraKind[] =>
  gameInfo(config.game).options.flatMap((o) => o.choices.find((c) => c.value === gameOpt(config, o.id))?.extra ?? []);

/** coins each player pays when a game with these settings starts: the game's price and its paid choices */
export const startPrice = (p: CoinPrices | null | undefined, config: Pick<GameConfig, 'game' | 'opts'>): number =>
  (p?.games[config.game ?? 'bluff'] ?? 0) + paidChoices(config).reduce((sum, k) => sum + extraPrice(p, k), 0);

/** coins each person with an account gets for playing a game with these settings to its end; a game that costs anything (two dice too) gives none */
export const startGive = (p: CoinPrices | null | undefined, config: Pick<GameConfig, 'game' | 'opts'>): number =>
  startPrice(p, config) > 0 ? 0 : (p?.gives?.[config.game ?? 'bluff'] ?? 0);

const coinsIn = (n: number) => n.toLocaleString('en-IN');
/** what people read when something costs coins (room notes and refusals; the apps add the Hindi) */
export const COIN_TEXT = {
  /** Start with a price that went up since the host's app showed it */
  priceUp: (game: string, fee: number) => `${game} now costs ${coinsIn(fee)} coins each. Tap again if that's fine`,
  guests: (names: string, game: string) => `${names}: log in to play ${game}, it costs coins. Less played games are free for everyone`,
  short: (names: string, game: string, fee: number, stake: number) => `Not enough coins for ${game} (${coinsIn(fee)} each${stake > 0 ? ` + ${coinsIn(stake)} stake` : ''}): ${names}`,
  /** a note when the poorest person's coins bring the stake down (STAKE_SHARE) */
  stakeDown: (name: string, stake: number) => (stake > 0 ? `Stake lowered to ${coinsIn(stake)}: at most ${STAKE_SHARE}% of what ${name} has` : `No stake now: ${name} has too few coins`),
  /** a note as the game starts */
  paid: (fee: number) => `🪙 ${coinsIn(fee)} coins each for this game`,
  /** a note as a game that gives coins starts */
  gives: (coins: number) => `🎁 Play to the end and get ${coinsIn(coins)} coins`,
  /** the end of "Ravi stopped the game. …" in its first minute */
  back: (fee: number) => `Everyone's ${coinsIn(fee)} coins for the game came back`,
  /** coins:back, on their own phone */
  yours: (game: string, coins: number) => `🪙 Your ${coinsIn(coins)} coins for ${game} came back`,
  /** a note in a lobby when its game's price, or what it gives, changes */
  price: (game: string, fee: number, give = 0) => (fee > 0 ? `🪙 ${game} now costs ${coinsIn(fee)} coins each` : give > 0 ? `🎁 ${game} now gives ${coinsIn(give)} coins for playing` : `🪙 ${game} is free now`),
  talk: (price: number) => `You need ${coinsIn(price)} coins to send this`,
  talkGuest: (price: number) => `Log in to send this: it costs ${coinsIn(price)} coins`,
  // ---- extras ----
  extraOff: 'This is switched off right now',
  /** it costs more than their app showed: a new price, or more people to throw at */
  extraUp: (price: number) => `This costs ${coinsIn(price)} coins now. Tap again if that's fine`,
  extraShort: (price: number) => `You need ${coinsIn(price)} coins for this`,
  extraGuest: (price: number) => `Log in to buy this: it costs ${coinsIn(price)} coins`,
  extraFriendly: 'Not in cups or games with a stake',
  /** the moment to buy it has passed (nothing was paid), or passed while it was paid */
  extraNotNow: "You can't buy this right now",
  extraLate: 'Too late. Your coins came back',
  extraBusy: 'One moment, your last tap is still being paid',
  soundWait: 'Wait until the last sound is over',
  bigWait: 'Wait a few seconds after the last big message',
  bigFast: 'Big messages have to wait until this fast game is over',
  throwNobody: "There's nobody to throw at",
  throwBackLate: 'Too late to throw back',
  twoDiceDays: 'Two dice are open from Friday to Sunday. Pick one die',
  twoDiceUpdate: (names: string) => `${names} must update the app (reload it) to play with two dice`,
  /** two dice are picked but no longer on sale */
  twoDiceOff: 'Two dice are switched off right now. Pick one die',
} as const;

/** room notes about paid extras, so everyone sees who bought what (the apps add the Hindi) */
export const EXTRA_NOTES = {
  throwAll: (name: string, emoji: string) => `${name} threw ${emoji} at everyone`,
  throwBack: (name: string, to: string, emoji: string) => `${name} threw ${THROW_BACK_COUNT} ${emoji} back at ${to}`,
  comeback: (name: string) => `❤️ ${name} is back with one heart`,
  rethrow: (name: string) => `🎯 ${name} throws that dart again`,
  radar: (name: string) => `📡 ${name} bought a radar`,
  /** Ludo with two dice */
  twoLost: (name: string) => `${name} rolled three doubles in a row and loses the turn`,
} as const;

/** the ranked season every app can see: the one on now and the next one once an admin booked it */
export interface PublicSeason {
  number: number;
  /** ISO; null when not known */
  startedAt: string | null;
  /** ISO; null until an admin books the next season */
  nextAt: string | null;
}

/** a new season is called out on Home and in lobbies for this many days after it starts */
export const SEASON_NEWS_DAYS = 7;

/** socket event every app gets with PublicSettings: on connect and whenever an admin saves */
export const SETTINGS_EVENT = 'settings:update';

/** PUT /api/admin/settings body: only what is sent changes; games are merged per kind and per field */
export interface SettingsPatch {
  games?: Partial<Record<GameKind, Partial<GameSwitch>>>;
  /** null removes it */
  banner?: AppBanner | null;
  maintenance?: AppMaintenance;
  /** merged per switch */
  chat?: Partial<AppChat>;
  /** replaces the whole blocked words list (trimmed, lower case, duplicates dropped) */
  blockedWords?: string[];
  /** merged per field; fixed is merged per game (null: back to a price by how much it's played) */
  coins?: Partial<Omit<CoinRules, 'fixed'>> & { fixed?: Partial<Record<GameKind, number | null>> };
}

/** one line of the admin_audit log: who changed what, when */
export interface AdminAuditEntry {
  id: string;
  /** the admin's display name; null when unknown */
  by: string | null;
  /** room: an admin closed a live room or removed someone from it */
  action: 'settings' | 'room';
  /** e.g. "games.ludo.hidden: false → true" */
  changes: string[];
  at: string;
}

/** GET /api/admin/settings and PUT /api/admin/settings */
export interface AdminSettingsResponse {
  settings: AppSettings;
  /** newest first, at most 20 */
  audit: AdminAuditEntry[];
}

/** days an admin can look back in analytics */
export const ANALYTICS_DAYS = [7, 30, 90] as const;
export type AnalyticsDays = (typeof ANALYTICS_DAYS)[number];

/** a game is "low play" when, over LOW_PLAY.days, it has under maxShare of all started games and under maxGames starts */
export const LOW_PLAY = { days: 30, maxShare: 0.02, maxGames: 20 } as const;

/** one game over the chosen days (GameAnalytics.games) */
export interface GameAnalyticsRow {
  kind: GameKind;
  /** rooms created with this game picked */
  created: number;
  started: number;
  finished: number;
  /** stopped by a player or an error before the end */
  stopped: number;
  /** every person left, so the bots' game was ended */
  abandoned: number;
  forfeits: Record<ForfeitReason, number>;
  /** finished / started (0..1) */
  finishRate: number;
  /** minutes of finished games, and their average */
  minutes: number;
  avgMinutes: number;
  /** the same people starting again within 10 minutes */
  rematches: number;
  /** rematches / started (0..1) */
  rematchRate: number;
  /** games by seats at the start: "2", "3", "4" (and more for big tables) */
  players: Record<string, number>;
  /** bot seats / all seats at the start (0..1) */
  botShare: number;
  /** distinct accounts that started a game (approximate, no IDs kept) */
  uniquePlayers: number;
  /** this game's starts / all starts (0..1) */
  share: number;
  /** starts per day, oldest first, one per day of the window */
  trend: number[];
}

/** GET /api/admin/analytics?days=7|30|90 */
export interface GameAnalytics {
  at: string;
  days: AnalyticsDays;
  /** IST days, YYYY-MM-DD, first and last of the window */
  from: string;
  to: string;
  totals: { created: number; started: number; finished: number; uniquePlayers: number };
  /** every game in GAME_CATALOG, most started first */
  games: GameAnalyticsRow[];
  /** all games per day, oldest first */
  daily: { day: string; started: number; finished: number }[];
  /** starts by IST hour of day, 0..23 */
  hours: number[];
  /** games under LOW_PLAY over the last LOW_PLAY.days, least played first */
  lowPlay: { kind: GameKind; started: number; share: number; hidden: boolean }[];
  lowPlayRule: typeof LOW_PLAY;
}

/** why coins entered or left an account (coin_daily ledger) */
export type CoinReason = 'start' | 'login' | 'win' | 'stake' | 'bet' | 'daily_games' | 'missions' | 'spin' | 'pass' | 'shop' | 'gift' | 'admin' | 'admin_gift' | 'cup_prize' | 'cup_finish' | 'invite' | 'game_fee' | 'chat' | 'cup_entry' | 'cup_pot' | 'extras' | 'rescue' | 'game_give';

/** one IST day of the coin ledger */
export interface CoinDay {
  day: string;
  in: Partial<Record<CoinReason, number>>;
  out: Partial<Record<CoinReason, number>>;
  /** all in minus all out */
  net: number;
}

export interface EconomyWarning {
  id: 'inflation' | 'deflation' | 'top1' | 'missions' | 'spin' | 'faucet';
  level: 'info' | 'warn';
  text: string;
  /** the measured number behind it (a ratio or share) */
  value: number;
}

/** GET /api/admin/economy?days=30 */
export interface EconomyReport {
  at: string;
  days: number;
  from: string;
  to: string;
  /** oldest first, one per day of the window (days with nothing are zeros) */
  daily: CoinDay[];
  /** over the window, by reason */
  totals: { in: Partial<Record<CoinReason, number>>; out: Partial<Record<CoinReason, number>>; net: number };
  /** balances across all accounts, read at heldAt (cached 10 minutes) */
  held: { accounts: number; total: number; median: number; top1Min: number; top1Total: number; top1Share: number; heldAt: string };
  warnings: EconomyWarning[];
  /** coins by game, from saved games (accounts only: guests and bots left out), most coins into accounts first (missing from older servers) */
  byGame?: EconomyGameRow[];
  /** the first IST day byGame covers: saved games are kept GAME_HISTORY_DAYS, so a longer window starts later (missing from older servers) */
  byGameFrom?: string;
}

/** one game's coins over the economy window (EconomyReport.byGame) */
export interface EconomyGameRow {
  kind: GameKind;
  /** saved games that ended in the window */
  games: number;
  /** of those, games played for a stake */
  staked: number;
  /** stakes accounts won */
  won: number;
  /** stakes accounts paid and lost */
  lost: number;
  /** net coins from call bets (Bluff) */
  bets: number;
  /** daily games rewards these games reached, and coins for playing games few people play */
  rewards: number;
  /** won - lost + bets + rewards: coins this game put into accounts (negative: took out). Stakes won from bots are new coins */
  net: number;
  /** the account that gained the most from this game in the window (null when nobody gained) */
  top: { userId: string; name: string; net: number; games: number } | null;
  /** the biggest single stake win (null when nobody won a stake) */
  biggest: { userId: string; name: string; coins: number; at: string } | null;
}

// ---------- admin gifts and coin alerts ----------

/** most coins one admin gift gives each account */
export const GIFT_MAX_COINS = 1_000_000;
/** longest gift message, after trimming */
export const GIFT_MESSAGE_MAX = 120;
/** days an admin gift can be claimed after it is sent; then it has expired */
export const GIFT_CLAIM_DAYS = 30;
/** 'active' gifts: accounts seen in the last 7 or 30 days when the gift was sent */
export const GIFT_ACTIVE_DAYS = [7, 30] as const;
export type GiftActiveDays = (typeof GIFT_ACTIVE_DAYS)[number];

/** who an admin gift is for, fixed when it is sent */
export type GiftAudience = { kind: 'all' } | { kind: 'active'; days: GiftActiveDays };

/** POST /api/admin/gifts */
export interface GiftRequest {
  /** 1..GIFT_MAX_COINS, whole */
  coins: number;
  audience: GiftAudience;
  /** plain text, 1..GIFT_MESSAGE_MAX after trimming */
  message: string;
}

/** one admin gift in the admin list */
export interface AdminGift {
  id: string;
  coins: number;
  audience: GiftAudience;
  message: string;
  /** the admin's display name then; null when unknown */
  by: string | null;
  sentAt: string;
  expiresAt: string;
  /** set when an admin stopped it early */
  stoppedAt: string | null;
  /** accounts that could claim it when it was sent */
  eligible: number;
  /** accounts paid so far */
  claimed: number;
  status: 'live' | 'stopped' | 'expired';
}

/** GET /api/admin/gifts, and the answer to sending or stopping one: newest first */
export interface AdminGiftsResponse {
  gifts: AdminGift[];
}

/** an admin gift paid on GET /api/me (`gifts`, only when something was paid) */
export interface GiftClaim {
  id: string;
  coins: number;
  /** the admin's message, plain text */
  message: string;
}

/** the thresholds behind the coin farming alerts */
export interface CoinAlertRules {
  days: number;
  /** pair farming: staked games together, share of their coin flow going one way, net coins moved */
  pairGames: number;
  pairOneWay: number;
  pairNet: number;
  /** gift funnelling: friend gifts received, share received of all gifted by that account, different givers */
  funnelCoins: number;
  funnelOneWay: number;
  funnelGivers: number;
  /** unusual gains: net coins won, and times the typical active player's swing (median size of their net) */
  gainMin: number;
  gainTimes: number;
  /** stake funnelling: accounts this many days old or younger, share of their staked losses going to one account, how many of them, coins received (missing: server defaults) */
  stakesYoungDays?: number;
  stakesOneWay?: number;
  stakesGivers?: number;
  stakesCoins?: number;
}

/** an account named in a coin alert */
export interface CoinAlertPerson {
  id: string;
  name: string;
  username: string;
}

/** one likely case of coin farming; nothing is done automatically */
export type CoinAlert =
  | { kind: 'pair'; from: CoinAlertPerson; to: CoinAlertPerson; games: number; net: number; oneWay: number }
  | { kind: 'funnel'; to: CoinAlertPerson; from: CoinAlertPerson[]; received: number; given: number; givers: number; oneWay: number; /** how the coins came: friend gifts, or staked games lost by young accounts (missing: gifts) */ via?: 'gifts' | 'stakes' }
  | { kind: 'gain'; who: CoinAlertPerson; net: number; games: number; /** the typical active player's swing */ typical: number };

/** GET /api/admin/alerts: the last `rules.days` days, computed on demand (cached 5 minutes) */
export interface CoinAlertsReport {
  at: string;
  /** ISO start of the window */
  since: string;
  rules: CoinAlertRules;
  alerts: CoinAlert[];
  /** what was read: finished games, friend gifts and accounts that played */
  scanned: { games: number; gifts: number; players: number };
}

// ─── Sikka Line ───────────────────────────────────────────────────────────────────────────

/** board sizes, smallest first: [cols, rows] */
export const SIKKA_SIZES: readonly (readonly [number, number])[] = [[7, 6], [9, 7], [10, 8], [11, 9], [12, 10], [13, 11], [14, 12]];

/** size steps by players: 2–4 one each, 5 one more, 6 to 8 share the next (more rivals block more, so a full board ranks them) */
const sikkaPlayerStep = (players: number): number => (players <= 4 ? Math.max(0, players - 2) : players === 5 ? 3 : 4);

/** the board for the players, the line (opts.line), Jodi (2v2: the 2-player size) and Bigger (opts.board 'big': one size up) */
export function sikkaSizeOf(players: number, line: number, jodi: boolean, big: boolean): { cols: number; rows: number } {
  const step = (line >= 5 ? 1 : 0) + (jodi ? 0 : sikkaPlayerStep(players)) + (big ? 1 : 0);
  const [cols, rows] = SIKKA_SIZES[Math.min(SIKKA_SIZES.length - 1, step)];
  return { cols, rows };
}

/** the row a coin dropped in col lands on (row 0 is the top), or -1 when the column is full */
export function sikkaDropRow(cells: readonly number[], cols: number, rows: number, col: number): number {
  for (let r = rows - 1; r >= 0; r--) if (cells[r * cols + col] === -1) return r;
  return -1;
}

export interface SikkaView {
  cols: number;
  rows: number;
  /** coins in a row that win (opts.line), lines longer than that win too */
  line: number;
  /** rows × cols, index row * cols + col (row 0 at the top): -1 empty, else the colour (index into PARTY_COLORS_8) */
  cells: number[];
  /** players in seat order (Jodi: slot order A1, B1, A2, B2) */
  seats: string[];
  /** each seat's colour, same order as seats (Jodi: partners share one) */
  colors: number[];
  /** Jodi: [[A1, A2], [B1, B2]]; null otherwise */
  teams: [string[], string[]] | null;
  /** who dropped first this game */
  starter: string;
  turnId: string | null;
  /** coins on the board */
  moves: number;
  last: { seq: number; playerId: string; col: number; row: number; auto: boolean } | null;
  /** once someone lines up: the winning cells end to end (line or more) */
  win: number[] | null;
  /** member ids who won (the winner, or both Jodi partners); [] for a draw or while playing */
  winners: string[];
  /** a full board with 2 players or in Jodi */
  draw: boolean;
  /** each player's longest line so far (Jodi: their colour's) */
  best: Record<string, number>;
  /** once over: finishing places */
  places: Record<string, number>;
}

/** drop a coin in a column (0 = left) */
export type SikkaMoveInput = { type: 'drop'; col: number };

// ─── Goti Kood (checkers) ─────────────────────────────────────────────────────────────────

export const GOTI_STYLES = ['classic', 'russian', 'international'] as const;
export type GotiStyle = (typeof GOTI_STYLES)[number];
/** w / b a man, W / B a king */
export type GotiPiece = 'w' | 'b' | 'W' | 'B';
export type GotiSide = 'w' | 'b';
/** how a game ended: no legal move (or no pieces), resigned, draw agreed, same position 3 times, too many quiet moves, the other player left */
export type GotiEnd = 'nomoves' | 'resign' | 'agreed' | 'repetition' | 'quiet' | 'left';

export const gotiSizeOf = (style: GotiStyle): number => (style === 'international' ? 10 : 8);
/** pieces stand only on dark squares: (row + col) odd */
export const gotiDark = (i: number, size: number): boolean => (Math.floor(i / size) + (i % size)) % 2 === 1;
/** the start: black men on the top 3 rows (4 on 10 × 10), white on the bottom ones; white moves up (towards row 0) and moves first */
export function gotiStartCells(size: number): (GotiPiece | null)[] {
  const rows = size >= 10 ? 4 : 3;
  return Array.from({ length: size * size }, (_, i) => {
    if (!gotiDark(i, size)) return null;
    const r = Math.floor(i / size);
    return r < rows ? 'b' : r >= size - rows ? 'w' : null;
  });
}
/** plies in a row with no capture and no man move that make a draw: 40 moves each (International: 25 each) */
export const gotiQuietLimit = (style: GotiStyle): number => (style === 'international' ? 50 : 80);

export interface GotiView {
  style: GotiStyle;
  size: number;
  /** size × size squares, index row * size + col (row 0 at the top, black's side); null empty */
  cells: (GotiPiece | null)[];
  /** member ids playing white (moves first) and black */
  white: string;
  black: string;
  turnId: string | null;
  toMove: GotiSide;
  /** every legal move for the side to move as a full path [from, land1, land2, ...]; [] once over */
  legal: number[][];
  /** opts.force: a capture must be taken */
  mustCapture: boolean;
  /** plies played */
  moves: number;
  /** the last move: its path, the squares of the pieces it took, and whether it crowned a king */
  last: { seq: number; playerId: string; path: number[]; captured: number[]; crowned: boolean; auto: boolean } | null;
  /** plies in a row with no capture and no man move */
  quiet: number;
  quietLimit: number;
  /** who offered a draw and waits for the other's answer; null when none */
  drawOffer: string | null;
  /** pieces each side has taken */
  taken: Record<GotiSide, number>;
  winner: string | null;
  draw: boolean;
  end: GotiEnd | null;
}

export type GotiMoveInput =
  | { type: 'move'; path: number[] }
  | { type: 'drawOffer' }
  | { type: 'drawAnswer'; yes: boolean }
  | { type: 'resign' };

// ─── Kanche Jhatka (marble tilt) ──────────────────────────────────────────────────────────

export type KancheDir = 'up' | 'down' | 'left' | 'right';
export const KANCHE_DIRS: readonly KancheDir[] = ['up', 'down', 'left', 'right'];
export type KancheGrow = 'touch' | 'pair';
/** cell values besides a seat's colour 0–3 */
export const KANCHE_PILLAR = -2;
export const KANCHE_EMPTY = -1;
/** a marble of a player who left: rolls and blocks, never locks or scores */
export const KANCHE_GREY = 4;

/** stone pillars (opts.pillars on) by tray size; never on an edge */
export function kanchePillarsOf(size: number): number[] {
  const at = (r: number, c: number) => r * size + c;
  if (size === 6) return [at(2, 2), at(2, 3), at(3, 2), at(3, 3)];
  if (size === 8) return [at(2, 2), at(2, 5), at(5, 2), at(5, 5)];
  return [at(2, 2), at(2, 4), at(4, 2), at(4, 4)];
}

/** a cell in the first or last row or column (corners too) */
export const kancheEdge = (i: number, size: number): boolean => {
  const r = Math.floor(i / size);
  const c = i % size;
  return r === 0 || c === 0 || r === size - 1 || c === size - 1;
};

/** empty edge cells, where a marble may be placed */
export const kancheFreeEdges = (cells: readonly number[], size: number): number[] => cells.flatMap((v, i) => (v === KANCHE_EMPTY && kancheEdge(i, size) ? [i] : []));

/** Auto marbles each by tray size, for 2 / 3 / 4 players */
const KANCHE_SUPPLY: Record<number, readonly [number, number, number]> = { 6: [10, 8, 6], 7: [14, 11, 9], 8: [18, 14, 11] };

/** marbles each (opts.marbles: Fewer -2, More +2), capped so every player has the same and the tray keeps 4 cells spare */
export function kancheSupplyOf(size: number, players: number, pillars: boolean, marbles: string): number {
  const base = (KANCHE_SUPPLY[size] ?? KANCHE_SUPPLY[7])[Math.min(4, Math.max(2, players)) - 2];
  const want = base + (marbles === 'fewer' ? -2 : marbles === 'more' ? 2 : 0);
  const open = size * size - (pillars ? kanchePillarsOf(size).length : 0);
  return Math.max(1, Math.min(want, Math.floor((open - 4) / Math.max(1, players))));
}

/** marbles touching side by side that lock (opts.lockSize: 'auto' is 4 with 2 players, 3 with 3–4) */
export const kancheLockSizeOf = (players: number, opt: unknown): number => (opt === 3 || opt === 4 ? opt : players <= 2 ? 4 : 3);

/** a tilt: every loose marble (grey too) rolls to the wall, a pillar, a locked marble or a stopped marble; order in a line is kept. moves: [from, to] of marbles that moved */
export function kancheTilt(cells: readonly number[], locked: readonly boolean[], size: number, dir: KancheDir): { cells: number[]; moves: [number, number][] } {
  const out = [...cells];
  const moves: [number, number][] = [];
  for (let line = 0; line < size; line++) {
    // the k-th cell of this line, counted from the wall the tray tips towards
    const at = (k: number): number =>
      dir === 'up' ? k * size + line : dir === 'down' ? (size - 1 - k) * size + line : dir === 'left' ? line * size + k : line * size + (size - 1 - k);
    let free = 0;
    for (let k = 0; k < size; k++) {
      const i = at(k);
      const v = out[i];
      if (v === KANCHE_EMPTY) continue;
      if (v === KANCHE_PILLAR || locked[i]) {
        free = k + 1;
        continue;
      }
      const to = at(free);
      if (to !== i) {
        out[to] = v;
        out[i] = KANCHE_EMPTY;
        moves.push([i, to]);
      }
      free++;
    }
  }
  return { cells: out, moves };
}

/** loose marbles that lock now: groups of one colour (not grey) touching side by side; touch: lockSize or more with a loose one; pair: a group with a locked marble needs 2+ loose ones */
export function kancheLocks(cells: readonly number[], locked: readonly boolean[], size: number, lockSize: number, grow: KancheGrow): number[] {
  const seen = new Uint8Array(cells.length);
  const out: number[] = [];
  for (let s = 0; s < cells.length; s++) {
    const c = cells[s];
    if (seen[s] || c < 0 || c === KANCHE_GREY) continue;
    const group: number[] = [];
    const stack = [s];
    seen[s] = 1;
    while (stack.length > 0) {
      const i = stack.pop()!;
      group.push(i);
      const r = Math.floor(i / size);
      const col = i % size;
      for (const j of [r > 0 ? i - size : -1, r < size - 1 ? i + size : -1, col > 0 ? i - 1 : -1, col < size - 1 ? i + 1 : -1]) {
        if (j >= 0 && !seen[j] && cells[j] === c) {
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    const loose = group.filter((i) => !locked[i]);
    const hasLocked = loose.length < group.length;
    const locks = grow === 'pair' && hasLocked ? loose.length >= 2 : group.length >= lockSize && loose.length >= 1;
    if (locks) out.push(...loose);
  }
  return out.sort((a, b) => a - b);
}

/** Khatra: loose marbles (where they are now) that would lock under at least one of the 4 tilts with no new marble */
export function kancheKhatra(cells: readonly number[], locked: readonly boolean[], size: number, lockSize: number, grow: KancheGrow): number[] {
  const hot = new Set<number>();
  for (const dir of KANCHE_DIRS) {
    const t = kancheTilt(cells, locked, size, dir);
    const from = new Map(t.moves.map(([a, b]) => [b, a]));
    for (const i of kancheLocks(t.cells, locked, size, lockSize, grow)) hot.add(from.get(i) ?? i);
  }
  return [...hot].sort((a, b) => a - b);
}

export interface KancheView {
  size: number;
  /** size × size, index row * size + col (row 0 at the top): KANCHE_PILLAR, KANCHE_EMPTY, a seat's colour 0–3 (PARTY_COLORS) or KANCHE_GREY */
  cells: number[];
  /** cells holding a locked marble (it never moves again) */
  locked: number[];
  /** players in seat order; seat i plays colour i */
  seats: string[];
  /** who played first; turns go round the seats from them */
  starter: string;
  turnId: string | null;
  /** this turn so far: 'place' (drop a marble on an empty edge cell) or 'tilt' (placed, or no edge cell is free) */
  step: 'place' | 'tilt';
  /** the marble placed this turn before the tilt; null when none */
  placed: number | null;
  lockSize: number;
  grow: KancheGrow;
  /** marbles each player starts with (= rounds) */
  supply: number;
  /** marbles each player still has to place */
  left: Record<string, number>;
  /** the round now (Chakkar), 1 to supply; the last is Aakhri Chakkar */
  round: number;
  /** locked marbles: the score */
  score: Record<string, number>;
  /** points locked by their own tilt, and by someone else's (gifts) */
  selfLocked: Record<string, number>;
  gifted: Record<string, number>;
  /** marbles lost when no edge cell was free */
  lost: Record<string, number>;
  /** each player's biggest locked group */
  biggest: Record<string, number>;
  /** players who left; their marbles are grey */
  gone: string[];
  /** opts.preview: apps show ghost marbles and the gift warning */
  preview: boolean;
  /** opts.glow: khatra is filled */
  glow: boolean;
  /** loose marbles one tilt would lock, at the start of this turn; [] when glow is off */
  khatra: number[];
  /** the last tilt: the marble placed before it, every roll [from, to], the cells that locked and gifts by member id */
  last: { seq: number; playerId: string; placed: number | null; dir: KancheDir; moves: [number, number][]; locked: number[]; gifts: Record<string, number>; auto: boolean } | null;
  /** each player's last tilt (the arrow on their chip) */
  lastDir: Record<string, KancheDir | null>;
  winner: string | null;
  /** once over: places 1..n, never shared */
  places: Record<string, number>;
}

/** place (again: moves this turn's marble), tilt, or both at once (bots, timeouts); cell null in a turn: no edge cell is free */
export type KancheMoveInput =
  | { type: 'place'; cell: number }
  | { type: 'tilt'; dir: KancheDir }
  | { type: 'turn'; cell: number | null; dir: KancheDir };

// ─── Bingo ────────────────────────────────────────────────────────────────────────────────

/** a 5 × 5 grid holds 1–25 once each; index row * 5 + col */
export const BINGO_SIZE = 5;
export const BINGO_MAX = 25;
/** lines that light the letters, one each */
export const BINGO_WORD = 'BINGO';
/** lines to win */
export const BINGO_GOAL = 5;
/** seconds to call a number when the room's turn timer is off (on: its turnSec) */
export const BINGO_CALL_SEC = 20;

/** the 12 lines: 5 rows, 5 columns, then the 2 diagonals */
export const BINGO_LINES: readonly (readonly number[])[] = [
  ...Array.from({ length: 5 }, (_, r) => Array.from({ length: 5 }, (_, c) => r * 5 + c)),
  ...Array.from({ length: 5 }, (_, c) => Array.from({ length: 5 }, (_, r) => r * 5 + c)),
  [0, 6, 12, 18, 24],
  [4, 8, 12, 16, 20],
];

/** a full grid: 25 cells holding 1–25 once each */
export function bingoFull(grid: readonly number[]): boolean {
  if (grid.length !== BINGO_MAX) return false;
  const seen = new Set(grid);
  return seen.size === BINGO_MAX && grid.every((n) => Number.isInteger(n) && n >= 1 && n <= BINGO_MAX);
}

/** a layout in progress: 25 cells, 0 empty, no number twice */
export function bingoPartialOk(grid: readonly number[]): boolean {
  if (grid.length !== BINGO_MAX) return false;
  const nums = grid.filter((n) => n !== 0);
  return new Set(nums).size === nums.length && nums.every((n) => Number.isInteger(n) && n >= 1 && n <= BINGO_MAX);
}

/** fills the empty cells (0) with the missing numbers in random order; rand(n) gives 0..n-1 */
export function bingoFill(grid: readonly number[], rand: (n: number) => number): number[] {
  const out = grid.length === BINGO_MAX ? [...grid] : Array<number>(BINGO_MAX).fill(0);
  const missing = Array.from({ length: BINGO_MAX }, (_, i) => i + 1).filter((n) => !out.includes(n));
  for (let i = missing.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [missing[i], missing[j]] = [missing[j], missing[i]];
  }
  return out.map((n) => (n === 0 ? missing.pop()! : n));
}

/** the lines (indexes into BINGO_LINES) a grid has completed with these numbers called */
export function bingoDoneLines(grid: readonly number[], called: readonly number[]): number[] {
  const hit = new Set(called);
  return BINGO_LINES.flatMap((l, i) => (l.every((c) => hit.has(grid[c])) ? [i] : []));
}

export interface BingoView {
  /** setup: everyone fills their grid; play: turns calling numbers */
  phase: 'setup' | 'play' | 'over';
  /** players in seat order */
  seats: string[];
  /** setup length (s, opts.setup) and when it ends (server time) */
  setupSec: number;
  setupEndsAt: number;
  /** done arranging (setup) */
  ready: Record<string, boolean>;
  /** my own grid: 25 cells, 0 empty during setup; null for watchers */
  mine: number[] | null;
  /** every player's grid, only once the game is over ({} before) */
  grids: Record<string, number[]>;
  /** numbers called so far, oldest first */
  called: number[];
  /** who called first; turns go round the seats from them */
  starter: string;
  turnId: string | null;
  /** seconds per call, and when the caller's time runs out (server time; then a number is called for them); null outside play */
  callSec: number;
  callEndsAt: number | null;
  /** completed lines per player (public; their numbers stay hidden) */
  lines: Record<string, number>;
  /** the last call; auto for a timeout or stand-in call */
  last: { seq: number; playerId: string; num: number; auto: boolean } | null;
  /** players who reached BINGO_GOAL lines on the winning call */
  bingo: string[];
  winner: string | null;
  /** once over: places 1..n, never shared */
  places: Record<string, number>;
  /** server time when this view was made */
  now: number;
}

/** setup: grid saves my layout so far (0 empty), auto fills my empty cells at random, ready locks it (empties filled); play: call a number */
export type BingoMoveInput =
  | { type: 'grid'; grid: number[] }
  | { type: 'auto' }
  | { type: 'ready' }
  | { type: 'call'; num: number };

// ─── Navakankari (nine men's morris) ──────────────────────────────────────────────────────

/** 24 points: ring r (0 outer, 1 middle, 2 inner), k 0–7 clockwise from the top-left corner; point = r * 8 + k (even k corners, odd k side middles) */
export const NAVA_POINTS = 24;
/** gotis each */
export const NAVA_GOTIS = 9;
/** moves in a row with no goti taken (after placing ends, both players' moves counted) that draw */
export const NAVA_QUIET_LIMIT = 50;

/** a point's spot on a 7 × 7 drawing grid: [x, y], 0..6 */
export function navaXY(p: number): [number, number] {
  const d = Math.floor(p / 8);
  const k = p % 8;
  const lo = d;
  const hi = 6 - d;
  const xs = [lo, 3, hi, hi, hi, 3, lo, lo];
  const ys = [lo, lo, lo, 3, hi, hi, hi, 3];
  return [xs[k], ys[k]];
}

/** neighbours of each point: along its ring, and across rings at side middles */
export const NAVA_ADJ: readonly (readonly number[])[] = Array.from({ length: NAVA_POINTS }, (_, p) => {
  const r = Math.floor(p / 8);
  const k = p % 8;
  const out = [r * 8 + ((k + 7) % 8), r * 8 + ((k + 1) % 8)];
  if (k % 2 === 1) {
    if (r > 0) out.push(p - 8);
    if (r < 2) out.push(p + 8);
  }
  return out.sort((a, b) => a - b);
});

/** the 16 lines of three: 4 sides of each ring, then the 4 cross lines */
export const NAVA_MILLS: readonly (readonly number[])[] = [
  ...[0, 1, 2].flatMap((r) => [0, 2, 4, 6].map((k) => [r * 8 + k, r * 8 + k + 1, r * 8 + ((k + 2) % 8)])),
  ...[1, 3, 5, 7].map((k) => [k, 8 + k, 16 + k]),
];

/** cells: NAVA_POINTS entries, -1 empty or the seat (0 / 1). The lines through p that are all p's owner's */
export function navaMillsAt(cells: readonly number[], p: number): number[][] {
  const s = cells[p];
  if (s < 0) return [];
  return NAVA_MILLS.filter((m) => m.includes(p) && m.every((q) => cells[q] === s)).map((m) => [...m]);
}

/** the gotis of seat `victim` that may be taken: those not in a line, or all of them when every one is in a line */
export function navaRemovable(cells: readonly number[], victim: number): number[] {
  const own = cells.flatMap((v, i) => (v === victim ? [i] : []));
  const free = own.filter((p) => navaMillsAt(cells, p).length === 0);
  return free.length > 0 ? free : own;
}

/** moves for seat `side` in the moving phase: [from, to]; fly: may land on any empty point */
export function navaMoves(cells: readonly number[], side: number, fly: boolean): [number, number][] {
  const out: [number, number][] = [];
  for (let p = 0; p < NAVA_POINTS; p++) {
    if (cells[p] !== side) continue;
    const to = fly ? cells.flatMap((v, i) => (v === -1 ? [i] : [])) : NAVA_ADJ[p].filter((q) => cells[q] === -1);
    for (const q of to) out.push([p, q]);
  }
  return out;
}

/** how a game ended: down to 2 gotis, no move on their turn, 50 moves with nothing taken, same position 3 times, resigned, the other left */
export type NavaEnd = 'two' | 'blocked' | 'quiet' | 'repetition' | 'resign' | 'left';

export interface NavaView {
  /** NAVA_POINTS points: -1 empty, else the seat (0 / 1; seat i plays PARTY_COLORS[i]) */
  cells: number[];
  /** the two players; seat 0 first in this list */
  seats: string[];
  /** who placed first this game */
  starter: string;
  turnId: string | null;
  /** place: gotis still go on; move: sliding (or flying); over */
  phase: 'place' | 'move' | 'over';
  /** play: place or move; remove: the player to move just made a line and takes a goti */
  step: 'play' | 'remove';
  /** gotis the player to move still takes (1, or 2 with opts.doubleMill) */
  removeLeft: number;
  /** gotis not yet placed, and on the board, per player */
  inHand: Record<string, number>;
  onBoard: Record<string, number>;
  /** opts.flying: a player down to 3 gotis may fly */
  flying: boolean;
  /** the player to move's legal choices for this step: points to place on, [from, to] moves, or gotis to take; empty once over */
  legal: { place: number[]; move: [number, number][]; remove: number[] };
  /** moves in a row with nothing taken (moving phase) and the limit */
  quiet: number;
  quietLimit: number;
  /** plies played (placements, moves and takes each count one) */
  moves: number;
  /** the last step: a place (from null), a move, or a take (at in `to`); lines it made */
  last: { seq: number; playerId: string; type: 'place' | 'move' | 'remove'; from: number | null; to: number; mills: number; auto: boolean } | null;
  /** gotis each player has taken */
  taken: Record<string, number>;
  winner: string | null;
  draw: boolean;
  end: NavaEnd | null;
  places: Record<string, number>;
}

/** place a goti (placing phase), move one (moving phase), take an opponent's goti after a line, or resign */
export type NavaMoveInput =
  | { type: 'place'; to: number }
  | { type: 'move'; from: number; to: number }
  | { type: 'remove'; at: number }
  | { type: 'resign' };

// ─── Rasta Rok (road block) ───────────────────────────────────────────────────────────────

/** a 9 × 9 board, cell = row * 9 + col (row 0 at the top) */
export const RASTA_SIZE = 9;
/** walls each: 10 with 2 players, 5 with 4; with 3 players 7, but 6 for the left side (its run to the empty right edge is open) */
export const rastaWallsOf = (players: number, side = 0): number => (players <= 2 ? 10 : players === 3 ? (side === RASTA_OPEN_SIDE ? 6 : 7) : 5);
/** with 3 players: the side whose run is open (left; nobody starts on the right edge). It never starts the game and has one wall fewer */
export const RASTA_OPEN_SIDE = 1;
/** turns in all after which the game stops and the shortest path left ranks everyone */
export const RASTA_TURN_LIMIT = 400;

/** a wall 2 squares long in a groove; r, c 0..7 is the groove crossing at its middle (below-right of cell r, c). h: between rows r and r+1 over cols c, c+1; v: between cols c and c+1 over rows r, r+1 */
export interface RastaWall {
  r: number;
  c: number;
  o: 'h' | 'v';
}

/** the edge a seat starts on: 0 bottom (goal: top row), 1 left (goal: right col), 2 top (goal: bottom row), 3 right (goal: left col); 2 players use bottom and top; 3 players bottom, top and left (seat 2 has the open run: RASTA_OPEN_SIDE) */
export const rastaSideOf = (seat: number, players: number): number => (players <= 2 ? seat * 2 : players === 3 ? ([0, 2, 1][seat] ?? 0) : seat % 4);

/** a side's start cell, the middle of its edge */
export function rastaStart(side: number): number {
  const m = (RASTA_SIZE - 1) / 2;
  const e = RASTA_SIZE - 1;
  return side === 0 ? e * RASTA_SIZE + m : side === 1 ? m * RASTA_SIZE : side === 2 ? m : m * RASTA_SIZE + e;
}

/** the cell is on that side's goal edge */
export function rastaAtGoal(side: number, cell: number): boolean {
  const r = Math.floor(cell / RASTA_SIZE);
  const c = cell % RASTA_SIZE;
  const e = RASTA_SIZE - 1;
  return side === 0 ? r === 0 : side === 1 ? c === e : side === 2 ? r === e : c === 0;
}

/** a wall stands between two side-by-side cells */
export function rastaBlocked(walls: readonly RastaWall[], a: number, b: number): boolean {
  const ra = Math.floor(a / RASTA_SIZE);
  const ca = a % RASTA_SIZE;
  const rb = Math.floor(b / RASTA_SIZE);
  const cb = b % RASTA_SIZE;
  if (ca === cb) {
    const r = Math.min(ra, rb);
    return walls.some((w) => w.o === 'h' && w.r === r && (w.c === ca || w.c === ca - 1));
  }
  const c = Math.min(ca, cb);
  return walls.some((w) => w.o === 'v' && w.c === c && (w.r === ra || w.r === ra - 1));
}

/** in the board, not on, over or across another wall */
export function rastaWallFits(walls: readonly RastaWall[], w: RastaWall): boolean {
  const max = RASTA_SIZE - 2;
  if (!Number.isInteger(w.r) || !Number.isInteger(w.c) || w.r < 0 || w.c < 0 || w.r > max || w.c > max || (w.o !== 'h' && w.o !== 'v')) return false;
  return !walls.some((x) => (x.r === w.r && x.c === w.c) || (x.o === w.o && (w.o === 'h' ? x.r === w.r && Math.abs(x.c - w.c) === 1 : x.c === w.c && Math.abs(x.r - w.r) === 1)));
}

/** the 4 side-by-side cells of a cell that no wall blocks */
export function rastaOpen(walls: readonly RastaWall[], cell: number): number[] {
  const r = Math.floor(cell / RASTA_SIZE);
  const c = cell % RASTA_SIZE;
  const out: number[] = [];
  if (r > 0) out.push(cell - RASTA_SIZE);
  if (r < RASTA_SIZE - 1) out.push(cell + RASTA_SIZE);
  if (c > 0) out.push(cell - 1);
  if (c < RASTA_SIZE - 1) out.push(cell + 1);
  return out.filter((n) => !rastaBlocked(walls, cell, n));
}

/** steps from a cell to a side's goal edge, pawns ignored (BFS); -1 when walled off */
export function rastaDist(walls: readonly RastaWall[], from: number, side: number): number {
  if (from < 0) return -1;
  const dist = new Map<number, number>([[from, 0]]);
  const queue = [from];
  for (let q = 0; q < queue.length; q++) {
    const at = queue[q];
    if (rastaAtGoal(side, at)) return dist.get(at)!;
    for (const n of rastaOpen(walls, at)) {
      if (!dist.has(n)) {
        dist.set(n, dist.get(at)! + 1);
        queue.push(n);
      }
    }
  }
  return -1;
}

/** a wall may go there: it fits and every pawn still on the board (cell >= 0) keeps a way to its goal */
export function rastaCanWall(walls: readonly RastaWall[], w: RastaWall, pawns: readonly number[], sides: readonly number[]): boolean {
  if (!rastaWallFits(walls, w)) return false;
  const next = [...walls, w];
  return pawns.every((p, i) => p < 0 || rastaDist(next, p, sides[i]) >= 0);
}

/** where pawn `me` may step: a free side-by-side cell; next to a pawn, straight over it, or diagonally beside it when a wall, the edge or a pawn is behind */
export function rastaSteps(walls: readonly RastaWall[], pawns: readonly number[], me: number): number[] {
  const at = pawns[me];
  if (at < 0) return [];
  const taken = new Set(pawns.filter((p) => p >= 0));
  const out = new Set<number>();
  for (const n of rastaOpen(walls, at)) {
    if (!taken.has(n)) {
      out.add(n);
      continue;
    }
    const over = n + (n - at);
    const straight = rastaOpen(walls, n).includes(over) && Math.abs((over % RASTA_SIZE) - (n % RASTA_SIZE)) <= 1;
    if (straight && !taken.has(over)) {
      out.add(over);
      continue;
    }
    for (const d of rastaOpen(walls, n)) if (d !== at && d !== over && !taken.has(d)) out.add(d);
  }
  return [...out].sort((a, b) => a - b);
}

/** how a game ended: someone reached their goal, the others left, or the turn limit */
export type RastaEnd = 'goal' | 'left' | 'limit';

export interface RastaView {
  /** players in seat order */
  seats: string[];
  /** each seat's side (rastaSideOf): 0 bottom, 1 left, 2 top, 3 right */
  sides: number[];
  /** each seat's pawn cell; -1 once they left */
  pawns: number[];
  /** walls on the board, with who placed each */
  walls: (RastaWall & { by: string })[];
  wallsLeft: Record<string, number>;
  /** who moved first; turns go round the seats from them */
  starter: string;
  turnId: string | null;
  /** each player's shortest path to their goal now (pawns ignored) */
  dist: Record<string, number>;
  /** cells the player to move may step to (rastaSteps); [] once over */
  steps: number[];
  /** turns played */
  moves: number;
  /** the last turn: a step (from, to) or a wall */
  last: { seq: number; playerId: string; type: 'step' | 'wall'; from: number | null; to: number | null; wall: RastaWall | null; jump: boolean; auto: boolean } | null;
  winner: string | null;
  end: RastaEnd | null;
  places: Record<string, number>;
}

/** step the pawn (to: a cell from rastaSteps), or place a wall */
export type RastaMoveInput = { type: 'step'; to: number } | { type: 'wall'; r: number; c: number; o: 'h' | 'v' };

// ─── Ank Nishana (number target) ──────────────────────────────────────────────────────────

export const ANK_ROUNDS = 5;
/** numbers each round, the big ones and the small ones (1–10, twice each in the bag) */
export const ANK_COUNT = 6;
export const ANK_LARGE: readonly number[] = [25, 50, 75, 100];
export const ANK_SMALL: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
/** the target is always in this range and reachable */
export const ANK_TARGET_MIN = 101;
export const ANK_TARGET_MAX = 999;
/** steps an answer may have (6 numbers make at most 5) */
export const ANK_MAX_STEPS = 5;

export type AnkOp = '+' | '-' | '*' | '/';
/** one step: a and b index the values so far (0–5 the round's numbers, 6 + k step k's result); each value is used at most once */
export interface AnkStep {
  a: number;
  op: AnkOp;
  b: number;
}
/** why an answer was refused: an index that is unknown or used twice, a result below 0, a division that isn't whole (or by 0), too many steps */
export type AnkError = 'index' | 'negative' | 'fraction' | 'steps';

/** a step's result, or the error */
export function ankApply(x: number, op: AnkOp, y: number): number | AnkError {
  if (op === '+') return x + y;
  if (op === '*') return x * y;
  if (op === '-') return x - y < 0 ? 'negative' : x - y;
  return y === 0 || x % y !== 0 ? 'fraction' : x / y;
}

/** runs an answer: every value (the numbers, then each step's result) or the first error */
export function ankRun(nums: readonly number[], steps: readonly AnkStep[]): { values: number[]; error: AnkError | null } {
  const values = [...nums];
  if (steps.length > ANK_MAX_STEPS) return { values, error: 'steps' };
  const used = new Set<number>();
  for (const s of steps) {
    const ok = (i: number) => Number.isInteger(i) && i >= 0 && i < values.length && !used.has(i);
    if (!ok(s.a) || !ok(s.b) || s.a === s.b || !['+', '-', '*', '/'].includes(s.op)) return { values, error: 'index' };
    const v = ankApply(values[s.a], s.op, values[s.b]);
    if (typeof v !== 'number') return { values, error: v };
    used.add(s.a);
    used.add(s.b);
    values.push(v);
  }
  return { values, error: null };
}

/** points for an answer this far from the target: exact 10, within 5 → 7, within 10 → 5, else 0 (the first exact answer gets ANK_FIRST_BONUS more) */
export const ankPoints = (diff: number): number => (diff === 0 ? 10 : diff <= 5 ? 7 : diff <= 10 ? 5 : 0);
export const ANK_FIRST_BONUS = 1;

/** a step as players read it: "75 × 4 = 300" */
export function ankStepText(values: readonly number[], s: AnkStep): string {
  const sign = { '+': '+', '-': '−', '*': '×', '/': '÷' }[s.op];
  const v = ankApply(values[s.a], s.op, values[s.b]);
  return `${values[s.a]} ${sign} ${values[s.b]} = ${typeof v === 'number' ? v : '?'}`;
}

/** one player's locked answer: steps, the value they picked (index into the values), how far off, points and when (ms after the round started) */
export interface AnkAnswer {
  steps: AnkStep[];
  answer: number;
  value: number;
  diff: number;
  points: number;
  first: boolean;
  ms: number;
}

/** a finished round, shown to everyone */
export interface AnkReveal {
  round: number;
  nums: number[];
  target: number;
  /** every player's answer; null when they sent none */
  answers: Record<string, AnkAnswer | null>;
  /** a best solution from the solver (exact when one exists) and its value */
  best: AnkStep[];
  bestValue: number;
}

export interface AnkView {
  round: number;
  rounds: number;
  /** countdown before the numbers show, play, reveal of the round just played, over */
  phase: 'countdown' | 'play' | 'reveal' | 'over';
  /** round length (s, opts.time) */
  time: number;
  /** this round's numbers and target; [] and 0 during the countdown */
  nums: number[];
  target: number;
  /** play starts and ends (server time); reveal: the next countdown starts at nextAt, else null */
  startsAt: number;
  endsAt: number;
  nextAt: number | null;
  /** players in seat order */
  seats: string[];
  /** my locked answer this round (watchers: null) */
  mine: AnkAnswer | null;
  /** who has locked an answer this round (the answers stay hidden until the reveal) */
  locked: Record<string, boolean>;
  /** the round just finished (reveal and over), else null */
  reveal: AnkReveal | null;
  /** every finished round, oldest first (for the end screen) */
  history: AnkReveal[];
  /** totals over finished rounds, exact answers, and total answer time (ms; no answer counts the whole round) */
  scores: Record<string, number>;
  exacts: Record<string, number>;
  timeMs: Record<string, number>;
  winner: string | null;
  places: Record<string, number>;
  now: number;
}

/** lock my answer for this round: the steps and the index of the value I give (0–5 a number as it is, 6 + k a step's result) */
export type AnkMoveInput = { type: 'submit'; round: number; steps: AnkStep[]; answer: number };

// ─── Tapu (last island) ───────────────────────────────────────────────────────────────────

/** with this many players or more the island grows by TAPU_MANY_GROW tiles a side */
export const TAPU_MANY = 6;
export const TAPU_MANY_GROW = 2;

/** the island for opts.size (7 or 8) and the players: 6 or more get a bigger one */
export function tapuSizeOf(size: unknown, players: number): number {
  const picked = Number(size) === 8 ? 8 : 7;
  return players >= TAPU_MANY ? picked + TAPU_MANY_GROW : picked;
}

/** start cells by board size and players (index row * size + col): 2 the middles of the top and bottom rows, 3 two top corners and the bottom middle, 4 the corners clockwise from the top-left */
export function tapuStarts(size: number, players: number): number[] {
  const e = size - 1;
  const at = (r: number, c: number) => r * size + c;
  if (players <= 2) return [at(0, Math.floor(e / 2)), at(e, Math.ceil(e / 2))];
  if (players === 3) return [at(0, 0), at(0, e), at(e, Math.floor(size / 2))];
  if (players <= 4) return [at(0, 0), at(0, e), at(e, e), at(e, 0)];
  // 5 to 8: spread round a ring one tile in from the edge (its corners and middles clockwise from the top-left, a quarter turn apart)
  const m = Math.floor(e / 2);
  const ring = [at(1, 1), at(1, m), at(1, e - 1), at(m, e - 1), at(e - 1, e - 1), at(e - 1, e - m), at(e - 1, 1), at(e - m, 1)];
  return Array.from({ length: players }, (_, k) => ring[Math.floor((k * ring.length) / players)]);
}

/** where a piece at `at` may step: any of the 8 cells around it that still has a tile and no piece; pieces -1 are off the board */
export function tapuMoves(tiles: readonly boolean[], pieces: readonly number[], size: number, at: number): number[] {
  if (at < 0) return [];
  const r = Math.floor(at / size);
  const c = at % size;
  const out: number[] = [];
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const nr = r + dr;
      const nc = c + dc;
      if ((dr === 0 && dc === 0) || nr < 0 || nc < 0 || nr >= size || nc >= size) continue;
      const i = nr * size + nc;
      if (tiles[i] && !pieces.includes(i)) out.push(i);
    }
  }
  return out;
}

/** tiles that may be sunk: still there and no piece on them */
export const tapuSinkable = (tiles: readonly boolean[], pieces: readonly number[]): number[] => tiles.flatMap((t, i) => (t && !pieces.includes(i) ? [i] : []));

export interface TapuView {
  size: number;
  /** size × size, index row * size + col: true while the tile is there */
  tiles: boolean[];
  /** players in seat order; seat i plays PARTY_COLORS_8[i] */
  seats: string[];
  /** each seat's piece cell; -1 once out (its tile stays) */
  pieces: number[];
  /** who moved first; turns go round the seats from them */
  starter: string;
  turnId: string | null;
  /** move: step the piece; sink: remove one empty tile */
  step: 'move' | 'sink';
  /** cells the player to move may step to (move step); [] otherwise */
  steps: number[];
  /** players out, first out first (could not move, or left) */
  out: string[];
  /** turns played */
  moves: number;
  /** the last turn: the step and the tile sunk (null while it's still to come or when none was left) */
  last: { seq: number; playerId: string; from: number; to: number; sunk: number | null; auto: boolean } | null;
  winner: string | null;
  places: Record<string, number>;
}

/** step the piece, then sink a tile; turn does both at once (bots and timeouts) */
export type TapuMoveInput = { type: 'move'; to: number } | { type: 'sink'; at: number } | { type: 'turn'; to: number; sink: number };

// ─── Mind games: pile, row and grid games from game theory, plus Aaina Mahal and Khazana Khoj ──────────

/** who has moved last in a mind game (seat order), shared shape for the small math games */
export interface MindLast {
  seq: number;
  playerId: string;
  auto: boolean;
}

/**
 * How the 2-player mind games (Nim, Wythoff, Fibonacci Nim, Grundy Split, Staircase Nim, Domineering) seat more players.
 * duel: 2 players, as always. teams: 4 players with 2v2 on, seats 0 & 2 against 1 & 3; turns alternate the teams, so the
 * game stays two-sided; the side that can't move (misère Nim: whose player takes the last coin) loses. knockout: 3-4 players
 * without teams (pile games only): whoever makes the LAST MOVE of a round (takes the last coin, makes the last split) wins
 * that round and finishes in the best place still open (1st, then 2nd ...); the rest get a fresh deal with the same options
 * and play on; the one left at the end finishes last. Misère Nim (last coin loses) instead knocks out whoever takes the
 * last coin, in the worst place still open, and the last one in wins.
 */
export type MindFormat = 'duel' | 'teams' | 'knockout';
export interface MindSides {
  format: MindFormat;
  /** teams: the partners, [seats 0 & 2, seats 1 & 3]; otherwise null */
  teams: [string[], string[]] | null;
  /** players no longer playing, first first: knockout round winners who finished (or misère players knocked out) and anyone who left; `places` tells which */
  out: string[];
  /** players who left the game (they are in `out` too) */
  left: string[];
  /** knockout: deal number, 1 at the start and +1 each time someone is knocked out; 1 in the other formats */
  round: number;
  /** who won: the last one in, or both partners of the winning team (empty until the end) */
  winnerIds: string[];
}

/** Nim with a single pile: "Any" means up to this many, else the first take would be the whole pile */
export const NIM_ONE_PILE_TAKE = 3;

/** Nim, your rules: take 1 to maxTake coins (null: any number) from one pile; lastWins false = whoever takes the last coin loses */
export interface NimView extends MindSides {
  seats: string[];
  turnId: string | null;
  piles: number[];
  maxTake: number | null;
  lastWins: boolean;
  last: (MindLast & { pile: number; count: number }) | null;
  moves: number;
  winner: string | null;
  places: Record<string, number>;
}
export type NimMoveInput = { type: 'take'; pile: number; count: number };

/** Wythoff: two piles; take any number from one pile, or the same number from both; whoever takes the last coin wins */
export interface WythoffView extends MindSides {
  seats: string[];
  turnId: string | null;
  piles: [number, number];
  last: (MindLast & { from: 'a' | 'b' | 'both'; count: number }) | null;
  moves: number;
  winner: string | null;
  places: Record<string, number>;
}
export type WythoffMoveInput = { type: 'take'; from: 'a' | 'b' | 'both'; count: number };

/** Fibonacci Nim: one pile; the first take is 1 to coins - 1, after that 1 to twice the last take; whoever takes the last coin wins */
export interface FibNimView extends MindSides {
  seats: string[];
  turnId: string | null;
  coins: number;
  /** the most the player to move may take now */
  maxTake: number;
  /** the previous take (null before the first move) */
  lastTake: number | null;
  last: (MindLast & { count: number }) | null;
  moves: number;
  winner: string | null;
  places: Record<string, number>;
}
export type FibNimMoveInput = { type: 'take'; count: number };

/** Grundy's game: split one pile into two unequal piles; whoever can't split (only 1s and 2s left) loses */
export interface GrundyView extends MindSides {
  seats: string[];
  turnId: string | null;
  piles: number[];
  /** split: pile `pile` became [a, b] at that index */
  last: (MindLast & { pile: number; a: number; b: number }) | null;
  moves: number;
  winner: string | null;
  places: Record<string, number>;
}
/** take = the size of one new pile; the other is pile - take; they must differ */
export type GrundyMoveInput = { type: 'split'; pile: number; take: number };

/** Staircase Nim: steps[0] is step 1 (the lowest); move 1 or more coins from a step down one step (from step 1 they leave); whoever moves last wins */
export interface StaircaseView extends MindSides {
  seats: string[];
  turnId: string | null;
  steps: number[];
  /** coins that have left the stairs */
  ground: number;
  last: (MindLast & { step: number; count: number }) | null;
  moves: number;
  winner: string | null;
  places: Record<string, number>;
}
/** step is 1-based */
export type StaircaseMoveInput = { type: 'move'; step: number; count: number };

/** Coins in a row: take 1 (or up to takeMax) coins from either end in turns; the biggest total wins, ties share */
export interface CoinRowView {
  seats: string[];
  turnId: string | null;
  row: number[];
  takeMax: 1 | 2;
  totals: Record<string, number>;
  last: (MindLast & { end: 'left' | 'right'; values: number[] }) | null;
  moves: number;
  over: boolean;
  places: Record<string, number>;
}
export type CoinRowMoveInput = { type: 'take'; end: 'left' | 'right'; count: 1 | 2 };

/** Row of piles: take the first X piles from the left, 1 <= X <= 2M, then M = max(M, X); the most coins wins, ties share */
export interface StoneRowView {
  seats: string[];
  turnId: string | null;
  row: number[];
  m: number;
  /** min(2M, piles left) */
  maxTake: number;
  totals: Record<string, number>;
  last: (MindLast & { count: number; values: number[] }) | null;
  moves: number;
  over: boolean;
  places: Record<string, number>;
}
export type StoneRowMoveInput = { type: 'take'; count: number };

/** Chomp: a bar of rows x cols, the poison at row 0, col 0; eating a square eats everything right of and below it; whoever eats the poison loses */
export interface ChompView {
  seats: string[];
  turnId: string | null;
  rows: number;
  cols: number;
  /** squares left in each row, row 0 first (never increasing down the rows); widths[0] >= 1 until the poison is eaten */
  widths: number[];
  last: (MindLast & { row: number; col: number; eaten: number }) | null;
  moves: number;
  /** who ate the poison (or walked out last) */
  loser: string | null;
  over: boolean;
  places: Record<string, number>;
}
export type ChompMoveInput = { type: 'eat'; row: number; col: number };

/** Domineering L corner: the square of its 2x2 box left empty (0 top-left, 1 top-right, 2 bottom-right, 3 bottom-left) */
export type DomineeringCorner = 0 | 1 | 2 | 3;
/** one laid piece: a domino (2 cells) or an L corner (3 cells), by the seat that laid it, in laying order */
export interface DomineeringPiece {
  seat: number;
  cells: number[];
}

/** the 3 cells of an L corner whose 2x2 box has its top-left square at `cell`, or null when the box leaves the board (shared by the server and both apps) */
export function domineeringCornerCells(size: number, cell: number, corner: DomineeringCorner): number[] | null {
  const r = Math.floor(cell / size);
  const c = cell % size;
  if (!Number.isInteger(cell) || cell < 0 || r + 1 >= size || c + 1 >= size) return null;
  const box = [cell, cell + 1, cell + size + 1, cell + size];
  return box.filter((_, i) => i !== corner);
}

/** Domineering: one player lays dominoes down (vertical), the other across (horizontal); whoever can't lay one loses. With pieces 'corners' a player may instead lay a 3-square L corner, turned any way */
export interface DomineeringView extends MindSides {
  seats: string[];
  turnId: string | null;
  size: number;
  /** size * size cells, row-major: -1 empty, else the seat index (0-3) whose domino covers it */
  cells: number[];
  /** each player's direction; in teams both partners share their team's */
  roles: Record<string, 'down' | 'across'>;
  /** 'dominoes': only your own 1x2; 'corners': or an L corner, any way round */
  pieces: 'dominoes' | 'corners';
  /** 'own': each side lays its own way (roles); 'both': everyone may lay a domino down or across */
  lay: 'own' | 'both';
  /** every laid piece in order (draw from this, not from cells: corners make cells ambiguous) */
  laid: DomineeringPiece[];
  /** pieces each player could still lay right now (dominoes plus corners when on) */
  options: Record<string, number>;
  /** cell = the top (down) or left (across) square of the domino, or the top-left square of a corner's 2x2 box; corner null for a domino */
  last: (MindLast & { cell: number; dir: 'down' | 'across'; corner: DomineeringCorner | null }) | null;
  moves: number;
  winner: string | null;
  places: Record<string, number>;
}
/** place: dir is required when lay is 'both' (otherwise the mover's own way is used) */
export type DomineeringMoveInput = { type: 'place'; cell: number; dir?: 'down' | 'across' } | { type: 'corner'; cell: number; corner: DomineeringCorner };

// ─── Aaina Mahal (mirror palace) ─────────────────────────────────────────────────────

/** the board is AAINA_SIZE x AAINA_SIZE tiles: 0 plain, 1 '/', 2 '\' */
export const AAINA_SIZE = 7;
export type AainaTile = 0 | 1 | 2;
export type AainaSide = 'T' | 'R' | 'B' | 'L';
/** a slot just outside the board: the side and the row (L / R) or column (T / B) */
export interface AainaSlot {
  side: AainaSide;
  index: number;
}
/** rows and columns that can be pushed */
export const AAINA_PUSH_LINES = [1, 3, 5] as const;

/** a beam from a lantern: the points it passes (grid coordinates: cell centres are (col + 0.5, row + 0.5); the first and last lie just outside the board) and where it leaves */
export interface AainaBeam {
  points: [number, number][];
  exit: AainaSlot;
}

const aainaStart = (s: AainaSlot): { r: number; c: number; dr: number; dc: number } =>
  s.side === 'L' ? { r: s.index, c: 0, dr: 0, dc: 1 }
  : s.side === 'R' ? { r: s.index, c: AAINA_SIZE - 1, dr: 0, dc: -1 }
  : s.side === 'T' ? { r: 0, c: s.index, dr: 1, dc: 0 }
  : { r: AAINA_SIZE - 1, c: s.index, dr: -1, dc: 0 };

/** the point just outside the board at a slot */
export function aainaSlotPoint(s: AainaSlot): [number, number] {
  const n = AAINA_SIZE;
  return s.side === 'L' ? [-0.5, s.index + 0.5] : s.side === 'R' ? [n + 0.5, s.index + 0.5] : s.side === 'T' ? [s.index + 0.5, -0.5] : [s.index + 0.5, n + 0.5];
}

/** traces a lantern's beam: '/' turns (dr, dc) into (-dc, -dr), '\' into (dc, dr); it never loops on a 7 x 7 board of two-sided mirrors, but stops after 4 * cells steps anyway */
export function aainaTrace(tiles: readonly number[], from: AainaSlot): AainaBeam {
  const n = AAINA_SIZE;
  let { r, c, dr, dc } = aainaStart(from);
  const points: [number, number][] = [aainaSlotPoint(from)];
  for (let steps = 0; r >= 0 && r < n && c >= 0 && c < n && steps < 4 * n * n; steps++) {
    const t = tiles[r * n + c];
    if (t === 1 || t === 2) {
      points.push([c + 0.5, r + 0.5]);
      [dr, dc] = t === 1 ? [-dc, -dr] : [dc, dr];
    }
    r += dr;
    c += dc;
  }
  const exit: AainaSlot = r < 0 ? { side: 'T', index: c } : r >= n ? { side: 'B', index: c } : c < 0 ? { side: 'L', index: r } : { side: 'R', index: r };
  points.push(aainaSlotPoint(exit));
  return { points, exit };
}

/** pushes `tile` in at a slot on a push line: the line shifts one place away from that side; returns the new tiles and the tile pushed out (the next spare) */
export function aainaPush(tiles: readonly number[], at: AainaSlot, tile: AainaTile): { tiles: number[]; out: AainaTile } {
  const n = AAINA_SIZE;
  const next = [...tiles];
  const idx = (i: number) => (at.side === 'L' || at.side === 'R' ? at.index * n + i : i * n + at.index);
  const line = Array.from({ length: n }, (_, i) => tiles[idx(i)] as AainaTile);
  let out: AainaTile;
  let shifted: AainaTile[];
  if (at.side === 'L' || at.side === 'T') {
    out = line[n - 1];
    shifted = [tile, ...line.slice(0, n - 1)];
  } else {
    out = line[0];
    shifted = [...line.slice(1), tile];
  }
  shifted.forEach((t, i) => (next[idx(i)] = t));
  return { tiles: next, out };
}

/** the opposite end of a push line: pushing there next would undo the last push */
export const aainaOpposite = (s: AainaSlot): AainaSlot => ({ side: ({ T: 'B', B: 'T', L: 'R', R: 'L' } as const)[s.side], index: s.index });
export const sameAainaSlot = (a: AainaSlot | null, b: AainaSlot | null): boolean => !!a && !!b && a.side === b.side && a.index === b.index;

export interface AainaMural extends AainaSlot {
  value: 1 | 2 | 3;
}

/** Aaina Mahal: slide the spare mirror tile into a row or column; afterwards every lantern's beam that ends on a mural scores its value for that lantern's owner; most points after the last round wins */
export interface AainaView {
  seats: string[];
  turnId: string | null;
  /** AAINA_SIZE * AAINA_SIZE tiles, row-major */
  tiles: number[];
  /** the tile in hand for the player to move (they may flip a mirror before pushing) */
  spare: AainaTile;
  lanterns: Record<string, AainaSlot>;
  murals: AainaMural[];
  /** each player's beam on the board as it is now (traced with aainaTrace) */
  beams: Record<string, AainaBeam>;
  scores: Record<string, number>;
  /** players who left or were removed: no more turns or points (their lantern still shines) */
  out: string[];
  /** 1-based; a round is one push by every player */
  round: number;
  rounds: number;
  /** the slot nobody may push from now: the far end of the last push */
  blocked: AainaSlot | null;
  last: (MindLast & { at: AainaSlot; tile: AainaTile; gained: Record<string, number> }) | null;
  moves: number;
  over: boolean;
  places: Record<string, number>;
}
/** tile: the spare as it goes in (a mirror may be flipped: 1 <-> 2; a plain tile stays 0) */
export type AainaMoveInput = { type: 'push'; side: AainaSide; index: number; tile: AainaTile };

// ─── Khazana Khoj (treasure deduction) ─────────────────────────────────────────────

/** the map: KHAZANA_COLS x KHAZANA_ROWS hexes, pointy-top, odd rows shifted right half a hex; cell = row * KHAZANA_COLS + col */
export const KHAZANA_COLS = 10;
export const KHAZANA_ROWS = 8;
export type KhazanaTerrain = 'grass' | 'forest' | 'water' | 'desert' | 'hills';
export const KHAZANA_TERRAINS: readonly KhazanaTerrain[] = ['grass', 'forest', 'water', 'desert', 'hills'];
/** how far a jeep may drive in one turn, and how far from it you may ask or dig */
export const KHAZANA_DRIVE = 2;
export const KHAZANA_REACH = 2;

/** hex distance between two cells (odd-r offset layout) */
export function khazanaDist(a: number, b: number): number {
  const toCube = (cell: number) => {
    const row = Math.floor(cell / KHAZANA_COLS);
    const col = cell % KHAZANA_COLS;
    const x = col - (row - (row & 1)) / 2;
    return { x, z: row, y: -x - row };
  };
  const p = toCube(a);
  const q = toCube(b);
  return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y), Math.abs(p.z - q.z));
}

/** the map parts a Khazana tip reads */
export interface KhazanaMapParts {
  terrain: readonly KhazanaTerrain[];
  forts: readonly number[];
  halts: readonly number[];
  rail: readonly number[];
}

/** whether a tip allows the treasure on a cell: the ONE rule for the server and both apps (an unknown tip allows every cell) */
export function khazanaTipAllows(map: KhazanaMapParts, id: string, cell: number): boolean {
  const not = id.startsWith('not-');
  const [kind, a, b] = (not ? id.slice(4) : id).split(':');
  const within = (d: number, hit: (x: number) => boolean): boolean => {
    for (let x = 0; x < KHAZANA_COLS * KHAZANA_ROWS; x++) if (khazanaDist(cell, x) <= d && hit(x)) return true;
    return false;
  };
  let yes: boolean;
  if (kind === 'on') yes = map.terrain[cell] === a || map.terrain[cell] === b;
  else if (kind === 'near') yes = within(Number(b), (x) => map.terrain[x] === a);
  else if (kind === 'fort') yes = within(Number(a), (x) => map.forts.includes(x));
  else if (kind === 'halt') yes = within(Number(a), (x) => map.halts.includes(x));
  else if (kind === 'rail') yes = within(Number(a), (x) => map.rail.includes(x));
  else if (kind === 'half' && (a === 'north' || a === 'south')) yes = (Math.floor(cell / KHAZANA_COLS) < KHAZANA_ROWS / 2) === (a === 'north');
  else if (kind === 'half' && (a === 'west' || a === 'east')) yes = (cell % KHAZANA_COLS < KHAZANA_COLS / 2) === (a === 'west');
  else return true;
  return yes !== not;
}

/** whether a game's seats can be shared by two people (turn-based games only) */
export const pairsAllowed = (info: Pick<GameInfo, 'realtime'>): boolean => !info.realtime;

/** one secret tip a hunter holds: text is what players read; every tip the game can deal is listed in KhazanaView.tipPool */
export interface KhazanaTip {
  id: string;
  text: string;
}

export interface KhazanaMark {
  cell: number;
  playerId: string;
  /** yes: their tip allows the treasure here; no: it doesn't */
  kind: 'yes' | 'no';
}

/** Khazana Khoj: every hunter holds one secret tip; together the tips fit exactly one cell. Drive your jeep, ask rivals about cells near it (they answer truthfully with a yes disc or a no cube), and dig where you think the treasure is */
export interface KhazanaView {
  seats: string[];
  turnId: string | null;
  terrain: KhazanaTerrain[];
  forts: number[];
  halts: number[];
  /** cells the rail line runs through, in order */
  rail: number[];
  jeeps: Record<string, number>;
  marks: KhazanaMark[];
  /** every tip the game can deal, so players know what to reason about */
  tipPool: KhazanaTip[];
  /** this member's own tip (null for watchers before the end) */
  myTip: KhazanaTip | null;
  /** everyone's tips, once the game is over */
  tips: Record<string, KhazanaTip> | null;
  /** act: drive and ask or dig; leak: after a "no", the player to move places a no cube of their own where their tip rules the treasure out */
  step: 'act' | 'leak';
  /** players whose jeep is stuck after a failed dig: they miss their next turn */
  stuck: string[];
  /** opts.helper: cells still possible for this member given their own tip and every mark (null when the helper is off) */
  possible: number[] | null;
  /** the treasure cell, once found or once the game is over */
  treasure: number | null;
  last:
    | (MindLast & ({ type: 'ask'; cell: number; of: string; answer: 'yes' | 'no' } | { type: 'dig'; cell: number; found: boolean; stoppedBy: string | null } | { type: 'leak'; cell: number }))
    | null;
  moves: number;
  winner: string | null;
  over: boolean;
  places: Record<string, number>;
}
/** jeep: drive there first (within KHAZANA_DRIVE of the jeep); the cell must be within KHAZANA_REACH of the jeep after driving */
export type KhazanaMoveInput =
  | { type: 'ask'; cell: number; of: string; jeep?: number }
  | { type: 'dig'; cell: number; jeep?: number }
  | { type: 'leak'; cell: number };

// ─── Contest mind games (2–5 seats, from coding contests): shared pieces ───────────────────────
// Barsaat, Hadd, Hawa Ka Rukh, Jhoomar, Khota Sikka, Bandar Aaya!, Mirchi Maidan, Raat Bazaar, Hissa, Imli Daana, Dhoop Chhaon, Mela Maidan

/** a step every seat plays at once (lock-in games): who has locked, never what */
export interface LockStep {
  /** seats that have locked this step; a lock is final (a shared seat's first lock counts) */
  locked: string[];
  /** when the step resolves anyway; seats still choosing get a stand-in (server ms); null while no step is open */
  endsAt: number | null;
  /** server time when this view was made, so the app can line up its clock */
  now: number;
}

/** what every contest table shares */
export interface ContestTable {
  /** players in seat order; seat indexes in boards and arrays point into this */
  seats: string[];
  scores: Record<string, number>;
  /** players who left or were removed: no more moves or points */
  out: string[];
  /** steps played (lock-in steps and turns) */
  moves: number;
  over: boolean;
  /** everyone sharing the best result once over, else [] */
  winnerIds: string[];
  /** finishing places once over (ties share a place) */
  places: Record<string, number>;
  /** 2v2 (config.teams with exactly 4 players, contestTeams): the partners, [seats 0 & 2, seats 1 & 3]; null otherwise (missing from older servers) */
  teams?: [string[], string[]] | null;
  /** 2v2: each team's pooled score [seats 0 & 2, seats 1 & 3], live; `scores` then gives both partners their team's score; null otherwise */
  teamScores?: [number, number] | null;
  /** 2v2: what each player earned themselves (their part of the team's score); null otherwise and in games that only score a team (Hissa) */
  ownScores?: Record<string, number> | null;
}

// 2v2 in the contest games: the room seats a 2v2 table in slot order (A1, B1, A2, B2), so partners sit opposite: seats 0 & 2 against 1 & 3

/** 2v2 teams for a contest game: [seats 0 & 2, seats 1 & 3] with teams on and exactly 4 players, else null */
export function contestTeams(order: readonly string[], teams: boolean | undefined): [string[], string[]] | null {
  return teams && order.length === 4 ? [[order[0], order[2]], [order[1], order[3]]] : null;
}

/** 2v2: each seat index's team (0: seats 0 & 2, 1: seats 1 & 3), the `team` argument of the board helpers; null without teams */
export const contestTeamIndex = (teams: boolean | undefined, players: number): number[] | null => (teams && players === 4 ? [0, 1, 0, 1] : null);

/** 2v2: a seat index's partner (0 <-> 2, 1 <-> 3) */
export const contestMate = (seat: number): number => (seat + 2) % 4;

/** 2v2: numbers by seat index added up by team, [seats 0 + 2, seats 1 + 3] */
export const contestTeamSums = (bySeat: readonly number[]): [number, number] => [(bySeat[0] ?? 0) + (bySeat[2] ?? 0), (bySeat[1] ?? 0) + (bySeat[3] ?? 0)];

/** 2v2: numbers by player id added up by team */
export const contestTeamTotals = (byId: Readonly<Record<string, number>>, teams: readonly (readonly string[])[]): [number, number] => [
  teams[0].reduce((s, id) => s + (byId[id] ?? 0), 0),
  teams[1].reduce((s, id) => s + (byId[id] ?? 0), 0),
];

/**
 * 2v2 result. A team with someone still in beats a team with nobody left (a walk-out); otherwise the higher pooled score wins,
 * then the higher `tie` (Hadd: cells); equal on both: a tie. Winners: the winning team's players still in (a tie: everyone still in),
 * place 1; everyone else gets place 2, but `kicked` players get no place. `out`: everyone who left or was removed
 */
export function contestTeamResult(
  teams: readonly (readonly string[])[],
  teamScores: readonly [number, number],
  out: readonly string[],
  kicked: readonly string[] = [],
  tie: readonly [number, number] | null = null,
): { team: 0 | 1 | null; winnerIds: string[]; places: Record<string, number> } {
  const isIn = (id: string) => !out.includes(id);
  const alive = [teams[0].some(isIn), teams[1].some(isIn)];
  let team: 0 | 1 | null = null;
  if (alive[0] !== alive[1]) team = alive[0] ? 0 : 1;
  else {
    const d = teamScores[0] - teamScores[1] || (tie ? tie[0] - tie[1] : 0);
    team = d > 0 ? 0 : d < 0 ? 1 : null;
  }
  const winnerIds = (team === null ? [...teams[0], ...teams[1]] : [...teams[team]]).filter(isIn);
  const places: Record<string, number> = {};
  for (const id of [...teams[0], ...teams[1]]) if (!kicked.includes(id)) places[id] = winnerIds.includes(id) ? 1 : 2;
  return { team, winnerIds, places };
}

/** keys picked by more than one seat in one step: under the clash rule (AoC 2022 Day 23) every one of those picks bounces; -1 is ignored */
export function lockClashes(picks: readonly number[]): Set<number> {
  const seen = new Set<number>();
  const twice = new Set<number>();
  for (const k of picks) {
    if (k < 0) continue;
    if (seen.has(k)) twice.add(k);
    seen.add(k);
  }
  return twice;
}

/** a cell's 4 neighbours on a size x size board (up, left, right, down) */
export function gridNear4(size: number, i: number): number[] {
  const r = Math.floor(i / size);
  const c = i % size;
  const out: number[] = [];
  if (r > 0) out.push(i - size);
  if (c > 0) out.push(i - 1);
  if (c < size - 1) out.push(i + 1);
  if (r < size - 1) out.push(i + size);
  return out;
}

/** a cell's 8 neighbours on a size x size board, row by row */
export function gridNear8(size: number, i: number): number[] {
  const r = Math.floor(i / size);
  const c = i % size;
  const out: number[] = [];
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const nr = r + dr;
      const nc = c + dc;
      if ((dr || dc) && nr >= 0 && nc >= 0 && nr < size && nc < size) out.push(nr * size + nc);
    }
  }
  return out;
}

/** king-move distance between two cells of a size x size board */
export const gridKing = (size: number, a: number, b: number): number => Math.max(Math.abs(Math.floor(a / size) - Math.floor(b / size)), Math.abs((a % size) - (b % size)));

// ─── Barsaat (monsoon) ───────────────────────────────────────────────────────────────

/** nadi: Nadi Chor, squares draining to your coast score every round; baandh: Baandh, your fields score the water on them */
export type BarsaatMode = 'nadi' | 'baandh';
export const BARSAAT_MAX_HEIGHT = 9;
export const BARSAAT_LOCK_MS = 20_000;
/** Nadi Chor: board side (sea ring included) and island radius by players: about 80 land squares at 2–3, 110 at 4–5 */
export const BARSAAT_NADI_SIZE: Readonly<Record<number, number>> = { 2: 12, 3: 12, 4: 14, 5: 14 };
export const BARSAAT_NADI_RADIUS: Readonly<Record<number, number>> = { 2: 5, 3: 5, 4: 6, 5: 6 };
export const BARSAAT_NADI_ROUNDS: Readonly<Record<number, number>> = { 2: 10, 3: 10, 4: 8, 5: 8 };
/** a square changed this many times (every dig, pile or dam counts) turns to rock: no more changes */
export const BARSAAT_ROCK_AFTER = 3;
/** each player's one dam raises a square this much */
export const BARSAAT_DAM = 3;
/** Baandh: board side, fields each, rounds, blocks a round (last place gets one more), start heights 0–3 */
export const BARSAAT_BAANDH_SIZE: Readonly<Record<number, number>> = { 2: 6, 3: 7, 4: 8, 5: 8 };
export const BARSAAT_BAANDH_FIELDS: Readonly<Record<number, number>> = { 2: 3, 3: 3, 4: 3, 5: 2 };
export const BARSAAT_BAANDH_ROUNDS = 8;
export const BARSAAT_BAANDH_BLOCKS = 2;
export const BARSAAT_BAANDH_LAST_BLOCKS = 3;
export const BARSAAT_BAANDH_START_MAX = 3;
/** Baandh: the monsoon scores each field's water depth times mult after these rounds */
export const BARSAAT_BAANDH_MONSOONS: readonly { after: number; mult: number }[] = [{ after: 3, mult: 1 }, { after: 6, mult: 2 }, { after: 8, mult: 3 }];
/** how much each action changes a square's height (a Baandh block is a pile) */
export const BARSAAT_DELTA: Readonly<Record<'dig' | 'pile' | 'dam', number>> = { dig: -1, pile: 1, dam: BARSAAT_DAM };

/** Nadi Chor's island (no randomness): land squares, and whose coast each sea square is (seat index; two players own four arcs A-B-A-B) */
export function barsaatIsland(players: number): { size: number; land: boolean[]; coast: number[] } {
  const size = BARSAAT_NADI_SIZE[players] ?? 12;
  const rad = BARSAAT_NADI_RADIUS[players] ?? 5;
  const c0 = (size - 1) / 2;
  const arcs = players === 2 ? 4 : players;
  const land: boolean[] = [];
  const coast: number[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const isLand = Math.hypot(r - c0, c - c0) <= rad;
      land.push(isLand);
      const a = (Math.atan2(r - c0, c - c0) + Math.PI * 2.5) % (Math.PI * 2);
      coast.push(isLand ? -1 : Math.floor(a / ((Math.PI * 2) / arcs)) % players);
    }
  }
  return { size, land, coast };
}

/** Priority-Flood: the level each square's water fills to (a lake where level > height); sea (height < 0) and the board's edge drain at -1 */
export function barsaatLevels(height: readonly number[], size: number): number[] {
  const level = height.map(() => Infinity);
  const done = height.map(() => false);
  const buckets: number[][] = Array.from({ length: BARSAAT_MAX_HEIGHT + 2 }, () => []);
  const push = (i: number, l: number) => {
    if (l < level[i]) {
      level[i] = l;
      buckets[l + 1].push(i);
    }
  };
  for (let i = 0; i < height.length; i++) {
    const r = Math.floor(i / size);
    const c = i % size;
    if (height[i] < 0) push(i, -1);
    else if (r === 0 || c === 0 || r === size - 1 || c === size - 1) push(i, height[i]);
  }
  for (const q of buckets) {
    for (let k = 0; k < q.length; k++) {
      const i = q[k];
      if (done[i]) continue;
      done[i] = true;
      for (const j of gridNear4(size, i)) if (!done[j] && height[j] >= 0) push(j, Math.max(height[j], level[i]));
    }
  }
  return level;
}

/**
 * Nadi Chor's monsoon: how each land square's water splits between the coasts (by seat index).
 * Order squares by (level, steps across their flat to a lower edge); each square sends its water to the lowest-ordered
 * neighbours below it (sea: its coast's owner), equally low ones splitting it evenly. drained[seat] = points this monsoon.
 */
export function barsaatDrain(height: readonly number[], coast: readonly number[], size: number, players: number): { share: number[][]; drained: number[]; level: number[] } {
  const level = barsaatLevels(height, size);
  const n = height.length;
  const flat = new Array<number>(n).fill(0);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (height[i] < 0) continue;
    if (gridNear4(size, i).some((j) => level[j] < level[i])) {
      flat[i] = 1;
      queue.push(i);
    }
  }
  for (let k = 0; k < queue.length; k++) {
    const i = queue[k];
    for (const j of gridNear4(size, i)) {
      if (height[j] >= 0 && !flat[j] && level[j] === level[i]) {
        flat[j] = flat[i] + 1;
        queue.push(j);
      }
    }
  }
  const before = (a: number, b: number) => level[a] < level[b] || (level[a] === level[b] && flat[a] < flat[b]);
  const share: number[][] = height.map((h, i) => {
    const v = new Array<number>(players).fill(0);
    if (h < 0 && coast[i] >= 0) v[coast[i]] = 1;
    return v;
  });
  const order = queue.slice().sort((a, b) => level[a] - level[b] || flat[a] - flat[b]);
  const drained = new Array<number>(players).fill(0);
  for (const i of order) {
    const lower = gridNear4(size, i).filter((j) => before(j, i));
    const best = lower.filter((j) => !lower.some((k) => before(k, j)));
    for (const j of best) for (let p = 0; p < players; p++) share[i][p] += share[j][p] / best.length;
    for (let p = 0; p < players; p++) drained[p] += share[i][p];
  }
  return { share, drained, level };
}

/** Baandh: water standing on each seat's fields (sum of level - height over its fields), by seat index */
export function barsaatFieldWater(height: readonly number[], fields: readonly number[], size: number, players: number): number[] {
  const level = barsaatLevels(height, size);
  const out = new Array<number>(players).fill(0);
  fields.forEach((f, i) => {
    if (f >= 0) out[f] += level[i] - height[i];
  });
  return out;
}

/** one Nadi Chor action (one per seat per round; a dam once a game) */
export interface BarsaatAction {
  cell: number;
  act: 'dig' | 'pile' | 'dam';
}

/** Barsaat: everyone secretly reshapes one shared island each round, then the rain scores what the water does */
export interface BarsaatView extends ContestTable {
  mode: BarsaatMode;
  size: number;
  /** size * size heights 0–9, row-major; -1 for sea (Nadi Chor's ring round the island) */
  height: number[];
  /** Nadi Chor: the seat index whose coast each sea square is (-1 for land); Baandh: all -1 (the board's edge drains) */
  coast: number[];
  /** times each square has changed; rock once it reaches BARSAAT_ROCK_AFTER (Nadi Chor only) */
  changes: number[];
  /** the level each square fills to now (barsaatLevels): lake where level > height */
  level: number[];
  /** Nadi Chor: what each seat's coast drains now, by seat index (barsaatDrain); Baandh: water on each seat's fields now */
  draining: number[];
  /** Baandh: the seat index whose field each square is, -1 for none; Nadi Chor: all -1 */
  fields: number[];
  /** draft: Baandh's snake-order field draft (turnId picks); build: lock-in rounds */
  phase: 'draft' | 'build' | 'over';
  /** draft only: who picks a field now */
  turnId: string | null;
  /** 1-based round of the build phase */
  round: number;
  rounds: number;
  /** Nadi Chor: players who still have their dam */
  damLeft: string[];
  /** Baandh: blocks each player drops this round (last place gets BARSAAT_BAANDH_LAST_BLOCKS) */
  blocks: Record<string, number>;
  lock: LockStep;
  /** my locked choice this round (null until I lock): one Nadi Chor action, or my Baandh block cells */
  myLock: { action: BarsaatAction | null; blocks: number[] } | null;
  /** the last reveal: everyone's choices, what each seat gained, and whether a Baandh monsoon scored */
  last: { round: number; actions: Record<string, BarsaatAction | null>; blocks: Record<string, number[]>; gained: Record<string, number>; monsoon: boolean } | null;
}
/** lock: Nadi Chor sends action (cell on land, not rock; dam only while you have it); Baandh sends blocks (cells, as many as your blocks, repeats stack). field: Baandh's draft pick */
export type BarsaatMoveInput = { type: 'lock'; action?: BarsaatAction; blocks?: number[] } | { type: 'field'; cell: number };

// ─── Hadd (boundary; AtCoder AHC061 Multi-Player Territory Game) ───────────────────────────────

export const HADD_SIZE: Readonly<Record<number, number>> = { 2: 8, 3: 8, 4: 9, 5: 9 };
export const HADD_TURNS: Readonly<Record<number, number>> = { 2: 24, 3: 28, 4: 30, 5: 30 };
/** fence rings: a cell's level runs 1..HADD_MAX_LEVEL; cell values 1..HADD_MAX_VALUE (grain sacks) */
export const HADD_MAX_LEVEL = 3;
export const HADD_MAX_VALUE = 5;
export const HADD_LOCK_MS = 12_000;

/** each seat's starting cell (it starts owned at level 1); five players add a centre start whose 3 x 3 block is worth 1 a cell */
export function haddStarts(players: number): number[] {
  const size = HADD_SIZE[players] ?? 8;
  const rc: [number, number][] =
    players === 2 ? [[1, 1], [6, 6]]
    : players === 3 ? [[1, 1], [1, 6], [6, 3]]
    : players === 4 ? [[1, 1], [1, 7], [7, 1], [7, 7]]
    : [[1, 1], [1, 7], [7, 1], [7, 7], [4, 4]];
  return rc.map(([r, c]) => r * size + c);
}

/** cells a seat may pick: its own land connected (4 ways) to its piece, plus every cell one step outside that land; 2v2 (mate: the partner's seat index) counts the partner's land as its own */
export function haddReach(owner: readonly number[], size: number, piece: number, seat: number, mate = -1): number[] {
  if (piece < 0) return [];
  const land = new Set<number>([piece]);
  const q = [piece];
  for (let k = 0; k < q.length; k++) {
    for (const j of gridNear4(size, q[k])) {
      if (!land.has(j) && (owner[j] === seat || (mate >= 0 && owner[j] === mate))) {
        land.add(j);
        q.push(j);
      }
    }
  }
  const out = new Set<number>(q);
  for (const i of q) for (const j of gridNear4(size, i)) out.add(j);
  return [...out].sort((a, b) => a - b);
}

export type HaddResult = 'claim' | 'fortify' | 'move' | 'chip' | 'capture' | 'bounce' | 'blocked' | 'none';

/**
 * One Hadd turn, all at once (by seat index; pick -1 = none). Collisions first: seats that picked the same cell all bounce,
 * except that cell's owner. Then from the turn's start: empty -> claimed at level 1; own -> one level up (cap: just move);
 * a rival's cell with any piece on it -> blocked; else one level down, captured at zero (yours at level 1). The piece moves
 * onto claimed, fortified and captured cells; after a bounce, block or chip it stays where it was.
 * 2v2 (team: each seat index's team, contestTeamIndex): a partner's cell plays like your own (fortify, or just move at the cap;
 * it stays the partner's), so partners never chip or capture each other; the bounce rule is unchanged (only the cell's owner stays).
 */
export function haddResolve(owner: readonly number[], level: readonly number[], pos: readonly number[], picks: readonly number[], team: readonly number[] | null = null): { owner: number[]; level: number[]; pos: number[]; results: HaddResult[] } {
  const no = owner.slice();
  const nl = level.slice();
  const np = pos.slice();
  const count = new Map<number, number>();
  for (const t of picks) if (t >= 0) count.set(t, (count.get(t) ?? 0) + 1);
  const results = picks.map((t, s): HaddResult => {
    if (t < 0 || pos[s] < 0) return 'none';
    const o = owner[t];
    if ((count.get(t) ?? 0) > 1 && o !== s) return 'bounce';
    if (o === s || (team !== null && o >= 0 && team[o] === team[s])) {
      np[s] = t;
      if (level[t] >= HADD_MAX_LEVEL) return 'move';
      nl[t] = level[t] + 1;
      return 'fortify';
    }
    if (o < 0) {
      no[t] = s;
      nl[t] = 1;
      np[s] = t;
      return 'claim';
    }
    if (pos.includes(t)) return 'blocked';
    if (level[t] <= 1) {
      no[t] = s;
      nl[t] = 1;
      np[s] = t;
      return 'capture';
    }
    nl[t] = level[t] - 1;
    return 'chip';
  });
  return { owner: no, level: nl, pos: np, results };
}

/** each seat's score (value x level over its cells) and cell count (the tie-break), by seat index */
export function haddScores(owner: readonly number[], level: readonly number[], value: readonly number[], players: number): { score: number[]; cells: number[] } {
  const score = new Array<number>(players).fill(0);
  const cells = new Array<number>(players).fill(0);
  owner.forEach((o, i) => {
    if (o < 0) return;
    score[o] += value[i] * level[i];
    cells[o]++;
  });
  return { score, cells };
}

/** Hadd: one surveyor piece each; every turn everyone secretly picks one cell (haddReach) and all resolve together (haddResolve) */
export interface HaddView extends ContestTable {
  size: number;
  /** size * size cell values 1..5, mirrored so every start sees the same field */
  value: number[];
  /** owner seat index per cell, -1 empty */
  owner: number[];
  /** level per cell (0 when empty) */
  level: number[];
  /** each seat's piece cell, -1 once out */
  pos: number[];
  /** owned cells per player (ties on score go to more cells) */
  cells: Record<string, number>;
  /** 1-based turn */
  turn: number;
  turns: number;
  lock: LockStep;
  /** cells I may pick now (haddReach); [] for watchers */
  reach: number[];
  /** my locked cell this turn, null until I lock */
  myLock: number | null;
  /** the last reveal, for the hop animation */
  last: { turn: number; picks: Record<string, number>; results: Record<string, HaddResult> } | null;
}
export type HaddMoveInput = { type: 'lock'; cell: number };

// ─── Hawa Ka Rukh (which way the wind blows; Hash Code 2015 final) ──────────────────────────────

export const HAWA_ROWS = 8;
/** columns of the strip (it wraps east-west); every seat gets one identical sector of cols / players */
export const HAWA_COLS: Readonly<Record<number, number>> = { 2: 24, 3: 24, 4: 24, 5: 30 };
/** wind layers: 0 slow eddies (low), 1 cross-winds (middle), 2 the fast jet (high); balloons start at layer 1 */
export const HAWA_LAYERS = 3;
export const HAWA_BALLOONS: Readonly<Record<number, number>> = { 2: 3, 3: 2, 4: 2, 5: 2 };
export const HAWA_ROUNDS = 12;
/** from this round on the high jet blows the other way (shown on the timeline from the start) */
export const HAWA_SHIFT_ROUND = 7;
/** a village within this many cells (king moves, wrapping east-west) of a balloon can score */
export const HAWA_REACH = 2;
/** villages in each seat's sector, worth 1..HAWA_MAX_VALUE */
export const HAWA_VILLAGES = 4;
export const HAWA_MAX_VALUE = 3;
export const HAWA_LOCK_MS = 15_000;

/** the wind at a layer and cell for a round: [dx, dy] with |dx| <= 2, |dy| <= 1; the high jet's dx flips from HAWA_SHIFT_ROUND */
export function hawaWind(wind: readonly (readonly (readonly [number, number])[])[], layer: number, cell: number, round: number): [number, number] {
  const [dx, dy] = wind[layer][cell];
  return layer === 2 && round >= HAWA_SHIFT_ROUND ? [-dx, dy] : [dx, dy];
}

export interface HawaBalloon {
  seat: number;
  /** the balloon's number for its seat, 0-based */
  k: number;
  row: number;
  col: number;
  layer: number;
  /** blown off the north or south edge: back at home (layer 1) at the next reveal, no score until then */
  out: boolean;
  /** where it starts and relaunches */
  homeRow: number;
  homeCol: number;
}

/** where a balloon ends after a choice: change layer by d (kept to 0..2), then drift by that layer's wind at the cell it is on */
export function hawaStep(b: { row: number; col: number; layer: number }, d: number, wind: readonly (readonly (readonly [number, number])[])[], round: number, cols: number): { row: number; col: number; layer: number; lost: boolean } {
  const layer = Math.max(0, Math.min(HAWA_LAYERS - 1, b.layer + d));
  const [dx, dy] = hawaWind(wind, layer, b.row * cols + b.col, round);
  const row = b.row + dy;
  return { row, col: (((b.col + dx) % cols) + cols) % cols, layer, lost: row < 0 || row >= HAWA_ROWS };
}

/** who holds each village: the seat of the nearest balloon in reach (squared distance, wrapping), -1 none, -2 jammed (rivals tie); 2v2 (team: contestTeamIndex): partners never jam, a tie inside one team goes to its lower seat */
export function hawaHolders(villages: readonly { cell: number }[], balloons: readonly HawaBalloon[], cols: number, team: readonly number[] | null = null): number[] {
  return villages.map((v) => {
    const vr = Math.floor(v.cell / cols);
    const vc = v.cell % cols;
    let best = Infinity;
    const seats = new Set<number>();
    for (const b of balloons) {
      if (b.out) continue;
      const dx = Math.min(Math.abs(b.col - vc), cols - Math.abs(b.col - vc));
      const dy = Math.abs(b.row - vr);
      if (dx > HAWA_REACH || dy > HAWA_REACH) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) {
        best = d2;
        seats.clear();
      }
      if (d2 === best) seats.add(b.seat);
    }
    const tied = [...seats].sort((a, b) => a - b);
    if (team !== null && tied.length > 1 && tied.every((x) => team[x] === team[tied[0]])) return tied[0];
    return seats.size === 0 ? -1 : seats.size > 1 ? -2 : [...seats][0];
  });
}

/** Hawa Ka Rukh: each round set every balloon up, hold or down; the wind at its new layer carries it; villages score for the nearest balloon */
export interface HawaView extends ContestTable {
  rows: number;
  cols: number;
  /** sector width (cols / players): the wind and villages repeat once per sector */
  sector: number;
  /** wind[layer][row * cols + col] = [dx, dy] before the shift (read it with hawaWind) */
  wind: [number, number][][];
  /** cell = row * cols + col */
  villages: { cell: number; value: number }[];
  balloons: HawaBalloon[];
  /** 1-based */
  round: number;
  rounds: number;
  shiftRound: number;
  /** each village's holder after the last reveal (hawaHolders), for the rings */
  holders: number[];
  lock: LockStep;
  /** my seat's choices so far this round (-1 down, 0 hold, 1 up, by balloon k; a partner sees the other's sets); null for watchers */
  myDraft: number[] | null;
  /** my locked choices, null until I lock */
  myLock: number[] | null;
  /** the last reveal: choices by player, points gained, balloons blown off */
  last: { round: number; choices: Record<string, number[]>; gained: Record<string, number>; lost: { seat: number; k: number }[] } | null;
}
/** set: one balloon's choice (not locked; a partner may fly the other); lock: locks my seat, d (all balloons) overrides the sets */
export type HawaMoveInput = { type: 'set'; balloon: number; d: -1 | 0 | 1 } | { type: 'lock'; d?: (-1 | 0 | 1)[] };

// ─── Jhoomar (chandelier; partisan Hackenbush) ───────────────────────────────────────────────

/** bead lattice [cols, rows] and gold beads by players; the rest are split evenly (30 beads at 2–3, 42 at 4–5) */
export const JHOOMAR_GRID: Readonly<Record<number, [number, number]>> = { 2: [6, 5], 3: [6, 5], 4: [7, 6], 5: [7, 6] };
export const JHOOMAR_GOLD: Readonly<Record<number, number>> = { 2: 4, 3: 3, 4: 6, 5: 2 };
/** snips each (basket scoring) */
export const JHOOMAR_SNIPS: Readonly<Record<number, number>> = { 2: 8, 3: 7, 4: 6, 5: 6 };
/** a rival bead falling on your snip, a gold bead, each own bead still hanging at the end; lastcut: each cut */
export const JHOOMAR_RIVAL = 1;
export const JHOOMAR_GOLD_POINTS = 2;
export const JHOOMAR_HANGING = 1;
export const JHOOMAR_CUT = 1;

export interface JhoomarBead {
  /** row * cols + col on the lattice */
  cell: number;
  /** seat index, -1 for gold; 2v2: the team's colour instead (jhoomarColour: 0 seats 0 & 2, 1 seats 1 & 3) */
  owner: number;
  alive: boolean;
}
export interface JhoomarThread {
  /** bead index, -1 for the ceiling bar */
  a: number;
  b: number;
  alive: boolean;
}

/** which beads hang from the ceiling (through alive threads) if thread `cut` were snipped (-1: none) */
export function jhoomarHanging(beads: readonly JhoomarBead[], threads: readonly JhoomarThread[], cut = -1): boolean[] {
  const adj: number[][] = beads.map(() => []);
  const hang = beads.map(() => false);
  const q: number[] = [];
  threads.forEach((t, k) => {
    if (!t.alive || k === cut || !beads[t.b]?.alive) return;
    if (t.a < 0) {
      if (!hang[t.b]) {
        hang[t.b] = true;
        q.push(t.b);
      }
    } else if (beads[t.a]?.alive) {
      adj[t.a].push(t.b);
      adj[t.b].push(t.a);
    }
  });
  for (let k = 0; k < q.length; k++) {
    for (const j of adj[q[k]]) {
      if (!hang[j]) {
        hang[j] = true;
        q.push(j);
      }
    }
  }
  return hang;
}

/** alive beads that fall if thread `cut` is snipped */
export function jhoomarFalls(beads: readonly JhoomarBead[], threads: readonly JhoomarThread[], cut: number): number[] {
  const hang = jhoomarHanging(beads, threads, cut);
  return beads.flatMap((b, i) => (b.alive && !hang[i] ? [i] : []));
}

/** the bead colour (JhoomarBead.owner) a seat plays: its seat index; 2v2: its team (0 seats 0 & 2, 1 seats 1 & 3), one colour per team */
export const jhoomarColour = (seat: number, teams: boolean): number => (teams ? seat % 2 : seat);

/** threads a seat may snip: alive threads touching one of its alive beads (2v2: pass jhoomarColour, so either partner snips by the team's beads) */
export function jhoomarLegal(beads: readonly JhoomarBead[], threads: readonly JhoomarThread[], seat: number): number[] {
  const mine = (i: number) => i >= 0 && beads[i].alive && beads[i].owner === seat;
  return threads.flatMap((t, k) => (t.alive && (mine(t.a) || mine(t.b)) ? [k] : []));
}

/**
 * Jhoomar: turns in seat order (skipping players with no legal snip); snip a thread touching your bead; everything no longer
 * hanging falls: rival beads +1, gold +2 to your basket, your own are lost. Ends when snips run out or nobody can snip;
 * score = basket + each own bead still hanging. lastcut (2 players): no snip limit, +1 a cut, whoever cuts last wins
 */
export interface JhoomarView extends ContestTable {
  cols: number;
  rows: number;
  duel: 'score' | 'lastcut';
  beads: JhoomarBead[];
  threads: JhoomarThread[];
  turnId: string | null;
  /** snips left per player (lastcut: null, no limit) */
  snipsLeft: Record<string, number> | null;
  /** points from snips */
  basket: Record<string, number>;
  /** own beads still hanging; 2v2: the team's beads still hanging, the same for both partners (counted once in the team's score) */
  hanging: Record<string, number>;
  /** threads I may snip now ([] when it is not my turn) */
  legal: number[];
  last: (MindLast & { thread: number; fell: number[]; gained: number; lost: number }) | null;
}
export type JhoomarMoveInput = { type: 'snip'; thread: number };

// ─── Khota Sikka (counterfeit coin; 12-coin puzzle, IOI 2015 Scales) ────────────────────────────

/** jugaad: each forger may flip their coin's effect once; scales: two one-shot three-pan weighings each; both: both */
export type KhotaExpert = 'off' | 'jugaad' | 'scales' | 'both';
/** coins numbered 1..KHOTA_COINS */
export const KHOTA_COINS: Readonly<Record<number, number>> = { 2: 12, 3: 12, 4: 15, 5: 15 };
/** secret coin numbers dealt to each player (no two players share one); each forges one of them */
export const KHOTA_DEALT = 3;
/** weighings each (a three-pan weighing uses one of them) */
export const KHOTA_WEIGHINGS: Readonly<Record<number, number>> = { 2: 4, 3: 3, 4: 3, 5: 2 };
/** coins on each pan: 1..KHOTA_PAN_MAX, the same count on every pan */
export const KHOTA_PAN_MAX = 4;
export const KHOTA_SCALES_USES = 2;
/** a right claim (alone / shared), a wrong claim, each forgery never caught (to its forger) */
export const KHOTA_CATCH = 3;
export const KHOTA_CATCH_SHARED = 2;
export const KHOTA_WRONG = -1;
export const KHOTA_HIDDEN = 4;
export const KHOTA_FORGE_MS = 20_000;
export const KHOTA_CLAIM_MS = 8_000;

/** a forged coin: dir 1 heavy, -1 light */
export interface KhotaForgery {
  coin: number;
  dir: 1 | -1;
}

/** a two-pan reading: one notch toward a pan per heavy forgery on it, away per light one; > 0 the left pan is down (dirs already flipped by Jugaad) */
export function khotaReading(left: readonly number[], right: readonly number[], forgeries: readonly KhotaForgery[]): number {
  let r = 0;
  for (const f of forgeries) {
    if (left.includes(f.coin)) r += f.dir;
    if (right.includes(f.coin)) r -= f.dir;
  }
  return r;
}

/** a three-pan reading: each pan's weight is the sum of its forgeries' dirs; returns the pans holding the heaviest (or the middle) weight; all three = level */
export function khotaThreePan(pans: readonly (readonly number[])[], forgeries: readonly KhotaForgery[], ask: 'heaviest' | 'middle'): number[] {
  const w = pans.map((p) => forgeries.reduce((s, f) => s + (p.includes(f.coin) ? f.dir : 0), 0));
  const sorted = w.slice().sort((a, b) => a - b);
  const target = ask === 'heaviest' ? sorted[sorted.length - 1] : sorted[1];
  return w.flatMap((x, i) => (x === target ? [i] : []));
}

/** one public weighing; tilt: two pans and a reading; heaviest/middle: three pans and the pans named */
export interface KhotaWeighing {
  by: string;
  pans: number[][];
  ask: 'tilt' | 'heaviest' | 'middle';
  /** tilt: > 0 left pan down, < 0 right pan down, 0 level */
  reading: number;
  /** three pans: pan indexes named (all three: level) */
  result: number[];
  /** once over: players whose Jugaad flipped this weighing (null while playing) */
  flipped: string[] | null;
}

/** one claim as revealed after a claim window */
export interface KhotaClaim {
  by: string;
  coin: number;
  dir: 1 | -1;
  right: boolean;
  points: number;
}

/**
 * Khota Sikka: forge (lock-in: pick one of your dealt coins, heavy or light) -> turns: the weigher loads equal pans and weighs ->
 * claim window (lock-in: name one coin heavy or light, or pass) -> next weigher with weighings left. A caught coin turns face-up
 * and may not go on the pans again. Ends when weighings run out or every forgery is caught; hidden ones pay KHOTA_HIDDEN
 */
export interface KhotaSikkaView extends ContestTable {
  expert: KhotaExpert;
  coins: number;
  phase: 'forge' | 'weigh' | 'claim' | 'over';
  /** the weigher (weigh phase only) */
  turnId: string | null;
  weighsLeft: Record<string, number>;
  /** three-pan weighings left (scales or both; else 0) */
  scalesLeft: Record<string, number>;
  history: KhotaWeighing[];
  /** caught forgeries, face-up */
  caught: (KhotaForgery & { owner: string })[];
  /** the last claim window's claims (passes left out) */
  lastClaims: KhotaClaim[] | null;
  lock: LockStep;
  /** my dealt coin numbers ([] for watchers) */
  myDealt: number[];
  /** my forgery once forged */
  myForgery: KhotaForgery | null;
  /** my one Jugaad flip (off when the option is off); armed flips the next weighing my coin is on */
  myJugaad: 'off' | 'ready' | 'armed' | 'used';
  /** my locked forge or claim this step (claim null + locked = I passed) */
  myLock: { forge: KhotaForgery | null; claim: KhotaForgery | null } | null;
  /** everyone's forgeries once over */
  forgeries: Record<string, KhotaForgery> | null;
  /** 2v2: my partner's forgery once the forge step has resolved (partners see both forgeries); null before, otherwise and for watchers */
  partnerForgery?: KhotaForgery | null;
  /** 2v2: my partner's Jugaad, so their forgery reads right; null otherwise and for watchers */
  partnerJugaad?: 'off' | 'ready' | 'armed' | 'used' | null;
}
export type KhotaSikkaMoveInput =
  | { type: 'forge'; coin: number; dir: 1 | -1 }
  | { type: 'weigh'; left: number[]; right: number[] }
  | { type: 'scales'; pans: number[][]; ask: 'heaviest' | 'middle' }
  | { type: 'claim'; coin: number; dir: 1 | -1 }
  | { type: 'pass' }
  | { type: 'jugaad'; armed: boolean };

// ─── Bandar Aaya! (the monkeys are here; Code of Kutulu + ICPC WF 2011 Mummy Madness) ───────────

export const BANDAR_SIZE: Readonly<Record<number, number>> = { 2: 9, 3: 9, 4: 11, 5: 11 };
export const BANDAR_ROUNDS = 20;
/** monkeys start one more than the players; a new one after every BANDAR_GROW_EVERY rounds while below 2 per player */
export const BANDAR_GROW_EVERY = 4;
/** a catch snatches up to this many mangoes, scattered within BANDAR_SCATTER cells */
export const BANDAR_SNATCH = 3;
export const BANDAR_SCATTER = 2;
/** a banana pins monkeys within this many cells (king moves) for BANDAR_BANANA_ROUNDS monkey steps; one per kid */
export const BANDAR_BANANA_RADIUS = 4;
export const BANDAR_BANANA_ROUNDS = 2;
export const BANDAR_LOCK_MS = 12_000;
/** kid moves by index: up-left, up, up-right, left, stay, right, down-left, down, down-right ([dr, dc]) */
export const BANDAR_MOVES: readonly (readonly [number, number])[] = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 0], [0, 1], [1, -1], [1, 0], [1, 1]];
/** monkeys step one square straight (never diagonally), tried in this order: up, left, right, down */
export const BANDAR_MONKEY_STEPS: readonly (readonly [number, number])[] = [[-1, 0], [0, -1], [0, 1], [1, 0]];

/** the fixed courtyard: tree trunks, each seat's gate (kids start and respawn there), monkey homes (monkey j climbs back to homes[j % homes.length]) */
export function bandarYard(players: number): { size: number; trees: boolean[]; gates: number[]; homes: number[] } {
  const size = BANDAR_SIZE[players] ?? 9;
  const mid = (size - 1) / 2;
  const e = size - 1;
  const trees = new Array<boolean>(size * size).fill(false);
  const tr = size === 9 ? [[2, 2], [2, 6], [6, 2], [6, 6], [4, 4]] : [[2, 2], [2, 8], [8, 2], [8, 8], [5, 5], [5, 2], [5, 8]];
  for (const [r, c] of tr) trees[r * size + c] = true;
  const gates = [[e, mid], [0, mid], [mid, 0], [mid, e], [0, 0]].slice(0, players).map(([r, c]) => r * size + c);
  const homes = [[mid - 1, mid], [mid + 1, mid], [mid, mid - 1], [mid, mid + 1], [mid - 1, mid - 1], [mid + 1, mid + 1]].map(([r, c]) => r * size + c);
  return { size, trees, gates, homes };
}

/** where a kid's move lands, or -1 off the yard or into a tree */
export function bandarKidStep(size: number, trees: readonly boolean[], cell: number, move: number): number {
  const [dr, dc] = BANDAR_MOVES[move] ?? [0, 0];
  const r = Math.floor(cell / size) + dr;
  const c = (cell % size) + dc;
  if (r < 0 || c < 0 || r >= size || c >= size || trees[r * size + c]) return -1;
  return r * size + c;
}

const bandarDist = (size: number, a: number, b: number): number => Math.hypot(Math.floor(a / size) - Math.floor(b / size), (a % size) - (b % size));

/** the kid a monkey chases: nearest by straight-line distance; ties go to more mangoes (the leader), then the lower seat; -1 when none */
export function bandarTarget(size: number, monkey: number, kids: readonly { cell: number; mangoes: number }[]): number {
  let best = -1;
  let bd = Infinity;
  kids.forEach((k, i) => {
    if (k.cell < 0) return;
    const d = bandarDist(size, monkey, k.cell);
    if (d < bd - 1e-9 || (Math.abs(d - bd) < 1e-9 && k.mangoes > kids[best].mangoes)) {
      bd = d;
      best = i;
    }
  });
  return best;
}

/** a monkey's straight step toward a cell: the first of BANDAR_MONKEY_STEPS that gets strictly closest; none closer: it stays */
export function bandarMonkeyStep(size: number, trees: readonly boolean[], monkey: number, target: number): number {
  let to = monkey;
  let td = bandarDist(size, monkey, target);
  const r = Math.floor(monkey / size);
  const c = monkey % size;
  for (const [dr, dc] of BANDAR_MONKEY_STEPS) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr < 0 || nc < 0 || nr >= size || nc >= size || trees[nr * size + nc]) continue;
    const d = bandarDist(size, nr * size + nc, target);
    if (d < td - 1e-9) {
      td = d;
      to = nr * size + nc;
    }
  }
  return to;
}

export interface BandarKid {
  cell: number;
  mangoes: number;
  /** still has the banana */
  banana: boolean;
}
export interface BandarMonkey {
  cell: number;
  home: number;
  /** monkey steps it still sits out (banana) */
  pinned: number;
}

/** each monkey's next cell for kids' cells after their moves (by seat, -1 none); kids standing on a monkey are caught and not chased; pinned monkeys stay */
export function bandarPreview(size: number, trees: readonly boolean[], monkeys: readonly BandarMonkey[], kids: readonly { cell: number; mangoes: number }[]): number[] {
  const chase = kids.map((k) => ({ cell: monkeys.some((m) => m.cell === k.cell) ? -1 : k.cell, mangoes: k.mangoes }));
  return monkeys.map((m) => {
    if (m.pinned > 0) return m.cell;
    const t = bandarTarget(size, m.cell, chase);
    return t < 0 ? m.cell : bandarMonkeyStep(size, trees, m.cell, chase[t].cell);
  });
}

/**
 * Bandar Aaya!: everyone locks one of nine moves (and maybe throws the banana); then: bananas pin, kids move, a kid stepping onto
 * a monkey is caught, unpinned monkeys step (bandarPreview), monkeys sharing a square squabble (all but the lowest index climb
 * home), a monkey on a kid catches it and climbs home, uncaught kids take the mango they stand on (two kids on one: nobody).
 * A caught kid loses up to BANDAR_SNATCH mangoes (scattered) and restarts at its gate. Most mangoes after BANDAR_ROUNDS wins
 */
export interface BandarView extends ContestTable {
  size: number;
  trees: boolean[];
  /** each seat's gate */
  gates: number[];
  homes: number[];
  /** by seat index */
  kids: BandarKid[];
  monkeys: BandarMonkey[];
  /** cells holding a mango */
  mangoes: number[];
  /** 1-based */
  round: number;
  rounds: number;
  lock: LockStep;
  /** my locked move, null until I lock */
  myLock: { move: number; banana: boolean } | null;
  /** the last reveal: moves, bananas thrown, mangoes picked and lost, squabbles, whether a monkey joined */
  last: { round: number; moves: Record<string, number>; bananas: string[]; picked: Record<string, number>; caught: Record<string, number>; squabbles: number; newMonkey: boolean } | null;
}
/** move: index into BANDAR_MOVES (must land in the yard, not on a tree); banana: throw it this round (once a game) */
export type BandarMoveInput = { type: 'lock'; move: number; banana?: boolean };

// ─── Mirchi Maidan (chilli field; Minesweeper + CodinGame Unleash the Geek) ─────────────────────

export const MIRCHI_SIZE: Readonly<Record<number, number>> = { 2: 8, 3: 9, 4: 10, 5: 10 };
export const MIRCHI_DIGGERS: Readonly<Record<number, number>> = { 2: 3, 3: 2, 4: 2, 5: 2 };
/** chillies each player plants at the start, neutral ones the server adds, gold cells (crop x3, never a chilli) */
export const MIRCHI_PLANT: Readonly<Record<number, number>> = { 2: 5, 3: 4, 4: 4, 5: 3 };
export const MIRCHI_NEUTRAL: Readonly<Record<number, number>> = { 2: 3, 3: 4, 4: 4, 5: 5 };
export const MIRCHI_GOLD: Readonly<Record<number, number>> = { 2: 4, 3: 5, 4: 6, 5: 6 };
export const MIRCHI_ROUNDS = 25;
/** a digger walks up to this many king steps over open cells */
export const MIRCHI_STEPS = 2;
/** baskets a digger can carry; a safe dig yields 1 (gold MIRCHI_GOLD_YIELD), extra is lost */
export const MIRCHI_CARRY = 3;
export const MIRCHI_GOLD_YIELD = 3;
/** a digger burnt on a rival's chilli pays its planter this */
export const MIRCHI_BURN_PAY = 2;
/** spare chillies each player may pick up on the home row during the game */
export const MIRCHI_SPARES = 2;
export const MIRCHI_PLANT_MS = 20_000;
export const MIRCHI_LOCK_MS = 15_000;
/** open[] codes: closed, and a burnt chilli (revealed, blocks walking) */
export const MIRCHI_CLOSED = -1;
export const MIRCHI_BURNT = -2;

/** the field's fixed parts: the home row (bottom row, open, never a chilli), the open 3 x 3 centre, each seat's digger starts spread along the home row */
export function mirchiField(players: number): { size: number; homeRow: number; centre: number[]; starts: number[][] } {
  const size = MIRCHI_SIZE[players] ?? 8;
  const per = MIRCHI_DIGGERS[players] ?? 2;
  const mid = Math.floor(size / 2);
  const centre: number[] = [];
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) centre.push((mid + dr) * size + mid + dc);
  const total = players * per;
  const starts = Array.from({ length: players }, (_, s) => Array.from({ length: per }, (_, k) => (size - 1) * size + Math.floor(((k * players + s + 0.5) * size) / total)));
  return { size, homeRow: size - 1, centre, starts };
}

/** cells a digger can walk to: up to `steps` king moves, every cell on the way open (open[i] >= 0) */
export function mirchiReach(size: number, open: readonly number[], from: number, steps = MIRCHI_STEPS): number[] {
  const dist = new Map<number, number>([[from, 0]]);
  const q = [from];
  for (let k = 0; k < q.length; k++) {
    const d = dist.get(q[k])!;
    if (d >= steps) continue;
    for (const j of gridNear8(size, q[k])) {
      if (open[j] >= 0 && !dist.has(j)) {
        dist.set(j, d + 1);
        q.push(j);
      }
    }
  }
  return q.slice(1).sort((a, b) => a - b);
}

/** one digger's order for a round; pickup (on the home row, while holding none) and plant (a held chilli into a closed, non-gold neighbour) show to rivals as wait */
export type MirchiOrder = { kind: 'wait' } | { kind: 'walk'; to: number } | { kind: 'dig'; cell: number } | { kind: 'pickup' } | { kind: 'plant'; cell: number } | { kind: 'sniff' };

export interface MirchiDigger {
  seat: number;
  k: number;
  cell: number;
  /** baskets carried (score once on the home row) */
  carry: number;
  /** its start cell on the home row; a burnt digger is sent back here */
  home: number;
}

/**
 * Mirchi Maidan: plant (lock-in: MIRCHI_PLANT closed cells each, not home row, centre or gold; two players on one cell: both
 * moved to random cells), then MIRCHI_ROUNDS lock-in rounds, one order per digger. Resolve: plants and pickups, then digs
 * (several on one cell all count), then walks. A safe dig opens the cell with its number (a 0 opens its neighbours too, not
 * gold cells; only the dug cell yields). A chilli burns the digger: its baskets drop on its cell, the cell turns MIRCHI_BURNT,
 * the digger goes home, a rival planter gets MIRCHI_BURN_PAY. Walking onto dropped baskets picks them up (to MIRCHI_CARRY);
 * ending on the home row banks all baskets. A number shows the chillies around when the cell opened (later plants don't change it).
 * Sniff (once a game): the owner alone learns which closed neighbours hide chillies
 */
export interface MirchiView extends ContestTable {
  size: number;
  homeRow: number;
  phase: 'plant' | 'play' | 'over';
  /** per cell: MIRCHI_CLOSED, MIRCHI_BURNT, or the number shown (0–8) */
  open: number[];
  /** gold cells (crop x3), shown from the start */
  gold: boolean[];
  /** burnt chillies: cell and planter seat (-1 neutral) */
  burnt: { cell: number; planter: number }[];
  /** baskets lying where a burnt digger dropped them */
  dropped: { cell: number; baskets: number }[];
  diggers: MirchiDigger[];
  /** players who still have their sniff */
  sniffLeft: string[];
  /** 1-based round of the play phase */
  round: number;
  rounds: number;
  lock: LockStep;
  /** my live chillies (planted at the start or later) */
  myChillies: number[];
  /** by my digger k: holds a spare chilli */
  myHolding: boolean[];
  mySpares: number;
  /** closed cells my sniff read: chilli or not */
  mySniffed: { cell: number; chilli: boolean }[];
  /** 2v2: my partner's live chillies once the plant phase is over (partners see both plantings); null otherwise and for watchers */
  partnerChillies?: number[] | null;
  /** my seat's orders so far this round by digger k (a partner sees the other's), null for watchers */
  myDraft: MirchiOrder[] | null;
  myLock: MirchiOrder[] | null;
  /** the last reveal: public orders by player and digger (pickup and plant shown as wait), burns, baskets banked */
  last: { round: number; orders: Record<string, MirchiOrder[]>; burns: { seat: number; k: number; cell: number; planter: number }[]; banked: Record<string, number> } | null;
}
/** plant: the opening plant (exactly MIRCHI_PLANT cells); set: one digger's order (not locked); lock: locks my seat, orders (all diggers) override the sets */
export type MirchiMoveInput = { type: 'plant'; cells: number[] } | { type: 'set'; digger: number; order: MirchiOrder } | { type: 'lock'; orders?: MirchiOrder[] };

// ─── Raat Bazaar (night market; Advent of Code 2022 Day 16) ─────────────────────────────────────

export const RAAT_MINUTES = 20;
export const RAAT_RUNNERS = 2;
export const RAAT_STALLS: Readonly<Record<number, number>> = { 2: 10, 3: 12, 4: 14, 5: 14 };
export const RAAT_JUNCTIONS: Readonly<Record<number, number>> = { 2: 14, 3: 16, 4: 16, 5: 18 };
/** stall rates run RAAT_MIN_RATE..RAAT_MAX_RATE; big stalls kept apart */
export const RAAT_MIN_RATE = 2;
export const RAAT_MAX_RATE = 9;
/** each minute is a lock-in this long */
export const RAAT_LOCK_MS = 4_000;
/** advanced: setup stalls (about a third) take this many minutes of work and pay RAAT_SETUP_MULT times */
export const RAAT_SETUP_MINUTES = 2;
export const RAAT_SETUP_MULT = 2;

/** what a stall opened at a minute (1..RAAT_MINUTES) pays in all: rate x minutes left (a rate-7 stall at minute 4 pays 112); shared openers split it, rounding down */
export const raatPay = (rate: number, minute: number, setup: boolean): number => rate * (setup ? RAAT_SETUP_MULT : 1) * Math.max(0, RAAT_MINUTES - minute);

/** lane counts between every two junctions (Floyd-Warshall; each lane takes a minute) */
export function raatDistances(nodes: number, lanes: readonly (readonly [number, number])[]): number[][] {
  const d = Array.from({ length: nodes }, (_, i) => Array.from({ length: nodes }, (_, j) => (i === j ? 0 : Infinity)));
  for (const [a, b] of lanes) {
    d[a][b] = 1;
    d[b][a] = 1;
  }
  for (let k = 0; k < nodes; k++) for (let i = 0; i < nodes; i++) for (let j = 0; j < nodes; j++) if (d[i][k] + d[k][j] < d[i][j]) d[i][j] = d[i][k] + d[k][j];
  return d;
}

/** a runner's next junction toward `to`: the lowest-numbered neighbour one lane closer (from itself when there or no way) */
export function raatNextHop(dist: readonly (readonly number[])[], lanes: readonly (readonly [number, number])[], from: number, to: number): number {
  let best = from;
  for (const [a, b] of lanes) {
    const n = a === from ? b : b === from ? a : -1;
    if (n >= 0 && dist[n][to] === dist[from][to] - 1 && (best === from || n < best)) best = n;
  }
  return best;
}

/** a junction, drawn at x, y in 0..1 */
export interface RaatNode {
  x: number;
  y: number;
}
export interface RaatStall {
  node: number;
  rate: number;
  /** advanced: takes RAAT_SETUP_MINUTES and pays double */
  setup: boolean;
  /** seat indexes that opened it (several: split); [] while closed */
  openedBy: number[];
  minute: number | null;
  /** what each opener got; 2v2: what each opening team got (the pay splits between teams, not partners) */
  paid: number;
}
export interface RaatRunner {
  seat: number;
  k: number;
  node: number;
  /** minutes of setup work done at its junction's stall (resets when it walks) */
  work: number;
}

/**
 * Raat Bazaar: two runners each walk a shared market for RAAT_MINUTES; each minute (a lock-in) every runner with an order walks
 * one lane toward it (raatNextHop) or, standing on its unopened stall, opens it (setup stalls: works a minute, opens on the last).
 * A stall opened pays raatPay to its opener; seats opening one stall in the same minute split it. Orders to an opened stall
 * clear. A seat whose runners all hold live orders counts as locked (orders may still change until the minute resolves).
 * A market ends at minute RAAT_MINUTES or when every stall is open; markets (1 or 3) each use a new map, scores add up
 */
export interface RaatBazaarView extends ContestTable {
  advanced: boolean;
  /** 1-based market of `markets` */
  market: number;
  markets: number;
  nodes: RaatNode[];
  lanes: [number, number][];
  stalls: RaatStall[];
  /** each seat's start junction */
  gates: number[];
  runners: RaatRunner[];
  /** minutes played this market (0..RAAT_MINUTES) */
  minute: number;
  minutes: number;
  lock: LockStep;
  /** my runners' orders (target junction or null), by k; null for watchers. Rivals' orders stay secret */
  myOrders: (number | null)[] | null;
  /** the last minute's openings */
  last: { market: number; minute: number; opened: { stall: number; seats: string[]; each: number }[] } | null;
}
/** order: send a runner toward a junction (null: stop; its own junction: open the stall there); lock: I'm done this minute */
export type RaatBazaarMoveInput = { type: 'order'; runner: number; node: number | null } | { type: 'lock' };

// ─── Hissa (share; divide and choose) ─────────────────────────────────────────────────────────

export const HISSA_TILES: Readonly<Record<number, number>> = { 2: 7, 3: 9, 4: 12, 5: 15 };
/** rounds; the cutter rotates in seat order from the starter (2: 3 cuts each, 3: 2 each, 4–5: 1 each) */
export const HISSA_ROUNDS: Readonly<Record<number, number>> = { 2: 6, 3: 6, 4: 4, 5: 5 };
export const HISSA_GOODS: readonly { id: string; name: string; emoji: string }[] = [
  { id: 'mango', name: 'Mango', emoji: '🥭' },
  { id: 'chilli', name: 'Chilli', emoji: '🌶️' },
  { id: 'onion', name: 'Onion', emoji: '🧅' },
  { id: 'coconut', name: 'Coconut', emoji: '🥥' },
  { id: 'banana', name: 'Banana', emoji: '🍌' },
];
/** most baskets of a good, second most, each spoiled tile */
export const HISSA_FIRST = 6;
export const HISSA_SECOND = 3;
export const HISSA_SPOILED = -2;
/** about this share of tiles come spoiled */
export const HISSA_SPOILED_RATE = 0.13;
export const HISSA_CUT_MS = 45_000;

/** good: index into HISSA_GOODS, -1 spoiled; baskets 1..3 (0 when spoiled) */
export interface HissaTile {
  good: number;
  baskets: number;
}

/** knives sit in gaps (gap g is between tile g and g + 1); the pieces they make, as tile indexes, left to right */
export function hissaPieces(tiles: number, knives: readonly number[]): number[][] {
  const cuts = [...new Set(knives)].filter((g) => g >= 0 && g < tiles - 1).sort((a, b) => a - b);
  const out: number[][] = [];
  let start = 0;
  for (const g of [...cuts, tiles - 1]) {
    out.push(Array.from({ length: g - start + 1 }, (_, i) => start + i));
    start = g + 1;
  }
  return out;
}

/** what each seat holds: [baskets of each of the 5 goods..., spoiled tiles] after adding these tiles */
export function hissaAdd(have: readonly number[], tiles: readonly HissaTile[]): number[] {
  const out = have.slice();
  for (const t of tiles) {
    if (t.good < 0) out[5]++;
    else out[t.good] += t.baskets;
  }
  return out;
}

/** 2v2 pooled baskets: each team's holdings added up, [seats 0 + 2, seats 1 + 3]; score them with hissaScores (one score per team) */
export function hissaPool(have: readonly (readonly number[])[]): [number[], number[]] {
  const add = (a: readonly number[] = [], b: readonly number[] = []) => Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? 0) + (b[i] ?? 0));
  return [add(have[0], have[2]), add(have[1], have[3])];
}

/** scores by seat: per good, everyone with the most baskets (> 0) gets HISSA_FIRST, everyone with the next value below it (> 0) HISSA_SECOND; HISSA_SPOILED a spoiled tile */
export function hissaScores(have: readonly (readonly number[])[]): number[] {
  return have.map((h) => {
    let s = HISSA_SPOILED * (h[5] ?? 0);
    for (let g = 0; g < HISSA_GOODS.length; g++) {
      const vals = have.map((x) => x[g]);
      const top = Math.max(...vals);
      if (top <= 0) continue;
      const second = Math.max(0, ...vals.filter((v) => v < top));
      if (h[g] === top) s += HISSA_FIRST;
      else if (second > 0 && h[g] === second) s += HISSA_SECOND;
    }
    return s;
  });
}

/**
 * Hissa: each round a new strip; the cutter (turn) cuts it into one piece per player (strip: players - 1 knives in distinct gaps;
 * free: any split into non-empty piles), then each other player in seat order from the cutter's left takes one piece (turns),
 * and the cutter keeps the last. Scores (hissaScores) are live and final after the last round
 */
export interface HissaView extends ContestTable {
  split: 'strip' | 'free';
  /** 1-based */
  round: number;
  rounds: number;
  tiles: HissaTile[];
  phase: 'cut' | 'choose' | 'over';
  cutter: string;
  turnId: string | null;
  /** this round's pieces (tile indexes) once cut, else null */
  pieces: number[][] | null;
  /** who took each piece (player id), null while free */
  taken: (string | null)[];
  /** [5 goods' baskets..., spoiled tiles] per player */
  have: Record<string, number[]>;
  /** 2v2: each team's pooled holdings (hissaPool), [seats 0 & 2, seats 1 & 3]; null otherwise */
  teamHave?: [number[], number[]] | null;
  last: (MindLast & { type: 'cut' | 'take'; piece: number | null }) | null;
}
/** cut: strip mode knives (gap indexes); split: free mode piles (tile indexes, every tile once); take: a free piece's index */
export type HissaMoveInput = { type: 'cut'; knives: number[] } | { type: 'split'; pieces: number[][] } | { type: 'take'; piece: number };

// ─── Imli Daana (tamarind seed; IOI 2001 Ioiwari) ──────────────────────────────────────────────

/** [pits, seeds] by players; every pit starts with IMLI_DEAL_MIN..IMLI_DEAL_MAX seeds */
export const IMLI_SETUP: Readonly<Record<number, [number, number]>> = { 2: [7, 20], 3: [9, 27], 4: [10, 32], 5: [12, 40] };
export const IMLI_DEAL_MIN = 2;
export const IMLI_DEAL_MAX = 4;
/** a pit this full takes no more: the seed goes to the sower's bank (a toll) */
export const IMLI_FULL = 5;

/**
 * Sowing pit `from` clockwise (increasing index, wrapping): while more than one seed is in hand, a pit holding IMLI_FULL pays the
 * seed to the sower instead. The last seed captures a pit holding 1..4 (those seeds + itself, plus the kitty); landing on 0 or
 * IMLI_FULL it strays: to the rival's bank with two players, into the kitty with more
 */
export function imliSow(pits: readonly number[], from: number, players: number, kitty: number): { pits: number[]; toMover: number; toRival: number; kitty: number; land: number; toll: number; capture: number; stray: boolean } {
  const p = pits.slice();
  const n = p.length;
  let hand = p[from];
  p[from] = 0;
  let pos = from;
  let toll = 0;
  while (hand > 1) {
    pos = (pos + 1) % n;
    if (p[pos] >= IMLI_FULL) toll++;
    else p[pos]++;
    hand--;
  }
  pos = (pos + 1) % n;
  const before = p[pos];
  if (hand === 1 && before >= 1 && before < IMLI_FULL) {
    p[pos] = 0;
    return { pits: p, toMover: toll + before + 1 + kitty, toRival: 0, kitty: 0, land: pos, toll, capture: before + 1, stray: false };
  }
  const two = players === 2;
  return { pits: p, toMover: toll, toRival: two ? 1 : 0, kitty: two ? kitty : kitty + 1, land: pos, toll, capture: 0, stray: true };
}

/**
 * Imli Daana: turns in seat order from this game's first mover; sow any non-empty pit (imliSow). A game ends when the ring is
 * empty (the kitty left is lost). match: one game per player, the first mover rotating; banks add up across games
 */
export interface ImliView extends ContestTable {
  /** seeds per pit, clockwise */
  pits: number[];
  /** this game's banks */
  banks: Record<string, number>;
  kitty: number;
  /** 1-based game of `games` (scores = banks of every game so far) */
  game: number;
  games: number;
  firstId: string;
  turnId: string | null;
  last: (MindLast & { from: number; land: number; toll: number; capture: number; stray: boolean; kittyWon: number }) | null;
}
export type ImliMoveInput = { type: 'sow'; pit: number };

// ─── Dhoop Chhaon (sun and shade; CodinGame Spring Challenge 2021, re-designed) ─────────────────

export const DHOOP_SIZE: Readonly<Record<number, number>> = { 2: 7, 3: 7, 4: 8, 5: 8 };
/** 4 days of 3 phases (morning, noon, evening) */
export const DHOOP_PHASES = 12;
export const DHOOP_PHASE_NAMES = ['Morning', 'Noon', 'Evening'] as const;
/** where shadows fall each phase ([dr, dc]): morning west, noon north, evening east */
export const DHOOP_SHADOW: readonly (readonly [number, number])[] = [[0, -1], [-1, 0], [0, 1]];
/** heights: 0 pole, 1 panel, 2 array, 3 tower */
export const DHOOP_KINDS = ['pole', 'panel', 'array', 'tower'] as const;
export const DHOOP_MAX_HEIGHT = 3;
/** growing to height h costs DHOOP_GROW_BASE[h] + your pieces already at h; planting a pole costs your poles; selling a tower costs DHOOP_SELL_COST */
export const DHOOP_GROW_BASE: readonly number[] = [0, 1, 3, 7];
export const DHOOP_SELL_COST = 4;
/** the grid tariff a sale scores, dropping 1 per sale (never below 0); centre cells add DHOOP_CENTRE_BONUS */
export const DHOOP_TARIFF = 20;
export const DHOOP_CENTRE_BONUS = 2;
/** actions per phase (distinct cells, paid from sunshine in order) */
export const DHOOP_ACTIONS = 2;
/** a pole may go on an empty cell this close (king moves) to one of your pieces */
export const DHOOP_PLANT_RANGE = 2;
export const DHOOP_START_SUN = 4;
/** leftover sunshine at the end scores 1 point per this much */
export const DHOOP_SUN_PER_POINT = 3;
export const DHOOP_LOCK_MS = 20_000;

/** each seat's start: an array (height 2) and a pole beside it, toward the middle */
export function dhoopStarts(players: number): { array: number; pole: number }[] {
  const size = DHOOP_SIZE[players] ?? 7;
  const m = size - 2;
  const rc = [[m, 1], [1, m], [1, 1], [m, m], [Math.floor(size / 2), 0]].slice(0, players);
  return rc.map(([r, c]) => ({ array: r * size + c, pole: (r + (r < size / 2 ? 1 : -1)) * size + c }));
}

/** centre cells (rows and columns 2..size-3) add DHOOP_CENTRE_BONUS to a sale */
export function dhoopCentre(size: number, cell: number): boolean {
  const r = Math.floor(cell / size);
  const c = cell % size;
  return r >= 2 && c >= 2 && r <= size - 3 && c <= size - 3;
}

/** pieces in shade this phase: a piece of height h >= 1 shades the next h cells in the phase's shadow direction, darkening pieces no taller than it; 2v2 (team: contestTeamIndex): never a partner's piece (the shadow passes over it) */
export function dhoopShaded(owner: readonly number[], height: readonly number[], size: number, phase: number, team: readonly number[] | null = null): boolean[] {
  const [dr, dc] = DHOOP_SHADOW[phase % 3];
  const shaded = owner.map(() => false);
  owner.forEach((o, i) => {
    if (o < 0 || height[i] < 1) return;
    const r = Math.floor(i / size);
    const c = i % size;
    for (let k = 1; k <= height[i]; k++) {
      const rr = r + k * dr;
      const cc = c + k * dc;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) break;
      const t = rr * size + cc;
      const mate = team !== null && owner[t] >= 0 && owner[t] !== o && team[owner[t]] === team[o];
      if (owner[t] >= 0 && height[t] <= height[i] && !mate) shaded[t] = true;
    }
  });
  return shaded;
}

/** sunshine each seat earns this phase: every unshaded piece of height >= 1 earns its height (2v2: pass team, see dhoopShaded) */
export function dhoopIncome(owner: readonly number[], height: readonly number[], size: number, phase: number, players: number, team: readonly number[] | null = null): number[] {
  const sh = dhoopShaded(owner, height, size, phase, team);
  const inc = new Array<number>(players).fill(0);
  owner.forEach((o, i) => {
    if (o >= 0 && height[i] >= 1 && !sh[i]) inc[o] += height[i];
  });
  return inc;
}

export type DhoopAction = { kind: 'plant' | 'grow' | 'sell'; cell: number };

/** an action's cost for a seat on this board, or null when not allowed (plant: empty cell in range; grow: own piece below a tower; sell: own tower) */
export function dhoopCost(owner: readonly number[], height: readonly number[], size: number, seat: number, a: DhoopAction): number | null {
  const count = (h: number) => owner.reduce((s, o, i) => s + (o === seat && height[i] === h ? 1 : 0), 0);
  if (a.kind === 'plant') {
    if (owner[a.cell] !== -1) return null;
    return owner.some((o, i) => o === seat && gridKing(size, i, a.cell) <= DHOOP_PLANT_RANGE) ? count(0) : null;
  }
  if (owner[a.cell] !== seat) return null;
  if (a.kind === 'grow') return height[a.cell] < DHOOP_MAX_HEIGHT ? DHOOP_GROW_BASE[height[a.cell] + 1] + count(height[a.cell] + 1) : null;
  return height[a.cell] === DHOOP_MAX_HEIGHT ? DHOOP_SELL_COST : null;
}

/** the board after one of my actions alone (to cost a second action, and for previews) */
export function dhoopApply(owner: readonly number[], height: readonly number[], seat: number, a: DhoopAction): { owner: number[]; height: number[] } {
  const o = owner.slice();
  const h = height.slice();
  if (a.kind === 'plant') {
    o[a.cell] = seat;
    h[a.cell] = 0;
  } else if (a.kind === 'grow') h[a.cell]++;
  else {
    o[a.cell] = -1;
    h[a.cell] = 0;
  }
  return { owner: o, height: h };
}

/**
 * Dhoop Chhaon: DHOOP_PHASES lock-in phases; each seat locks up to DHOOP_ACTIONS actions on distinct cells, costed in order
 * (dhoopCost, the second on dhoopApply of the first) and together within its sunshine. Resolve: every sale this phase scores the
 * same tariff (+ centre bonus), then the tariff drops by the number of sales; then grows; then plants (two seats on one cell:
 * neither, both refunded; a cell no longer empty: refunded). Then everyone earns dhoopIncome for this phase's shadow.
 * Score = sales + leftover sunshine / DHOOP_SUN_PER_POINT (rounded down) at the end
 */
export interface DhoopView extends ContestTable {
  size: number;
  /** owner seat index per cell, -1 empty */
  owner: number[];
  /** height per cell (0 pole .. 3 tower; 0 when empty) */
  height: number[];
  sun: Record<string, number>;
  tariff: number;
  /** 0-based phase now (day = floor(phase / 3) + 1; shadow DHOOP_SHADOW[phase % 3]) */
  phase: number;
  phases: number;
  lock: LockStep;
  /** my locked actions, null until I lock */
  myLock: DhoopAction[] | null;
  /** the last reveal: each player's actions and what came of them, sunshine earned, sales */
  last: { phase: number; actions: Record<string, (DhoopAction & { done: boolean })[]>; income: Record<string, number>; sold: Record<string, number> } | null;
}
/** lock: 0 to DHOOP_ACTIONS actions (none = wait) */
export type DhoopMoveInput = { type: 'lock'; actions: DhoopAction[] };

// ─── Mela Maidan (fairground; Snort and Col) ────────────────────────────────────────────────────

/** snort: rival stalls may not touch yours; col: your own stalls may not touch each other; ekrang: no two stalls may touch */
export type MelaRule = 'snort' | 'col' | 'ekrang';
/** the plot grid [cols, rows, slots removed] by players: 16, 21, 28 and 35 plots */
export const MELA_SHAPE: Readonly<Record<number, [number, number, number]>> = { 2: [5, 4, 4], 3: [6, 4, 3], 4: [7, 5, 7], 5: [8, 5, 5] };
/** each plot's coins are drawn from this bag */
export const MELA_COINS: readonly number[] = [1, 1, 2, 2, 2, 3, 3, 4];
/** 3+ players: the i-th to move (from the starter) gets min(i, MELA_BONUS_MAX) bonus coins; 2 players use the pie rule instead */
export const MELA_BONUS_MAX = 2;

export interface MelaPlot {
  /** drawn at x, y in 0..1 */
  x: number;
  y: number;
  coin: number;
  /** seat index of its stall, -1 empty */
  owner: number;
}

/** each plot's neighbours from the paths */
export function melaNeighbours(plots: number, edges: readonly (readonly [number, number])[]): number[][] {
  const nb: number[][] = Array.from({ length: plots }, () => []);
  for (const [a, b] of edges) {
    nb[a].push(b);
    nb[b].push(a);
  }
  return nb;
}

/** plots a seat may take now under the rule; 2v2 (mate: the partner's seat index): a partner's stall never stops a plot (snort: only the other team's do) */
export function melaLegal(plots: readonly MelaPlot[], nb: readonly (readonly number[])[], seat: number, rule: MelaRule, mate = -1): number[] {
  return plots.flatMap((p, i) => {
    if (p.owner >= 0) return [];
    const bad = nb[i].some((j) => {
      const o = plots[j].owner;
      if (o < 0 || (mate >= 0 && o === mate)) return false;
      return rule === 'ekrang' || (rule === 'snort' ? o !== seat : o === seat);
    });
    return bad ? [] : [i];
  });
}

/**
 * Mela Maidan: turns from the starter; place a stall on a legal plot (melaLegal); a player with none passes (the server does it).
 * Two players: after the first stall, the second player's first turn may swap (the stall becomes theirs; the first player moves
 * next). Ends when nobody can place; score = coins under your stalls + bonus
 */
export interface MelaView extends ContestTable {
  rule: MelaRule;
  plots: MelaPlot[];
  /** paths between touching plots */
  edges: [number, number][];
  /** bonus coins per player (in scores already) */
  bonus: Record<string, number>;
  starter: string;
  turnId: string | null;
  /** plots I may take now ([] when it is not my turn) */
  legal: number[];
  /** two players: I may swap now */
  canSwap: boolean;
  last: (MindLast & { type: 'place' | 'pass' | 'swap'; plot: number | null }) | null;
}
export type MelaMoveInput = { type: 'place'; plot: number } | { type: 'swap' };

// ---------- admin usage: how close hosting is to its limits ----------
/** what the plans allow; an admin changes them when a plan changes */
export interface UsageLimits {
  /** Render: data sent out a month (GB) */
  renderGb: number;
  /** Render: hours awake a month */
  renderHours: number;
  /** Render: memory (MB) */
  memoryMb: number;
  /** Render: share of one processor (%) */
  cpuPct: number;
  /** MongoDB: data + indexes (MB) */
  dbMb: number;
  /** MongoDB: reads and writes a second */
  dbOps: number;
  /** Vercel: data a month (GB) */
  vercelGb: number;
  /** Vercel: files asked for a month */
  vercelFiles: number;
}
/** the free plans, December 2026 */
export const USAGE_LIMITS: UsageLimits = { renderGb: 5, renderHours: 750, memoryMb: 512, cpuPct: 10, dbMb: DB_SPACE_LIMIT_MB, dbOps: 100, vercelGb: 100, vercelFiles: 1_000_000 };
/** a bar turns yellow, then red, from these shares of its limit (%) */
export const USAGE_WARN = { soon: 70, near: 90 };
/** what one phone downloads from Vercel for a new version (measured December 2026) */
export const USAGE_BUILD = { wide: { files: 115, kb: 1830 }, upright: { files: 170, kb: 1516 } } as const;
export type UsageApp = keyof typeof USAGE_BUILD;

export interface UsageBar {
  id: keyof UsageLimits;
  /** null: not known */
  used: number | null;
  limit: number;
  /** month: adds up and starts again on the 1st; peak: the highest of the last 7 days; now: right now */
  kind: 'month' | 'peak' | 'now';
  /** worked out, not read from the host */
  estimate: boolean;
  /** month bars: the total by the end of the month at this speed; null: too early to say */
  expect: number | null;
  /** month bars: the day (YYYY-MM-DD, India) the limit is reached at this speed; null: not this month */
  fullOn: string | null;
}
export interface UsageDay {
  /** UTC day, YYYY-MM-DD */
  day: string;
  /** bytes sent: to phones by the API, to phones by live games, and to the database and other sites */
  api: number;
  live: number;
  db: number;
  /** Render's own number (bytes); null: not read */
  render: number | null;
  dbOps: number;
}
/** GET /api/admin/usage */
export interface AdminUsage {
  at: string;
  /** when counting began (ISO); null: nothing counted yet */
  since: string | null;
  limits: UsageLimits;
  bars: UsageBar[];
  /** Render's numbers: no key yet, working, refused or not answering */
  render: 'missing' | 'ok' | 'refused' | 'failed';
  /** this month's bytes by what sent them */
  split: { api: number; live: number; db: number };
  /** this month's bytes by hour of the day in India, 0..23 */
  hours: number[];
  /** the last 14 days with numbers, oldest first */
  days: UsageDay[];
}
