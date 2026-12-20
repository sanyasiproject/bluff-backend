import { describe, expect, it } from 'vitest';
import { computeAwards } from '../src/awards.js';
import { Game } from '../src/game.js';
import type { Card, GameConfig, Rank, Suit } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

let seq = 0;
const card = (rank: Rank, suit: Suit = 'S'): Card => ({ id: `${rank}${suit}${++seq}`, rank, suit });
const ids = (...cards: Card[]) => cards.map((c) => c.id);

/** j = i in Fisher-Yates, so shuffles keep their order and tests stay predictable */
const keepOrder = (max: number) => max - 1;

function setup(players: string[], hands: Record<string, Card[]>, config: Partial<GameConfig> = {}) {
  const game = new Game(players, { ...parseConfig({ decks: 1, bluffRule: 'all', stake: 0, peeks: 0, bets: false, teams: false }), ...config }, keepOrder);
  for (const p of players) game.hands.set(p, hands[p] ?? []);
  game.turnId = players[0];
  return game;
}

describe('dealing', () => {
  it('deals all 52 cards, extras going to the first seats', () => {
    const players = ['a', 'b', 'c', 'd', 'e'];
    const g = new Game(players, parseConfig({ decks: 1, bluffRule: 'all' }));
    expect(players.map((p) => g.hand(p).length)).toEqual([11, 11, 10, 10, 10]);
    expect(new Set([...g.hands.values()].flat().map((c) => c.id)).size).toBe(52);
    expect(players).toContain(g.turnId);
  });

  it('deals 104 cards with two decks', () => {
    const g = new Game(['a', 'b', 'c'], parseConfig({ decks: 2, bluffRule: 'one' }));
    expect(['a', 'b', 'c'].map((p) => g.hand(p).length)).toEqual([35, 35, 34]);
    expect(new Set([...g.hands.values()].flat().map((c) => c.id)).size).toBe(104);
  });

  it('needs 2 to 8 players', () => {
    expect(() => new Game(['a'], parseConfig({ decks: 1, bluffRule: 'all' }))).toThrow('Need 2 to 8 players');
    expect(() => new Game(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], parseConfig({ decks: 1, bluffRule: 'all' }))).toThrow('Need 2 to 8');
  });
});

describe('turns', () => {
  it('first play of a round sets the rank and passes the turn on', () => {
    const [q1, q2, k] = [card('Q'), card('Q', 'H'), card('K')];
    const g = setup(['a', 'b', 'c'], { a: [q1, q2, k], b: [card('2')], c: [card('3')] });
    expect(() => g.play('a', ids(q1))).toThrow('Choose a rank');
    expect(g.play('a', ids(q1, q2), 'Q')).toEqual([{ kind: 'play', playerId: 'a', count: 2, rank: 'Q' }]);
    expect(g.roundRank).toBe('Q');
    expect(g.pile).toHaveLength(2);
    expect(g.hand('a')).toEqual([k]);
    expect(g.turnId).toBe('b');
  });

  it('rejects invalid moves', () => {
    const a = [card('A'), card('2'), card('3'), card('4'), card('5')];
    const b1 = card('K');
    const g = setup(['a', 'b'], { a, b: [b1, card('9')] });
    expect(() => g.play('b', ids(b1), 'K')).toThrow('Not your turn');
    expect(() => g.pass('a')).toThrow('You start this round');
    expect(() => g.play('a', ['nope'], 'A')).toThrow('do not have');
    expect(() => g.play('a', [], 'A')).toThrow('at least 1 card');
    expect(() => g.play('a', ids(a[0], a[0]), 'A')).toThrow('only be played once');
    g.play('a', ids(a[0]), 'A');
    expect(() => g.play('b', ids(b1), 'K')).toThrow('This round is A');
  });

  it('allows any number of cards and keeps the order they were tapped', () => {
    const hand = [card('A'), card('2'), card('3'), card('4'), card('5'), card('6'), card('7')];
    const g = setup(['a', 'b'], { a: [...hand, card('K')], b: [card('9')] });
    const tapped = [hand[4], hand[0], hand[6], hand[2], hand[1], hand[5], hand[3]];
    expect(g.play('a', ids(...tapped), '7')).toEqual([{ kind: 'play', playerId: 'a', count: 7, rank: '7' }]);
    expect(g.lastPlay!.cards).toEqual(tapped);
    expect(g.pile).toEqual(tapped);
    expect(g.hand('a').map((c) => c.rank)).toEqual(['K']);
  });

  it('when everyone else passes the pile is discarded and the last player starts', () => {
    const a1 = card('7');
    const g = setup(['a', 'b', 'c'], { a: [a1, card('8')], b: [card('2')], c: [card('3')] });
    g.play('a', ids(a1), '7');
    expect(g.pass('b')).toEqual([{ kind: 'pass', playerId: 'b' }]);
    expect(g.pass('c')).toEqual([
      { kind: 'pass', playerId: 'c' },
      { kind: 'roundEnd', starterId: 'a', discarded: 1 },
    ]);
    expect(g.pile).toEqual([]);
    expect(g.pileBy).toEqual([]);
    expect(g.roundRank).toBeNull();
    expect(g.turnId).toBe('a');
  });

  it('remembers who played each pile card, so it shows in their card back', () => {
    const [a1, a2, b1] = [card('3'), card('3'), card('4')];
    const g = setup(['a', 'b', 'c'], { a: [a1, a2, card('9')], b: [b1, card('5')], c: [card('6')] });
    g.play('a', ids(a1, a2), '3');
    g.play('b', ids(b1));
    expect(g.pileBy).toEqual(['a', 'a', 'b']);
    g.callBluff('c', g.lastPlay!.id);
    expect(g.pileBy).toEqual([]);
  });

  it('a new play resets the passes', () => {
    const [b1, a2] = [card('2'), card('4')];
    const g = setup(['a', 'b', 'c'], { a: [card('3'), a2], b: [b1, card('5')], c: [card('6')] });
    g.play('a', ids(g.hand('a')[0]), '3');
    g.play('b', ids(b1));
    expect(g.passed.size).toBe(0);
    g.pass('c');
    g.play('a', ids(a2));
    expect(g.passed.size).toBe(0);
    expect(g.turnId).toBe('b');
  });
});

