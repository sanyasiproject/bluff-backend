// A guest logs in while sitting in a room (MongoDB): the seat becomes their account's, so they can play a game that costs coins.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MONGO, coinServer, open, send, texts, until, type CoinServer, type Person } from './coins-helpers.js';

/** what today's apps say about themselves: they have the Ready button and show prices */
const APP = { coins: true, ready: true };

describe.skipIf(!MONGO)('logging in at the table', () => {
  let s: CoinServer;
  const extra: Person[] = [];
  beforeAll(async () => {
    s = await coinServer('guestlogin');
    await s.settings({ coins: { fixed: { gomoku: 100 } } });
  }, 60_000);
  afterAll(async () => {
    for (const p of extra) p.socket.disconnect();
    await s?.close();
  });

  /** joins as a guest; the seat's token comes back */
  const sit = async (g: Person, code: string) => (await send(g, 'room:join', { code, name: g.name })).token!;
  /** the same phone after Log in: a new connection with the account, which takes its seat back */
  const login = async (g: Person, acct: Person, code: string, token: string) => {
    g.socket.disconnect();
    acct.socket.disconnect();
    const p = await open(s.url, acct.name, { id: acct.id, token: acct.token }, APP);
    extra.push(p);
    expect(await send(p, 'room:rejoin', { code, token })).toEqual({ ok: true, code });
    await until(() => !!p.state, 'the room');
    return p;
  };
  const mine = (p: Person) => p.state!.players.find((x) => x.id === p.state!.meId)!;

  it('keeps the seat as the account, asks for Ready again, and then the game can start and be paid', async () => {
    const [host, guest, neha] = [await s.person('Ravi', 1000), await s.guest('Asha', APP), await s.person('Neha', 700)];
    const code = await s.room([host]);
    const token = await sit(guest, code);
    await until(() => !!guest.state, 'the lobby');
    const seat = guest.state!.meId;
    await send(guest, 'room:ready', { ready: true });
    expect((await send(host, 'room:start', { fee: 100 })).error).toContain('log in');

    const p = await login(guest, neha, code, token);
    expect(p.state!.meId).toBe(seat);
    expect(mine(p)).toMatchObject({ name: 'Neha', registered: true, coins: 700, ready: false });
    await until(() => texts(host).includes('Asha logged in as Neha'), 'the note');
    expect(host.state!.players.map((x) => x.name)).toEqual(['Ravi', 'Neha']);

    await send(p, 'room:ready', { ready: true });
    expect(await send(host, 'room:start', { fee: 100 })).toEqual({ ok: true });
    expect([await s.coinsOf(host), await s.coinsOf(neha)]).toEqual([900, 600]);
  });

  it('a guest who made the room stays its host', async () => {
    const [guest, neha] = [await s.guest('Aman'), await s.person('Omkar', 500)];
    const { code, token } = await send(guest, 'room:create', { name: 'Aman', game: 'gomoku' });
    const p = await login(guest, neha, code!, token!);
    expect(p.state!.hostId).toBe(p.state!.meId);
    expect(mine(p)).toMatchObject({ name: 'Omkar', registered: true });
  });

  it('the same name needs no note and gets no number; a name taken here gets one', async () => {
    const [host, guest, same] = [await s.person('Zoya', 1000), await s.guest('Priya'), await s.person('Priya', 500)];
    const code = await s.room([host]);
    const p = await login(guest, same, code, await sit(guest, code));
    expect(mine(p).name).toBe('Priya');
    expect(texts(host).some((t) => t.includes('logged in as'))).toBe(false);
    const [guest2, zoya2] = [await s.guest('Kabir'), await s.person('Zoya', 500)];
    const q = await login(guest2, zoya2, code, await sit(guest2, code));
    expect(mine(q).name).toBe('Zoya 2');
  });

  it('while a game is on the seat stays the guest\'s, and becomes the account\'s back in the lobby', async () => {
    await s.settings({ coins: { fixed: { gomoku: 0 } } });
    const [host, guest, neha] = [await s.person('Ravi', 1000), await s.guest('Asha', APP), await s.person('Neha', 700)];
    const code = await s.room([host]);
    const token = await sit(guest, code);
    await send(guest, 'room:ready', { ready: true });
    expect(await send(host, 'room:start', { fee: 0 })).toEqual({ ok: true });
    const p = await login(guest, neha, code, token);
    expect(mine(p)).toMatchObject({ name: 'Asha', registered: false });
    expect(await send(host, 'room:lobby')).toEqual({ ok: true });
    await until(() => p.state!.phase === 'lobby', 'the lobby');
    expect(await send(p, 'room:rejoin', { code, token })).toEqual({ ok: true, code });
    await until(() => mine(p).registered === true, 'the account');
    await s.settings({ coins: { fixed: { gomoku: 100 } } });
  });

  it('an account already in the room, or busy in another one, leaves the seat a guest\'s', async () => {
    const [host, guest] = [await s.person('Ravi', 1000), await s.guest('Asha', APP)];
    const code = await s.room([host]);
    const token = await sit(guest, code);
    guest.socket.disconnect();
    // the host's own account from a second phone, on the guest's seat
    const twin = await open(s.url, 'Ravi', { id: host.id, token: host.token }, APP);
    extra.push(twin);
    expect(await send(twin, 'room:rejoin', { code, token })).toEqual({ ok: true, code });
    await until(() => !!twin.state, 'the room');
    expect(mine(twin)).toMatchObject({ name: 'Asha', registered: false });

    // Meera sits in another room on another phone: only she hears why
    const meera = await s.person('Meera', 500);
    await s.room([meera]);
    const guest2 = await s.guest('Kabir');
    const token2 = await sit(guest2, code);
    guest2.socket.disconnect();
    const p = await open(s.url, 'Meera', { id: meera.id, token: meera.token }, APP);
    extra.push(p);
    expect(await send(p, 'room:rejoin', { code, token: token2 })).toEqual({ ok: true, code });
    await until(() => texts(p).some((t) => t.includes('on another device or tab')), 'the reason');
    expect(mine(p)).toMatchObject({ name: 'Kabir', registered: false });
    expect(texts(host).some((t) => t.includes('on another device or tab'))).toBe(false);
  });
});
