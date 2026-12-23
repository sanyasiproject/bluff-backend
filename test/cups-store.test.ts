// The cups store and the runner's guarded changes (needs MongoDB): codes, rev clashes re-run once, my cups, trophies, indexes.
import { MongoClient, ObjectId } from 'mongodb';
import type { Server } from 'socket.io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCupDoc, newCupId } from '../src/cups/lobby.js';
import type { CupRoomOps, CupUser } from '../src/cups/model.js';
import { CupRunner } from '../src/cups/runner.js';
import { Presence } from '../src/presence.js';
import { RoomManager } from '../src/rooms.js';
import { createStore, type Store } from '../src/services/store.js';
import { Switches } from '../src/switches.js';
import { CUPS, type CupKind, type CupTier, type CupTrophy } from '../src/types.js';
import { cupRules, dropDb, MONGO, STORE_NAMES } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_store_${Date.now()}`;

describe.skipIf(!MONGO)('cups store', () => {
  let store: Store;
  let mongo: MongoClient;
  const user = (id: string, name = 'Ravi'): CupUser => ({ id, username: name.toLowerCase(), displayName: name, avatar: null, level: 3 });
  const silentIo = { to: () => ({ emit: () => true }) } as unknown as Server;
  const noOps: CupRoomOps = { start: async () => {}, publish: () => {}, stop: () => {}, close: () => {}, forfeit: () => {} };
  const runner = () =>
    new CupRunner({
      io: silentIo,
      rooms: new RoomManager(),
      presence: new Presence(),
      switches: new Switches(),
      store: store.cups,
      ops: noOps,
      push: async () => 0,
      pushOn: () => false,
      areFriends: async () => true,
      friendIdsOf: async () => [],
      freshRoom: async () => {},
    });

  beforeAll(async () => {
    store = await createStore(MONGO!, STORE_NAMES(DB), { defaultCoins: 1000, sessionTtlDays: 30 });
    mongo = new MongoClient(MONGO!);
    await mongo.connect();
  }, 60_000);

  afterAll(async () => {
    await mongo.close();
    await store.close();
    await dropDb(DB);
  }, 60_000);

  it('indexes: unique codes, my cups, and the expiry of finished cups', async () => {
    const idx = await mongo.db(DB).collection('cups').indexes();
    expect(idx.find((i) => i.key.code === 1)?.unique).toBe(true);
    expect(idx.some((i) => i.key.entrantIds === 1 && i.key.updatedAt === -1)).toBe(true);
    expect(idx.find((i) => i.key.purgeAt === 1)?.expireAfterSeconds).toBe(0);
  }, 30_000);

  it('a new cup takes another code when its code is taken', async () => {
    const host = user(new ObjectId().toHexString());
    const first = await store.cups.insert((code) => newCupDoc(newCupId(), code, host, cupRules(), Date.now()));
    let tries = 0;
    const second = await store.cups.insert((code) => newCupDoc(newCupId(), tries++ === 0 ? first.code : code, host, cupRules(), Date.now()));
    expect(tries).toBe(2);
    expect(second.code).not.toBe(first.code);
    expect(second.code).toMatch(/^[A-Z]{5}$/);
    expect((await store.cups.byCode(second.code))?._id).toBe(second._id);
  }, 30_000);

  it('writes are guarded on rev; a change that clashes is run again on the fresh cup, once', async () => {
    const host = user(new ObjectId().toHexString());
    const doc = await store.cups.insert((code) => newCupDoc(newCupId(), code, host, cupRules(), Date.now()));
    expect(await store.cups.save({ ...doc, rev: 5 })).toBe(false);
    const r = runner();
    // another server writes first: this runner's copy is stale
    await r.mutate(doc._id, (d) => void (d.settings.name = 'Mine first'));
    await mongo
      .db(DB)
      .collection('cups')
      .updateOne({ _id: doc._id as never }, { $set: { 'settings.name': 'Theirs' }, $inc: { rev: 1 } });
    let runs = 0;
    await r.mutate(doc._id, (d) => {
      runs++;
      d.feed = [...d.feed, { at: 1, kind: 'start', text: `seen ${d.settings.name}` }];
    });
    expect(runs).toBe(2);
    const saved = (await store.cups.load(doc._id))!;
    expect(saved.feed.map((f) => f.text)).toEqual(['seen Theirs']);
    expect(saved.rev).toBe(3);
    r.close();
  }, 30_000);

  it("my cups: unfinished ones and those that ended lately; counts; the champion's trophies", async () => {
    const me = new ObjectId().toHexString();
    const other = new ObjectId().toHexString();
    const old = new Date(Date.now() - 40 * 86_400_000);
    const mk = async (status: 'lobby' | 'running' | 'done', updatedAt: Date, host = me) => {
      const d = newCupDoc(newCupId(), 'AAAAA', user(host), cupRules(), Date.now());
      d.status = status;
      d.updatedAt = updatedAt;
      if (host !== me) d.entrants.push({ ...d.entrants[0], id: me }), (d.entrantIds = [host, me]);
      return store.cups.insert((code) => ({ ...d, code }));
    };
    const lobbyCup = await mk('lobby', new Date());
    await mk('done', old);
    const recent = await mk('done', new Date());
    const theirs = await mk('running', new Date(), other);
    const mine = await store.cups.mine(me, new Date(Date.now() - 30 * 86_400_000), 30);
    expect(mine.map((d) => d._id).sort()).toEqual([lobbyCup._id, recent._id, theirs._id].sort());
    expect(await store.cups.counts(me)).toEqual({ member: 2, host: 1 });
    const users = mongo.db(DB).collection('users');
    const ids = [new ObjectId(), new ObjectId(), new ObjectId()];
    await users.insertMany(ids.map((_id, i) => ({ _id, username: `cupper${i}`, stats: {} })));
    const trophy = (at: number): CupTrophy => ({ cupId: `c${at}`, name: 'Cup', trophy: 'gold', format: 'knockout', sides: 4, teams: false, partner: null, at });
    for (let i = 0; i < CUPS.trophiesKeep + 2; i++) await store.cups.crown(ids.map((x) => x.toHexString()), [ids[0].toHexString()], trophy(i));
    const champ = await users.findOne({ _id: ids[0] });
    expect(champ?.stats).toMatchObject({ cupsPlayed: CUPS.trophiesKeep + 2, cupsWon: CUPS.trophiesKeep + 2 });
    expect(champ?.trophies.length).toBe(CUPS.trophiesKeep);
    expect(champ?.trophies[0].at).toBe(CUPS.trophiesKeep + 1);
    expect((await users.findOne({ _id: ids[1] }))?.stats).toEqual({ cupsPlayed: CUPS.trophiesKeep + 2 });
    expect(await store.cups.trophiesOf(ids[0].toHexString())).toHaveLength(CUPS.trophiesKeep);
  }, 30_000);

  it('named cups: the champion counts each kind; trophies keep their kind and tier', async () => {
    const users = mongo.db(DB).collection('users');
    const ids = [new ObjectId(), new ObjectId()];
    await users.insertMany(ids.map((_id, i) => ({ _id, username: `named${i}`, stats: {} })));
    const [champ, other] = ids.map((x) => x.toHexString());
    const won = (kind: CupKind, tier: CupTier, at: number): CupTrophy => ({ cupId: `k${at}`, name: 'Cup', trophy: 'gold', format: 'knockout', sides: 8, teams: false, partner: null, at, kind, tier, players: 8, wins: 3 });
    await store.cups.crown([champ, other], [champ], won('knockout', 'gold', 1));
    await store.cups.crown([champ, other], [champ], won('knockout', 'silver', 2));
    await store.cups.crown([champ, other], [champ], won('league', 'legend', 3));
    const u = await users.findOne({ _id: ids[0] });
    expect(u?.stats).toMatchObject({ cupsWon: 3, cupKinds: { knockout: 2, league: 1 } });
    expect(u?.trophies[0]).toMatchObject({ kind: 'league', tier: 'legend', players: 8, wins: 3 });
    expect((await users.findOne({ _id: ids[1] }))?.stats).toEqual({ cupsPlayed: 3 });
  }, 30_000);
});
