import { shopWearOf } from './shop.js';
import { MongoServerError, ObjectId, type WithId } from 'mongodb';
import type { Collections, FriendDoc, UserDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import { levelOf, type AdminFriend, type AdminFriendsResponse, type FriendView, type PlayerSearchResult, type PublicProfile } from '../types.js';
import { rankBadgeOf, seasonsPlayed } from './ranked.js';
import { avatarOf, escapeRegex, lastSeenOf, statsOf } from './users.js';
import { featuredCupsOf } from '../cups/featured.js';
import { TtlCache } from '../cache.js';

/** how long a friends list read from the database is reused; the apps ask for it every 20 s to show who is online */
export const FRIEND_LIST_MS = 60_000;
type FriendLists = { friends: FriendView[]; incoming: FriendView[]; outgoing: FriendView[] };

/** one key for a pair of accounts, the same either way round */
export const pairOf = (a: ObjectId, b: ObjectId) => [a.toHexString(), b.toHexString()].sort().join('_');

/** friend requests and friendships; one document per pair of users */
export class FriendService {
  constructor(private readonly cols: Collections) {}

  /** each account's lists as last read (src/cache.ts: copies only), and for every account shown in one, whose lists show it */
  private lists = new TtlCache<FriendLists>(FRIEND_LIST_MS);
  private shownIn = new Map<string, Set<string>>();

  /**
   * online and inRoom are filled in by the caller from live presence and rooms.
   * Reused for FRIEND_LIST_MS; forget() drops it the moment a friendship or one of the accounts in it changes
   */
  list(me: ObjectId): Promise<FriendLists> {
    const key = me.toHexString();
    const load = this.lists.get(key, () => this.readList(me));
    void load.then(
      (l) => {
        // dropped while it was read: nothing is remembered about it
        if (!this.lists.holds(key, load)) return;
        if (this.shownIn.size > 20_000) this.shownIn.clear();
        for (const f of [...l.friends, ...l.incoming, ...l.outgoing]) {
          const owners = this.shownIn.get(f.id) ?? new Set<string>();
          owners.add(key);
          this.shownIn.set(f.id, owners);
        }
      },
      () => {},
    );
    return load;
  }

  /** these accounts' friendships changed, or the accounts themselves did (name, avatar, level, last seen, deleted): their lists, and every list that shows them, are read fresh next time */
  forget(...ids: (ObjectId | string)[]): void {
    for (const raw of ids) {
      const id = typeof raw === 'string' ? raw : raw.toHexString();
      this.lists.drop(id);
      for (const owner of this.shownIn.get(id) ?? []) this.lists.drop(owner);
      this.shownIn.delete(id);
    }
  }

  private async readList(me: ObjectId): Promise<FriendLists> {
    // one call: my links, each with the other account joined on (along the accounts' _id)
    const links = await this.cols.friends
      .aggregate<FriendDoc & { u: Pick<WithId<UserDoc>, '_id' | 'username' | 'displayName' | 'stats' | 'avatar' | 'lastSeenAt' | 'lastLoginAt' | 'blocked'>[] }>([
        { $match: { $or: [{ requester: me }, { recipient: me }] } },
        { $set: { other: { $cond: [{ $eq: ['$requester', me] }, '$recipient', '$requester'] } } },
        { $lookup: { from: this.cols.users.collectionName, localField: 'other', foreignField: '_id', as: 'u' } },
        { $project: { requester: 1, recipient: 1, status: 1, favBy: 1, 'u._id': 1, 'u.username': 1, 'u.displayName': 1, 'u.stats': 1, 'u.avatar': 1, 'u.lastSeenAt': 1, 'u.lastLoginAt': 1, 'u.blocked': 1 } },
      ])
      .toArray();
    const view = (f: (typeof links)[number]): FriendView[] => {
      // blocked accounts are left out
      const u = f.u[0]?.blocked === true ? undefined : f.u[0];
      return u
        ? [
            {
              id: u._id.toHexString(),
              username: u.username,
              displayName: u.displayName,
              avatar: avatarOf(u),
              online: false,
              // only friends get it; the caller clears it while they're online
              lastSeen: f.status === 'accepted' ? lastSeenOf(u) : null,
              level: levelOf(statsOf(u)),
              inRoom: null,
              roomPhase: null,
              ...(f.status === 'accepted' ? { favourite: !!f.favBy?.some((id) => id.equals(me)) } : {}),
            },
          ]
        : [];
    };
    const byName = (a: FriendView, b: FriendView) => a.displayName.localeCompare(b.displayName);
    // my favourites first, each part by name
    const favFirst = (a: FriendView, b: FriendView) => Number(!!b.favourite) - Number(!!a.favourite) || byName(a, b);
    return {
      friends: links.filter((f) => f.status === 'accepted').flatMap(view).sort(favFirst),
      incoming: links.filter((f) => f.status === 'pending' && f.recipient.equals(me)).flatMap(view).sort(byName),
      outgoing: links.filter((f) => f.status === 'pending' && f.requester.equals(me)).flatMap(view).sort(byName),
    };
  }

  /** sends a request; if they already asked me, this accepts it instead */
  async request(me: Pick<WithId<UserDoc>, '_id'>, username: string): Promise<{ result: 'sent' | 'accepted'; otherId: ObjectId }> {
    const other = await this.cols.users.findOne({ username }, { projection: { _id: 1 } });
    if (!other) throw new ApiError(404, 'No player with that username');
    if (other._id.equals(me._id)) throw new ApiError(400, "That's you!");
    const pair = pairOf(me._id, other._id);
    const existing = await this.cols.friends.findOne({ pair });
    if (existing?.status === 'accepted') throw new ApiError(409, 'You are already friends');
    if (existing?.requester.equals(other._id)) {
      await this.assertAllowed(me._id, other._id);
      await this.cols.friends.updateOne({ _id: existing._id }, { $set: { status: 'accepted', acceptedAt: new Date() } });
      this.forget(me._id, other._id);
      return { result: 'accepted', otherId: other._id };
    }
    if (existing) throw new ApiError(409, 'Request already sent');
    await this.assertAllowed(me._id, other._id);
    try {
      await this.cols.friends.insertOne({
        _id: new ObjectId(),
        pair,
        requester: me._id,
        recipient: other._id,
        status: 'pending',
        createdAt: new Date(),
      });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) throw new ApiError(409, 'Request already sent');
      throw err;
    } finally {
      this.forget(me._id, other._id);
    }
    return { result: 'sent', otherId: other._id };
  }

  async accept(me: ObjectId, otherId: ObjectId): Promise<void> {
    await this.assertAllowed(me, otherId);
    const res = await this.cols.friends.updateOne(
      { pair: pairOf(me, otherId), recipient: me, status: 'pending' },
      { $set: { status: 'accepted', acceptedAt: new Date() } },
    );
    this.forget(me, otherId);
    if (res.matchedCount === 0) throw new ApiError(404, 'No friend request from that player');
  }

  /** stars or unstars a friend for me alone; any number of friends can be favourites */
  async setFavourite(me: ObjectId, otherId: ObjectId, on: boolean): Promise<void> {
    const res = await this.cols.friends.updateOne(
      { pair: pairOf(me, otherId), status: 'accepted' },
      on ? { $addToSet: { favBy: me } } : { $pull: { favBy: me } },
    );
    this.forget(me, otherId);
    if (res.matchedCount === 0) throw new ApiError(404, 'That player is not your friend');
  }

  /** declines, cancels or unfriends, whichever applies */
  async remove(me: ObjectId, otherId: ObjectId): Promise<void> {
    await this.cols.friends.deleteOne({ pair: pairOf(me, otherId) });
    this.forget(me, otherId);
  }

  /** an admin's friend bans: either account banned from friends, or this pair blocked */
  private async assertAllowed(me: ObjectId, otherId: ObjectId): Promise<void> {
    const users = await this.cols.users.find({ _id: { $in: [me, otherId] } }, { projection: { friendBan: 1, friendBlocks: 1 } }).toArray();
    const mine = users.find((u) => u._id.equals(me));
    const theirs = users.find((u) => u._id.equals(otherId));
    if (mine?.friendBan) throw new ApiError(403, "You can't add friends right now");
    if (theirs?.friendBan) throw new ApiError(403, "This player can't add friends right now");
    if (mine?.friendBlocks?.some((id) => id.equals(otherId)) || theirs?.friendBlocks?.some((id) => id.equals(me))) {
      throw new ApiError(403, "You can't be friends with this player");
    }
  }

  /** admin: an account's friends, requests both ways and bans */
  async adminList(userId: ObjectId): Promise<AdminFriendsResponse> {
    const user = await this.cols.users.findOne({ _id: userId }, { projection: { friendBan: 1, friendBlocks: 1 } });
    if (!user) throw new ApiError(404, 'User not found');
    const links = await this.cols.friends.find({ $or: [{ requester: userId }, { recipient: userId }] }).toArray();
    const otherOf = (f: FriendDoc) => (f.requester.equals(userId) ? f.recipient : f.requester);
    const blocks = user.friendBlocks ?? [];
    const people = await this.cols.users
      .find({ _id: { $in: [...links.map(otherOf), ...blocks] } }, { projection: { username: 1, displayName: 1, avatar: 1 } })
      .toArray();
    const byId = new Map(people.map((u) => [u._id.toHexString(), u]));
    const person = (id: ObjectId, since: Date | null | undefined): AdminFriend[] => {
      const u = byId.get(id.toHexString());
      return u ? [{ id: u._id.toHexString(), username: u.username, displayName: u.displayName, avatar: avatarOf(u), since: since?.toISOString() ?? null }] : [];
    };
    const ofLink = (f: FriendDoc) => person(otherOf(f), f.acceptedAt ?? f.createdAt);
    const byName = (a: AdminFriend, b: AdminFriend) => a.displayName.localeCompare(b.displayName);
    return {
      friends: links.filter((f) => f.status === 'accepted').flatMap(ofLink).sort(byName),
      incoming: links.filter((f) => f.status === 'pending' && f.recipient.equals(userId)).flatMap(ofLink).sort(byName),
      outgoing: links.filter((f) => f.status === 'pending' && f.requester.equals(userId)).flatMap(ofLink).sort(byName),
      blocked: blocks.flatMap((id) => person(id, null)).sort(byName),
      friendBan: !!user.friendBan,
    };
  }

  /** admin: removes a friendship or a request between two accounts; false when there was none */
  async adminRemove(userId: ObjectId, otherId: ObjectId): Promise<boolean> {
    const res = await this.cols.friends.deleteOne({ pair: pairOf(userId, otherId) });
    this.forget(userId, otherId);
    return res.deletedCount > 0;
  }

  /** admin: no new friends for this account; its open requests both ways are dropped (returns who they were with) */
  async setFriendBan(userId: ObjectId, on: boolean): Promise<ObjectId[]> {
    const res = await this.cols.users.updateOne({ _id: userId }, on ? { $set: { friendBan: true } } : { $unset: { friendBan: '' } });
    if (res.matchedCount === 0) throw new ApiError(404, 'User not found');
    if (!on) return [];
    const open = await this.cols.friends.find({ status: 'pending', $or: [{ requester: userId }, { recipient: userId }] }).toArray();
    if (open.length > 0) await this.cols.friends.deleteMany({ _id: { $in: open.map((f) => f._id) } });
    const others = open.map((f) => (f.requester.equals(userId) ? f.recipient : f.requester));
    this.forget(userId, ...others);
    return others;
  }

  /** admin: these two can never be friends (kept on both accounts), or allowed again; blocking ends their friendship or request */
  async setFriendBlock(userId: ObjectId, otherId: ObjectId, on: boolean): Promise<{ hadLink: boolean }> {
    if (userId.equals(otherId)) throw new ApiError(400, 'Pick someone else');
    const both = await this.cols.users.countDocuments({ _id: { $in: [userId, otherId] } });
    if (both < 2) throw new ApiError(404, 'User not found');
    const change = (a: ObjectId, b: ObjectId) =>
      this.cols.users.updateOne({ _id: a }, on ? { $addToSet: { friendBlocks: b } } : { $pull: { friendBlocks: b } });
    await Promise.all([change(userId, otherId), change(otherId, userId)]);
    return { hadLink: on ? await this.adminRemove(userId, otherId) : false };
  }

  /** requests waiting for me to accept */
  async incomingCount(me: ObjectId): Promise<number> {
    return this.cols.friends.countDocuments({ recipient: me, status: 'pending' });
  }

  /** players whose username starts with, or display name contains, the text; online is filled in by the caller */
  async search(me: ObjectId, text: string): Promise<PlayerSearchResult[]> {
    const q = escapeRegex(text.trim().toLowerCase());
    if (q.length < 2) return [];
    const users = await this.cols.users
      .find(
        {
          _id: { $ne: me },
          blocked: { $ne: true },
          // both from the start, along their indexes: the username, or the display name or one of its words
          $or: [{ username: { $regex: `^${q}` } }, { nameWords: { $regex: `^${q}` } }],
        },
        { projection: { username: 1, displayName: 1, stats: 1, avatar: 1, lastSeenAt: 1, lastLoginAt: 1 } },
      )
      .sort({ username: 1 })
      .limit(8)
      .toArray();
    const links = await this.cols.friends.find({ pair: { $in: users.map((u) => pairOf(me, u._id)) } }).toArray();
    const linkOf = new Map(links.map((l) => [l.pair, l]));
    return users.map((u) => {
      const link = linkOf.get(pairOf(me, u._id));
      const status: PlayerSearchResult['status'] = !link
        ? 'none'
        : link.status === 'accepted'
          ? 'friend'
          : link.requester.equals(me)
            ? 'sent'
            : 'incoming';
      return {
        id: u._id.toHexString(),
        username: u.username,
        displayName: u.displayName,
        avatar: avatarOf(u),
        level: levelOf(statsOf(u)),
        online: false,
        lastSeen: status === 'friend' ? lastSeenOf(u) : null,
        status,
      };
    });
  }

  /** a player's public card by username; online is filled in by the caller. Blocked accounts are hidden */
  async profileOf(me: ObjectId, username: string): Promise<PublicProfile> {
    const u = await this.cols.users.findOne(
      { username, blocked: { $ne: true } },
      { projection: { username: 1, displayName: 1, stats: 1, createdAt: 1, avatar: 1, lastSeenAt: 1, lastLoginAt: 1, ranked: 1, rankHistory: 1, shop: 1, trophies: 1, featuredCups: 1 } },
    );
    if (!u) throw new ApiError(404, 'No player with that username');
    let status: PublicProfile['status'] = 'me';
    if (!u._id.equals(me)) {
      const link = await this.cols.friends.findOne({ pair: pairOf(me, u._id) });
      status = !link ? 'none' : link.status === 'accepted' ? 'friend' : link.requester.equals(me) ? 'sent' : 'incoming';
    }
    const stats = statsOf(u);
    return {
      id: u._id.toHexString(),
      username: u.username,
      displayName: u.displayName,
      avatar: avatarOf(u),
      level: levelOf(stats),
      joinedAt: u.createdAt.toISOString(),
      online: false,
      lastSeen: status === 'friend' ? lastSeenOf(u) : null,
      stats,
      status,
      // this season's division and points (carried from last season until they open the app), and earlier seasons
      rank: rankBadgeOf(u.ranked),
      seasons: seasonsPlayed(u),
      aura: shopWearOf(u).aura?.id ?? null,
      // cups won, newest first, and the ones they pinned to show
      trophies: u.trophies ?? [],
      featuredCups: featuredCupsOf(u.featuredCups, u.trophies),
    };
  }

  /** accepted friends, blocked accounts left out like in the list */
  async countFor(me: ObjectId): Promise<number> {
    const links = await this.cols.friends
      .find({ status: 'accepted', $or: [{ requester: me }, { recipient: me }] }, { projection: { requester: 1, recipient: 1 } })
      .toArray();
    if (links.length === 0) return 0;
    const others = links.map((f) => (f.requester.equals(me) ? f.recipient : f.requester));
    return this.cols.users.countDocuments({ _id: { $in: others }, blocked: { $ne: true } });
  }

  async areFriends(a: string, b: string): Promise<boolean> {
    const pair = [a, b].sort().join('_');
    return (await this.cols.friends.countDocuments({ pair, status: 'accepted' }, { limit: 1 })) === 1;
  }

  /** everyone who is friends with this account (accepted requests only) */
  async friendIdsOf(userId: string): Promise<string[]> {
    if (!/^[a-f0-9]{24}$/i.test(userId)) return [];
    const me = new ObjectId(userId);
    const links = await this.cols.friends
      .find({ status: 'accepted', $or: [{ requester: me }, { recipient: me }] }, { projection: { requester: 1, recipient: 1 } })
      .toArray();
    return links.map((f) => (f.requester.equals(me) ? f.recipient : f.requester).toHexString());
  }
}
