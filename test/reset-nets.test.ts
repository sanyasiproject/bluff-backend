import { MongoClient, ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBluffServer } from '../src/server.js';
import { createStore, type Store } from '../src/services/store.js';
import {
  PASSWORD_FORGOT_TEXT,
  PASSWORD_REQUEST_TEXT,
  RESET_CODE,
  RESET_TEXT,
  SUPPORT_ID,
  type AdminResetCodeResponse,
  type AuthResponse,
  type DmHistoryResponse,
  type PublicUser,
  type SupportChatsResponse,
} from '../src/types.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_test_reset_nets_${Date.now()}`;
const NAMES = { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' };
const ADMIN_KEY = 'test-admin-key-reset-nets';
const DAY = 86_400_000;

describe.skipIf(!MONGO)("a stranger can't burn a reset code or the owner's daily message (MongoDB)", () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  type Account = { id: string; token: string; username: string };
  let admin: Account;

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const cols = () => store.users['cols'];
  const userDoc = (a: Account) => cols().users.findOne({ _id: new ObjectId(a.id) });
  let made = 0;
  async function account(prefix = 'rn'): Promise<Account> {
    const username = `${prefix}_${++made}`;
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    return { id: (res.body.user as PublicUser).id, token: res.body.token as string, username };
  }
  const makeCode = async (a: Account) => ((await api().post(`/api/admin/users/${a.id}/reset-code`).set(bearer(admin.token)).send({ on: true }).expect(200)).body as AdminResetCodeResponse).code!;
  /** a reset try from one network (the address Cloudflare reports, which the rate limiter uses too) */
  const reset = (net: string, username: string, code: string, password = 'new-pass-22') =>
    api().post('/api/auth/reset').set('CF-Connecting-IP', net).send({ username, code, password });
  const otherCode = (code: string, n = 1) => String((Number(code) + n) % 1_000_000).padStart(6, '0');
  const askOut = (username: string) => api().post('/api/auth/password-request').send({ username });
  const adminGot = (from: Account) => cols().messages.find({ to: new ObjectId(admin.id), from: new ObjectId(from.id) }).sort({ at: 1 }).toArray();
  async function until(check: () => Promise<boolean>, ms = 3000) {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  beforeAll(async () => {
    store = await createStore(MONGO!, NAMES, { defaultCoins: 1000, sessionTtlDays: 30 });
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 10_000, passwordAsks: 10_000 });
    admin = await account('boss');
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: admin.username }).expect(200);
  });

  afterAll(async () => {
    server.close();
    await store.close();
    const c = new MongoClient(MONGO!);
    await c.connect();
    await c.db(DB).dropDatabase();
    await c.close();
  });

  it("another network's wrong tries don't end the code: that network is refused, the owner's right code still works", async () => {
    const p = await account();
    const code = await makeCode(p);
    const answers = [];
    for (let i = 0; i < RESET_CODE.tries + 3; i++) {
      const res = await reset('203.0.113.7', p.username, otherCode(code, i + 1));
      answers.push([res.status, res.body]);
    }
    // every failure reads the same, counted or refused
    expect(new Set(answers.map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify([400, { error: RESET_TEXT.wrong }])]));
    const doc = await userDoc(p);
    expect(doc?.resetCode?.tries).toBe(RESET_CODE.tries);
    // counted under a short hash, never the address
    expect(Object.values(doc?.resetCode?.nets ?? {})).toEqual([RESET_CODE.tries]);
    expect(JSON.stringify(doc?.resetCode)).not.toContain('203.0.113');
    // the stranger's network is done with this code, even if it now guesses right
    expect((await reset('203.0.113.7', p.username, code)).body).toEqual({ error: RESET_TEXT.wrong });
    expect(((await api().get('/api/me').set(bearer(p.token))).body.user as PublicUser).resetCodeOn).toBe(true);
    // the owner, somewhere else
    const res = await reset('198.51.100.20', p.username, code);
    expect(res.status).toBe(200);
    expect((res.body as AuthResponse).user.id).toBe(p.id);
    expect((await api().post('/api/auth/login').send({ username: p.username, password: 'new-pass-22' })).status).toBe(200);
  });

  it(`the code ends after ${RESET_CODE.maxTries} wrong tries in all, and not one sooner`, async () => {
    const p = await account();
    const code = await makeCode(p);
    const nets = RESET_CODE.maxTries / RESET_CODE.tries;
    let n = 0;
    for (let net = 0; net < nets; net++) {
      for (let i = 0; i < RESET_CODE.tries; i++) {
        // still on before the last wrong try
        if (++n === RESET_CODE.maxTries) expect((await userDoc(p))?.resetCode?.tries).toBe(RESET_CODE.maxTries - 1);
        expect((await reset(`192.0.2.${net + 1}`, p.username, otherCode(code, n))).body).toEqual({ error: RESET_TEXT.wrong });
      }
    }
    expect((await userDoc(p))?.resetCode).toBeUndefined();
    expect(((await api().get('/api/me').set(bearer(p.token))).body.user as PublicUser).resetCodeOn).toBe(false);
    // the right code from a network that never tried: too late, the admin makes a new one
    expect((await reset('198.51.100.99', p.username, code)).body).toEqual({ error: RESET_TEXT.wrong });
    expect((await api().post('/api/auth/login').send({ username: p.username, password: 'secret-pass-1' })).status).toBe(200);
    // a new code starts every count again, for the network that was refused too
    const fresh = await makeCode(p);
    expect((await reset('192.0.2.1', p.username, fresh)).status).toBe(200);
  });

  it('the logged-out ask says it came without a login, and has its own once-a-day mark', async () => {
    const p = await account();
    expect(PASSWORD_FORGOT_TEXT).toContain('WITHOUT logging in');
    expect((await askOut(p.username)).body).toEqual({ ok: true });
    await until(async () => (await adminGot(p)).length > 0);
    expect((await adminGot(p)).map((d) => d.text)).toEqual([PASSWORD_FORGOT_TEXT]);
    const marked = await userDoc(p);
    expect(marked?.forgotAskAt).toBeInstanceOf(Date);
    expect(marked?.passwordRequestAt).toBeUndefined();
    // the admin still sees it as a password ask
    const chats = ((await api().get('/api/friends/support').set(bearer(admin.token))).body as SupportChatsResponse).chats;
    expect(chats.find((c) => c.id === p.id)).toMatchObject({ passwordRequestAt: marked!.forgotAskAt!.toISOString(), open: true, last: { text: PASSWORD_FORGOT_TEXT } });
    // a second one the same day sends nothing, with the same answer
    expect((await askOut(p.username)).body).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(await adminGot(p)).toHaveLength(1);
    // the owner's own message of the day is untouched by it
    const mine = await api().post('/api/me/password-request').set(bearer(p.token)).send();
    expect(mine.status).toBe(200);
    expect((await adminGot(p)).map((d) => d.text)).toEqual([PASSWORD_FORGOT_TEXT, PASSWORD_REQUEST_TEXT]);
    // only the owner's own ask counted against the day's messages
    expect((await userDoc(p))?.contactCount).toBe(1);
    // and the owner's message doesn't use up the logged-out one: a day after the last, it goes again
    await cols().users.updateOne({ _id: new ObjectId(p.id) }, { $set: { forgotAskAt: new Date(Date.now() - 1.01 * DAY) } });
    expect((await askOut(p.username)).body).toEqual({ ok: true });
    await until(async () => (await adminGot(p)).length === 3);
    // the owner sees what was sent in their name, in their one Support thread
    const thread = ((await api().get('/api/friends/support/messages').set(bearer(p.token))).body as DmHistoryResponse).messages;
    expect(thread.map((m) => [m.from, m.to, m.text])).toEqual([
      [p.id, SUPPORT_ID, PASSWORD_FORGOT_TEXT],
      [p.id, SUPPORT_ID, PASSWORD_REQUEST_TEXT],
      [p.id, SUPPORT_ID, PASSWORD_FORGOT_TEXT],
    ]);
  });
});
