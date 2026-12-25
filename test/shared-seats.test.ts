import { describe, expect, it } from 'vitest';
import { moduleOf } from '../src/games/registry.js';
import type { MemberAccount } from '../src/models.js';
import { Room } from '../src/rooms.js';
import { CUP_TEXT } from '../src/cups/text.js';
import { canStartRemoveVote, DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, VOTE_ERROR_TEXT, type CupMatchLink, type GameKind, type NimView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const config = (game: GameKind, more: object = {}) => parseConfig({ decks: 1, bluffRule: 'one', game, pairs: true, ...more });

const account = (n: string): MemberAccount => ({ userId: `u_${n}`, username: n.toLowerCase(), coins: 5000, level: 3, stats: null, avatar: null, back: DEFAULT_CARD_BACK, table: DEFAULT_TABLE_THEME, habits: null });

/** a lobby with shared seats on: the host sets it up first, then the others join; every app knows the game and shared seats */
function lobby(names: string[], game: GameKind = 'nim', more: object = {}, accounts = false) {
  const r = new Room('PAIRS');
  const add = (n: string) => {
    const m = r.addMember(n, accounts ? account(n) : null);
    m.games = [game];
    m.hasPairs = true;
    m.hasRang = true;
    return m;
  };
  const host = add(names[0]);
  r.setConfig(host.id, config(game, more));
  const people = [host, ...names.slice(1).map(add)];
  return { r, people };
}

const nimOf = (r: Room, id: string) => (r.view(id).plugged as { kind: 'nim'; nim: NimView }).nim;
/** the seat on turn takes one coin from the first pile that has one */
const take = (r: Room, by: string) => moduleOf('nim').move(r.plugged!, by, { type: 'take', pile: nimOf(r, by).piles.findIndex((n) => n > 0), count: 1 });

describe('shared seats: the lobby', () => {
  it('parses the setting (older apps: off) and keeps it off the 2v2 table', () => {
    expect(parseConfig({ decks: 1, bluffRule: 'one' }).pairs).toBe(false);
    expect(parseConfig({ decks: 1, bluffRule: 'one', pairs: true }).pairs).toBe(true);
    expect(() => parseConfig({ decks: 1, bluffRule: 'one', pairs: 'yes' })).toThrow('Invalid settings');
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], 'nim', { teams: true });
    expect(r.pairsOn).toBe(false);
    expect(r.view(people[0].id).sides).toBeNull();
  });

  it('fills the sides evenly, 2 at most, and the lobby view shows them as they will sit', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, b, c, d] = people.map((m) => m.id);
    const v = r.view(c);
    expect(v.sides).toEqual([[a, c], [b, d]]);
    // lobby: everyone has their own entry and name; my seat is my own until the game starts
    expect(v.seatId).toBe(c);
    expect(v.players.map((p) => p.name)).toEqual(['Asha', 'Ravi', 'Meena', 'Kabir']);
    expect(v.players.every((p) => p.partners === undefined)).toBe(true);
    // a fifth person opens a third side (nim seats 4)
    const e = r.addMember('Esha');
    expect(e.watching).toBe(false);
    expect(r.view(a).sides).toEqual([[a, c], [b, d], [e.id]]);
    // shared seats off: no sides
    r.setWatching(e.id, e.id, true);
    r.setConfig(a, config('nim', { pairs: false }));
    expect(r.view(a).sides).toBeNull();
  });

  it('a 2-seat game takes 4 people; the 5th watches', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir', 'Esha'], 'uttt');
    expect(r.seatCap).toBe(4);
    expect(people[4].watching).toBe(true);
    expect(r.view(people[0].id).sides).toEqual([[people[0].id, people[2].id], [people[1].id, people[3].id]]);
  });

  it('room:side moves you to a side with room; never one that is full or leaves yours empty', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena']);
    const [a, b, c] = people.map((m) => m.id);
    expect(r.view(a).sides).toEqual([[a, c], [b]]);
    expect(() => r.moveToSide(b, 0)).toThrow('That side is full');
    expect(() => r.moveToSide(b, 7)).toThrow('Invalid side');
    expect(r.moveToSide(c, 1)).toBe(false);
    expect(r.view(a).sides).toEqual([[a], [b, c]]);
    expect(() => r.moveToSide(a, 1)).toThrow('That side is full');
    expect(() => r.moveToSide(b, 0)).not.toThrow();
    expect(r.view(a).sides).toEqual([[a, b], [c]]);
    expect(() => r.moveToSide(c, 0)).toThrow('That side is full');
    const d = r.addMember('Kabir', null, true);
    expect(() => r.moveToSide(d.id, 1)).toThrow("You're watching. Switch to Play to take a seat");
    r.setConfig(a, config('nim', { pairs: false }));
    expect(() => r.moveToSide(b, 1)).toThrow('Turn on Pair up first');
  });

  it('the host shuffles into a new pairing; nobody else can', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const key = () => r.view(people[0].id).sides!.map((s) => [...s].sort().join(',')).sort().join('|');
    expect(() => r.shufflePairs(people[1].id)).toThrow('Only the host can do that');
    for (let i = 0; i < 5; i++) {
      const before = key();
      r.shufflePairs(people[0].id);
      expect(key()).not.toBe(before);
      expect(r.view(people[0].id).sides!.map((s) => s.length)).toEqual([2, 2]);
    }
    const two = lobby(['Asha', 'Ravi']);
    expect(() => two.r.shufflePairs(two.people[0].id)).toThrow('Pairs need at least 3 players');
  });

  it('turning pairs off, or a game that seats fewer, waits until enough people watch', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], 'uttt');
    expect(() => r.setConfig(people[0].id, config('uttt', { pairs: false }))).toThrow('Ultimate Tic-Tac-Toe is for 2 to 2 players. Move 2 to watching first');
    // a real-time game can't share seats: it seats 4 at most
    const six = lobby(['Asha', 'Ravi', 'Meena', 'Kabir', 'Esha', 'Dev'], 'gomoku');
    expect(() => six.r.setConfig(six.people[0].id, config('fruit'))).toThrow('Fruit Slice Duel is for 2 to 4 players. Move 2 to watching first');
    // Bluff shares seats too, though every game is ranked
    const bluff = lobby(['Asha', 'Ravi', 'Meena'], 'bluff', {}, true);
    expect(bluff.r.pairsOn).toBe(true);
    expect(bluff.r.ranked).toBe(true);
    expect(bluff.r.view(bluff.people[0].id).sides).toHaveLength(2);
  });
});

