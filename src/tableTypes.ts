// Shapes every table game shares with the room: events, stats, the TableGame contract (pure: only types.ts).
import type { Card, CarromFoul, DartThrow, FruitItemKind, GameConfig, KancheDir, MissionCounter, RastaWall, Rank, RangCard, RangColor, SnakesLastMove, SpikeDir, Suit } from './types.js';

/**
 * How a player really plays Bluff, counted from every play the server saw (the true cards, caught or not).
 * Saved on the account for the bots; never sent to any app. Never includes a game that is still running.
 */
export interface Habits {
  /** plays that opened a round, how many hid a fake, and how many claimed a rank they held none of */
  openPlays: number;
  openLies: number;
  openNone: number;
  /** plays following a round while holding its rank, and how many hid fakes */
  followPlays: number;
  followLies: number;
  /** turns following a round while holding none of its rank: fakes pushed, or passed */
  pushes: number;
  passNone: number;
  /** passes while holding the round's rank */
  passHeld: number;
  /** all lies, and the fake cards in them */
  lies: number;
  lieCards: number;
  /** plays that emptied their hand, and how many of those were lies */
  finishPlays: number;
  finishLies: number;
  /** turns with 3 cards or fewer that couldn't be finished honestly, and how many they faked the rest to finish anyway */
  endTurns: number;
  endFakes: number;
  /** cards of mixed plays (real and fake together) by where they sat in tap order, and how many of them were fake */
  slotFirst: number;
  fakeFirst: number;
  slotMid: number;
  fakeMid: number;
  slotLast: number;
  fakeLast: number;
  /** honest plays while holding 2+ of the rank, and how many of those kept some back */
  heldHonest: number;
  heldKept: number;
  /** lies while holding 1+ of the rank, and how many of those kept real ones back (fake now, the real ones later) */
  heldLies: number;
  liesKept: number;
  /** plays that took the round's claims past the copies in the game (so one claim was a lie), and how many of those were lies */
  overPlays: number;
  overLies: number;
  /** bots' plays they had their chance to call (the play stood, or they called it; not a bot's last cards) and how many they called; the same for the bot plays that hid a fake */
  botSeen: number;
  botCalls: number;
  botLieSeen: number;
  botLieCalls: number;
}

/** a bet on a bluff call: the loser of the call pays the winner when the game is saved */
export interface BetResult {
  from: string;
  to: string;
  amount: number;
}

/** per-player counts behind the end-of-game awards */
export interface PlayerStats {
  bluffs: number;
  caught: number;
  goodCalls: number;
  wrongCalls: number;
  pickedUp: number;
  plays: number;
  /** plays by others this player could have called bluff on */
  chances: number;
  /** Crazy 7: sevens played */
  sevens?: number;
  /** Rang: wilds (and +4s) played */
  wilds?: number;
  /** Crazy 7: times they forgot to say last card */
  missedCalls?: number;
  /** Crazy 7: cards picked (kept apart from Bluff's pickedUp, which feeds the Collector achievement) */
  picks?: number;
  /** Crazy 7: 7s played to answer a waiting 7 */
  stacks?: number;
  /** Crazy 7: "last card" said in time */
  lastCalls?: number;
  /** Bluff: how they really played this game, added to the account's habits when the game is saved */
  habits?: Habits;
  /** registry games: the game's own per-account counters (Ludo: kills, killed, home, sixes), added to stats.perGame when saved */
  tallies?: Record<string, number>;
}

/** what a room reads from whichever game is on (Bluff's Game, Crazy7Game or RangGame); C is that game's card */
export interface TableGame<C extends { id: string } = Card> {
  readonly order: string[];
  readonly config: GameConfig;
  readonly hands: Map<string, C[]>;
  readonly stats: Map<string, PlayerStats>;
  readonly kicked: Set<string>;
  readonly forfeited: Set<string>;
  readonly teams: [string[], string[]] | null;
  readonly bets: BetResult[];
  readonly endedEarly: boolean;
  pile: C[];
  places: string[];
  turnId: string | null;
  over: boolean;
  aborted: boolean;
  closed: boolean;
  hand(id: string): C[];
  /** finishing place; once over, everyone still in is ranked by fewest cards left */
  placeOf(id: string): number | null;
  /** points of the cards a player still holds, for the final ranking (lower is better) */
  handValueOf(id: string): number;
  winners(): string[];
  losers(): string[];
  leave(id: string): GameEvent[];
  removePlayer(id: string): GameEvent[];
  close(): GameEvent[];
}