describe('bluff rule: check all cards', () => {
  it('a caught liar picks up the whole pile and the caller starts', () => {
    const [q, five] = [card('Q'), card('5')];
    const g = setup(['a', 'b', 'c'], { a: [q, five, card('9')], b: [card('2')], c: [card('3')] });
    g.play('a', ids(q, five), 'Q');
    const events = g.callBluff('c', g.lastPlay!.id);
    expect(events).toEqual([
      { kind: 'bluff', callerId: 'c', playerId: 'a', bluff: true, loserId: 'a', pileCount: 2, bet: 0 },
      { kind: 'newRound', starterId: 'c' },
    ]);
    expect(g.hand('a')).toHaveLength(3);
    expect(g.reveal?.cards).toEqual([q, five]);
    expect(g.turnId).toBe('c');
    expect(g.lastPlay).toBeNull();
  });

  it('a wrong call makes the caller pick up', () => {
    const [q1, q2] = [card('Q'), card('Q', 'D')];
    const g = setup(['a', 'b'], { a: [q1, q2, card('9')], b: [card('2')] });
    g.play('a', ids(q1, q2), 'Q');
    g.callBluff('b', g.lastPlay!.id);
    expect(g.hand('b')).toHaveLength(3);
    expect(g.reveal?.bluff).toBe(false);
    expect(g.turnId).toBe('a');
  });

  it('rejects stale and self calls', () => {
    const [a1, b1] = [card('Q'), card('K')];
    const g = setup(['a', 'b', 'c'], { a: [a1, card('9')], b: [b1, card('8')], c: [card('3')] });
    g.play('a', ids(a1), 'Q');
    const first = g.lastPlay!.id;
    expect(() => g.callBluff('a', first)).toThrow('yourself');
    g.play('b', ids(b1));
    expect(() => g.callBluff('c', first)).toThrow('Too late');
  });
});

describe('bluff rule: caller picks one card', () => {
  it('only the picked card decides', () => {
    const [q, five] = [card('Q'), card('5')];
    const g = setup(['a', 'b'], { a: [q, five, card('9')], b: [card('2')] }, { bluffRule: 'one' });
    g.play('a', ids(q, five), 'Q');
    expect(() => g.callBluff('b', g.lastPlay!.id)).toThrow('Pick one');
    expect(() => g.callBluff('b', g.lastPlay!.id, 2)).toThrow('Pick one');
    g.callBluff('b', g.lastPlay!.id, 0);
    expect(g.reveal).toMatchObject({ bluff: false, loserId: 'b', pickedIndex: 0, cards: [q, null] });
  });

  it('card positions follow the order the player tapped', () => {
    const [q, five] = [card('Q'), card('5')];
    const g = setup(['a', 'b'], { a: [q, five, card('9')], b: [card('2')] }, { bluffRule: 'one' });
    g.play('a', ids(five, q), 'Q');
    g.callBluff('b', g.lastPlay!.id, 0);
    expect(g.reveal).toMatchObject({ bluff: true, loserId: 'a', pickedIndex: 0, cards: [five, null] });
  });

  it('picking the lie catches the bluffer', () => {
    const [q, five] = [card('Q'), card('5')];
    const g = setup(['a', 'b'], { a: [q, five, card('9')], b: [card('2')] }, { bluffRule: 'one' });
    g.play('a', ids(q, five), 'Q');
    g.callBluff('b', g.lastPlay!.id, 1);
    expect(g.reveal).toMatchObject({ bluff: true, loserId: 'a', cards: [null, five] });
    expect(g.hand('a')).toHaveLength(3);
  });
});