describe('shared seats: the start', () => {
  it('one seat per side, played by its first person; Start counts sides', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], 'uttt');
    const [a, b, c, d] = people.map((m) => m.id);
    r.start(a);
    expect(r.plugged!.order).toEqual([a, b]);
    expect(r.seatOf(c)).toBe(a);
    expect(r.seatOf(d)).toBe(b);
    expect(r.seatOf(a)).toBe(a);
    expect(r.potSeats()).toBe(4);
    // three people: 2 against 1
    const three = lobby(['Asha', 'Ravi', 'Meena'], 'uttt');
    three.r.start(three.people[0].id);
    expect(three.r.plugged!.order).toEqual([three.people[0].id, three.people[1].id]);
    expect(three.r.view(three.people[1].id).sides).toEqual([[three.people[0].id, three.people[2].id], [three.people[1].id]]);
  });

  it('an app too old for shared seats holds the start, but only when a seat is shared', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena'], 'uttt');
    people[2].hasPairs = false;
    expect(() => r.start(people[0].id)).toThrow('Meena must update the app (reload it) to play shared seats');
    const two = lobby(['Asha', 'Ravi'], 'uttt');
    two.people[1].hasPairs = false;
    expect(() => two.r.start(two.people[0].id)).not.toThrow();
    expect(two.r.view(two.people[0].id).sides).toBeNull();
  });

  it('a real-time game plays with the setting on as if it were off', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena'], 'fruit');
    r.start(people[0].id);
    expect(r.plugged!.order).toHaveLength(3);
    expect(r.view(people[2].id).seatId).toBe(people[2].id);
    expect(r.view(people[2].id).sides).toBeNull();
  });
});