/** one game's numbers for the mission counters */
export type MissionCounts = Partial<Record<MissionCounter, number>>;

export type GameEvent =
  | { kind: 'play'; playerId: string; count: number; rank: Rank; shielded?: boolean }
  | { kind: 'pass'; playerId: string }
  | { kind: 'bluff'; callerId: string; playerId: string; bluff: boolean; loserId: string; pileCount: number; bet: number }
  | { kind: 'newRound'; starterId: string }
  | { kind: 'roundEnd'; starterId: string; discarded: number }
  | { kind: 'finish'; playerId: string; place: number }
  | { kind: 'gameOver'; loserId: string | null }
  // Crazy 7
  /** power cards: wish (the suit named with a J), skipped (by an 8, or an A with 2 players), reversed (by an A) */
  | { kind: 'c7play'; playerId: string; card: Card; penalty: number; wish?: Suit | null; skipped?: string | null; reversed?: boolean }
  /** forced: picked automatically because nothing matched top */
  | { kind: 'c7pick'; playerId: string; count: number; forced: boolean; top: Card | null }
  /** missed: forgot last card; forced: had no 7 to answer with */
  | { kind: 'c7penalty'; playerId: string; count: number; missed: boolean; forced: boolean }
  | { kind: 'c7pass'; playerId: string; auto: boolean }
  | { kind: 'c7call'; playerId: string }
  | { kind: 'c7missed'; playerId: string }
  | { kind: 'c7shuffle'; count: number }
  // Rang: color is the colour named with a wild; skipped by a Skip (or Reverse with 2 players); targetId swapped hands with a 7; rotated by a 0
  // doubles: cards holds every card put down (card is the last, now on top); forced: played by Force play right after the pick
  | { kind: 'rgplay'; playerId: string; card: RangCard; color: RangColor | null; penalty: number; skipped?: string | null; reversed?: boolean; targetId?: string | null; rotated?: boolean; cards?: RangCard[]; forced?: boolean }
  | { kind: 'rgpick'; playerId: string; count: number; forced: boolean }
  | { kind: 'rgpenalty'; playerId: string; count: number; missed: boolean; forced: boolean }
  | { kind: 'rgpass'; playerId: string; auto: boolean }
  | { kind: 'rgcall'; playerId: string }
  | { kind: 'rgmissed'; playerId: string }
  | { kind: 'rgshuffle'; count: number }
  /** the hit player challenged a +4: guilty (played while holding the colour) means its player picks; else the challenger picks */
  | { kind: 'rgchallenge'; playerId: string; targetId: string; guilty: boolean; count: number }
  // Ludo (registry game)
  | { kind: 'ludo'; ev: LudoEvent }
  | { kind: 'snakes'; ev: SnakesEvent }
  | { kind: 'rmcs'; ev: RmcsEvent }
  | { kind: 'darts'; ev: DartsEvent }
  | { kind: 'dots'; ev: DotsEvent }
  | { kind: 'colorwar'; ev: ColorWarEvent }
  | { kind: 'fruit'; ev: FruitEvent }
  | { kind: 'spikes'; ev: SpikesEvent }
  | { kind: 'chess'; ev: ChessEvent }
  | { kind: 'carrom'; ev: CarromGameEvent }
  | { kind: 'bomb'; ev: BombEvent }
  | { kind: 'seabattle'; ev: SeaEvent }
  | { kind: 'gomoku'; ev: GomokuEvent }
  | { kind: 'uttt'; ev: UtttEvent }
  | { kind: 'wordhunt'; ev: WordHuntEvent }
  | { kind: 'sikka'; ev: SikkaEvent }
  | { kind: 'goti'; ev: GotiEvent }
  | { kind: 'kanche'; ev: KancheEvent }
  | { kind: 'bingo'; ev: BingoEvent }
  | { kind: 'nava'; ev: NavaEvent }
  | { kind: 'rasta'; ev: RastaEvent }
  | { kind: 'ank'; ev: AnkEvent }
  | { kind: 'tapu'; ev: TapuEvent }
  | { kind: 'sprint'; ev: SprintEvent }
  | { kind: 'nim'; ev: NimEvent }
  | { kind: 'wythoff'; ev: WythoffEvent }
  | { kind: 'fibnim'; ev: FibNimEvent }
  | { kind: 'grundy'; ev: GrundyEvent }
  | { kind: 'staircase'; ev: StaircaseEvent }
  | { kind: 'coinrow'; ev: CoinRowEvent }
  | { kind: 'stonerow'; ev: StoneRowEvent }
  | { kind: 'chomp'; ev: ChompEvent }
  | { kind: 'domineering'; ev: DomineeringEvent }
  | { kind: 'aaina'; ev: AainaEvent }
  | { kind: 'khazana'; ev: KhazanaEvent }
  | { kind: 'imli'; ev: ImliEvent }
  | { kind: 'hissa'; ev: HissaEvent }
  | { kind: 'jhoomar'; ev: JhoomarEvent }
  | { kind: 'khotasikka'; ev: KhotaSikkaEvent }
  | { kind: 'mirchi'; ev: MirchiEvent }
  | { kind: 'hawa'; ev: HawaEvent }
  | { kind: 'bandar'; ev: BandarEvent }
  | { kind: 'raatbazaar'; ev: RaatBazaarEvent }
  | { kind: 'dhoop'; ev: DhoopEvent }
  | { kind: 'barsaat'; ev: BarsaatEvent }
  | { kind: 'hadd'; ev: HaddEvent }
  | { kind: 'mela'; ev: MelaEvent };

