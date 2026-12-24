import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChessGameDoc, GameDoc } from '../src/db/documents.js';
import { ChessTable, forgetRematches } from '../src/games/chess/game.js';
import { chessModule } from '../src/games/chess/module.js';
import { emptyHabits, mergeHabits } from '../src/habits.js';
import type { GameRecord, GameRecordPlayer, PlayerStats } from '../src/models.js';
import { pgnOf } from '../src/services/chess.js';
import { createStore, type Store } from '../src/services/store.js';
import type { GameConfig, GameReplay } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_lean_test_${Date.now()}`;

const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
const seat = (memberId: string, userId: string | null, name: string, bot = false, more: Partial<GameRecordPlayer> = {}): GameRecordPlayer => ({
  memberId,
  userId,
  name,
  place: null,
  loser: false,
  kicked: false,
  won: false,
  bot,
  stats: { ...zero },
  secret: null,
  ...more,
});
const BLUFF: GameConfig = { game: 'bluff', decks: 1, bluffRule: 'one', stake: 0, peeks: 0, bets: false, teams: false, handSize: 7, maxPicks: 1, stack7: true, botLevel: 'normal' } as GameConfig;
const bluffRecord = (roomCode: string, players: GameRecordPlayer[], replay: GameReplay | null = null): GameRecord => ({
  roomCode,
  config: BLUFF,
  status: 'finished',
  startedAt: new Date(Date.now() - 90_000),
  endedAt: new Date(),
  players,
  awards: [],
  bets: [],
  catches: [],
  replay,
});

const ASHA = 'a'.repeat(24);
const BILAL = 'b'.repeat(24);

/** a chess game played at a table (p1 white; two accounts on a clock are rated, a guest is not), and the fields chess_games keeps of it */
function played(opts: Partial<Record<string, string>>, ucis: string, end?: (g: ChessTable) => void, black: string | null = BILAL) {
  forgetRematches();
  const g = new ChessTable(['p1', 'p2'], parseConfig({ decks: 1, bluffRule: 'one', game: 'chess', opts: { color: 'white', ...opts } }), (n) => n - 1);
  g.seat([
    { id: 'p1', userId: ASHA, name: 'Asha', bot: false, host: true },
    { id: 'p2', userId: black, name: 'Bilal', bot: false, host: false },
  ]);
  for (const uci of ucis.split(' ')) chessModule.move(g, g.turnId!, { type: 'move', uci, ply: g.uci.length });
  end?.(g);
  const side = (userId: string, name: string) => ({ userId, name, bot: null, before: null, after: null, prov: true });
  const doc = {
    variant: g.variant,
    time: g.time,
    perf: g.perf,
    rated: g.rated,
    players: { w: side(ASHA, 'Asha'), b: side(BILAL, 'Bilal') },
    result: g.result!,
    initialFen: g.initialFen,
    moves: [...g.uci],
    opening: g.openingName(),
    startedAt: new Date(g.startedAt),
  };
  return { g, doc };
}

describe('chess PGN rebuilt from the saved moves', () => {
  it.each([
    { name: 'rated blitz checkmate with an opening', opts: { time: '3+2' }, ucis: 'f2f3 e7e5 g2g4 d8h4' },
    { name: 'untimed Chess960 resign', opts: { variant: 'chess960', time: 'none' }, ucis: 'e2e4 e7e5 g2g3', end: (g: ChessTable) => g.resign('p2') },
    { name: 'casual draw by agreement with a guest', opts: { time: '5+0' }, ucis: 'e2e4 c7c5 g1f3 d7d6', end: (g: ChessTable) => (g.draw('p1', true), g.draw('p2', true)), black: null },
    { name: 'rated atomic resign', opts: { variant: 'atomic', time: '10+5' }, ucis: 'e2e4 e7e5 g1f3', end: (g: ChessTable) => g.resign('p1') },
    { name: 'crazyhouse with a drop', opts: { variant: 'crazyhouse', time: '3+0' }, ucis: 'e2e4 d7d5 e4d5 d8d5 b1c3 d5a5 P@d4', end: (g: ChessTable) => g.resign('p2') },
  ])('$name: the same text the table wrote', ({ name, opts, ucis, end, black }) => {
    const { g, doc } = played(opts, ucis, end, black);
    expect(g.over).toBe(true);
    expect(g.rated, name).toBe(opts.time !== 'none' && black !== null);
    expect(pgnOf(doc)).toBe(g.pgn({ w: 'Asha', b: 'Bilal' }));
  });

  it('covers the opening, variant and clock headers, keeps an older stored PGN and never breaks on bad moves', () => {
    const mate = played({ time: '3+2' }, 'f2f3 e7e5 g2g4 d8h4').doc;
    expect(mate.opening).not.toBeNull();
    expect(pgnOf(mate)).toContain('[Event "Rated blitz game"]');
    expect(pgnOf(mate)).toContain('[TimeControl "180+2"]');
    expect(pgnOf(mate)).toContain(`[ECO "${mate.opening!.eco}"]`);
    expect(pgnOf(mate)).toContain('1. f3 e5 2. g4 Qh4# 0-1');
    const odd = played({ variant: 'chess960', time: 'none' }, 'e2e4 e7e5', (g) => g.resign('p1')).doc;
    expect(pgnOf(odd)).toContain('[Variant "Chess960"]');
    expect(pgnOf(odd)).toContain(`[FEN "${odd.initialFen}"]`);
    expect(pgnOf(odd)).toContain('[TimeControl "-"]');
    expect(pgnOf({ ...mate, pgn: 'OLD' })).toBe('OLD');
    expect(pgnOf({ ...mate, pgn: '' })).toBe('');
    expect(pgnOf({ ...mate, moves: ['e2e5'] })).toBe('');
  });
});

describe.skipIf(!MONGO)('lighter saved games (MongoDB)', () => {
  let store: Store;
  let raw: MongoClient;
  const games = () => raw.db(DB).collection<GameDoc>('games');
  const chessGames = () => raw.db(DB).collection<ChessGameDoc>('chess_games');
  const account = async (username: string) => (await store.users.register(username, 'secret-pass-1', username)).user.id;
  const replay: GameReplay = {
    game: 'bluff',
    players: [
      { id: 'g', name: 'Guesty', bot: false },
      { id: 'b', name: 'Bot', bot: true },
    ],
    steps: [{ lines: ['Game started'], turnId: 'g', counts: [26, 26], pile: 0 }],
    cards: true,
  };

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    raw = new MongoClient(MONGO!);
    await raw.connect();
  });

  afterAll(async () => {
    // closing writes the coin ledger's last counts, so drop the database after it
    await store.close();
    await raw.db(DB).dropDatabase();
    await raw.close();
  });

  it('saves no replay for a game with no logged-in player; any account in it, even removed, keeps it', async () => {
    const asha = await account('lean_asha');
    const kiran = await account('lean_kiran');
    await store.games.save(bluffRecord('NOONE', [seat('g', null, 'Guesty'), seat('b', null, 'Bot', true)], replay));
    await store.games.save(bluffRecord('SOME1', [seat('g', asha, 'Asha'), seat('b', null, 'Bot', true)], replay));
    await store.games.save(bluffRecord('KICK1', [seat('g', kiran, 'Kiran', false, { kicked: true }), seat('h', null, 'Guesty')], replay));
    const noone = await games().findOne({ roomCode: 'NOONE' });
    expect(noone?.players.map((p) => p.name)).toEqual(['Guesty', 'Bot']);
    expect(noone).not.toHaveProperty('replay');
    expect((await games().findOne({ roomCode: 'SOME1' }))!.replay).toEqual(replay);
    expect((await games().findOne({ roomCode: 'KICK1' }))!.replay).toEqual(replay);
    const mine = await store.games.recentFor(new ObjectId(asha), 10);
    expect(mine.find((g) => g.roomCode === 'SOME1')).toMatchObject({ hasReplay: true });
    const kicked = await store.games.recentFor(new ObjectId(kiran), 10);
    expect(kicked.find((g) => g.roomCode === 'KICK1')).toMatchObject({ hasReplay: true, kicked: true });
  });

  it('keeps the bot habits on the account but not in the saved game; older games list the same', async () => {
    const hal = await account('lean_hal');
    const habits = { ...emptyHabits(), followPlays: 5, followLies: 3, lies: 4, lieCards: 6 };
    const stats: PlayerStats = { ...zero, bluffs: 2, habits };
    await store.games.save(bluffRecord('HAB01', [seat('h', hal, 'Hal', false, { stats }), seat('b', null, 'Bot', true)]));
    const saved = (await games().findOne({ roomCode: 'HAB01' }))!;
    expect(saved.players[0].stats).toEqual({ ...zero, bluffs: 2 });
    expect(stats.habits).toEqual(habits);
    expect((await store.users.getAccounts([hal])).get(hal)!.habits).toEqual(mergeHabits(null, habits));
    // a game saved before the trim still has them, and lists exactly the same
    const players = saved.players.map((p, i) => (i === 0 ? { ...p, stats: { ...p.stats, habits } } : p));
    await games().insertOne({ ...saved, _id: new ObjectId(), roomCode: 'OLD01', players });
    const list = await store.games.recentFor(new ObjectId(hal), 10);
    const shown = (code: string) => {
      const { id: _id, roomCode: _code, ...rest } = list.find((g) => g.roomCode === code)!;
      return rest;
    };
    expect(list).toHaveLength(2);
    expect(shown('OLD01')).toEqual(shown('HAB01'));
  });

  it('stores a chess game without its PGN and rebuilds the same one; an older game keeps its own', async () => {
    const asha = await account('lean_chess');
    // against a bot, so never rated
    const { g } = played({ time: '3+2' }, 'f2f3 e7e5 g2g4 d8h4', undefined, null);
    const res = await store.chess.settle({
      roomCode: 'LEAN1',
      variant: g.variant,
      time: g.time,
      speed: g.speed,
      perf: g.perf,
      rated: g.rated,
      players: { w: { userId: asha, name: 'Asha', bot: null }, b: { userId: null, name: 'Bot', bot: 3 } },
      result: g.result!,
      initialFen: g.initialFen,
      moves: [...g.uci],
      opening: g.openingName(),
      startedAt: new Date(g.startedAt),
      endedAt: new Date(),
    });
    const stored = (await chessGames().findOne({ _id: new ObjectId(res.gameId!) }))!;
    expect(stored).not.toHaveProperty('pgn');
    const pgn = (await store.chess.game(res.gameId!)).pgn;
    expect(pgn).toBe(pgnOf(stored));
    // what the table used to store
    expect(pgn).toBe(g.pgn({ w: 'Asha', b: 'Bot' }));
    expect(pgn).toContain('1. f3 e5 2. g4 Qh4# 0-1');
    expect(pgn).toContain('[White "Asha"]');
    const old = '[Event "Older game"]\n\n1. e4 *\n';
    const oldId = new ObjectId();
    await chessGames().insertOne({ ...stored, _id: oldId, pgn: old });
    expect((await store.chess.game(oldId.toHexString())).pgn).toBe(old);
  });
});
