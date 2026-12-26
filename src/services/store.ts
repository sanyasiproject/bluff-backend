import type { DbNames } from '../db/documents.js';
import { connectMongo } from '../db/mongo.js';
import { AdminStatsService } from './adminStats.js';
import { ChessService } from './chess.js';
import { CoinAlertService } from './coinAlerts.js';
import { coinLedger } from './coinLedger.js';
import { EconomyService } from './economy.js';
import { GameStatsService } from './gameStats.js';
import { FriendService } from './friends.js';
import { GameRecorder } from './games.js';
import { GiftService, type GiftDoc } from './gifts.js';
import { InviteService } from './invites.js';
import { LeagueService } from './league.js';
import { MissionService } from './missions.js';
import { MessageService } from './messages.js';
import { RankedService } from './ranked.js';
import { RivalService } from './rivals.js';
import { SeasonPassService } from './seasonPass.js';
import { PresetService } from './presets.js';
import { PushService, type PushOptions } from './push.js';
import { QueryService } from './queries.js';
import { SettingsService } from './settings.js';
import { ShopService } from './shop.js';
import { StakeEscrow } from './escrow.js';
import { GameFees } from './gameFees.js';
import { RescueService } from './rescue.js';
import { SpinService } from './spin.js';
import { SupportService } from './support.js';
import { UserService, type UserServiceOptions } from './users.js';
import { readDbSpace } from './dbSpace.js';
import type { RenderKey } from './renderUsage.js';
import { UsageService, type UsageDailyDoc } from './usage.js';
import { UsageMeter } from './usageMeter.js';
import type { LiveRoomsCollection } from '../persist/types.js';
import { CupStore } from '../cups/store.js';

/** everything backed by MongoDB; null when the server runs guest-only */
export interface Store {
  users: UserService;
  games: GameRecorder;
  missions: MissionService;
  league: LeagueService;
  rivals: RivalService;
  ranked: RankedService;
  friends: FriendService;
  messages: MessageService;
  /** a player's one Support thread in place of a chat per admin, and the game's own notices */
  support: SupportService;
  /** Admin → Queries: the one inbox all admins share (services/queries.ts) */
  queries: QueryService;
  settings: SettingsService;
  shop: ShopService;
  /** staked games' stakes held from the start until the game is saved */
  escrow: StakeEscrow;
  /** what games that cost coins took at the start, until the game is saved */
  gameFees: GameFees;
  /** coins for accounts that ran low */
  rescue: RescueService;
  spin: SpinService;
  pass: SeasonPassService;
  push: PushService;
  /** saved room settings per account */
  presets: PresetService;
  /** chess ratings, leaderboard and saved chess games */
  chess: ChessService;
  /** live rooms saved for restarts (src/persist) */
  liveRooms: LiveRoomsCollection;
  /** counts for the admin Stats page, cached */
  adminStats: AdminStatsService;
  /** game analytics counters (game_daily) */
  gameStats: GameStatsService;
  /** how close hosting is to its limits (usage_daily) */
  usage: UsageService;
  /** the coin ledger report and balances (coin_daily) */
  economy: EconomyService;
  /** admin gifts to many accounts, claimed on GET /api/me (gifts) */
  gifts: GiftService;
  /** the reward for bringing a friend (services/invites.ts) */
  invites: InviteService;
  /** coin farming alerts for the admin Economy tab, cached */
  alerts: CoinAlertService;
  /** cups (tournaments outside rooms), and trophies on accounts */
  cups: CupStore;
  close: () => Promise<void>;
}

/** push: keys for friend-invite notifications; leave out to run without them */
export async function createStore(uri: string, names: DbNames, opts: UserServiceOptions & { push?: PushOptions | null; renderKey?: RenderKey | null }): Promise<Store> {
  // started before the first connection, so none is missed
  const meter = new UsageMeter();
  meter.start();
  const { client, cols } = await connectMongo(uri, names, () => meter.op()).catch((err: unknown) => {
    meter.stop();
    throw err;
  });
  const settings = new SettingsService(cols);
  await settings.load();
  // saving a game counts it for each player's missions, weekly league, rank and season pass
  const missions = new MissionService(cols, settings);
  const league = new LeagueService(cols);
  const ranked = new RankedService(cols, settings);
  const pass = new SeasonPassService(cols, settings);
  const friends = new FriendService(cols);
  const rivals = new RivalService(cols);
  const users = new UserService(cols, opts);
  // an account that changes is dropped from every friends list that shows it
  users.onChanged = (id) => friends.forget(id);
  const invites = new InviteService(cols);
  const messages = new MessageService(cols, friends);
  const support = new SupportService(cols, friends, messages);
  // support chats from before the one Support thread show in each player's thread, in the background
  void support.backfill().catch((err: Error) => console.error('[support] thread backfill failed:', err.message));
  // accounts from before name search used nameWords get them, in the background
  void users.backfillNameWords().catch((err: Error) => console.error('[users] name words backfill failed:', err.message));
  // games saved before the head-to-head totals existed are added once, in the background
  void rivals.backfillOnce().catch((err: Error) => console.error('[rivals] backfill failed:', err.message));
  // counters are written every 30 s and at close
  const gameStats = new GameStatsService(cols.gameDaily);
  gameStats.start();
  coinLedger.attach(cols.coinDaily);
  const usage = new UsageService(client.db(names.db).collection<UsageDailyDoc>('usage_daily'), meter, opts.renderKey ?? null, () => readDbSpace(client.db(names.db)));
  usage.start();
  const liveRooms = client.db(names.db).collection('live_rooms') as unknown as LiveRoomsCollection;
  const gifts = new GiftService(cols, client.db(names.db).collection<GiftDoc>('gifts'));
  const alerts = new CoinAlertService(cols);
  // their indexes; a failure never stops the start
  await Promise.all([gifts.ensureIndexes(), alerts.ensureIndexes()]).catch((err: Error) => console.error('[gifts] index setup failed:', err.message));
  return {
    users,
    games: new GameRecorder(cols, missions, league, ranked, pass, rivals, invites),
    missions,
    league,
    rivals,
    ranked,
    friends,
    messages,
    support,
    queries: new QueryService(cols, messages),
    settings,
    shop: new ShopService(cols),
    escrow: new StakeEscrow(cols),
    gameFees: new GameFees(cols),
    rescue: new RescueService(cols),
    spin: new SpinService(cols),
    pass,
    push: new PushService(cols, opts.push ?? null),
    presets: new PresetService(cols),
    chess: new ChessService(cols, client),
    liveRooms,
    adminStats: new AdminStatsService(cols, liveRooms, Date.now, client.db(names.db)),
    gameStats,
    usage,
    economy: new EconomyService(cols),
    gifts,
    invites,
    alerts,
    cups: new CupStore(cols),
    close: async () => {
      await Promise.allSettled([gameStats.stop(), coinLedger.stop(), usage.stop()]);
      await client.close();
    },
  };
}
