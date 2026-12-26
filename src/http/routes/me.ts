import { Router } from 'express';
import type { PlayerLook } from '../../models.js';
import type { Store } from '../../services/store.js';
import { SHOP_LOOK_KINDS, shopResponseOf, shopWearOf } from '../../services/shop.js';
import { toPublicUser } from '../../services/users.js';
import {
  BLOCKED_NAME_TEXT,
  type ContactResponse,
  type PasswordRequestResponse,
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  GAME_CATALOG,
  RESCUE,
  type GamePage,
  type HardMissionResponse,
  type LeagueResponse,
  type MissionsResponse,
  type PassClaimAllResponse,
  type PassClaimResponse,
  type PassResponse,
  type ProfileOverview,
  type PublicUser,
  type RivalsResponse,
  type ShopLookKind,
  type ShopResponse,
} from '../../types.js';
import { asPayload, parseContactKind, parseContactText, parseFlag, parseGameFilter, parseName, parsePassword, parseQueryInt } from '../../validate.js';
import { ApiError } from '../errors.js';
import { STAKED_GAME_TEXT } from '../../services/escrow.js';
import { ah, currentUser, friendRequestsOf, requireUser, userRateLimit } from '../middleware.js';
import type { DeliverDm } from './messages.js';
import { addPresetRoutes } from './presets.js';

/** what /api/me needs from the live rooms for staked games */
export interface MeStakes {
  /** seated in a running staked game: no shop buys until it ends */
  inStakedGame?: (userId: string) => boolean;
  /** the game a room code is playing on this server (held stakes) */
  liveGameOf?: (code: string) => string | null;
  /** rescue coins paid here: the room this account sits in shows them */
  coinsChanged?: (userId: string, coins: number) => void;
}

