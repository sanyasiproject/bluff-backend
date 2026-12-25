import type { DbNames } from './db/documents.js';

export const PORT = Number(process.env.PORT) || 3001;

const intEnv = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isInteger(n) && n >= 0 ? n : fallback;
};

/** MongoDB connection string; when empty the server runs in guest-only mode */
export const MONGODB_URI = process.env.MONGODB_URI?.trim() ?? '';

export const DB_NAMES: DbNames = {
  db: process.env.MONGODB_DB?.trim() || 'bluff',
  users: process.env.USERS_COLLECTION?.trim() || 'users',
  sessions: process.env.SESSIONS_COLLECTION?.trim() || 'sessions',
  games: process.env.GAMES_COLLECTION?.trim() || 'games',
  audit: process.env.AUDIT_COLLECTION?.trim() || 'audit_log',
  friends: process.env.FRIENDS_COLLECTION?.trim() || 'friends',
  settings: process.env.SETTINGS_COLLECTION?.trim() || 'settings',
  push: process.env.PUSH_COLLECTION?.trim() || 'push_subscriptions',
};

/** coins every new account starts with */
export const DEFAULT_COINS = intEnv('DEFAULT_COINS', 1000);

/** how long a login token stays valid */
export const SESSION_TTL_DAYS = intEnv('SESSION_TTL_DAYS', 30) || 30;

/** every /api route together: requests one network may send per minute */
export const API_PER_MINUTE = intEnv('API_PER_MINUTE', 300) || 300;
/** new accounts one network may make per hour */
export const SIGNUPS_PER_HOUR = intEnv('SIGNUPS_PER_HOUR', 10) || 10;

/** secret for making the first admin (header X-Admin-Key); empty disables that route */
export const ADMIN_API_KEY = process.env.ADMIN_API_KEY?.trim() ?? '';

/** Render's API, for the admin Usage page: a read-only key, and the service's own id (Render sets it) */
export const RENDER_KEY = { apiKey: process.env.RENDER_API_KEY?.trim() ?? '', serviceId: process.env.RENDER_SERVICE_ID?.trim() ?? '' };

/** live voice: how phones find a path to each other. Public STUN needs no key; a TURN relay is optional (RTC_TURN_URLS, comma-separated, with its username and credential) */
const turnUrls = (process.env.RTC_TURN_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean);
export const RTC_ICE_SERVERS: { urls: string | string[]; username?: string; credential?: string }[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ...(turnUrls.length > 0
    ? [{ urls: turnUrls, username: process.env.RTC_TURN_USERNAME?.trim() ?? '', credential: process.env.RTC_TURN_CREDENTIAL?.trim() ?? '' }]
    : []),
];

/** comma-separated frontend URLs, e.g. https://my-bluff.vercel.app */
export const CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN ?? '')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

/** Web Push keys for friend-invite notifications (make them with: npx web-push generate-vapid-keys); without both, push is off */
export const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY?.trim() ?? '';
export const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY?.trim() ?? '';
/** how push services can reach the app's owner: mailto:… or an https URL; defaults to the first CLIENT_ORIGIN */
export const VAPID_SUBJECT = process.env.VAPID_SUBJECT?.trim() || CLIENT_ORIGINS[0] || '';

const LOCAL_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/;

/** Without CLIENT_ORIGIN only localhost and home-network origins may connect */
export function isAllowedOrigin(origin: string | undefined): boolean {
  // non-browser clients send no Origin header; browser rules don't apply to them
  if (!origin) return true;
  return CLIENT_ORIGINS.length > 0 ? CLIENT_ORIGINS.includes(origin) : LOCAL_ORIGIN.test(origin);
}
