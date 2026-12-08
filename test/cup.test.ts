import { describe, expect, it } from 'vitest';
import { currentGroup, markGone, newCup, playersOf, recordWin, stillIn } from '../src/cup.js';
import { Room } from '../src/rooms.js';
import { CUP_TEXT, cupFeeds, cupGameNumbers, cupRoundName, cupShape, cupSizes, gameInfo } from '../src/types.js';
import { parseCupStart } from '../src/validate.js';

const people = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` }));
/** no shuffle: the draw keeps the given order */
const keep = (n: number) => n - 1;

/** a Bluff game: this player goes out first and the host ends it there */
function win(r: Room, winnerId: string) {
  const g = r.game!;
  g.hands.set(winnerId, []);
  g.places.push(winnerId);
  r.endGame(r.hostId);
  expect(r.phase).toBe('over');
  expect(g.winners()).toEqual([winnerId]);
}

function room(n: number) {
  const r = new Room('CUPS');
  const ms = Array.from({ length: n }, (_, i) => r.addMember(`P${i}`));
  return { r, ms, host: ms[0] };
}

const texts = (r: Room) => r.takeCupNotes().map((n) => n.text);
const seatedIds = (r: Room) => r.players().map((m) => m.id).sort();

describe('cup shape', () => {
  it('fills games as evenly as it can, mixing sizes when the numbers do not divide', () => {
    expect(cupShape(8, 2)).toEqual([[2, 2, 2, 2], [2, 2], [2]]);
    expect(cupShape(8, 4)).toEqual([[4, 4], [2]]);
    expect(cupShape(6, 4)).toEqual([[3, 3], [2]]);
    expect(cupShape(5, 4)).toEqual([[3, 2], [2]]);
    expect(cupShape(7, 3)).toEqual([[3, 2, 2], [3]]);
    expect(cupShape(4, 4)).toEqual([[4]]);
    expect(cupShape(3, 2)).toEqual([[2, 1], [2]]);
  });

  it('offers the game sizes the game allows', () => {
    expect(cupSizes(gameInfo('chess'))).toEqual([2]);
    expect(cupSizes(gameInfo('ludo'))).toEqual([2, 3, 4]);
    expect(cupSizes(gameInfo('rmcs'))).toEqual([]);
  });

  it('numbers the games and maps each winner to the next game', () => {
    const cup = newCup('bluff', people(5), 2, null, keep);
    expect(cupGameNumbers(cup.rounds)).toEqual([[1, 2, null], [3, null], [4]]);
    expect(cupFeeds(cup.rounds, 0)).toEqual([[0, 1], [1, 0], [0, 0]]);
    expect(cupFeeds(cup.rounds, 2)).toEqual([]);
  });

  it('names the rounds from the final back', () => {
    expect([0, 1, 2].map((r) => cupRoundName(r, 3))).toEqual(['Quarter-final', 'Semi-final', 'Final']);
  });
});

describe('cup bracket', () => {
  it('plays 8 in games of 4, then a final of 2', () => {
    const cup = newCup('ludo', people(8), 4, null, keep);
    expect(cup.rounds.map((r) => r.map((g) => g.ids.length))).toEqual([[4, 4], [2]]);
    const g1 = currentGroup(cup)!;
    expect(playersOf(cup, g1)).toHaveLength(4);
    expect(recordWin(cup, g1.ids[2]!)).toHaveLength(3);
    recordWin(cup, currentGroup(cup)!.ids[0]!);
    const final = currentGroup(cup)!;
    expect(final.ids).toEqual([g1.ids[2], cup.rounds[0][1].ids[0]]);
    recordWin(cup, final.ids[1]!);
    expect(cup.championId).toBe(final.ids[1]);
    expect(Object.keys(cup.names).filter((id) => stillIn(cup, id))).toEqual([cup.championId]);
  });

  it('plays 8 one against one over three rounds', () => {
    const cup = newCup('bluff', people(8), 2, null, keep);
    let games = 0;
    while (cup.current) {
      recordWin(cup, currentGroup(cup)!.ids[0]!);
      games++;
    }
    expect(games).toBe(7);
  });

  it('keeps the host order and never gives the same player two free passes in a row', () => {
    const order = ['p4', 'p3', 'p2', 'p1', 'p0'];
    const cup = newCup('bluff', people(5), 2, order, keep);
    expect(cup.picked).toBe(true);
    expect(cup.rounds[0].map((g) => g.ids)).toEqual([['p4', 'p3'], ['p2', 'p1'], ['p0']]);
    expect(cup.rounds[0][2]).toMatchObject({ winner: 'p0', how: 'bye' });
    // the free pass feeds a real game next round
    expect(cup.rounds[1][0].ids[0]).toBe('p0');
    while (cup.current) recordWin(cup, currentGroup(cup)!.ids[0]!);
    const byes = (id: string) => cup.rounds.flat().filter((g) => g.how === 'bye' && g.winner === id).length;
    expect(Math.max(...order.map(byes))).toBe(1);
  });

  it('plays a group on without someone who left, and gives a walkover when one is left', () => {
    const cup = newCup('ludo', people(6), 3, null, keep);
    const g = currentGroup(cup)!;
    markGone(cup, g.ids[0]!);
    expect(playersOf(cup, g)).toHaveLength(2);
    expect(g.winner).toBeNull();
    markGone(cup, g.ids[1]!);
    expect(g).toMatchObject({ winner: g.ids[2], how: 'walkover' });
  });
});

describe('cup in a room', () => {
  it('seats each whole group, moves first place on and crowns a champion', () => {
    const { r, ms, host } = room(5);
    r.startCup(host.id, { size: 3, order: null }, keep);
    expect(texts(r)[0]).toBe(CUP_TEXT.started(5, 'Bluff', false));
    const g1 = currentGroup(r.cup!)!;
    expect(g1.ids).toHaveLength(3);
    expect(seatedIds(r)).toEqual([...g1.ids].sort());

    r.start(host.id);
    win(r, g1.ids[1]!);
    r.backToLobby(host.id);
    expect(texts(r)[0]).toBe(CUP_TEXT.won('Semi-final', r.cup!.names[g1.ids[1]!], [g1.ids[0]!, g1.ids[2]!].map((id) => r.cup!.names[id])));
    const g2 = currentGroup(r.cup!)!;
    expect(seatedIds(r)).toEqual([...g2.ids].sort());

    r.start(host.id);
    win(r, g2.ids[0]!);
    r.backToLobby(host.id);
    const final = currentGroup(r.cup!)!;
    expect(final.ids).toEqual([g1.ids[1], g2.ids[0]]);
    r.start(host.id);
    win(r, final.ids[0]!);
    r.backToLobby(host.id);
    expect(r.cup!.championId).toBe(final.ids[0]);
    expect(texts(r)).toContain(CUP_TEXT.champion(r.cup!.names[final.ids[0]!]));
    r.endCup(host.id);
    expect(r.players()).toHaveLength(ms.length);
  });

  it('takes 8 people with the host placing every one', () => {
    const { r, ms, host } = room(8);
    const order = [...ms].reverse().map((m) => m.id);
    r.startCup(host.id, { size: 4, order });
    expect(r.cup!.rounds[0].map((g) => g.ids)).toEqual([order.slice(0, 4), order.slice(4)]);
    expect(r.view(ms[3].id).cup?.picked).toBe(true);
    expect(texts(r)[0]).toBe(CUP_TEXT.started(8, 'Bluff', true));
  });

  it('moves the winner on as soon as the game ends, once', () => {
    const { r, host } = room(4);
    r.startCup(host.id, { size: 2, order: null }, keep);
    const g = currentGroup(r.cup!)!;
    r.start(host.id);
    win(r, g.ids[0]!);
    r.syncCup();
    expect(g.winner).toBe(g.ids[0]);
    expect(r.view(host.id).cup?.current).toEqual({ round: 0, group: 1 });
    r.syncCup();
    r.backToLobby(host.id);
    expect(texts(r).filter((t) => t.startsWith('✅'))).toHaveLength(1);
    expect(r.cup!.rounds[0][1].winner).toBeNull();
  });

  it('plays a stopped game again', () => {
    const { r, host } = room(4);
    r.startCup(host.id, { size: 2, order: null }, keep);
    const g = currentGroup(r.cup!);
    r.start(host.id);
    r.backToLobby(host.id);
    expect(texts(r)).toContain(CUP_TEXT.again);
    expect(currentGroup(r.cup!)).toBe(g);
  });

  it('a leaver loses their game and newcomers only watch', () => {
    const { r, host } = room(4);
    r.startCup(host.id, { size: 2, order: null }, keep);
    texts(r);
    const g = currentGroup(r.cup!)!;
    const leaver = g.ids.find((id) => id !== host.id)!;
    const stays = g.ids.find((id) => id !== leaver)!;
    r.removeMember(leaver);
    expect(texts(r)[0]).toBe(CUP_TEXT.walkover(r.cup!.names[stays], r.cup!.names[leaver]));
    expect(r.players()).toHaveLength(2);
    const late = r.addMember('Late');
    expect(late.watching).toBe(true);
    expect(() => r.setWatching(late.id, late.id, false)).toThrow(CUP_TEXT.locked);
    expect(() => r.addBot(host.id, 'Bot')).toThrow(CUP_TEXT.noBots);
  });

  it('refuses a cup that cannot be fair', () => {
    const { r, ms, host } = room(2);
    expect(() => r.startCup(host.id)).toThrow(CUP_TEXT.needCount);
    r.setConfig(host.id, { ...r.config, game: 'chess' });
    const third = r.addMember('P2');
    expect(() => r.startCup(host.id, { size: 4, order: null })).toThrow(CUP_TEXT.badSize('Chess', 2));
    r.setConfig(host.id, { ...r.config, game: 'bluff', stake: 100 });
    expect(() => r.startCup(host.id)).toThrow(CUP_TEXT.free);
    r.setConfig(host.id, { ...r.config, stake: 0 });
    expect(() => r.startCup(host.id, { size: 2, order: [ms[0].id, ms[0].id, third.id] })).toThrow(CUP_TEXT.badOrder);
    r.startCup(host.id, { size: 2, order: null }, keep);
    expect(() => r.startCup(host.id)).toThrow(CUP_TEXT.running);
    expect(() => r.setConfig(host.id, { ...r.config, game: 'ludo' })).toThrow(CUP_TEXT.sameGame);
  });

  it('checks what the app sends', () => {
    expect(parseCupStart({})).toEqual({ size: 2, order: null });
    expect(parseCupStart({ size: 4, order: ['a', 'b'] })).toEqual({ size: 4, order: ['a', 'b'] });
    expect(() => parseCupStart({ size: 5 })).toThrow();
    expect(() => parseCupStart({ order: [1] })).toThrow();
  });
});