describe('host ends the game after a winner', () => {
  it('needs a winner first; then 1st place wins and the highest card value left loses', () => {
    const q = card('Q');
    const g = setup(['a', 'b', 'c'], { a: [q], b: [card('2'), card('3')], c: [card('4'), card('5')] });
    expect(() => g.endEarly()).toThrow('Nobody has won yet');
    g.play('a', ids(q), 'Q');
    g.pass('b');
    g.pass('c');
    expect(g.places).toEqual(['a']);
    expect(g.over).toBe(false);

    expect(g.endEarly()).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(g).toMatchObject({ over: true, endedEarly: true, turnId: null });
    // b holds 2 + 3 = 5, c holds 4 + 5 = 9
    expect(g.losers()).toEqual(['c']);
    expect(() => g.endEarly()).toThrow('Game is over');
  });
});

describe('final ranking by cards left', () => {
  it('host End game: 1st wins, the rest by lowest card value left (A 1 … K 13), only last place loses', () => {
    const q = card('Q');
    // one King (13) is worse than three small cards (2 + 3 + 4 = 9) or 5 + 6 = 11
    const g = setup(['a', 'b', 'c', 'd'], { a: [q], b: [card('K')], c: [card('2'), card('3'), card('4')], d: [card('5'), card('6')] });
    g.play('a', ids(q), 'Q');
    g.pass('b');
    g.pass('c');
    g.pass('d');
    // still playing: only finishers have a place
    expect(['a', 'b', 'c', 'd'].map((id) => g.placeOf(id))).toEqual([1, null, null, null]);
    g.endEarly();
    expect(['a', 'b', 'c', 'd'].map((id) => g.placeOf(id))).toEqual([1, 4, 2, 3]);
    expect(g.winners()).toEqual(['a']);
    expect(g.losers()).toEqual(['b']);
  });

  it('a walk-out gets no place and still loses beside last place', () => {
    const q = card('Q');
    const g = setup(['a', 'b', 'c', 'd'], { a: [q], b: [card('2'), card('3')], c: [card('A')], d: [card('6'), card('7'), card('8')] });
    g.play('a', ids(q), 'Q');
    g.pass('b');
    g.pass('c');
    g.pass('d');
    g.leave('d');
    g.endEarly();
    expect(['a', 'b', 'c', 'd'].map((id) => g.placeOf(id))).toEqual([1, 3, 2, null]);
    expect(g.losers()).toEqual(['d', 'b']);
  });
});

describe('two players left: no bluff call limit', () => {
  it('a 2-player game never locks calls', () => {
    const qs = [card('Q', 'S'), card('Q', 'H'), card('Q', 'D'), card('Q', 'C')];
    const g = setup(['a', 'b'], { a: [...qs, card('9')], b: [card('2'), card('3')] });
    // b calls a's real Queens three times in a row
    for (const q of qs.slice(0, 3)) {
      g.play('a', ids(q), 'Q');
      expect(g.bluffCallsLeft('b')).toBe(2);
      g.callBluff('b', g.lastPlay!.id);
    }
    expect(g.bluffCallsLeft('b')).toBe(2);
  });

  it('a bigger game drops the limit once only two still hold cards', () => {
    const qs = [card('Q', 'S'), card('Q', 'H'), card('Q', 'D')];
    const lastQ = card('Q', 'C');
    const g = setup(['a', 'b', 'c'], { a: [...qs, card('9')], b: [lastQ], c: [card('2'), card('3')] });
    // c wrongly calls a's real Queens twice and is locked
    g.play('a', ids(qs[0]), 'Q');
    g.callBluff('c', g.lastPlay!.id);
    g.play('a', ids(qs[1]), 'Q');
    g.callBluff('c', g.lastPlay!.id);
    expect(g.bluffCallsLeft('c')).toBe(0);
    // b puts down their last card: three are still in, so c is still locked (but may call those last cards)
    g.play('a', ids(qs[2]), 'Q');
    g.play('b', ids(lastQ));
    expect(g.bluffCallsLeft('c')).toBe(1);
    // a calls it wrongly and b finishes: only a and c hold cards, so c may call freely again
    g.callBluff('a', g.lastPlay!.id);
    expect(g.places).toEqual(['b']);
    expect(g.bluffCallsLeft('c')).toBe(2);
  });
});

