import { describe, expect, it } from 'vitest';
import { Room } from '../src/rooms.js';
import { PinGuard } from '../src/pinGuard.js';
import { banKeys, parsePin } from '../src/removeVote.js';
import { PIN_TEXT, REMOVE_VOTE, VOTE_ERROR_TEXT } from '../src/types.js';

/** a lobby of connected people (and any bots) */
function room(names: string[], bots = 0) {
  const r = new Room('PRIV');
  const ms = names.map((n, i) => {
    const m = r.addMember(n);
    m.socketId = `s${i}`;
    return m;
  });
  for (let i = 0; i < bots; i++) r.addBot(ms[0].id, `Bot${i}`);
  return { r, ms };
}

describe('room PIN', () => {
  it('only the host sets it, and only the host sees it', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina']);
    expect(() => r.setPin(ms[1].id, '1234')).toThrow('Only the host');
    r.setPin(ms[0].id, '1234');
    expect(r.view(ms[0].id)).toMatchObject({ locked: true, pin: '1234' });
    for (const m of ms.slice(1)) {
      const v = r.view(m.id);
      expect(v).toMatchObject({ locked: true, pin: null });
      expect(JSON.stringify(v)).not.toContain('1234');
    }
    r.setPin(ms[0].id, null);
    expect(r.view(ms[0].id)).toMatchObject({ locked: false, pin: null });
  });

  it('accepts exactly 4 digits', () => {
    expect(parsePin('0042')).toBe('0042');
    expect(parsePin(null)).toBeNull();
    for (const bad of ['123', '12345', 'abcd', 1234, ' 123']) expect(() => parsePin(bad)).toThrow('4 digits');
  });

  it('locks a network for 10 minutes after 5 wrong PINs', () => {
    const g = new PinGuard();
    expect(() => g.check('ip1', null, '1234', 0)).toThrow(PIN_TEXT.needed);
    for (let i = 0; i < 4; i++) expect(() => g.check('ip1', '0000', '1234', i)).toThrow(PIN_TEXT.wrong);
    expect(() => g.check('ip1', '0000', '1234', 5)).toThrow(PIN_TEXT.locked);
    // even the right PIN waits out the lock; another network doesn't
    expect(() => g.check('ip1', '1234', '1234', 6)).toThrow(PIN_TEXT.locked);
    expect(() => g.check('ip2', '1234', '1234', 6)).not.toThrow();
    expect(() => g.check('ip1', '1234', '1234', 5 + 10 * 60_000)).not.toThrow();
  });

  it('a right PIN clears the misses, and old misses are forgotten', () => {
    const g = new PinGuard();
    for (let i = 0; i < 4; i++) expect(() => g.check('ip', '0000', '1234', i)).toThrow(PIN_TEXT.wrong);
    g.check('ip', '1234', '1234', 10);
    for (let i = 0; i < 4; i++) expect(() => g.check('ip', '0000', '1234', 20 + i)).toThrow(PIN_TEXT.wrong);
    expect(() => g.check('ip', '0000', '1234', 30 + 10 * 60_000)).toThrow(PIN_TEXT.wrong);
  });
});