describe('shared seats: views', () => {
  it('a partner gets the seat: its id, side name, hand, and never the watchers’ hands', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], 'crazy7');
    const [a, b, c, d] = people.map((m) => m.id);
    r.start(a);
    const zoya = r.addMember('Zoya');
    const mine = r.view(c);
    expect(mine.seatId).toBe(a);
    expect(mine.meId).toBe(c);
    expect(mine.hand.length).toBeGreaterThan(0);
    expect(mine.hand).toEqual(r.view(a).hand);
    expect(mine.hand).not.toEqual(r.view(b).hand);
    expect(mine.watch).toBeNull();
    expect(mine.crazy7!.playable).toEqual(r.view(a).crazy7!.playable);
    expect(mine.sides).toEqual([[a, c], [b, d]]);
    expect(mine.players.map((p) => [p.id, p.name, p.partners])).toEqual([[a, 'Asha & Meena', [c]], [b, 'Ravi & Kabir', [d]]]);
    expect(mine.mates!.map((m) => m.name)).toEqual(['Meena', 'Kabir']);
    expect(mine.watchers.map((w) => w.name)).toEqual(['Zoya']);
    // a watcher on a casual table sees every hand, and has no seat
    const w = r.view(zoya.id);
    expect(w.seatId).toBeNull();
    expect(Object.keys(w.watch!.hands)).toEqual([a, b]);
    // everyone at the seat has a secret card of their own, done by the seat's play
    expect(r.view(c).secret).not.toBeNull();
    expect(r.view(a).secret).not.toBeNull();
    expect(r.view(zoya.id).secret).toBeNull();
  });

  it('the seat is online while any of its people is connected', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    for (const m of people) m.socketId = `s_${m.name}`;
    r.start(people[0].id);
    people[0].socketId = null;
    expect(r.view(people[1].id).players[0].connected).toBe(true);
    people[2].socketId = null;
    expect(r.view(people[1].id).players[0].connected).toBe(false);
  });

  it('either partner moves for the seat; the other side waits its turn', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], 'nim', { opts: { piles: 3, size: 'big', take: 3 } });
    const [a, b, c, d] = people.map((m) => m.id);
    r.start(a);
    const first = nimOf(r, a).turnId!;
    const [mine, theirs] = first === a ? [c, d] : [d, c];
    expect(() => take(r, r.seatOf(theirs))).toThrow('Not your turn');
    take(r, r.seatOf(mine));
    expect(nimOf(r, a).turnId).toBe(first === a ? b : a);
    expect(nimOf(r, c).moves).toBe(1);
  });
});