describe('Card Shield', () => {
  it('locks a play of up to 2 cards: nobody can call or peek at it, and it stands', () => {
    const [k1, five] = [card('K'), card('5')];
    const g = setup(['a', 'b', 'c'], { a: [k1, five, card('9')], b: [card('2'), card('3')], c: [card('4'), card('6')] }, { shields: 2, peeks: 1 });
    expect(g.shieldsLeft('a')).toBe(2);
    // a lie under a shield
    g.play('a', ids(k1, five), 'K', true);
    expect(g.lastPlay).toMatchObject({ playerId: 'a', shielded: true });
    expect(g.shieldsLeft('a')).toBe(1);
    expect(() => g.callBluff('b', g.lastPlay!.id)).toThrow('Card Shield');
    expect(() => g.peek('c', g.lastPlay!.id, 0)).toThrow('Card Shield');
    // nobody had a chance to call it
    expect(g.stats.get('b')!.chances).toBe(0);
    g.pass('b');
    g.pass('c');
    // the round ends and the lie stands
    expect(g.hand('a')).toHaveLength(1);
    expect(g.pile).toEqual([]);
  });

  it('only when on, while shields last, up to 2 cards, and never on the cards that empty the hand', () => {
    const cs = [card('2'), card('3'), card('4'), card('5')];
    const off = setup(['a', 'b'], { a: [...cs], b: [card('9')] });
    expect(off.shieldsLeft('a')).toBe(0);
    expect(() => off.play('a', ids(cs[0]), '2', true)).toThrow('Card Shields are off');

    const g = setup(['a', 'b'], { a: [...cs], b: [card('9'), card('8'), card('7')] }, { shields: 1 });
    expect(() => g.play('a', ids(cs[0], cs[1], cs[2]), '2', true)).toThrow('up to 2 cards');
    // a refused play uses no shield
    expect(g.shieldsLeft('a')).toBe(1);
    g.play('a', ids(cs[0]), '2', true);
    g.pass('b');
    // the shield is spent
    expect(() => g.play('a', ids(cs[1]), '3', true)).toThrow('No Card Shields left');

    const last = setup(['a', 'b'], { a: [cs[0], cs[1]], b: [card('9')] }, { shields: 3 });
    expect(() => last.play('a', ids(cs[0], cs[1]), '2', true)).toThrow("last cards can't be shielded");
    // leaving one card behind is fine; that last card can be called as usual
    last.play('a', ids(cs[0]), '2', true);
    last.pass('b');
    last.play('a', ids(cs[1]), '7');
    expect(last.goingOut()).toBe('a');
    expect(last.callBluff('b', last.lastPlay!.id)[0]).toMatchObject({ kind: 'bluff', bluff: true, loserId: 'a' });
  });
});

describe('Card Shield in the lie reveal', () => {
  it('marks a shielded lie that got past everyone', () => {
    const [k, five, nine] = [card('K'), card('5'), card('9')];
    const g = setup(['a', 'b'], { a: [k, five, nine], b: [card('2'), card('3')] }, { shields: 1 });
    g.play('a', ids(k, five), 'K', true);
    g.pass('b');
    g.play('a', ids(nine), '9');
    g.pass('b');
    expect(g.over).toBe(true);
    expect(g.lieRecap(() => 'x')!.lies).toEqual([{ playerId: 'a', rank: 'K', cards: [k, five], survivedCall: false, shielded: true }]);
  });
});

describe('peek power', () => {
  it('shows one card of the last play to the player who peeks, up to the limit', () => {
    const [q, five] = [card('Q'), card('5')];
    const g = setup(['a', 'b'], { a: [q, five, card('9')], b: [card('2')] }, { peeks: 2 });
    g.play('a', ids(q, five), 'Q');
    const id = g.lastPlay!.id;
    expect(() => g.peek('a', id, 0)).toThrow('your own cards');
    expect(() => g.peek('b', id, 5)).toThrow('Pick one');
    expect(g.peek('b', id, 1)).toEqual(five);
    expect(g.peek('b', id, 0)).toEqual(q);
    expect(g.peeksLeft('b')).toBe(0);
    expect(() => g.peek('b', id, 0)).toThrow('No peeks left');
    expect(() => g.peek('b', 'old-play', 0)).toThrow('Too late');
  });

  it('is off unless the room allows it', () => {
    const q = card('Q');
    const g = setup(['a', 'b'], { a: [q, card('2')], b: [card('3')] });
    g.play('a', ids(q), 'Q');
    expect(g.peeksLeft('b')).toBe(0);
    expect(() => g.peek('b', g.lastPlay!.id, 0)).toThrow('Peeks are off');
  });
});

describe('bets on bluff calls', () => {
  it('records that the loser of each call pays the winner', () => {
    const [five, two] = [card('5'), card('2')];
    const g = setup(['a', 'b'], { a: [five, card('9'), card('8')], b: [two, card('3')] }, { bets: true });
    g.play('a', ids(five), 'Q');
    g.callBluff('b', g.lastPlay!.id, undefined, 100);
    expect(g.reveal).toMatchObject({ bluff: true, bet: 100 });
    // b won the call and starts; a wrongly calls b's true play
    g.play('b', ids(two), '2');
    g.callBluff('a', g.lastPlay!.id, undefined, 50);
    expect(g.bets).toEqual([
      { from: 'a', to: 'b', amount: 100 },
      { from: 'a', to: 'b', amount: 50 },
    ]);
  });

  it('refuses bets when the room has them off', () => {
    const five = card('5');
    const g = setup(['a', 'b'], { a: [five, card('9')], b: [card('2')] });
    g.play('a', ids(five), 'Q');
    expect(() => g.callBluff('b', g.lastPlay!.id, undefined, 100)).toThrow('Bets are off');
  });
});