export function meRoutes(
  store: Store,
  onLookChanged: (userId: string, look: PlayerLook) => void,
  stakes: MeStakes = {},
  deliver: DeliverDm = () => {},
  // a changed password ends the account's other logins and their game connections
  signOut: (userId: string, token?: string) => void = () => {},
): Router {
  const r = Router();
  // rooms the player is in show the new look at once
  const lookChanged = (user: PublicUser) =>
    onLookChanged(user.id, { avatar: user.avatar, back: user.cardBack ?? DEFAULT_CARD_BACK, table: user.tableTheme ?? DEFAULT_TABLE_THEME });
  r.use(requireUser(store));
  addPresetRoutes(r, store);
  // look changes broadcast to the whole room: 20 a minute per user, shared
  const lookLimit = userRateLimit(20, 60_000);
  // profile pins: 20 a minute per user, apart from looks
  const pinLimit = userRateLimit(20, 60_000);
  // tries at the current password: 5 per 15 minutes per account
  // messages to the admins: the day's one is claimed in the database; this only stops a script hammering it
  // since 2026-12-26 the day's CONTACT_PER_DAY are counted there
  const contactLimit = userRateLimit(10, 60_000);

  // opening the app counts as the day's login, so the daily bonus is paid here too
  r.get(
    '/',
    ah(async (_req, res) => {
      // a stake held for a game that's long gone comes back first, and what a game that never got saved cost
      const before = currentUser(res);
      const liveGame = stakes.liveGameOf ?? (() => null);
      // the account was read a moment ago: with no stake held and no game price kept on it, there is nothing to look for
      let back = 0;
      // true until the visit ends knowing it changed nothing (a failure half-way counts as a change)
      let changed = true;
      try {
        if (before.held) back += await store.escrow.refundOrphanOf(before._id, liveGame);
        if (before.gameFees?.length) back += await store.gameFees.refundOrphanOf(before._id, liveGame);
        const daily = await store.users.claimLoginBonus(back > 0 ? { ...before, coins: before.coins + back, held: undefined } : before);
        // a new ranked season since last time: last season goes into the history and the rank drops a little
        const rolled = await store.ranked.rollover(daily.user);
        // admin gifts waiting for this account are paid now, once (shown as one popup)
        const { user: gifted, paid } = await store.gifts.claim(rolled);
        // still low after all of that: rescue coins, and a room they sit in shows the new balance
        const rescue = gifted.coins < RESCUE.below ? await store.rescue.pay(gifted._id) : null;
        const user = rescue?.user ?? gifted;
        if (rescue) stakes.coinsChanged?.(user._id.toHexString(), user.coins);
        // counted with the login check; asked for here only when that didn't
        const friendRequests = friendRequestsOf(res) ?? (await store.friends.incomingCount(user._id));
        changed = back > 0 || user !== before;
        res.json({ user: toPublicUser(user), bonus: daily.bonus, friendRequests, ...(paid.length > 0 ? { gifts: paid } : {}), ...(rescue && { rescue: rescue.paid }) });
      } finally {
        // whatever this visit paid or gave back is seen by the next request, whoever sends it
        if (changed) store.users.forgetUser(before._id);
      }
    }),
  );

  // the daily spin wheel: one free spin per IST day
  r.post(
    '/spin',
    ah(async (_req, res) => {
      res.json(await store.spin.spin(currentUser(res)._id));
    }),
  );

  // bringing friends: who I brought and my friend spins, and using one
  r.get(
    '/invites',
    ah(async (_req, res) => {
      res.json(await store.invites.mine(currentUser(res)._id));
    }),
  );

  r.post(
    '/friend-spin',
    ah(async (_req, res) => {
      res.json(await store.invites.spin(currentUser(res)._id));
    }),
  );

  r.get(
    '/overview',
    ah(async (_req, res) => {
      const me = currentUser(res);
      const [overview, friends] = await Promise.all([store.users.overview(me), store.friends.countFor(me._id)]);
      const body: ProfileOverview = { ...overview, friends };
      res.json(body);
    }),
  );

  // this week's friends league board, and last week's
  r.get(
    '/league',
    ah(async (_req, res) => {
      const body: LeagueResponse = await store.league.board(currentUser(res)._id);
      res.json(body);
    }),
  );

  // leave me off my friends' league boards, or put me back
  r.post(
    '/league/hide',
    ah(async (req, res) => {
      const hidden = asPayload(req.body).hidden;
      if (typeof hidden !== 'boolean') throw new ApiError(400, 'Say whether to hide you');
      const me = currentUser(res)._id;
      await store.league.setHidden(me, hidden);
      const body: LeagueResponse = await store.league.board(me);
      res.json(body);
    }),
  );

  // my records against every friend I've finished a game with
  r.get(
    '/rivals',
    ah(async (_req, res) => {
      const body: RivalsResponse = await store.rivals.list(currentUser(res)._id);
      res.json(body);
    }),
  );

  // today's and this week's missions; a new day or week deals a fresh set
  r.get(
    '/missions',
    ah(async (_req, res) => {
      const me = currentUser(res);
      const body: MissionsResponse = await store.missions.get(me._id, new Date(), me);
      res.json(body);
    }),
  );

  // today's one free swap of an unfinished daily or weekly mission
  r.post(
    '/missions/swap',
    ah(async (req, res) => {
      const id = asPayload(req.body).id;
      if (typeof id !== 'string' || id.length > 40) throw new ApiError(400, "That isn't one of your missions");
      const body: MissionsResponse = await store.missions.swap(currentUser(res)._id, id);
      res.json(body);
    }),
  );

  // buys this week's hard mission at the price the app showed: 7 days to finish it, XP only
  r.post(
    '/missions/hard',
    ah(async (req, res) => {
      const body: HardMissionResponse = await store.missions.buyHard(currentUser(res)._id, asPayload(req.body).price);
      res.json(body);
    }),
  );

  // the season pass for the ranked season now on: XP, tiers reached and claimed
  r.get(
    '/pass',
    ah(async (_req, res) => {
      const me = currentUser(res);
      const body: PassResponse = await store.pass.get(me._id, new Date(), me);
      res.json(body);
    }),
  );

  // claim one reached tier's reward (never automatic); a tier pays once
  r.post(
    '/pass/claim',
    ah(async (req, res) => {
      const tier = asPayload(req.body).tier;
      if (typeof tier !== 'number' || !Number.isInteger(tier)) throw new ApiError(400, 'That tier is not on the pass');
      const body: PassClaimResponse = await store.pass.claim(currentUser(res)._id, tier);
      res.json(body);
    }),
  );

  // claim every reached tier's reward at once
  r.post(
    '/pass/claim-all',
    ah(async (_req, res) => {
      const body: PassClaimAllResponse = await store.pass.claimAll(currentUser(res)._id);
      res.json(body);
    }),
  );

  // asks every admin for a password change: a private message from this account, once every PASSWORD_REQUEST_EVERY_H hours
  // the same daily message as POST /contact with kind 'password' (older apps still call this)
  // now one of the day's CONTACT_PER_DAY, counted with /contact and the Support reply box
  r.post(
    '/password-request',
    ah(async (_req, res) => {
      const sent = await store.support.contact(currentUser(res)._id, 'password', '');
      for (const l of sent.live) deliver(l.body, l.to);
      const body: PasswordRequestResponse = { ok: true, nextAt: sent.nextAt };
      res.json(body);
    }),
  );

  // one message to the admins, whatever it is about, once every PASSWORD_REQUEST_EVERY_H hours per account; the player never sees who gets it
  // since 2026-12-26: CONTACT_PER_DAY an IST day; the answer says how many are left
  r.post(
    '/contact',
    contactLimit,
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const kind = parseContactKind(b.kind);
      // blocked words are saved and sent as ***
      const text = store.settings.switches.words.mask(parseContactText(b.text, kind === 'password'));
      const { live, ...body } = await store.support.contact(currentUser(res)._id, kind, text);
      for (const l of live) deliver(l.body, l.to);
      const answer: ContactResponse = body;
      res.json(answer);
    }),
  );

  // the player's own display name: the first change any time, then once every NAME_CHANGE_DAYS
  r.post(
    '/name',
    ah(async (req, res) => {
      const name = parseName(asPayload(req.body).displayName);
      if (store.settings.switches.words.hasBlocked(name)) throw new ApiError(400, BLOCKED_NAME_TEXT);
      const user = await store.users.changeOwnName(currentUser(res)._id, name);
      // their seat in a live room shows the new name at once
      onLookChanged(user.id, { avatar: user.avatar, back: user.cardBack ?? DEFAULT_CARD_BACK, table: user.tableTheme ?? DEFAULT_TABLE_THEME, name: user.displayName });
      res.json({ user });
    }),
  );

  // a face on a background ("fox.sunset"), or null for the first letter; locked ones need the level first
  r.post(
    '/avatar',
    lookLimit,
    ah(async (req, res) => {
      const avatar = asPayload(req.body).avatar;
      if (avatar !== null && (typeof avatar !== 'string' || avatar.length > 40)) throw new ApiError(400, 'Pick one of the avatars');
      const user = await store.users.setAvatar(currentUser(res)._id, avatar);
      lookChanged(user);
      res.json({ user });
    }),
  );

  // the card back everyone sees on this player's cards, or null for the classic one; locked ones need the level first
  r.post(
    '/back',
    lookLimit,
    ah(async (req, res) => {
      const back = asPayload(req.body).back;
      if (back !== null && (typeof back !== 'string' || back.length > 20)) throw new ApiError(400, 'Pick one of the card backs');
      const user = await store.users.setCardBack(currentUser(res)._id, back);
      lookChanged(user);
      res.json({ user });
    }),
  );

  // the table theme: their felt, and the seat box everyone sees round their name; null for classic green
  r.post(
    '/table',
    lookLimit,
    ah(async (req, res) => {
      const table = asPayload(req.body).table;
      if (table !== null && (typeof table !== 'string' || table.length > 20)) throw new ApiError(400, 'Pick one of the tables');
      const user = await store.users.setTableTheme(currentUser(res)._id, table);
      lookChanged(user);
      res.json({ user });
    }),
  );

  // named cups pinned to the profile, in order: keys like "knockout:solo", at most 3, each one won
  r.post(
    '/featured-cups',
    pinLimit,
    ah(async (req, res) => {
      const user = await store.users.setFeaturedCups(currentUser(res)._id, asPayload(req.body).keys);
      res.json({ user });
    }),
  );

  // the coin shop: what's running and what's worn
  r.get(
    '/shop',
    ah(async (_req, res) => {
      // from the account the login check just read (dropped at once by a buy, a game's end and coins moving at a table)
      const body: ShopResponse = shopResponseOf(currentUser(res));
      res.json(body);
    }),
  );

  // rent an item for its day or week (again: adds the time); a look is worn at once and shows in their room
  r.post(
    '/shop/buy',
    ah(async (req, res) => {
      const id = asPayload(req.body).id;
      if (typeof id !== 'string' || id.length > 40) throw new ApiError(400, 'That item is not in the shop');
      if (stakes.inStakedGame?.(currentUser(res)._id.toHexString())) throw new ApiError(400, STAKED_GAME_TEXT);
      const { shop, user } = await store.shop.buy(currentUser(res)._id, id);
      const pub = toPublicUser(user);
      onLookChanged(pub.id, { avatar: pub.avatar, back: pub.cardBack ?? DEFAULT_CARD_BACK, table: pub.tableTheme ?? DEFAULT_TABLE_THEME, shop: shopWearOf(user) });
      res.json({ shop, user: pub });
    }),
  );

  // show another of their running looks of a kind, or none (id null)
  r.post(
    '/shop/wear',
    lookLimit,
    ah(async (req, res) => {
      const { kind, id } = asPayload(req.body);
      if (typeof kind !== 'string' || !(SHOP_LOOK_KINDS as readonly string[]).includes(kind)) throw new ApiError(400, 'Pick aura, win or entry');
      if (id !== null && (typeof id !== 'string' || id.length > 40)) throw new ApiError(400, 'Pick one of your shop items');
      const { shop, user } = await store.shop.wear(currentUser(res)._id, kind as ShopLookKind, id);
      const pub = toPublicUser(user);
      onLookChanged(pub.id, { avatar: pub.avatar, back: pub.cardBack ?? DEFAULT_CARD_BACK, table: pub.tableTheme ?? DEFAULT_TABLE_THEME, shop: shopWearOf(user) });
      res.json({ shop, user: pub });
    }),
  );

  // star or unstar a game: favourites lead the home list on every phone of this account
  r.post(
    '/favourite-game',
    ah(async (req, res) => {
      const b = asPayload(req.body);
      const kind = GAME_CATALOG.find((g) => g.kind === b.game)?.kind;
      if (!kind) throw new ApiError(400, 'Unknown game');
      res.json({ user: await store.users.setFavGame(currentUser(res)._id, kind, parseFlag(b.on, 'Favourite')) });
    }),
  );

  // the practice tutorial for a game was finished or skipped: it isn't offered again on any phone
  r.post(
    '/tutorial',
    ah(async (req, res) => {
      const game = asPayload(req.body).game;
      const kind = GAME_CATALOG.find((g) => g.kind === game)?.kind;
      if (!kind) throw new ApiError(400, 'Unknown game');
      res.json({ user: await store.users.markTutorial(currentUser(res)._id, kind) });
    }),
  );

  r.get(
    '/games',
    ah(async (req, res) => {
      // older apps send only limit and read games; newer ones page and filter by game
      const limit = parseQueryInt(req.query.limit, 20, 50) || 20;
      const page = parseQueryInt(req.query.page, 1, 100_000) || 1;
      const result: GamePage = await store.games.pageFor(currentUser(res)._id, page, limit, parseGameFilter(req.query.game));
      res.json(result);
    }),
  );

  // a game I played, move by move; 404 for others' games and older games without a replay
  r.get(
    '/games/:id/replay',
    ah(async (req, res) => {
      const me = currentUser(res);
      const replay = await store.games.replayFor(String(req.params.id), me._id, me.role === 'admin');
      if (!replay) throw new ApiError(404, 'No replay for this game');
      res.json(replay);
    }),
  );

  return r;
}