describe('shared seats: leaving and removing', () => {
  it('a partner leaving unshares, the owner leaving keeps the seat for the partner, the last person forfeits it', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, b, c, d] = people.map((m) => m.id);
    r.start(a);
    // Meena (a partner) leaves: Asha plays on alone
    expect(r.playsOnWithout(c)).toBe(true);
    expect(r.removeMember(c)).toEqual([]);
    expect(r.plugged!.over).toBe(false);
    expect(r.view(a).players[0]).toMatchObject({ id: a, name: 'Asha', partners: [] });
    expect(r.view(a).sides).toEqual([[a], [b, d]]);
    // Ravi (an owner) leaves: Kabir keeps the seat and moves for it
    r.removeMember(b);
    expect(r.plugged!.order).toEqual([a, b]);
    const kabir = r.view(d);
    expect(kabir.seatId).toBe(b);
    expect(kabir.players[1]).toMatchObject({ id: b, name: 'Kabir', partners: [d] });
    expect(kabir.mates!.map((m) => m.id)).toEqual([d]);
    expect(kabir.leftPlayers).toEqual([]);
    if (nimOf(r, d).turnId === b) take(r, r.seatOf(d));
    // Asha, the last of her seat, walks out: a forfeit, Kabir's seat wins
    expect(r.playsOnWithout(a)).toBe(false);
    r.removeMember(a);
    expect(r.plugged!.over).toBe(true);
    const rec = r.snapshot('finished')!;
    const of = (id: string) => rec.players.find((p) => p.memberId === id)!;
    expect(rec.players.map((p) => p.memberId)).toEqual([a, c, b, d]);
    expect(of(d)).toMatchObject({ won: true, loser: false, kicked: false, place: 1, side: 1 });
    // leavers pay and never win, the seat's other leaver too
    expect(of(b)).toMatchObject({ won: false, loser: true, kicked: false, place: null, side: 1 });
    expect(of(c)).toMatchObject({ won: false, loser: true, kicked: false, place: null, side: 0 });
    expect(of(a)).toMatchObject({ won: false, loser: true, side: 0 });
  });

  it("a partner the host removes pays nothing; a locked table refuses it while the seat plays", () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, , c, d] = people.map((m) => m.id);
    r.start(a);
    r.hostKick(a, d);
    expect(r.plugged!.over).toBe(false);
    const rec = r.snapshot('finished')!;
    expect(rec.players.find((p) => p.memberId === d)).toMatchObject({ kicked: true, won: false, loser: false });
    expect(rec.players.find((p) => p.memberId === c)).toMatchObject({ kicked: false });
    const staked = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], 'nim', { stake: 100 }, true);
    staked.r.start(staked.people[0].id);
    expect(() => staked.r.hostKick(staked.people[0].id, staked.people[3].id)).toThrow();
  });

  it('a vote-out of a partner on a casual table leaves the seat playing', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [a, b, , d] = people.map((m) => m.id);
    r.start(a);
    const out = r.voteOut(d);
    expect(out.forfeit).toBe(true);
    expect(r.plugged!.over).toBe(false);
    expect(r.view(b).players[1]).toMatchObject({ id: b, name: 'Ravi', partners: [] });
  });
});

describe('shared seats: the remove vote', () => {
  /** a started 2-seat game: Asha (host) & Meena vs Ravi & Kabir, everyone connected */
  const game = () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    people.forEach((m, i) => (m.socketId = `s${i}`));
    const [a, b, c, d] = people.map((m) => m.id);
    r.start(a);
    expect(r.plugged!.order).toEqual([a, b]);
    return { r, a, b, c, d };
  };

  it('a partner may start a vote and vote like the seat owner; the app check agrees (mates count as seated)', () => {
    const { r, a, b, c, d } = game();
    const v = r.view(c);
    expect(v.mates?.map((m) => m.id).sort()).toEqual([c, d].sort());
    expect(canStartRemoveVote(v, b)).toBe(true);
    expect(canStartRemoveVote(v, d)).toBe(true);
    expect(canStartRemoveVote(v, c)).toBe(false);
    // the host as target: never, however many are seated
    expect(canStartRemoveVote(v, a)).toBe(false);
    r.startVote(c, b, 0);
    // voters: everyone seated but the target and the host (the target's partner too)
    expect(r.view(d).vote).toMatchObject({ target: b, by: c, yes: 1, no: 0, needed: 2, canVote: true });
    expect(r.view(c).vote).toMatchObject({ myVote: true, canVote: true });
    expect(r.view(b).vote).toMatchObject({ canVote: false });
    r.castVote(d, true);
    expect(r.settleVote(1)).toMatchObject({ outcome: 'approve', by: c });
    expect(r.approveVote(a, true, 2)).toMatchObject({ outcome: 'passed' });
    // the seat plays on with Kabir
    r.voteOut(b);
    expect(r.plugged!.over).toBe(false);
    expect(r.view(d).players[1]).toMatchObject({ id: b, name: 'Kabir' });
  });

  it("a partner's no fails it; a partner can be the target; watchers still can't start one", () => {
    const { r, a, b, c, d } = game();
    r.startVote(b, c, 0);
    expect(r.view(d).vote).toMatchObject({ target: c, needed: 2, canVote: true });
    r.castVote(d, false);
    expect(r.settleVote(1)).toMatchObject({ outcome: 'failed' });
    const e = r.addMember('Esha');
    e.socketId = 's9';
    expect(() => r.startVote(e.id, d, 2)).toThrow(VOTE_ERROR_TEXT.watcher);
    expect(canStartRemoveVote(r.view(e.id), d)).toBe(false);
    expect(() => r.startVote(a, d, 2)).toThrow(VOTE_ERROR_TEXT.hostStarts);
  });
});