describe('2v2 teams', () => {
  it('pairs 1st & 3rd against 2nd & 4th; partners cannot challenge each other and win together', () => {
    const [a1, b1, c1] = [card('Q'), card('K'), card('Q', 'H')];
    const g = setup(['a', 'b', 'c', 'd'], { a: [a1], b: [b1, card('2')], c: [c1], d: [card('3'), card('4')] }, { teams: true });
    expect(g.teams).toEqual([['a', 'c'], ['b', 'd']]);
    g.play('a', ids(a1), 'Q');
    expect(() => g.callBluff('c', g.lastPlay!.id)).toThrow('partner');
    g.pass('b');
    g.pass('c');
    g.pass('d');
    expect(g.places).toEqual(['a']);
    expect(g.over).toBe(false);

    // c finishes too, so their team wins even though b and d are still playing
    g.play('b', ids(b1), 'K');
    g.play('c', ids(c1));
    g.pass('d');
    g.pass('b');
    expect(g.over).toBe(true);
    expect(g.winners()).toEqual(['a', 'c']);
    expect(g.losers()).toEqual(['b', 'd']);
  });

  it('needs 4 players; End game crowns 1st place\'s team; removing a player stops the game', () => {
    expect(() => new Game(['a', 'b', 'c'], parseConfig({ decks: 1, bluffRule: 'all', stake: 0, peeks: 0, bets: false, teams: true }))).toThrow(
      'exactly 4',
    );
    const q = card('Q');
    const g = setup(['a', 'b', 'c', 'd'], { a: [card('2')], b: [q], c: [card('3')], d: [card('4')] }, { teams: true });
    g.turnId = 'b';
    g.play('b', ids(q), 'Q');
    g.pass('c');
    g.pass('d');
    g.pass('a');
    expect(g.places).toEqual(['b']);
    g.endEarly();
    expect(g.winners()).toEqual(['b', 'd']);
    expect(g.losers()).toEqual(['a', 'c']);

    const k = setup(['a', 'b', 'c', 'd'], { a: [card('2')], b: [card('3')], c: [card('4')], d: [card('5')] }, { teams: true });
    expect(k.removePlayer('b')).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(k).toMatchObject({ over: true, aborted: true });
    expect(k.winners()).toEqual([]);
  });
});

describe('leaving a game in progress', () => {
  it('is a forfeit: the leaver loses, the game goes on, and the last one standing finishes', () => {
    const g = setup(['a', 'b', 'c'], { a: [card('2')], b: [card('3')], c: [card('4')] });
    expect(g.leave('b')).toEqual([]);
    expect(g.over).toBe(false);
    expect(g.hand('b')).toEqual([]);
    // with two left, one leaving makes the other the winner
    expect(g.leave('a')).toEqual([
      { kind: 'finish', playerId: 'c', place: 1 },
      { kind: 'gameOver', loserId: null },
    ]);
    expect(g.winners()).toEqual(['c']);
    expect(g.losers().sort()).toEqual(['a', 'b']);
  });

  it('changes nothing for a player who already finished', () => {
    const q = card('Q');
    const g = setup(['a', 'b', 'c'], { a: [q], b: [card('3')], c: [card('4')] });
    g.play('a', ids(q), 'Q');
    g.pass('b');
    g.pass('c');
    expect(g.places).toEqual(['a']);
    expect(g.leave('a')).toEqual([]);
    expect(g.losers()).toEqual([]);
  });

  it('is a forfeit while their last cards can still be called', () => {
    const fake = card('9');
    const g = setup(['a', 'b'], { a: [fake], b: [card('3'), card('4')] });
    g.play('a', ids(fake), 'Q');
    expect(g.goingOut()).toBe('a');
    // walking out before the call: a loss, and the other player is left to finish
    expect(g.leave('a')).toEqual([
      { kind: 'finish', playerId: 'b', place: 1 },
      { kind: 'gameOver', loserId: null },
    ]);
    expect(g.winners()).toEqual(['b']);
    expect(g.losers()).toEqual(['a']);
  });

  it('counts a player whose last cards are still open to a call as still in the game when someone else walks out', () => {
    const fake = card('9');
    // two players: the one going out is the last one left, so they finish 1st
    const g = setup(['a', 'b'], { a: [fake], b: [card('3'), card('4')] });
    g.play('a', ids(fake), 'Q');
    expect(g.leave('b')).toEqual([
      { kind: 'finish', playerId: 'a', place: 1 },
      { kind: 'gameOver', loserId: null },
    ]);
    expect(g.winners()).toEqual(['a']);
    expect(g.losers()).toEqual(['b']);
    // three players: the game goes on and the last cards can still be called
    const h = setup(['a', 'b', 'c'], { a: [card('9', 'H')], b: [card('3')], c: [card('4')] });
    h.play('a', ids(h.hand('a')[0]!), 'Q');
    expect(h.leave('c')).toEqual([]);
    expect(h.over).toBe(false);
    expect(h.goingOut()).toBe('a');
  });

  it('in 2v2 makes the leaver\'s team lose', () => {
    const g = setup(['a', 'b', 'c', 'd'], { a: [card('2')], b: [card('3')], c: [card('4')], d: [card('5')] }, { teams: true });
    expect(g.leave('c')).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(g.winners()).toEqual(['b', 'd']);
    expect(g.losers()).toEqual(['a', 'c']);
  });
});

