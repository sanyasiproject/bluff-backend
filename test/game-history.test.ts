import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GameDoc } from '../src/db/documents.js';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import type { AdminUserDetail, GameKind, GamePage, GameSummary } from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_history_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-history';

describe.skipIf(!MONGO)('game history pages (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let client: MongoClient;
  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const register = async (username: string) => {
    const body = (await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' })).body;
    return { token: body.token as string, id: body.user.id as string };
  };

  /** a saved game the player finished; null kind = an older game saved without a name */
  async function save(userId: string, kind: GameKind | null, minutesAgo: number, won: boolean) {
    // only the fields the list reads
    const config = kind ? { game: kind, decks: 1 } : { decks: 1 };
    const stats = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, picks: 0 };
    const at = new Date(Date.now() - minutesAgo * 60_000);
    const doc = {
      _id: new ObjectId(),
      roomCode: `R${minutesAgo}`,
      config,
      status: 'finished',
      startedAt: new Date(at.getTime() - 120_000),
      endedAt: at,
      durationSec: 120,
      stake: 0,
      pot: 0,
      players: [
        { userId: new ObjectId(userId), name: 'me', place: won ? 1 : 2, won, loser: !won, guest: false, kicked: false, coinChange: 0, bonus: 0, betChange: 0, stats },
        { userId: null, name: 'Guesty', place: won ? 2 : 1, won: !won, loser: won, guest: true, kicked: false, coinChange: 0, bonus: 0, betChange: 0, stats },
      ],
      winnerName: won ? 'me' : 'Guesty',
      loserName: won ? 'Guesty' : 'me',
      awards: [],
    } as unknown as GameDoc;
    await client.db(DB).collection<GameDoc>('games').insertOne(doc);
  }

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000 });
    client = new MongoClient(MONGO!);
    await client.connect();
  });

  afterAll(async () => {
    server.close();
    await client.db(DB).dropDatabase();
    await client.close();
    await store.close();
  });

  it('pages, filters by game and counts every game', async () => {
    const me = await register('gh_me');
    const other = await register('gh_other');
    // 13 games, newest first: 5 ludo, 4 chess, 2 bluff, 2 older nameless (Bluff)
    const kinds: (GameKind | null)[] = ['ludo', 'chess', 'ludo', 'bluff', 'chess', 'ludo', null, 'chess', 'ludo', 'bluff', 'chess', 'ludo', null];
    for (const [i, k] of kinds.entries()) await save(me.id, k, i + 1, i % 2 === 0);
    await save(other.id, 'darts', 1, true);

    const first = (await api().get('/api/me/games?page=1&limit=10').set(bearer(me.token))).body as GamePage;
    expect(first).toMatchObject({ total: 13, page: 1, size: 10, game: null });
    expect(first.games.map((g) => g.game)).toEqual(['ludo', 'chess', 'ludo', 'bluff', 'chess', 'ludo', 'bluff', 'chess', 'ludo', 'bluff']);
    expect(first.byGame).toEqual([
      { game: 'ludo', count: 5 },
      { game: 'bluff', count: 4 },
      { game: 'chess', count: 4 },
    ]);
    expect(first.games[0]).toMatchObject({ won: true, place: 1 });
    expect(first.games[1]).toMatchObject({ won: false, lost: true });

    const second = (await api().get('/api/me/games?page=2&limit=10').set(bearer(me.token))).body as GamePage;
    expect(second.games).toHaveLength(3);
    expect(second.games.map((g) => g.game)).toEqual(['chess', 'ludo', 'bluff']);
    // no game twice across pages
    expect(new Set([...first.games, ...second.games].map((g) => g.id)).size).toBe(13);

    // a page past the end (older games cleared meanwhile) comes back as the last page
    const past = (await api().get('/api/me/games?page=9&limit=10').set(bearer(me.token))).body as GamePage;
    expect(past.page).toBe(2);
    expect(past.games).toHaveLength(3);

    const ludo = (await api().get('/api/me/games?game=ludo&limit=10').set(bearer(me.token))).body as GamePage;
    expect(ludo).toMatchObject({ total: 5, game: 'ludo' });
    expect(ludo.games.every((g) => g.game === 'ludo')).toBe(true);
    expect(ludo.byGame).toEqual(first.byGame);

    // older games saved without a name count as Bluff
    const bluff = (await api().get('/api/me/games?game=bluff&limit=10').set(bearer(me.token))).body as GamePage;
    expect(bluff.total).toBe(4);

    expect((await api().get('/api/me/games?game=poker').set(bearer(me.token))).status).toBe(400);
    const none = (await api().get('/api/me/games?game=darts').set(bearer(me.token))).body as GamePage;
    expect(none).toMatchObject({ total: 0, page: 1, games: [] });
  });

  it('keeps the old list for older apps', async () => {
    const me = await register('gh_old');
    for (let i = 0; i < 3; i++) await save(me.id, 'snakes', i + 1, true);
    const games = (await api().get('/api/me/games?limit=10').set(bearer(me.token))).body.games as GameSummary[];
    expect(games.map((g) => g.game)).toEqual(['snakes', 'snakes', 'snakes']);
  });

  it('gives admins the same pages for any account', async () => {
    const boss = await register('gh_boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: 'gh_boss' });
    const player = await register('gh_player');
    for (let i = 0; i < 12; i++) await save(player.id, i < 4 ? 'carrom' : 'rang', i + 1, false);

    const detail = (await api().get(`/api/admin/users/${player.id}`).set(bearer(boss.token))).body as AdminUserDetail;
    expect(detail.games).toHaveLength(10);
    expect(detail.gamePage).toMatchObject({ total: 12, page: 1, size: 10 });

    const page2 = (await api().get(`/api/admin/users/${player.id}/games?page=2`).set(bearer(boss.token))).body as GamePage;
    expect(page2.games).toHaveLength(2);
    const carrom = (await api().get(`/api/admin/users/${player.id}/games?game=carrom`).set(bearer(boss.token))).body as GamePage;
    expect(carrom.total).toBe(4);

    expect((await api().get(`/api/admin/users/${player.id}/games`).set(bearer(player.token))).status).toBe(403);
    expect((await api().get('/api/admin/users/nope/games').set(bearer(boss.token))).status).toBe(404);
  });
});
