import { MongoClient, MongoServerError, type Db } from 'mongodb';
import { CHESS_PERFS, DM_KEEP_DAYS } from '../types.js';
import type { AdminAuditDoc, CoinDailyDoc, CupDoc, GameDailyDoc, AuditDoc, ChessGameDoc, ChessRatingDoc, Collections, DbNames, FriendDoc, GameDoc, MessageDoc, PushSubscriptionDoc, RivalTallyDoc, SeasonDoc, SessionDoc, SettingsDoc, UserDoc, PresetDoc } from './documents.js';

export interface MongoConnection {
  client: MongoClient;
  cols: Collections;
}

export async function connectMongo(uri: string, names: DbNames, onCommand?: () => void): Promise<MongoConnection> {
  const client = new MongoClient(uri, { maxPoolSize: 10, serverSelectionTimeoutMS: 10_000, appName: 'bluff-backend', monitorCommands: true });
  if (onCommand) client.on('commandStarted', onCommand);
  await client.connect();
  const db = client.db(names.db);
  const cols: Collections = {
    users: db.collection<UserDoc>(names.users),
    sessions: db.collection<SessionDoc>(names.sessions),
    games: db.collection<GameDoc>(names.games),
    audit: db.collection<AuditDoc>(names.audit),
    friends: db.collection<FriendDoc>(names.friends),
    settings: db.collection<SettingsDoc>(names.settings),
    push: db.collection<PushSubscriptionDoc>(names.push ?? 'push_subscriptions'),
    seasons: db.collection<SeasonDoc>(names.seasons ?? 'ranked_seasons'),
    messages: db.collection<MessageDoc>(names.messages ?? 'messages'),
    rivals: db.collection<RivalTallyDoc>(names.rivals ?? 'rival_tallies'),
    chessRatings: db.collection<ChessRatingDoc>(names.chessRatings ?? 'chess_ratings'),
    chessGames: db.collection<ChessGameDoc>(names.chessGames ?? 'chess_games'),
    presets: db.collection<PresetDoc>(names.presets ?? 'room_presets'),
    cups: db.collection<CupDoc>(names.cups ?? 'cups'),
    adminAudit: db.collection<AdminAuditDoc>('admin_audit'),
    gameDaily: db.collection<GameDailyDoc>('game_daily'),
    coinDaily: db.collection<CoinDailyDoc>('coin_daily'),
  };
  await Promise.all([
    cols.users.createIndex({ username: 1 }, { unique: true }),
    // coin rank on the profile counts richer players along this index instead of reading every account
    cols.users.createIndex({ coins: -1 }),
    // the admin list, newest first
    cols.users.createIndex({ createdAt: -1 }),
    // the people someone brought with their link
    cols.users.createIndex({ 'invite.by': 1 }, { sparse: true }),
    // game prices and cup entries still held: old ones without their game or cup go back (services/gameFees.ts, cups/store.ts)
    cols.users.createIndex({ 'gameFees.at': 1 }, { sparse: true }),
    cols.users.createIndex({ 'cupEntries.at': 1 }, { sparse: true }),
    // player search: the display name and each of its words, lower case, matched from the start
    cols.users.createIndex({ nameWords: 1 }),
    cols.sessions.createIndex({ tokenHash: 1 }, { unique: true }),
    // MongoDB deletes expired sessions by itself
    cols.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    // logout everywhere, blocking and session counts look sessions up by account
    cols.sessions.createIndex({ userId: 1 }),
    // the daily sweep of old games, by status and age
    cols.games.createIndex({ status: 1, endedAt: 1 }),
    cols.games.createIndex({ 'players.userId': 1, endedAt: -1 }),
    // admin Stats: accounts that opened the app today (accounts never seen are left out)
    cols.users.createIndex({ lastSeenAt: -1 }, { sparse: true }),
    // admin Stats: rated chess games over the last days
    cols.chessGames.createIndex({ endedAt: -1 }),
    // old replays to clear, oldest first (only games still holding one)
    cols.games.createIndex({ endedAt: 1 }, { partialFilterExpression: { replay: { $exists: true } } }),
    cols.audit.createIndex({ targetUserId: 1, createdAt: -1 }),
    // the settings page's latest changes
    cols.adminAudit.createIndex({ at: -1 }),
    // analytics windows by day
    cols.gameDaily.createIndex({ day: 1 }),
    cols.friends.createIndex({ pair: 1 }, { unique: true }),
    cols.friends.createIndex({ requester: 1 }),
    cols.friends.createIndex({ recipient: 1 }),
    cols.push.createIndex({ endpoint: 1 }, { unique: true }),
    cols.push.createIndex({ userId: 1 }),
    // a pair's thread by time, and unread counts
    cols.messages.createIndex({ pair: 1, at: -1 }),
    cols.messages.createIndex({ to: 1, read: 1 }),
    // each account's sent messages by time (support chats list)
    cols.messages.createIndex({ from: 1, at: -1 }),
    // a player's one Support thread by time (only messages that belong to one)
    cols.messages.createIndex({ sup: 1, at: -1 }, { sparse: true }),
    // MongoDB deletes private messages older than DM_KEEP_DAYS by itself
    ensureTtl(db, cols.messages.collectionName, 'at', DM_KEEP_DAYS * 86_400),
    // each account's presets per game, one per name
    cols.presets.createIndex({ userId: 1, game: 1, key: 1 }, { unique: true }),
    // each account's chess games, newest first
    cols.chessGames.createIndex({ userIds: 1, endedAt: -1 }),
    // cups: each account's cups newest first, the runner's unfinished cups at boot, join by code (unique over every cup)
    cols.cups.createIndex({ entrantIds: 1, updatedAt: -1 }),
    cols.cups.createIndex({ status: 1 }),
    cols.cups.createIndex({ code: 1 }, { unique: true }),
    // MongoDB deletes a finished cup at its purgeAt (60 days after it ended)
    ensureTtl(db, cols.cups.collectionName, 'purgeAt', 0),
    // the chess leaderboard: one index per perf, best first
    ...CHESS_PERFS.map((p) => cols.chessRatings.createIndex({ [`perfs.${p.id}.r`]: -1 }, { sparse: true })),
  ]);
  return { client, cols };
}

/** a TTL index on one date field; an older one with other options is changed in place; never throws */
async function ensureTtl(db: Db, collection: string, field: string, seconds: number): Promise<void> {
  try {
    await db.collection(collection).createIndex({ [field]: 1 }, { expireAfterSeconds: seconds });
  } catch (err) {
    try {
      // 85 IndexOptionsConflict: the same keys with another expiry, or none
      if (!(err instanceof MongoServerError) || err.code !== 85) throw err;
      await db.command({ collMod: collection, index: { keyPattern: { [field]: 1 }, expireAfterSeconds: seconds } });
    } catch (e) {
      console.error(`[db] could not set the ${collection}.${field} expiry:`, (e as Error).message);
    }
  }
}
