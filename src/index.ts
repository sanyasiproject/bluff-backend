import {
  ADMIN_API_KEY,
  CLIENT_ORIGINS,
  DB_NAMES,
  DEFAULT_COINS,
  MONGODB_URI,
  PORT,
  SESSION_TTL_DAYS,
  VAPID_PRIVATE_KEY,
  VAPID_PUBLIC_KEY,
  VAPID_SUBJECT,
} from './config.js';
import { dictionary } from './games/wordhunt/dictionary.js';
import { restoreRooms, snapshotAll } from './persist/index.js';
import { createBluffServer } from './server.js';
import { createStore, type Store } from './services/store.js';

let store: Store | null = null;
if (MONGODB_URI) {
  try {
    store = await createStore(MONGODB_URI, DB_NAMES, {
      defaultCoins: DEFAULT_COINS,
      sessionTtlDays: SESSION_TTL_DAYS,
      push: { publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY, subject: VAPID_SUBJECT },
    });
    console.log(`MongoDB connected: database "${DB_NAMES.db}"`);
    console.log(store.push.ready ? 'Invite notifications: ready' : 'Invite notifications: off (VAPID keys not set)');
  } catch (err) {
    // keep the game playable for guests even if the database is down
    console.error('MongoDB connection failed, running guest-only:', (err as Error).message);
  }
} else {
  console.log('MONGODB_URI not set: guest-only mode (no accounts)');
}

// an error that escapes a room's own guard is logged; the server keeps running for every other table
process.on('unhandledRejection', (reason) => console.error('[process] unhandled rejection:', reason));
process.on('uncaughtException', (err) => console.error('[process] uncaught exception:', err));

const { httpServer, close, restarting, pending } = createBluffServer({ store, adminApiKey: ADMIN_API_KEY, persistRooms: true });

// saved rooms load when their players rejoin (a deploy's old server saves last); this only counts them
await restoreRooms();

httpServer.listen(PORT, () => {
  console.log(`Bluff server listening on port ${PORT}`);
  console.log(
    CLIENT_ORIGINS.length > 0
      ? `Allowed origins: ${CLIENT_ORIGINS.join(', ')}`
      : 'CLIENT_ORIGIN not set: only localhost and home-network origins can connect',
  );
  if (store && !ADMIN_API_KEY) console.log('ADMIN_API_KEY not set: only existing admins can make new admins');
  // Word Grid Hunt's dictionary loads just after start, so the first game doesn't wait for it
  setTimeout(() => {
    const d = dictionary();
    console.log(`Word list: ${d.words} words, ${d.nodes} trie nodes (${Math.round(d.bytes / 1024)} KB) in ${d.loadMs} ms`);
  }, 1_000).unref();
});

/** the longest a shutdown waits for saves and the room snapshot */
const SHUTDOWN_WAIT_MS = 8_000;
let stopping = false;

/** tell every app, let running saves finish, snapshot the rooms, then exit (capped, so a deploy never hangs) */
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  try {
    restarting();
  } catch (err) {
    console.error('[shutdown] could not tell the apps:', err);
  }
  const cap = new Promise((r) => setTimeout(r, SHUTDOWN_WAIT_MS).unref());
  const work = (async () => {
    // a moment for the restart message to reach every app before the sockets close
    await Promise.all([Promise.allSettled(pending()), new Promise((r) => setTimeout(r, 300))]);
    await snapshotAll();
  })().catch((err) => console.error('[shutdown] could not save rooms:', err));
  await Promise.race([work, cap]);
  close();
  await Promise.race([store?.close(), new Promise((r) => setTimeout(r, 1_000).unref())]).catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