describe('end-of-game awards', () => {
  it('counts bluffs, calls and pickups', () => {
    const [q, five, k1, k2] = [card('Q'), card('5'), card('K'), card('K', 'H')];
    const g = setup(['a', 'b', 'c'], { a: [q, five, card('9')], b: [k1, k2, card('8')], c: [card('3'), card('4')] });
    g.play('a', ids(five), 'Q');
    g.callBluff('b', g.lastPlay!.id);
    g.play('b', ids(k1, k2), 'K');
    g.callBluff('c', g.lastPlay!.id);
    // plays made, and plays by others each could have called
    expect(g.stats.get('a')).toMatchObject({ bluffs: 1, caught: 1, goodCalls: 0, wrongCalls: 0, pickedUp: 1, plays: 1, chances: 1 });
    expect(g.stats.get('b')).toMatchObject({ bluffs: 0, caught: 0, goodCalls: 1, wrongCalls: 0, pickedUp: 0, plays: 1, chances: 1 });
    expect(g.stats.get('c')).toMatchObject({ bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 1, pickedUp: 2, plays: 0, chances: 2 });
    expect(computeAwards(g.stats)).toEqual([
      { emoji: '🤥', title: 'Biggest liar', playerIds: ['a'], detail: '1 bluff' },
      { emoji: '🕵️', title: 'Best detective', playerIds: ['b'], detail: 'caught 1 bluff' },
      { emoji: '🙈', title: 'Trust issues', playerIds: ['c'], detail: '1 wrong call' },
      { emoji: '🧲', title: 'Card collector', playerIds: ['c'], detail: 'picked up 2 cards' },
    ]);
  });

  it('shares an award on a tie and credits bluffs nobody caught', () => {
    const [a5, b5] = [card('5'), card('5', 'H')];
    const g = setup(['a', 'b', 'c'], { a: [a5, card('9')], b: [b5, card('8')], c: [card('3')] });
    g.play('a', ids(a5), 'Q');
    g.play('b', ids(b5));
    const liar = computeAwards(g.stats).find((x) => x.title === 'Biggest liar');
    const smooth = computeAwards(g.stats).find((x) => x.title === 'Smoothest liar');
    expect(liar).toMatchObject({ playerIds: ['a', 'b'], detail: '1 bluff' });
    expect(smooth).toMatchObject({ playerIds: ['a', 'b'], detail: '1 bluff never caught' });
  });
});

describe('bluff call limit', () => {
  it('allows 2 calls in a row, then locks until the caller plays or passes', () => {
    const qs = [card('Q', 'S'), card('Q', 'H'), card('Q', 'D'), card('Q', 'C')];
    const c1 = card('5');
    const g = setup(['a', 'b', 'c'], { a: [...qs, card('9')], b: [card('2'), card('3')], c: [c1, card('6'), card('7')] });
    // a plays real Queens and c keeps calling bluff (wrongly), so a starts every new round
    g.play('a', ids(qs[0]), 'Q');
    g.callBluff('c', g.lastPlay!.id);
    expect(g.bluffCallsLeft('c')).toBe(1);
    g.play('a', ids(qs[1]), 'Q');
    g.callBluff('c', g.lastPlay!.id);
    expect(g.bluffCallsLeft('c')).toBe(0);
    g.play('a', ids(qs[2]), 'Q');
    expect(() => g.callBluff('c', g.lastPlay!.id)).toThrow('called bluff 2 times in a row');
    expect(g.bluffCallsLeft('b')).toBe(2);

    // b passes, then c plays on their turn: c may call again
    g.pass('b');
    g.play('c', ids(c1));
    expect(g.bluffCallsLeft('c')).toBe(2);
  });

  it("never locks a call on a player's last cards", () => {
    const qs = [card('Q', 'S'), card('Q', 'H')];
    const last = card('9');
    const g = setup(['a', 'b', 'c'], { a: [...qs, last], b: [card('2'), card('3')], c: [card('5'), card('6')] });
    // c calls a's real Queens twice (wrongly), so a starts again and c is locked
    g.play('a', ids(qs[0]), 'Q');
    g.callBluff('c', g.lastPlay!.id);
    g.play('a', ids(qs[1]), 'Q');
    g.callBluff('c', g.lastPlay!.id);
    expect(g.bluffCallsLeft('c')).toBe(0);
    // a's last card goes down as a Queen: a isn't out yet, and c may still call it
    g.play('a', ids(last), 'Q');
    expect(g.goingOut()).toBe('a');
    expect(g.places).toEqual([]);
    expect(g.bluffCallsLeft('c')).toBe(1);
    expect(g.callBluff('c', g.lastPlay!.id)[0]).toMatchObject({ kind: 'bluff', bluff: true, loserId: 'a' });
    expect(g.over).toBe(false);
    expect(g.goingOut()).toBeNull();
    // locked again until c plays or passes
    expect(g.bluffCallsLeft('c')).toBe(0);
  });
});

