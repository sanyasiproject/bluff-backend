import type { Db } from 'mongodb';
import { DB_SPACE_LIMIT_MB, type AdminCollectionSpace, type AdminDbSpace } from '../types.js';

/** the database calls the space meter makes (tests pass one that refuses) */
export type SpaceDb = Pick<Db, 'command' | 'listCollections' | 'collection'>;

/** collections listed under the meter */
const TOP_COLLECTIONS = 5;

/** each kind of failure is logged once per start, not on every refresh */
const logged = new Set<string>();
function failed(what: string, err: unknown): null {
  if (!logged.has(what)) {
    logged.add(what);
    console.warn(`[admin] ${what} failed, that part of the database space shows as unknown:`, err instanceof Error ? err.message : String(err));
  }
  return null;
}

/** a stats field as a number, or null when missing */
const num = (v: unknown): number | null => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

/** how full the database is against the free plan; a refused call leaves its part null (unknown), so this never throws */
export async function readDbSpace(db: SpaceDb | null): Promise<AdminDbSpace> {
  const limitBytes = DB_SPACE_LIMIT_MB * 1024 * 1024;
  if (!db) return { limitBytes, stats: null, top: null };
  const [stats, top] = await Promise.all([statsOf(db), topOf(db)]);
  return { limitBytes, stats, top };
}

/** dbStats: data, indexes, on disk, documents */
async function statsOf(db: SpaceDb): Promise<AdminDbSpace['stats']> {
  try {
    const s = await db.command({ dbStats: 1, scale: 1 });
    const dataBytes = num(s.dataSize);
    const indexBytes = num(s.indexSize);
    const storageBytes = num(s.storageSize);
    const objects = num(s.objects);
    if (dataBytes === null || indexBytes === null || storageBytes === null || objects === null) return null;
    return { usedBytes: dataBytes + indexBytes, dataBytes, indexBytes, storageBytes, objects };
  } catch (err) {
    return failed('dbStats', err);
  }
}

/** the biggest collections by data + indexes; null when none could be read */
async function topOf(db: SpaceDb): Promise<AdminCollectionSpace[] | null> {
  let names: string[];
  try {
    const list = await db.listCollections({ type: 'collection' }, { nameOnly: true, authorizedCollections: true }).toArray();
    names = list.map((c) => c.name).filter((n) => !n.startsWith('system.'));
  } catch (err) {
    return failed('listCollections', err);
  }
  const rows = (await Promise.all(names.map((name) => sizeOf(db, name)))).filter((r): r is AdminCollectionSpace => r !== null);
  if (names.length > 0 && rows.length === 0) return null;
  return rows.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)).slice(0, TOP_COLLECTIONS);
}

/** one collection's data + index bytes ($collStats, summed over shards) */
async function sizeOf(db: SpaceDb, name: string): Promise<AdminCollectionSpace | null> {
  try {
    const parts = await db
      .collection(name)
      .aggregate<{ storageStats?: { size?: unknown; totalIndexSize?: unknown } }>([
        { $collStats: { storageStats: {} } },
        // only the two sizes: the full storage stats run to tens of KB per collection
        { $project: { 'storageStats.size': 1, 'storageStats.totalIndexSize': 1 } },
      ])
      .toArray();
    if (parts.length === 0) return null;
    return { name, bytes: parts.reduce((n, p) => n + (num(p.storageStats?.size) ?? 0) + (num(p.storageStats?.totalIndexSize) ?? 0), 0) };
  } catch (err) {
    return failed('$collStats', err);
  }
}
