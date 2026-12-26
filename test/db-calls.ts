// Counts the database calls a piece of work makes, with the test database's own profiler (every call, whatever made it)
import { MongoClient } from 'mongodb';

/** runs f and returns its database calls in order, each as "<collection> <command>" (find, update, findAndModify, aggregate, insert, delete…) */
export async function dbCalls(uri: string, dbName: string, f: () => Promise<unknown>, settleMs = 200): Promise<string[]> {
  const client = new MongoClient(uri);
  await client.connect();
  try {
    const db = client.db(dbName);
    await db.command({ profile: 0 });
    await db.collection('system.profile').drop().catch(() => {});
    await db.createCollection('system.profile', { capped: true, size: 16 * 1024 * 1024 });
    await db.command({ profile: 2 });
    await f();
    // writes that are not waited for (a room's save, a count) land a moment later
    await new Promise((r) => setTimeout(r, settleMs));
    await db.command({ profile: 0 });
    const rows = await db.collection('system.profile').find({ ns: { $not: /system\.profile/ } }).sort({ ts: 1 }).toArray();
    return rows.map((x) => `${String(x.ns).split('.').slice(1).join('.')} ${Object.keys((x.command as object | undefined) ?? {})[0] ?? String(x.op)}`);
  } finally {
    await client.close();
  }
}

/** the calls counted by collection and command, for a readable failure: { "users update": 3, … } */
export const tally = (calls: string[]): Record<string, number> => calls.reduce<Record<string, number>>((n, c) => ((n[c] = (n[c] ?? 0) + 1), n), {});