describe('host removes a player mid-game', () => {
  it('drops their cards, moves the turn on, and gives them no place', () => {
    const g = setup(['a', 'b', 'c'], { a: [card('2')], b: [card('3'), card('4')], c: [card('5')] });
    expect(g.removePlayer('a')).toEqual([]);
    expect(g.hand('a')).toEqual([]);
    expect(g.turnId).toBe('b');
    expect(g.kicked.has('a')).toBe(true);
    g.play('b', ids(g.hand('b')[0]), '3');
    expect(g.places).toEqual([]);
  });

  it('stops the game with no winner when too few players are left before anyone finished', () => {
    const g = setup(['a', 'b'], { a: [card('2')], b: [card('3')] });
    expect(g.removePlayer('b')).toEqual([{ kind: 'gameOver', loserId: null }]);
    expect(g.over).toBe(true);
    expect(g.aborted).toBe(true);
  });

  it('ends normally if someone already finished', () => {
    const q = card('Q');
    const g = setup(['a', 'b', 'c'], { a: [q], b: [card('2'), card('9')], c: [card('3')] });
    g.play('a', ids(q), 'Q');
    g.play('b', ids(g.hand('b')[0]));
    expect(g.places).toEqual(['a']);
    expect(g.removePlayer('c')).toEqual([{ kind: 'gameOver', loserId: 'b' }]);
    expect(g.aborted).toBe(false);
  });

  it('their last play can no longer be challenged and the next player must play', () => {
    const a1 = card('7');
    const g = setup(['a', 'b', 'c'], { a: [a1, card('8')], b: [card('2')], c: [card('3')] });
    g.play('a', ids(a1), '7');
    g.removePlayer('a');
    expect(g.lastPlay).toBeNull();
    expect(g.roundRank).toBe('7');
    expect(() => g.pass('b')).toThrow('Put down cards');
  });
});

describe('finishing', () => {
  it('a player who empties their hand finishes once the next player moves', () => {
    const [q, b1] = [card('Q'), card('2')];
    const g = setup(['a', 'b', 'c'], { a: [q], b: [b1, card('3')], c: [card('4')] });
    g.play('a', ids(q), 'Q');
    expect(g.places).toEqual([]);
    expect(g.turnId).toBe('b');
    expect(g.play('b', ids(b1))).toEqual([
      { kind: 'finish', playerId: 'a', place: 1 },
      { kind: 'play', playerId: 'b', count: 1, rank: 'Q' },
    ]);
    expect(g.turnId).toBe('c');
  });

  it('with two players the game ends and the other player loses', () => {
    const q = card('Q');
    const g = setup(['a', 'b'], { a: [q], b: [card('2')] });
    g.play('a', ids(q), 'Q');
    expect(g.pass('b')).toEqual([
      { kind: 'pass', playerId: 'b' },
      { kind: 'finish', playerId: 'a', place: 1 },
      { kind: 'gameOver', loserId: 'b' },
    ]);
    expect(g.over).toBe(true);
    expect(g.turnId).toBeNull();
    expect(() => g.pass('b')).toThrow('Game is over');
  });

  it('getting caught on the last cards puts the player back in', () => {
    const five = card('5');
    const g = setup(['a', 'b', 'c'], { a: [five], b: [card('2')], c: [card('3')] });
    g.play('a', ids(five), 'Q');
    g.callBluff('b', g.lastPlay!.id);
    expect(g.places).toEqual([]);
    expect(g.hand('a')).toEqual([five]);
    expect(g.turnId).toBe('b');
  });

  it('a true last play survives the call and the player finishes', () => {
    const q = card('Q');
    const g = setup(['a', 'b', 'c'], { a: [q], b: [card('2')], c: [card('3')] });
    g.play('a', ids(q), 'Q');
    const events = g.callBluff('c', g.lastPlay!.id);
    expect(events.map((e) => e.kind)).toEqual(['bluff', 'finish', 'newRound']);
    expect(g.places).toEqual(['a']);
    expect(g.turnId).toBe('b');
  });

  it('keeps going until one player is left holding cards', () => {
    const [q, k] = [card('Q'), card('K')];
    const g = setup(['a', 'b', 'c'], { a: [q], b: [k], c: [card('2'), card('3')] });
    g.play('a', ids(q), 'Q');
    g.play('b', ids(k));
    expect(g.places).toEqual(['a']);
    expect(g.turnId).toBe('c');
    const events = g.pass('c');
    expect(events.map((e) => e.kind)).toEqual(['pass', 'finish', 'gameOver']);
    expect(g.places).toEqual(['a', 'b']);
    expect(g.loserId).toBe('c');
  });
});