/** Barsaat: a seat locked, a Baandh field drafted, a round revealed (gained by player; monsoon: Baandh's multiplier, 0 for none) */
export type BarsaatEvent = ContestLockEvent | { type: 'start' } | { type: 'field'; playerId: string; cell: number; auto: boolean } | { type: 'reveal'; round: number; gained: Record<string, number>; monsoon: number };
/** Hadd: a seat locked, a turn revealed (takes: cells captured from a rival) */
export type HaddEvent = ContestLockEvent | { type: 'start' } | { type: 'reveal'; turn: number; takes: { by: string; from: string; cell: number }[] };
/** Mela Maidan: a stall placed, a pass (no legal plot), the pie-rule swap */
export type MelaEvent = { type: 'start' } | { type: 'place'; playerId: string; plot: number; coin: number; auto: boolean } | { type: 'pass'; playerId: string } | { type: 'swap'; playerId: string; plot: number; auto: boolean };

/** Dhoop Chhaon: a phase revealed (sold: points per seller, income: sunshine per player) */
export type DhoopEvent = ContestLockEvent | { type: 'reveal'; phase: number; sold: Record<string, number>; income: Record<string, number> };

/** contest lock-in games: a seat locked (auto: a stand-in at the deadline) */
export type ContestLockEvent = { type: 'lock'; playerId: string; auto: boolean };
/** Hissa: a cut (pieces as tile indexes), a piece taken or kept by the cutter, a new round's strip */
export type HissaEvent =
  | { type: 'cut'; playerId: string; pieces: number[][]; auto: boolean }
  | { type: 'take'; playerId: string; piece: number; tiles: number[]; kept: boolean; auto: boolean }
  | { type: 'round'; round: number; cutter: string };
/** Jhoomar: a thread snipped (fell: bead indexes; gained to the snipper's basket, lost own beads) */
export type JhoomarEvent = { type: 'snip'; playerId: string; thread: number; fell: number[]; gained: number; lost: number; auto: boolean };
/** Khota Sikka: forging done, a weighing (tilt or three pans), a claim window revealed (caught: coins caught now) */
export type KhotaSikkaEvent =
  | ContestLockEvent
  | { type: 'forged' }
  | { type: 'weigh'; playerId: string; ask: 'tilt' | 'heaviest' | 'middle'; pans: number[][]; reading: number; result: number[]; auto: boolean }
  | { type: 'claims'; claims: { by: string; coin: number; dir: 1 | -1; right: boolean; points: number }[]; caught: number[] };
