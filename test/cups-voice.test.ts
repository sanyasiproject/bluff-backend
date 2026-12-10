// Cup voice (needs MongoDB): one channel per cup across its match rooms and its page, never mixed with another cup; watchers and host tools.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createBluffServer } from '../src/server.js';
import type { Store } from '../src/services/store.js';
import request from 'supertest';
import type { AdminCupsResponse, CupRtcSignal, CupVoiceJoin, CupVoiceState } from '../src/types.js';
import { admin, cupRules, dropDb, fresh, lobby, MONGO, player, send, startServer, until, type Player } from './cups-socket-helpers.js';

const DB = `bluff_test_cups_voice_${Date.now()}`;
const SDP = { type: 'offer', sdp: 'v=0 test' };

describe.skipIf(!MONGO)('cup voice', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const players: Player[] = [];
  let n = 0;
  const join = async (name: string) => {
    const p = await player(url, server.app, `${name.toLowerCase()}${++n}`, name);
    players.push(p);
    return p;
  };
  /** what each account last heard: voice state and connection messages */
  const heard = new Map<string, { state: CupVoiceState | null; rtc: CupRtcSignal[] }>();
  const listen = (p: Player) => {
    const h = { state: null as CupVoiceState | null, rtc: [] as CupRtcSignal[] };
    heard.set(p.id, h);
    p.socket.on('cup:voiceState', (s: CupVoiceState) => (h.state = s));
    p.socket.on('cup:rtc', (s: CupRtcSignal) => h.rtc.push(s));
    return h;
  };
  const voice = async (p: Player, id: string, on = true, mic = true) => (await send(p, 'cup:voice', { id, on, mic })) as unknown as CupVoiceJoin & { ok: boolean; error?: string };
  const micOf = (h: { state: CupVoiceState | null }, id: string) => h.state?.people.find((x) => x.id === id)?.mic;

  beforeAll(async () => {
    ({ store, server, url } = await startServer(DB));
  }, 60_000);

  afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(DB);
  }, 60_000);

  it('players in different match rooms of one cup hear each other; another cup never mixes in', async () => {
    const [a, b, c, d] = [await join('Asha'), await join('Ravi'), await join('Meena'), await join('Kabir')];
    const cup = await lobby(a, [b, c, d], cupRules({ draw: 'host' }));
    expect((await send(a, 'cup:seeds', { id: cup.id, order: [a.id, b.id, c.id, d.id] })).ok).toBe(true);
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    const now = await fresh(a, cup.code);
    const ready = now.matches.filter((m) => m.tables.some((t) => t.players.length === 2));
    const m1 = ready.find((m) => m.tables[0].players.includes(a.id))!;
    const m2 = ready.find((m) => m.id !== m1.id)!;
    // two match rooms, one with a, one without
    const r1 = await send(a, 'cup:play', { id: cup.id, match: m1.id });
    const other = m2.tables[0].players.find((x) => x !== a.id)!;
    const p2 = [b, c, d].find((p) => p.id === other)!;
    const r2 = await send(p2, 'cup:play', { id: cup.id, match: m2.id });
    expect(r1.code).toBeTruthy();
    expect(r2.code).toBeTruthy();
    expect(r1.code).not.toBe(r2.code);

    const ha = listen(a);
    const hb = listen(p2);
    const joined = await voice(a, cup.id);
    expect(joined.ok).toBe(true);
    expect(joined.iceServers.length).toBeGreaterThan(0);
    expect((await voice(p2, cup.id)).ok).toBe(true);
    await until(() => (ha.state?.people.length ?? 0) === 2, 3000, 'both in voice');
    expect(ha.state?.people.every((x) => x.player)).toBe(true);
    expect(ha.state?.people.find((x) => x.id === a.id)?.host).toBe(true);
    // a connection message crosses match rooms inside the cup
    expect((await send(a, 'cup:rtc', { id: cup.id, to: p2.id, sdp: SDP })).ok).toBe(true);
    await until(() => hb.rtc.length === 1, 3000, 'rtc');
    expect(hb.rtc[0]).toMatchObject({ cupId: cup.id, from: a.id });

    // another cup's voice: separate people, and nothing passes between the two
    const [x, y] = [await join('Zoya'), await join('Dev')];
    const cup2 = await lobby(x, [y], cupRules());
    const hx = listen(x);
    expect((await voice(x, cup2.id)).ok).toBe(true);
    await until(() => hx.state?.people.length === 1, 3000, 'cup 2 voice');
    expect(ha.state?.people.map((p) => p.id).sort()).toEqual([a.id, p2.id].sort());
    expect(await send(a, 'cup:rtc', { id: cup.id, to: x.id, sdp: SDP })).toMatchObject({ ok: false, error: 'They left the cup voice' });
    expect(await send(x, 'cup:rtc', { id: cup.id, to: a.id, sdp: SDP })).toMatchObject({ ok: false, error: 'Turn cup voice on first' });

    // leaving and a closed connection drop out of the state
    expect((await voice(p2, cup.id, false)).ok).toBe(true);
    await until(() => ha.state?.people.length === 1, 3000, 'left');
    y.socket.disconnect();
    expect((await voice(p2, cup.id)).ok).toBe(true);
    await until(() => ha.state?.people.length === 2, 3000, 'back');
  }, 40_000);

  it('watchers listen and talk unless the host says players only; the host can turn one mic off', async () => {
    const [h, p, w] = [await join('Neha'), await join('Arjun'), await join('Om')];
    const cup = await lobby(h, [p], cupRules());
    // a watcher opens the cup by its code
    expect((await send(w, 'cup:open', { code: cup.code })).ok).toBe(true);
    const hh = listen(h);
    expect((await voice(h, cup.id)).ok).toBe(true);
    expect((await voice(p, cup.id)).ok).toBe(true);
    const wj = await voice(w, cup.id);
    expect(wj.ok).toBe(true);
    await until(() => hh.state?.people.length === 3, 3000, 'three in');
    expect(hh.state?.people.find((x) => x.id === w.id)?.player).toBe(false);
    expect(micOf(hh, w.id)).toBe(true);

    // players only: the watcher's mic goes off and can't come back on; listening stays
    expect(await send(p, 'cup:voiceHost', { id: cup.id, watchTalk: false })).toMatchObject({ ok: false, error: 'Only the host can do that' });
    expect((await send(h, 'cup:voiceHost', { id: cup.id, watchTalk: false })).ok).toBe(true);
    await until(() => hh.state?.watchTalk === false && micOf(hh, w.id) === false, 3000, 'watcher mic off');
    expect(await voice(w, cup.id)).toMatchObject({ ok: false, error: 'The host lets only players talk in this cup' });
    expect((await voice(w, cup.id, true, false)).ok).toBe(true);

    // one person muted by the host
    expect((await send(h, 'cup:voiceHost', { id: cup.id, mute: p.id })).ok).toBe(true);
    await until(() => !!hh.state?.people.find((x) => x.id === p.id)?.muted && micOf(hh, p.id) === false, 3000, 'player muted');
    expect(await voice(p, cup.id)).toMatchObject({ ok: false, error: 'The host turned your mic off in this cup' });
    // kept with the cup (a restart reads it back)
    expect(server.cups()?.voiceInfo(cup.id)?.saved).toEqual({ watchTalk: false, muted: [p.id] });
    expect((await send(h, 'cup:voiceHost', { id: cup.id, unmute: p.id })).ok).toBe(true);
    expect((await voice(p, cup.id)).ok).toBe(true);

    // the admin's cup voice switch empties every cup's voice and refuses it
    const put = await admin(server.app, `cupvoice_admin${++n}`);
    expect((await put({ chat: { cupVoice: false } })).status).toBe(200);
    await until(() => hh.state?.people.length === 0, 3000, 'emptied');
    expect(await voice(h, cup.id)).toMatchObject({ ok: false, error: 'Voice is turned off in cups for now' });
    expect((await put({ chat: { cupVoice: true } })).status).toBe(200);
    expect((await voice(h, cup.id)).ok).toBe(true);
  }, 30_000);
});