describe('shared seats: bots', () => {
  it('a bot partner never owns a seat or lowers the stake; a bot on its own side does', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena'], 'uttt', { stake: 1000, botLevel: 'normal' }, true);
    const [a, b, c] = people.map((m) => m.id);
    const { bot, stakeLowered } = r.addBot(a, 'Raju');
    expect(stakeLowered).toBe(false);
    expect(r.config.stake).toBe(1000);
    expect(r.view(a).sides).toEqual([[a, c], [b, bot.id]]);
    expect(r.seatBots()).toEqual([]);
    r.start(a);
    expect(r.plugged!.order).toEqual([a, b]);
    expect(r.isBot(r.plugged!.order[1])).toBe(false);
    expect(r.botPartnerOf(b)).toBe(bot);
    expect(r.botPartnerOf(a)).toBeNull();
    expect(r.timedTurns).toBe(true);
    expect(r.potSeats()).toBe(3);
    expect(r.view(b).players[1].name).toBe('Ravi & Raju');
    // a bot partner is never saved as a player
    expect(r.snapshot('ended_early')!.players.map((p) => p.memberId)).toEqual([a, c, b]);
    const alone = lobby(['Asha'], 'uttt', { stake: 1000, botLevel: 'normal' }, true);
    expect(alone.r.addBot(alone.people[0].id, 'Raju').stakeLowered).toBe(true);
    expect(alone.r.config.stake).toBe(0);
  });
});

describe('shared seats: chess', () => {
  it('two accounts on a clock play for their chess ratings; with a shared seat nobody does', () => {
    const rated = { opts: { time: '5+0' } };
    const solo = lobby(['Asha', 'Ravi'], 'chess', rated, true);
    solo.r.start(solo.people[0].id);
    expect((solo.r.plugged as unknown as { rated: boolean }).rated).toBe(true);
    const shared = lobby(['Asha', 'Ravi', 'Meena'], 'chess', rated, true);
    shared.r.start(shared.people[0].id);
    expect((shared.r.plugged as unknown as { rated: boolean }).rated).toBe(false);
    expect(shared.r.fairLocked).toBe(false);
  });
});

