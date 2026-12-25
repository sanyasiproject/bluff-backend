import { Router, type RequestHandler, type Response } from 'express';
import { ObjectId } from 'mongodb';
import type { Presence } from '../../presence.js';
import type { Store } from '../../services/store.js';
import type { FriendsResponse, FriendView, Phase } from '../../types.js';
import { asPayload, parseFlag, parseSearch, parseUserId, parseUsername } from '../../validate.js';
import { ah, currentUser, requireUser, userRateLimit } from '../middleware.js';
import type { DmCleared } from './messages.js';

/** tells a user's open apps that their friends or requests changed */
export type NotifyFriends = (userId: string) => void;

/** the room a user is in (its code and stage), or null */
export type RoomOfUser = (userId: string) => { code: string; phase: Phase } | null;

export function friendRoutes(store: Store, presence: Presence, notify: NotifyFriends, roomOf: RoomOfUser, limited: RequestHandler, onDmCleared: DmCleared): Router {
  // both people's open apps hear about it (the one who acted may have it open on another screen or phone), so nobody polls
  const notifyBoth = (res: Response, otherId: string) => {
    notify(otherId);
    notify(currentUser(res)._id.toHexString());
  };
  const r = Router();
  r.use(requireUser(store));
  // the list: 60 a minute per account, its own count
  const listLimit = userRateLimit(60, 60_000, "You're opening your friends too fast. Wait a minute and try again");
  // search: 30 a minute per account, on top of the shared count
  const searchLimit = userRateLimit(30, 60_000, "You're searching too fast. Wait a minute and try again");

  /** live parts: online now, whether they're in my room, another room (and its stage), or free to invite */
  const live = (list: FriendView[], myRoom: string | null): FriendView[] =>
    list.map((f) => {
      const theirs = roomOf(f.id);
      const here = theirs?.code === myRoom;
      const online = presence.isOnline(f.id);
      return {
        ...f,
        online,
        lastSeen: online ? null : f.lastSeen,
        inRoom: !theirs ? null : here ? 'here' : 'other',
        roomPhase: theirs && !here ? theirs.phase : null,
      };
    });

  /** requests either way: nothing live about someone who isn't my friend yet */
  const still = (list: FriendView[]): FriendView[] => list.map((f) => ({ ...f, online: false, lastSeen: null, inRoom: null, roomPhase: null }));

  r.get(
    '/',
    listLimit,
    ah(async (_req, res) => {
      const me = currentUser(res)._id;
      const lists = await store.friends.list(me);
      const myRoom = roomOf(me.toHexString())?.code ?? null;
      const body: FriendsResponse = {
        // my favourites first, then online friends, then by name (the list comes sorted by favourite and name)
        friends: live(lists.friends, myRoom).sort((a, b) => Number(!!b.favourite) - Number(!!a.favourite) || Number(b.online) - Number(a.online)),
        incoming: still(lists.incoming),
        outgoing: still(lists.outgoing),
      };
      res.json(body);
    }),
  );

  r.get(
    '/search',
    limited,
    searchLimit,
    ah(async (req, res) => {
      const players = await store.friends.search(currentUser(res)._id, parseSearch(req.query.q));
      // online status and last online time only for people who are already friends
      res.json({
        players: players.map((p) => {
          const online = p.status === 'friend' ? presence.isOnline(p.id) : null;
          return { ...p, online, lastSeen: online === false ? p.lastSeen : null };
        }),
      });
    }),
  );

  r.post(
    '/request',
    limited,
    ah(async (req, res) => {
      const { result, otherId } = await store.friends.request(currentUser(res), parseUsername(asPayload(req.body).username));
      notifyBoth(res, otherId.toHexString());
      res.json({ result });
    }),
  );

  r.post(
    '/:id/accept',
    limited,
    ah(async (req, res) => {
      const otherId = parseUserId(req.params.id);
      await store.friends.accept(currentUser(res)._id, new ObjectId(otherId));
      notifyBoth(res, otherId);
      res.status(204).end();
    }),
  );

  // star or unstar a friend; only my own apps hear about it (the friend never sees it)
  r.post(
    '/:id/favourite',
    limited,
    ah(async (req, res) => {
      const me = currentUser(res)._id;
      const otherId = parseUserId(req.params.id);
      await store.friends.setFavourite(me, new ObjectId(otherId), parseFlag(asPayload(req.body).on, 'Favourite'));
      notify(me.toHexString());
      res.status(204).end();
    }),
  );

  r.post(
    '/:id/remove',
    limited,
    ah(async (req, res) => {
      const me = currentUser(res)._id;
      const otherId = parseUserId(req.params.id);
      await store.friends.remove(me, new ObjectId(otherId));
      // the chat goes with the friendship, for both of them
      await store.messages.clearChat(me.toHexString(), otherId);
      onDmCleared({ by: me.toHexString(), other: otherId });
      notifyBoth(res, otherId);
      res.status(204).end();
    }),
  );

  return r;
}