/** Mirchi Maidan: planting done, a round revealed (burns, baskets banked by player) */
export type MirchiEvent = ContestLockEvent | { type: 'planted' } | { type: 'reveal'; round: number; burns: { seat: number; k: number; cell: number; planter: number }[]; banked: Record<string, number> };
/** Hawa Ka Rukh: a round revealed (gained by player, balloons blown off) */
export type HawaEvent = ContestLockEvent | { type: 'reveal'; round: number; gained: Record<string, number>; lost: number };
/** Bandar Aaya!: a round revealed (caught: players whose kid a monkey caught; bananas: who threw) */
export type BandarEvent = ContestLockEvent | { type: 'reveal'; round: number; caught: string[]; bananas: string[]; newMonkey: boolean };
/** Raat Bazaar: a minute played (stalls opened), a new market laid out */
export type RaatBazaarEvent = ContestLockEvent | { type: 'minute'; market: number; minute: number; opened: { stall: number; seats: string[]; each: number }[] } | { type: 'market'; market: number };

/** Sadak Sprint: the lights go green, a person's controls (live, coalesced into views), a finish settled (tick: the step it crossed the line), time ran out with cars still on the road */
export type SprintEvent =
  | { type: 'go' }
  | { type: 'input'; playerId: string; tick: number }
  | { type: 'finish'; playerId: string; place: number; tick: number }
  | { type: 'timeUp' };

/** Bingo: a player done arranging, play starts (setup over), a number called (lines: each player's completed lines after it) */
export type BingoEvent =
  | { type: 'ready'; playerId: string; auto: boolean }
  | { type: 'start'; starter: string }
  | { type: 'call'; playerId: string; num: number; lines: Record<string, number>; auto: boolean };

/** Navakankari: a goti placed or moved (mills: lines it made), a goti taken, a resignation */
export type NavaEvent =
  | { type: 'place'; playerId: string; to: number; mills: number; auto: boolean }
  | { type: 'move'; playerId: string; from: number; to: number; fly: boolean; mills: number; auto: boolean }
  | { type: 'remove'; playerId: string; at: number; victim: string; auto: boolean }
  | { type: 'resign'; playerId: string };

/** Rasta Rok: a pawn step (jump: over or beside a pawn), a wall */
export type RastaEvent =
  | { type: 'step'; playerId: string; from: number; to: number; jump: boolean; auto: boolean }
  | { type: 'wall'; playerId: string; wall: RastaWall; auto: boolean };

/** Ank Nishana: a round starts, someone locked an answer (never the answer), a round ends (firstExact: who got the bonus) */
export type AnkEvent =
  | { type: 'round'; round: number }
  | { type: 'lock'; playerId: string }
  | { type: 'reveal'; round: number; firstExact: string | null; exact: string[] };

/** Tapu: a step, a tile sunk, a player out (could not move at the start of their turn) */
export type TapuEvent =
  | { type: 'move'; playerId: string; from: number; to: number; auto: boolean }
  | { type: 'sink'; playerId: string; at: number; auto: boolean }
  | { type: 'out'; playerId: string; place: number };

/** Sikka Line: a coin dropped; blocked: it took the cell that would have given someone else the line */
export type SikkaEvent = { type: 'drop'; playerId: string; col: number; row: number; auto: boolean; blocked: boolean };

/** Goti Kood: a move (full path, squares taken), a draw offer or answer, a resignation */
export type GotiEvent =
  | { type: 'move'; playerId: string; path: number[]; captured: number[]; crowned: boolean; auto: boolean }
  | { type: 'draw'; playerId: string; what: 'offer' | 'declined' | 'agreed' }
  | { type: 'resign'; playerId: string };

/** Kanche Jhatka: a marble placed (or moved before the tilt); a tilt with its rolls, locks and gifts (member id → marbles locked for them by this tilt) */
export type KancheEvent =
  | { type: 'place'; playerId: string; cell: number }
  | { type: 'tilt'; playerId: string; placed: number | null; dir: KancheDir; moves: [number, number][]; locked: number[]; gifts: Record<string, number>; lost: boolean; auto: boolean };

/** Five in a Row: a stone (blocked: it cut off someone's four or open three) */
export type GomokuEvent = { type: 'stone'; playerId: string; at: number; blocked: boolean };

/** Ultimate Tic-Tac-Toe: a mark (won: it took its small board; free: the opponent may play anywhere) */
export type UtttEvent = { type: 'mark'; playerId: string; board: number; cell: number; won: boolean; free: boolean };

/** Word Grid Hunt: a round starts, a word counted (never the word itself), a round ends */
export type WordHuntEvent =
  | { type: 'round'; round: number }
  | { type: 'word'; playerId: string; len: number }
  | { type: 'reveal'; round: number; best: { playerId: string; word: string } | null };