describe('shared seats: asking to swap sides', () => {
  const asks = (r: Room, id: string) => r.view(id).swapAsks;

  it('asks someone on another side; yes swaps the two (counts stay), no keeps them; never the same side or a watcher', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena']);
    const [a, b, c] = people.map((m) => m.id);
    expect(r.view(a).sides).toEqual([[a, c], [b]]);
    expect(() => r.askSwap(a, a)).toThrow("That's your own place");
    expect(() => r.askSwap(a, c)).toThrow("You're already on the same side");
    expect(r.askSwap(c, b).id).toBe(b);
    expect(asks(r, b)).toEqual([{ fromId: c, toId: b }]);
    expect(() => r.answerSwap(a, c, true)).toThrow('That swap request has expired');
    expect(r.answerSwap(b, c, true).id).toBe(c);
    expect(r.view(a).sides).toEqual([[a, b], [c]]);
    expect(asks(r, a)).toEqual([]);
    // no: nothing moves, the ask is gone
    r.askSwap(a, c);
    expect(r.answerSwap(c, a, false).id).toBe(a);
    expect(r.view(a).sides).toEqual([[a, b], [c]]);
    expect(() => r.answerSwap(c, a, true)).toThrow('That swap request has expired');
    // watchers can't ask or be asked
    const zoya = r.addMember('Zoya', null, true);
    zoya.hasPairs = true;
    expect(() => r.askSwap(a, zoya.id)).toThrow('Zoya is watching, not playing');
    expect(() => r.askSwap(zoya.id, a)).toThrow("You're watching. Switch to Play to take a seat");
    // off: back to the 2v2 rule
    r.setWatching(a, zoya.id, true);
    r.setConfig(a, config('nim', { pairs: false }));
    expect(() => r.askSwap(a, b)).toThrow('Turn on 2 vs 2 teams first');
  });

  it('asks are forgotten on a side move, a shuffle, Pair up off, leaving and the start; other settings keep them', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir', 'Esha']);
    const [a, b, c, d, e] = people.map((m) => m.id);
    expect(r.view(a).sides).toEqual([[a, d], [b, e], [c]]);
    // the asker moves
    r.askSwap(a, b);
    r.moveToSide(a, 2);
    expect(asks(r, a)).toEqual([]);
    expect(() => r.answerSwap(b, a, true)).toThrow('That swap request has expired');
    // the asked one moves
    expect(r.view(a).sides).toEqual([[d], [b, e], [a, c]]);
    r.askSwap(d, e);
    r.moveToSide(e, 0);
    expect(asks(r, a)).toEqual([]);
    // the host's shuffle
    r.askSwap(d, b);
    r.shufflePairs(a);
    expect(asks(r, a)).toEqual([]);
    // a setting that keeps Pair up on keeps the ask
    const [x, y] = r.view(a).sides!.map((s) => s[0]);
    r.askSwap(x, y);
    r.setConfig(a, config('nim', { botLevel: 'hard' }));
    expect(asks(r, a)).toEqual([{ fromId: x, toId: y }]);
    // leaving
    r.removeMember(x === a ? y : x);
    expect(asks(r, a)).toEqual([]);
    // Pair up off (after enough people watch)
    const three = lobby(['Asha', 'Ravi', 'Meena']);
    const [ta, tb, tc] = three.people.map((m) => m.id);
    three.r.askSwap(tc, tb);
    three.r.setWatching(ta, tc, true);
    three.r.setConfig(ta, config('nim', { pairs: false }));
    expect(asks(three.r, ta)).toEqual([]);
    // the start
    const four = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    const [fa, fb] = four.people.map((m) => m.id);
    four.r.askSwap(fa, fb);
    four.r.start(fa);
    expect(asks(four.r, fa)).toEqual([]);
    expect(() => four.r.askSwap(fa, fb)).toThrow('Sides can only change in the lobby');
  });

  it('a swap that leaves a side to bots lowers the stake to their level', () => {
    const { r, people } = lobby(['Asha', 'Ravi'], 'uttt', { stake: 1000, botLevel: 'normal' }, true);
    const [a, b] = people.map((m) => m.id);
    const one = r.addBot(a, 'Raju').bot.id;
    const two = r.addBot(a, 'Sonu').bot.id;
    expect(r.view(a).sides).toEqual([[a, one], [b, two]]);
    expect(r.config.stake).toBe(1000);
    r.askSwap(a, two);
    r.answerSwap(two, a, true);
    expect(r.view(a).sides).toEqual([[one, two], [a, b]]);
    expect(r.config.stake).toBe(0);
  });

  it('a cup match room refuses it', () => {
    const { r, people } = lobby(['Asha', 'Ravi', 'Meena']);
    r.cupMatch = { cupId: 'c1', code: 'ABCDE', name: 'Cup', trophy: 'gold', matchId: 'm1', label: 'Final', board: 0, bestOf: 1, score: [], players: [], deadline: null, decided: null, nextGameAt: null } as unknown as CupMatchLink;
    expect(() => r.askSwap(people[2].id, people[1].id)).toThrow(CUP_TEXT.roomLocked);
    expect(() => r.answerSwap(people[1].id, people[2].id, true)).toThrow(CUP_TEXT.roomLocked);
  });
});
