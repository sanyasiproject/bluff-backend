import type { RandomInt } from '../rand.js';
import type { GameEvent, MissionCounts, TableGame } from '../tableTypes.js';
import type { AnnounceKind, BotLevel, Card, ExtraOffer, GameConfig, GameExtra, PluggedKind, PluggedView } from '../types.js';

/** a registry game's table: a TableGame with no cards (hands empty, pile []) */
export type PluggedGame = TableGame<Card>;

/** a forced or timed step the room plays by itself after a pause */
export interface AutoStep {
  delayMs: number;
  run(): GameEvent[];
  /** real-time games: a run with no events changed nothing anyone sees, so no views go out (the next step is still planned) */
  quiet?: boolean;
}

/** something a player can pay for in this game, once per seat per game. The socket layer takes the coins and never offers it at a staked or cup table */
export interface GameExtraSale<G extends PluggedGame = PluggedGame> {
  kind: GameExtra;
  /** the seats with someone who can pay now, set before every view: the game waits a little longer only for them when there's something to decide */
  setBuyers(game: G, seats: ReadonlySet<string>): void;
  /** this seat can buy it right now, with the ms left to decide (null: no limit); null: it can't */
  offer(game: G, id: string): Pick<ExtraOffer, 'ms'> | null;
  /** paid: does it. Called only while offer() says yes */
  buy(game: G, id: string): GameEvent[];
}

/** everything the room, sockets, bots and stats need from one registry game; every new game adds one of these */
export interface GameModule<G extends PluggedGame = PluggedGame> {
  kind: PluggedKind;
  /** a new game in this seat order (2v2: slot order, partners opposite) */
  create(order: string[], config: GameConfig, rand: RandomInt, botIds: string[]): G;
  /** the table as one member sees it; seated false for watchers */
  view(game: G, meId: string, seated: boolean): PluggedView;
  /** staked tables and cup matches while the game runs: what watchers see (nothing hidden from players); unset: the game hides nothing, view() is used */
  watchView?(game: G): PluggedView;
  /** parses and checks a game:move payload, then plays it; throws GameError with a message players can read */
  move(game: G, playerId: string, raw: unknown): GameEvent[];
  /** what the table hears for an event; null for steps that only show on the board */
  describe(game: G, event: GameEvent, name: (id: string | null) => string): [AnnounceKind, string] | null;
  /** the next step the room plays itself (no choice to make), or null */
  auto(game: G): AutoStep | null;
  /** game time: when it runs out and what happens then; null with no limit. key: re-armed whenever it changes (chess clocks), else once per game */
  clock(game: G): { endsAt: number; run(): GameEvent[]; key?: string } | null;
  /** a bot's (or a timed-out person's) move, as a game:move payload */
  botMove(game: G, botId: string, level: BotLevel, rand: () => number): unknown;
  /** right after create, with the seats as the room knows them (accounts, host; lastPlace: their place in this room's previous game of this kind, null when none or not in it; shared: two people play this seat; cup: a cup match) */
  onStart?(game: G, seats: { id: string; userId: string | null; name: string; bot: boolean; host: boolean; lastPlace?: number | null; shared?: boolean; cup?: boolean }[]): void;
  /** refuses a start this game can't play (Classic carrom with 3); throws GameError */
  checkStart?(config: GameConfig, players: number): void;
  /** bots that think off the event loop (chess: a worker pool); the driver plays the move it resolves with if the turn is still the same */
  botThink?(game: G, botId: string, rand: () => number): Promise<unknown>;
  /** botThink runs off the server's thread (chess workers), so it takes no turn in the server's think queue */
  offThread?: boolean;
  /** botThink's usual time on the server's thread in ms (carrom's slices); unset: a brain's usual budget */
  thinkMs?: number;
  /** what a botThink depends on; unset: turnKey. Chess: the position, so a draw offer starts no new think */
  thinkKey?(game: G): string;
  /** the game runs its own clocks: no room turn timer and no stand-in moves */
  ownClock?: boolean;
  /** changes with every step: timers are keyed on it */
  turnKey(game: G): string;
  /** still playing (not finished, not out): the room ends a game once no person is */
  inPlay(game: G, id: string): boolean;
  /** game:move events one connection may send per 10 s (real-time games); unset: the socket's usual limit for every event */
  moveRate?: number;
  /** what a player can pay for in this game; unset: nothing */
  extra?: GameExtraSale<G>;
  /** real-time movement: events `is` marks live (positions) skip the replay and announcer and go out with the next view, at most every `ms` */
  live?: { ms: number; is(e: GameEvent): boolean };
  /** this player's counters for stats.perGame[kind] (best* counters keep the highest, the rest add up) */
  tallies(game: G, playerId: string): Record<string, number>;
  /** a saved game's counters (from tallies) for the mission counters */
  missionCounts(tallies: Record<string, number>, won: boolean): MissionCounts;
}