/** Carrom: a shot (pocketed, foul, queen news) and a finished board */
export type CarromGameEvent =
  | { type: 'shot'; playerId: string; pocketed: string[]; foul: CarromFoul | null; queen: 'pocketed' | 'covered' | 'returned' | null; again: boolean; auto: boolean }
  | { type: 'board'; board: number; winners: string[]; points: number };

/** Bomb Pass: play starts, a pass, a wrong answer, a new task, the fuse getting hot, a BOOM, a new round */
export type BombEvent =
  | { type: 'go' }
  | { type: 'pass'; from: string; to: string; ms: number }
  | { type: 'wrong'; playerId: string }
  | { type: 'task'; playerId: string }
  | { type: 'heat'; heat: number }
  | { type: 'boom'; playerId: string; out: boolean; place: number | null }
  /** paid to come back with one heart, once a game */
  | { type: 'back'; playerId: string }
  | { type: 'round'; round: number; holder: string };

/** Sea Battle: someone is ready, the battle starts, a shot or power (never a radar's count), a fleet sunk */
export type SeaEvent =
  | { type: 'ready'; playerId: string }
  | { type: 'battle' }
  | { type: 'shot'; by: string; target: string; kind: 'fire' | 'salvo' | 'torpedo' | 'radar'; hits: number; sunk: number[]; earned: string | null; again: boolean; auto: boolean }
  /** paid for a radar, once a game */
  | { type: 'bought'; playerId: string }
  | { type: 'out'; playerId: string; by: string; place: number };

/** chess: a move (with its SAN), an offer made or answered, a takeback done */
export type ChessEvent =
  | { type: 'move'; playerId: string; uci: string; san: string; ply: number }
  | { type: 'offer'; playerId: string; offer: 'draw' | 'takeback'; answer: 'ask' | 'yes' | 'no' }
  | { type: 'takeback'; plies: number };

/** Fruit Slice Duel: play starts, an item pops up, a strike is taken, the item's result (winner: fastest on a fruit; slowed: magnet strikers) */
export type FruitEvent =
  | { type: 'go'; rounds: number }
  | { type: 'item'; round: number; kind: FruitItemKind }
  | { type: 'strike'; playerId: string; round: number }
  | { type: 'result'; round: number; kind: FruitItemKind; winner: string | null; points: number; slowed: string[] };

/** Spike Attack: play starts, a player moves (to: [x, y] in arena units; live, coalesced into views), a side's wall is warned, a wall strikes (hit: players who lost a life), a player is out, time runs out */
export type SpikesEvent =
  | { type: 'go' }
  | { type: 'step'; playerId: string; to: [number, number] }
  | { type: 'warn'; id: number; dir: SpikeDir }
  | { type: 'strike'; id: number; dir: SpikeDir; hit: string[] }
  | { type: 'out'; playerId: string; place: number }
  | { type: 'timeUp' }
  | { type: 'shift'; phase: 'warn' | 'land' | 'cancel' };

/** one Saanp Seedhi roll (moved: the token moved; lost: a third 6 lost the turn), then the move it made */
export type SnakesEvent =
  | { type: 'roll'; playerId: string; roll: number; sixes: number; moved: boolean; lost: boolean }
  | { type: 'move'; move: SnakesLastMove };

/** one dart (turnTotal: the turn's points so far), then the turn's end (bust: went below 0; out: hit exactly 0) */
export type DartsEvent =
  | { type: 'throw'; dart: DartThrow; turnTotal: number }
  | { type: 'turnEnd'; playerId: string; total: number; bust: boolean; out: boolean; t180: boolean }
  /** paid to throw that dart again, once a game: it doesn't count any more (dart: the one taken back) */
  | { type: 'again'; playerId: string; dart: DartThrow }
  /** players who hit zero in the same round throw at the bull for `place` and down (round 2+: still tied, again) */
  | { type: 'bullOff'; ids: string[]; place: number; round: number };

/** one Dots and Boxes line and the boxes it closed (any closed box gives another turn) */
export type DotsEvent = { type: 'line'; playerId: string; line: number; closed: number[] };

