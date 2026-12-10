// Home's game order: most played by everyone in the last 30 days first (byPopularity no DB; GameStatsService.popular needs MongoDB)
import { MongoClient, type Collection } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { istDay } from '../src/days.js';
import type { GameDailyDoc } from '../src/db/documents.js';
import { GameStatsService } from '../src/services/gameStats.js';
import { Switches } from '../src/switches.js';
import { byPopularity, GAME_CATALOG, type GameKind } from '../src/types.js';

const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_popular_${Date.now()}`;
const DAY = 86_400_000;

describe('byPopularity', () => {
  it('most played first; ties and unplayed games keep their order after', () => {
    const games = GAME_CATALOG.slice(0, 5);
    const pop: GameKind[] = [games[3].kind, games[1].kind];
    expect(byPopularity(games, pop).map((g) => g.kind)).toEqual([games[3], games[1], games[0], games[2], games[4]].map((g) => g.kind));
    expect(byPopularity(games, undefined)).toEqual(games);
    expect(byPopularity(games, [])).toEqual(games);
  });

  it('NEW games come first, even with no plays yet', () => {
    const games = GAME_CATALOG.slice(0, 5);
    const pop: GameKind[] = [games[3].kind, games[1].kind];
    const fresh = (g: { kind: GameKind }) => g.kind === games[4].kind;
    expect(byPopularity(games, pop, fresh).map((g) => g.kind)).toEqual([games[4], games[3], games[1], games[0], games[2]].map((g) => g.kind));
    expect(byPopularity(games, undefined, fresh)[0].kind).toBe(games[4].kind);
  });

  it('the public settings carry the order only once there is one', () => {
    const sw = new Switches();
    expect(sw.publicView().popular).toBeUndefined();
    sw.popular = ['ludo', 'chess'];
    expect(sw.publicView().popular).toEqual(['ludo', 'chess']);
  });
});

describe.skipIf(!MONGO)('GameStatsService.popular', () => {
  let client: MongoClient;
  let col: Collection<GameDailyDoc>;
  beforeAll(async () => {
    client = new MongoClient(MONGO!);
    await client.connect();
    col = client.db(DB).collection<GameDailyDoc>('game_daily');
  });
  afterAll(async () => {
    await client.db(DB).dropDatabase();
    await client.close();
  });

  it('counts games started in the last 30 days, most first; older days and unplayed games left out', async () => {
    const now = new Date();
    const day = (ago: number) => istDay(new Date(now.getTime() - ago * DAY));
    await col.insertMany([
      { _id: `${day(0)}:ludo`, day: day(0), kind: 'ludo', started: 6 },
      { _id: `${day(10)}:ludo`, day: day(10), kind: 'ludo', started: 4 },
      { _id: `${day(1)}:chess`, day: day(1), kind: 'chess', started: 12 },
      { _id: `${day(2)}:carrom`, day: day(2), kind: 'carrom', started: 9 },
      { _id: `${day(3)}:bluff`, day: day(3), kind: 'bluff', started: 9 },
      { _id: `${day(45)}:darts`, day: day(45), kind: 'darts', started: 100 },
      { _id: `${day(4)}:dots`, day: day(4), kind: 'dots', created: 3 },
    ] as GameDailyDoc[]);
    const order = await new GameStatsService(col).popular(30, now);
    // chess 12, ludo 10 (two days), then bluff and carrom tied at 9 in catalog order
    const tied = GAME_CATALOG.map((g) => g.kind).filter((k) => k === 'bluff' || k === 'carrom');
    expect(order).toEqual(['chess', 'ludo', ...tied]);
    expect(order).not.toContain('darts');
    expect(order).not.toContain('dots');
  });
});
