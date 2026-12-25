// A hidden admin in a cup's match room (needs MongoDB): every hand, in nobody's list, and not in the cup's voice.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import { ADMIN_WATCH_TEXT, type CupVoiceState } from '../src/types.js';
import { ADMIN_KEY, cupRules, dropDb, fresh, lobby, matchOf, MONGO, player, send, startServer, until, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_admin_hidden_cup_${Date.now()}`;

describe.skipIf(!MONGO)('a hidden admin in a cup match', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const players: Player[] = [];
  const join = async (username: string, name: string) => {
    const p = await player(url, server.app, username, name, ['gomoku', 'uttt', 'ludo']);
    players.push(p);
    return p;
  };

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
  }, 60_000);

  it('sees both hands of a Rang match where a watcher sees none, is in no list, and is out of the cup voice until shown', async () => {
    const [h, a, b, w, boss] = [await join('hc_host', 'Hema'), await join('hc_asha', 'Asha'), await join('hc_ravi', 'Ravi'), await join('hc_wali', 'Wali'), await join('zq_cup_boss', 'Zorawar Q')];
    await request(server.app).post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username }).expect(200);
    // three players: the host has the free pass, Asha and Ravi meet in the semi-final
    const cup = await lobby(h, [a, b], cupRules({ draw: 'host', games: { mode: 'one', list: [{ game: 'rang' }] } }));
    expect((await send(h, 'cup:seeds', { id: cup.id, order: [h.id, a.id, b.id] })).ok).toBe(true);
    expect(await send(h, 'cup:start', { id: cup.id })).toMatchObject({ ok: true });
    const match = matchOf(await fresh(h, cup.code), a.id, b.id);
    const { code } = await send(a, 'cup:play', { id: cup.id, match: match.id });
    expect((await send(b, 'cup:play', { id: cup.id, match: match.id })).code).toBe(code);
    await until(() => a.state?.phase === 'playing' && b.state?.phase === 'playing', 8000, 'the match starts');
    expect(a.state!.strict).toBe(true);
    // a normal watcher of the match
    expect((await send(w, 'cup:watch', { id: cup.id, match: match.id })).ok).toBe(true);
    await until(() => w.state?.code === code && a.state!.watchers.length === 1);
    expect(w.state!.rang!.watch).toBeNull();

    // the admin listens in the cup's voice from its page, like anyone
    const heard: { state: CupVoiceState | null } = { state: null };
    h.socket.on('cup:voiceState', (s: CupVoiceState) => (heard.state = s));
    expect((await send(h, 'cup:voice', { id: cup.id, on: true, mic: true })).ok).toBe(true);
    expect((await send(boss, 'cup:open', { code: cup.code })).ok).toBe(true);
    expect((await send(boss, 'cup:voice', { id: cup.id, on: true, mic: false })).ok).toBe(true);
    await until(() => heard.state?.people.length === 2, 3000, 'both in voice');

    // in from the Admin section: hidden, every hand, and gone from the voice list
    const seen: string[] = [];
    for (const p of [a, b, w]) p.socket.onAny((event: string, ...args: unknown[]) => event === 'state' && seen.push(JSON.stringify(args)));
    expect(await send(boss, 'admin:watch', { code })).toMatchObject({ ok: true, code });
    await until(() => boss.state?.code === code && heard.state?.people.length === 1, 3000, 'hidden and out of voice');
    expect(boss.state!.adminWatch).toEqual({ shown: false });
    const hands = boss.state!.rang!.watch!;
    expect(Object.keys(hands).sort()).toEqual([a.state!.meId, b.state!.meId].sort());
    expect(hands[a.state!.meId].map((c) => c.id).sort()).toEqual(a.state!.rang!.hand.map((c) => c.id).sort());
    expect(await send(boss, 'cup:voice', { id: cup.id, on: true, mic: false })).toMatchObject({ ok: false, error: ADMIN_WATCH_TEXT.first });
    // a move by whoever is on turn sends everyone a fresh view: still no admin in any of them
    const turn = [a, b].find((p) => p.state!.turnId === p.state!.meId)!;
    const r = turn.state!.rang!;
    const res = r.playable.length > 0 ? await send(turn, 'rang:play', { cardId: r.playable[0], color: 'red' }) : await send(turn, 'rang:pick');
    expect(res.ok).toBe(true);
    await until(() => seen.length >= 3);
    for (const text of seen) for (const bad of [boss.state!.meId, boss.id, 'Zorawar Q', boss.username]) expect(text.includes(bad)).toBe(false);
    expect(a.state!.watchers.map((x) => x.name)).toEqual(['Wali']);
    expect(a.state!.cupMatch!.expected!.every((x) => x.id !== boss.id)).toBe(true);

    // shown: a watcher like Wali, still with every hand, and the cup voice opens again
    expect(await send(boss, 'admin:show', { on: true })).toEqual({ ok: true });
    await until(() => a.state!.watchers.length === 2 && boss.state!.adminWatch?.shown === true);
    expect(boss.state!.rang!.watch).not.toBeNull();
    expect(w.state!.rang!.watch).toBeNull();
    expect((await send(boss, 'cup:voice', { id: cup.id, on: true, mic: false })).ok).toBe(true);
    await until(() => heard.state?.people.length === 2, 3000, 'back in voice');
  }, 40_000);
});