/** one Colour Wars tap with its chain (waves: cells that burst, wave by wave; captured: cells taken from others), or a player knocked out */
export type ColorWarEvent =
  | { type: 'tap'; playerId: string; cell: number; first: boolean; waves: number[][]; captured: number }
  | { type: 'out'; playerId: string; place: number };

/** one Raja Mantri Chor Sipahi step; events carry only what everyone may see */
export type RmcsEvent =
  | { type: 'deal'; round: number; rounds: number }
  /** raja: this chit was the Raja's (shown to all); auto: opened by itself */
  | { type: 'open'; playerId: string; raja: boolean; auto: boolean }
  | { type: 'guessing'; mantriId: string }
  | { type: 'result'; round: number; mantriId: string; chorId: string; guess: string | null; correct: boolean };

/** one Ludo step; owner: whose goti moved (a 2v2 partner's once the mover's own are all home) */
export type LudoEvent =
  /** dice: both numbers with two dice (roll is then the first one, sixes the doubles in a row) */
  | { type: 'roll'; playerId: string; roll: number; sixes: number; dice?: [number, number] }
  /** die: which of two dice moved it */
  | { type: 'move'; playerId: string; owner: string; token: number; from: number; to: number; roll: number; captured: { playerId: string; token: number; from: number }[]; home: boolean; bonus: boolean; die?: 0 | 1 }
  /** no goti could move, or the third 6 in a row lost the turn */
  | { type: 'pass'; playerId: string; roll: number; threeSixes: boolean }
  /** Master mode: nobody could move for a while, so every goti may now go home */
  | { type: 'unlock' };

/** Mind games: what one move did (the announcer and the apps' animations read these) */
/** 3-4 player formats: knockout's out (no move left, or misère's last coin) and fresh deal; a 2v2 partner who left (the other plays on) */
export type MindFormatEvent =
  | { type: 'out'; playerId: string; round: number }
  | { type: 'deal'; round: number; starterId: string; players: number }
  | { type: 'left'; playerId: string; partnerId: string };
export type NimEvent = { type: 'take'; playerId: string; pile: number; count: number; left: number; auto: boolean } | MindFormatEvent;
export type WythoffEvent = { type: 'take'; playerId: string; from: 'a' | 'b' | 'both'; count: number; auto: boolean } | MindFormatEvent;
export type FibNimEvent = { type: 'take'; playerId: string; count: number; left: number; auto: boolean } | MindFormatEvent;
export type GrundyEvent = { type: 'split'; playerId: string; pile: number; a: number; b: number; auto: boolean } | MindFormatEvent;
export type StaircaseEvent = { type: 'move'; playerId: string; step: number; count: number; auto: boolean } | MindFormatEvent;
export type CoinRowEvent = { type: 'take'; playerId: string; end: 'left' | 'right'; values: number[]; auto: boolean };
export type StoneRowEvent = { type: 'take'; playerId: string; count: number; values: number[]; auto: boolean };
export type ChompEvent = { type: 'eat'; playerId: string; row: number; col: number; eaten: number; auto: boolean } | { type: 'poison'; playerId: string; auto: boolean };
export type DomineeringEvent =
  | { type: 'place'; playerId: string; cell: number; dir: 'down' | 'across'; auto: boolean }
  | { type: 'stuck'; playerId: string }
  | { type: 'left'; playerId: string; partnerId: string };
export type AainaEvent = { type: 'push'; playerId: string; side: 'T' | 'R' | 'B' | 'L'; index: number; tile: 0 | 1 | 2; gained: Record<string, number>; auto: boolean };
export type KhazanaEvent =
  | { type: 'ask'; playerId: string; of: string; cell: number; answer: 'yes' | 'no'; auto: boolean }
  | { type: 'dig'; playerId: string; cell: number; found: boolean; stoppedBy: string | null; auto: boolean }
  | { type: 'leak'; playerId: string; cell: number; auto: boolean };
/** Imli Daana: a sow (land: where the last seed fell; toRival: two players, who got a stray seed), a game's ring emptied (lost: the kitty left), the next game of a match dealt */
export type ImliEvent =
  | { type: 'sow'; playerId: string; pit: number; seeds: number; land: number; toll: number; capture: number; stray: boolean; kittyWon: number; toRival: string | null; auto: boolean }
  | { type: 'gameEnd'; game: number; banks: Record<string, number>; lost: number }
  | { type: 'deal'; game: number; firstId: string };