describe('habits for the bots', () => {
  it('records how each player really plays: lies, fakes and where they sit, passes and finishing lies', () => {
    const [q1, q2, five, nine] = [card('Q'), card('Q', 'H'), card('5'), card('9')];
    const [k1, eight] = [card('K'), card('8')];
    const g = setup(['a', 'b', 'c'], { a: [q1, q2, five, nine], b: [k1, eight], c: [card('3')] });
    // a opens Queens: two real, the fake tapped last
    g.play('a', ids(q1, q2, five), 'Q');
    // b holds no Queen and pushes a fake; c holds none and passes
    g.play('b', ids(eight));
    g.pass('c');
    // a goes out with a card that isn't a Queen
    g.play('a', ids(nine));
    expect(g.stats.get('a')!.habits).toMatchObject({
      openPlays: 1, openLies: 1, openNone: 0, pushes: 1, lies: 2, lieCards: 2, finishPlays: 1, finishLies: 1, endTurns: 1, endFakes: 1,
      slotFirst: 1, fakeFirst: 0, slotMid: 1, fakeMid: 0, slotLast: 1, fakeLast: 1,
    });
    expect(g.stats.get('b')!.habits).toMatchObject({ pushes: 1, lies: 1, lieCards: 1, endTurns: 1, endFakes: 0, followPlays: 0 });
    expect(g.stats.get('c')!.habits).toMatchObject({ passNone: 1, passHeld: 0, endTurns: 1 });
  });

  it("records the fake-then-real trap and how a person treats bots' plays", () => {
    const [qp1, qp2, qb1, qb2] = [card('Q'), card('Q', 'H'), card('Q', 'D'), card('Q', 'C')];
    const [five, nine, four, six, three] = [card('5'), card('9'), card('4'), card('6'), card('3')];
    const [seven, eight, k1, k2, jack] = [card('7'), card('8'), card('K'), card('K', 'H'), card('J')];
    // p is a person, b a bot
    const g = new Game(['p', 'b'], { decks: 1, bluffRule: 'all', stake: 0, peeks: 0, bets: false, teams: false } as GameConfig, keepOrder, ['b']);
    g.hands.set('p', [qp1, qp2, five, nine, four, six, three]);
    g.hands.set('b', [qb1, qb2, seven, eight, k1, k2, jack]);
    g.turnId = 'p';
    // p claims two Queens with junk, keeping the real ones; the bot follows with its real two; p then plays the real two
    g.play('p', ids(five, nine), 'Q');
    g.play('b', ids(qb1, qb2));
    g.play('p', ids(qp1, qp2));
    // the bot calls and is wrong; p opens 4s, the bot fakes one, p calls it
    g.callBluff('b', g.lastPlay!.id);
    g.play('p', ids(four), '4');
    g.play('b', ids(seven));
    g.callBluff('p', g.lastPlay!.id);
    expect(g.stats.get('p')!.habits).toMatchObject({
      heldLies: 1, liesKept: 1, heldHonest: 1, heldKept: 0, overPlays: 1, overLies: 0,
      botSeen: 2, botLieSeen: 1, botCalls: 1, botLieCalls: 1,
    });
    // these are about people: the bot's own record stays empty
    expect(g.stats.get('b')!.habits).toMatchObject({ botSeen: 0, botCalls: 0, botLieSeen: 0 });
  });


  it("counts a bot's play for a person only once they had their chance to call it", () => {
    const k = (n: number) => card('K', (['S', 'H', 'D', 'C'] as Suit[])[n]);
    const g = new Game(['p', 'b1', 'b2'], { decks: 1, bluffRule: 'all', stake: 0, peeks: 0, bets: false, teams: false } as GameConfig, keepOrder, ['b1', 'b2']);
    g.hands.set('p', [card('2'), card('3'), card('4')]);
    g.hands.set('b1', [k(0), k(1), k(2), card('8'), card('8', 'H'), card('J')]);
    g.hands.set('b2', [card('9'), card('9', 'H'), card('10')]);
    g.turnId = 'b1';
    // another bot calls first: the person never had their full chance at it
    g.play('b1', [g.hand('b1').find((c) => c.rank === 'K')!.id], 'K');
    g.callBluff('b2', g.lastPlay!.id);
    expect(g.stats.get('p')!.habits).toMatchObject({ botSeen: 0, botCalls: 0 });
    // the person calls twice in a row (wrong both times): each counts
    g.play('b1', [g.hand('b1').find((c) => c.rank === 'K')!.id], 'K');
    g.callBluff('p', g.lastPlay!.id);
    g.play('b1', [g.hand('b1').find((c) => c.rank === 'K')!.id], 'K');
    g.callBluff('p', g.lastPlay!.id);
    expect(g.stats.get('p')!.habits).toMatchObject({ botSeen: 2, botCalls: 2, botLieSeen: 0 });
    // now out of calls in a row: the bot's next play stands, but the person couldn't have called it
    g.play('b1', [g.hand('b1').find((c) => c.rank === '8')!.id], '8');
    g.turnId = 'b2';
    g.play('b2', [g.hand('b2')[0].id]);
    expect(g.stats.get('p')!.habits).toMatchObject({ botSeen: 2, botCalls: 2 });
    // a bot play that stands while the person could call it counts as seen, not called
    g.pass('p');
    g.play('b1', [g.hand('b1').find((c) => c.rank === '8')!.id]);
    g.play('b2', [g.hand('b2')[0].id]);
    expect(g.stats.get('p')!.habits).toMatchObject({ botSeen: 3, botCalls: 2 });
  });
});