describe.skipIf(!MONGO)('admin cups list', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  const ps: Player[] = [];
  beforeAll(async () => {
    ({ store, server, url } = await startServer(`${DB}_admin`));
  }, 60_000);
  afterAll(async () => {
    for (const p of ps) p.socket.disconnect();
    server?.close();
    await store?.close();
    await dropDb(`${DB}_admin`);
  }, 60_000);

  it('admins see every open cup with its matches; players are refused', async () => {
    const [a, b, c] = [await player(url, server.app, 'acup1', 'Ana'), await player(url, server.app, 'acup2', 'Ben'), await player(url, server.app, 'acup3', 'Cyd')];
    ps.push(a, b, c);
    const cup = await lobby(a, [b, c], cupRules());
    expect((await send(a, 'cup:start', { id: cup.id })).ok).toBe(true);
    await lobby(b, [], cupRules({ name: 'Second Cup' }));
    await admin(server.app, 'acup_boss');
    const token = (await request(server.app).post('/api/auth/login').send({ username: 'acup_boss', password: 'secret-pass-1' })).body.token as string;
    const res = await request(server.app).get('/api/admin/cups').set('Authorization', `Bearer ${token}`).expect(200);
    const body = res.body as AdminCupsResponse;
    expect(body.cups.map((x) => x.status)).toEqual(['running', 'lobby']);
    expect(body.cups[0]).toMatchObject({ code: cup.code, mine: null, totalMatches: expect.any(Number) });
    expect(body.cups[0].totalMatches).toBeGreaterThan(0);
    await request(server.app).get('/api/admin/cups').set('Authorization', `Bearer ${a.token}`).expect(403);
  }, 30_000);
});