describe('remove vote (room)', () => {
  it('the host is never voted out with fewer than 3 seated people; bots do not count', () => {
    const { r, ms } = room(['Host', 'Asha'], 2);
    expect(() => r.startVote(ms[1].id, ms[0].id, 0)).toThrow(VOTE_ERROR_TEXT.hostTwo);
    expect(() => r.startVote(ms[0].id, ms[1].id, 0)).toThrow(VOTE_ERROR_TEXT.hostStarts);
  });

  it('every voter but the host says yes, then the host approves', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan', 'Dev']);
    const [h, a, b, c, d] = ms;
    r.startVote(a.id, d.id, 0);
    // Asha, Bina and Chetan vote (not the host, not Dev); Asha's own yes counts
    expect(r.view(b.id).vote).toMatchObject({ target: d.id, by: a.id, yes: 1, no: 0, needed: 3, canVote: true, myVote: null, endsAt: REMOVE_VOTE.ms, awaitingHost: false, hostTarget: false });
    expect(r.view(d.id).vote).toMatchObject({ canVote: false });
    expect(r.view(h.id).vote).toMatchObject({ canVote: false });
    expect(() => r.castVote(d.id, false)).toThrow('own removal');
    expect(() => r.castVote(h.id, true)).toThrow('The host decides');
    r.castVote(b.id, true);
    expect(r.settleVote(1)).toBeNull();
    r.castVote(c.id, true);
    expect(r.settleVote(2)).toMatchObject({ outcome: 'approve', target: d, by: a.id });
    expect(r.view(b.id).vote).toMatchObject({ awaitingHost: true, yes: 3, needed: 3, canVote: false, endsAt: 2 + REMOVE_VOTE.approveMs });
    expect(() => r.castVote(b.id, true)).toThrow('Waiting for the host');
    expect(() => r.approveVote(a.id, true)).toThrow('Only the host can do that');
    expect(r.approveVote(h.id, true, 3)).toMatchObject({ outcome: 'passed', target: d });
    expect(r.vote).toBeNull();
  });

  it('a no ends it at once, then the target has a cooldown', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan']);
    const [, a, b, c] = ms;
    r.startVote(a.id, c.id, 0);
    expect(r.settleVote(REMOVE_VOTE.ms - 1)).toBeNull();
    r.castVote(b.id, false);
    expect(r.settleVote(5)).toMatchObject({ outcome: 'failed', target: c });
    expect(() => r.startVote(b.id, c.id, 6)).toThrow(/just voted on/);
    // time up is a fail too
    r.startVote(b.id, a.id, 7);
    expect(() => r.startVote(c.id, b.id, 8)).toThrow('already running');
    expect(r.settleVote(7 + REMOVE_VOTE.ms)).toMatchObject({ outcome: 'failed', target: a });
    expect(() => r.startVote(b.id, c.id, 5 + REMOVE_VOTE.cooldownMs)).not.toThrow();
  });

  it('bots, offline people and watchers never vote; watchers cannot start one', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina', 'Chetan', 'Dev'], 0);
    const [h, a, b, c, d] = ms;
    r.setWatching(h.id, c.id, true);
    r.addBot(h.id, 'Bot0');
    const bot = r.members.find((m) => m.bot)!;
    expect(() => r.startVote(a.id, bot.id, 0)).toThrow('Only the host can remove a bot');
    b.socketId = null;
    expect(() => r.startVote(c.id, a.id, 0)).toThrow(VOTE_ERROR_TEXT.watcher);
    r.startVote(a.id, d.id, 0);
    // only Asha counts: Bina is offline, Chetan watches; so her yes already asks the host
    expect(r.view(h.id).vote).toMatchObject({ needed: 1, yes: 1 });
    expect(r.view(c.id).vote).toMatchObject({ canVote: false });
    expect(() => r.castVote(c.id, true)).toThrow(VOTE_ERROR_TEXT.watcherVote);
    expect(() => r.castVote(bot.id, true)).toThrow("can't vote");
    expect(() => r.castVote(b.id, true)).toThrow("can't vote");
    expect(r.settleVote(1)).toMatchObject({ outcome: 'approve' });
  });

  it('the vote ends when its target leaves', () => {
    const { r, ms } = room(['Host', 'Asha', 'Bina']);
    r.startVote(ms[1].id, ms[2].id, 0);
    r.removeMember(ms[2].id);
    expect(r.vote).toBeNull();
    expect(r.view(ms[0].id).vote).toBeNull();
  });

  it('bans by account, or a guest by network and name, for 10 minutes', () => {
    const { r } = room(['Host', 'Asha', 'Bina']);
    r.banFor(banKeys(null, '1.2.3.4', 'Asha'), 0);
    r.banFor(banKeys('u1', '9.9.9.9', 'Ravi'), 0);
    expect(r.bannedMs(banKeys(null, '1.2.3.4', 'asha'), 1000)).toBe(REMOVE_VOTE.banMs - 1000);
    expect(r.bannedMs(banKeys(null, '1.2.3.4', 'Meena'), 1000)).toBe(0);
    expect(r.bannedMs(banKeys('u1', '5.5.5.5', 'Other'), 1000)).toBeGreaterThan(0);
    expect(r.bannedMs(banKeys('u1', '5.5.5.5', 'Other'), REMOVE_VOTE.banMs)).toBe(0);
  });
});
