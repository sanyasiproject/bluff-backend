// A cup's entry without a server: the setting, who still owes one, which ones go back, the winners' parts, what apps see, and the texts.
import { describe, expect, it } from 'vitest';
import type { CupDoc } from '../src/db/documents.js';
import { addGames, cupPrizes, cupSettingsProblems, cupWinners, dropGame, noShow, potByPlace, potWinners, reportGame, sideLeft, sidePlayed, tableStarted } from '../src/cups/engine/index.js';
import { allBack, entryBack, entryDue, entryIds, playedOpen, sharePot, unplayedBack } from '../src/cups/entry.js';
import { addEntrant, dropEntrant, joinOpenCup, newCupDoc, openDoors, setRules, startCup } from '../src/cups/lobby.js';
import { CUP_PUSH_TEXT, CUP_TEXT } from '../src/cups/text.js';
import { cardOf, coreOf, viewOf } from '../src/cups/view.js';
import { CUPS, type CupSettings } from '../src/types.js';
import { parseCupSettings, parseShownEntry } from '../src/validate.js';
import { rules, seeded, simulate } from './cups-helpers.js';

const rand = seeded(7);
const all = () => true;
const who = (id: string) => ({ id, username: id, displayName: `${id} name`, avatar: null, level: 1 });
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

/** a lobby of p1..pn whose entries are all in (e-p1..) */
function lobbyOf(n: number, entry: number, over: Partial<CupSettings> = {}): CupDoc {
  const d = newCupDoc('cup1', 'ABCDE', who('p1'), rules({ entry, ...over }), 1);
  for (let i = 2; i <= n; i++) addEntrant(d, who(`p${i}`), i);
  if (entry > 0) d.paid = Object.fromEntries(d.entrants.map((e) => [e.id, { id: `e-${e.id}`, coins: entry }]));
  return d;
}

/** plays every match that is ready until the cup is over; the side whose first player has the lowest number wins */
function playOut(d: CupDoc): void {
  const first = (side: string) => Math.min(...(d.members[side] ?? [side]).map((id) => Number(id.slice(1))));
  for (let i = 0; i < 200; i++) {
    const m = d.matches.find((x) => x.status === 'ready');
    if (!m) return;
    const sides = m.slots.flatMap((s) => (s.side && !d.gone.includes(s.side) && !(m.absent ?? []).includes(s.side) ? [s.side] : [])).sort((a, b) => first(a) - first(b));
    reportGame(coreOf(d), m.id, { places: sides.map((s) => [s]), at: i, gameId: `g${i}` }, rand);
  }
}

/** a started cup of n, played to the end; leave: marked as gone afterwards */
function finished(n: number, entry: number, over: Partial<CupSettings> = {}, leave: string[] = []): CupDoc {
  const d = lobbyOf(n, entry, over);
  startCup(d, rand, all, 1);
  playOut(d);
  for (const id of leave) d.entrants.find((e) => e.id === id)!.left = true;
  d.status = 'done';
  return d;
}

describe('the entry setting', () => {
  it('is free, or a whole number of coins from the smallest entry up', () => {
    const bad = `Make the entry free, or ${CUPS.entryMin} coins or more`;
    for (const entry of [undefined, 0, CUPS.entryMin, 500, 10_000]) expect(cupSettingsProblems(rules(entry === undefined ? {} : { entry }), null)).toEqual([]);
    for (const entry of [CUPS.entryMin - 1, -500, 10.5, NaN, Infinity, '500' as unknown as number]) expect(cupSettingsProblems(rules({ entry }), null)).toEqual([bad]);
    // it never hides what else is wrong
    expect(cupSettingsProblems(rules({ entry: 3, name: '' }), null)).toEqual(['Give your cup a name', bad]);
  });

  it('is read from an app as it is; none sent is free', () => {
    const sent = (entry?: unknown) => parseCupSettings({ ...rules(), entry }).entry;
    expect([sent(), sent(null), sent(0), sent(500)]).toEqual([0, 0, 0, 500]);
    expect([sent('500'), sent(true), sent({}), sent(Infinity)]).toEqual([NaN, NaN, NaN, NaN]);
    expect([undefined, null, 0, -5, 2.5, '500', NaN, Infinity, 500].map(parseShownEntry)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 500]);
  });

  it('stays what it was when the cup was made, whatever new rules say', () => {
    for (const entry of [0, 20, 9_999, NaN, undefined]) {
      const d = lobbyOf(3, 500);
      setRules(d, rules({ name: 'New name', entry }), all);
      expect(d.settings).toMatchObject({ name: 'New name', entry: 500 });
    }
    const free = lobbyOf(3, 0);
    setRules(free, rules({ entry: 500 }), all);
    expect(free.settings.entry).toBe(0);
    // a cup from before entries
    const old = lobbyOf(3, 0);
    delete old.settings.entry;
    setRules(old, rules({ entry: 500 }), all);
    expect(old.settings.entry).toBe(0);
  });

  it('is what coming in costs, until an entry is in', () => {
    const d = lobbyOf(3, 500);
    expect([entryDue(d, 'p1'), entryDue(d, 'p9')]).toEqual([0, 500]);
    expect(entryDue(lobbyOf(3, 0), 'p9')).toBe(0);
    const old = lobbyOf(3, 0);
    delete old.settings.entry;
    expect(entryDue(old, 'p9')).toBe(0);
  });
});

describe('the pot', () => {
  it('goes 4 : 2 : 1 to the first three, all of it, for 2, 3, 4 and 8 players', () => {
    expect(potByPlace(1_500, 3, false)).toEqual([858, 428, 214]);
    expect(potByPlace(2_000, 4, false)).toEqual([1_144, 571, 285]);
    expect(potByPlace(4_000, 8, false)).toEqual([2_287, 1_142, 571]);
    expect(potByPlace(1_000, 2, false)).toEqual([1_000]);
    expect(potByPlace(0, 8, false)).toEqual([]);

    const won = (n: number, over: Partial<CupSettings> = {}) => {
      const d = finished(n, 500, over);
      return potWinners(coreOf(d), [], n * 500);
    };
    expect(won(3)).toEqual([
      { id: 'p1', place: 1, coins: 858 },
      { id: 'p2', place: 2, coins: 428 },
      { id: 'p3', place: 3, coins: 214 },
    ]);
    // the two who lost a semi-final share 3rd place's part
    const four = won(4);
    expect(four.map((w) => w.place)).toEqual([1, 2, 3, 3]);
    expect(four[2].coins).toBe(four[3].coins);
    expect(sum(four.map((w) => w.coins))).toBe(2_000);
    const eight = won(8, { thirdPlace: true });
    expect(eight.map((w) => w.place)).toEqual([1, 2, 3]);
    expect(sum(eight.map((w) => w.coins))).toBe(4_000);
  });

  it('is all for 1st when only two of them really played', () => {
    const d = lobbyOf(3, 500);
    startCup(d, rand, all, 1);
    // p3 never comes to any match
    for (let i = 0; i < 5; i++) for (const m of d.matches) if (m.status === 'ready' && m.slots.some((s) => s.side === 'p3')) noShow(coreOf(d), m.id, ['p3'], rand);
    playOut(d);
    expect(d.championId).toBe('p1');
    expect(cupWinners(coreOf(d))).toEqual([]);
    expect(potWinners(coreOf(d), [], 1_500)).toEqual([{ id: 'p1', place: 1, coins: 1_500 }]);
  });

  it('is shared by partners, and a partner or winner who left takes nothing', () => {
    const two = finished(4, 500, { teams: true, maxSides: 8 });
    const parts = potWinners(coreOf(two), [], 2_000);
    expect(parts.map((w) => w.place)).toEqual([1, 1, 2, 2]);
    expect(sum(parts.map((w) => w.coins))).toBe(2_000);
    expect(parts[2].coins).toBe(parts[3].coins);
    expect(Math.abs(parts[0].coins - parts[1].coins)).toBeLessThanOrEqual(3);
    // one partner of the champions left: the other gets the team's whole part
    const stays = potWinners(coreOf(two), [parts[0].id], 2_000);
    expect(stays.map((w) => w.id)).not.toContain(parts[0].id);
    expect(sum(stays.map((w) => w.coins))).toBe(2_000);
    expect(stays[0].coins).toBeGreaterThan(1_300);
    // 2nd place left: their part goes to the others too
    const d = finished(3, 500);
    expect(potWinners(coreOf(d), ['p2'], 1_500)).toEqual([
      { id: 'p1', place: 1, coins: 1_200 },
      { id: 'p3', place: 3, coins: 300 },
    ]);
    expect(potWinners(coreOf(d), ['p1', 'p2', 'p3'], 1_500)).toEqual([]);
  });

  it('always goes out in full to people who played and stayed, or not at all (300 random cups)', () => {
    const next = seeded(20261223);
    let shared = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const teams = next(4) === 0;
      const format = (['knockout', 'league', 'groups'] as const)[next(3)];
      const s = rules({ teams, format, maxSides: teams ? 8 : 16, koSize: teams ? 2 : 2 + next(3), leagueSize: teams ? 2 : 2 + next(3), playoff: 'none', games: { mode: 'one', list: [{ game: 'bluff' }] } });
      const n = format === 'groups' ? 8 : 3 + next(teams ? 6 : 10);
      const { cup } = simulate(s, n, seed, { leave: 0.04, noShow: 0.1, tie: 0.2, stop: 0.05 });
      const people = cup.sides.flatMap((x) => cup.members?.[x] ?? [x]);
      const left = people.filter(() => next(5) === 0);
      const pot = (1 + next(10_000)) * people.length;
      const parts = potWinners(cup, left, pot);
      if (parts.length === 0) continue;
      shared++;
      expect(sum(parts.map((w) => w.coins)), `seed ${seed}`).toBe(pot);
      expect(parts.every((w) => Number.isInteger(w.coins) && w.coins > 0 && !left.includes(w.id)), `seed ${seed}`).toBe(true);
      expect(new Set(parts.map((w) => w.id)).size).toBe(parts.length);
      for (const w of parts) expect(cup.sides.some((x) => (cup.members?.[x] ?? [x]).includes(w.id) && sidePlayed(cup, x)), `seed ${seed}`).toBe(true);
    }
    expect(shared).toBeGreaterThan(200);
  });
});

describe('entries on their way out', () => {
  it('one goes back in full and leaves the pot; the last one takes the pot with it', () => {
    const d = lobbyOf(2, 500);
    entryBack(d, 'p2', 'left');
    expect(d.paid).toEqual({ p1: { id: 'e-p1', coins: 500 } });
    expect(d.settle).toEqual([{ user: 'p2', entry: 'e-p2', coins: 500, back: 'left' }]);
    // no entry in: nothing to give
    entryBack(d, 'p2', 'removed');
    entryBack(d, 'nobody', 'removed');
    expect(d.settle).toHaveLength(1);
    expect(entryIds(d).sort()).toEqual(['e-p1', 'e-p2']);
    allBack(d);
    expect(d).not.toHaveProperty('paid');
    expect(d.settle?.[1]).toEqual({ user: 'p1', entry: 'e-p1', coins: 500, back: 'ended' });
    const free = lobbyOf(3, 0);
    entryBack(free, 'p1', 'left');
    allBack(free);
    unplayedBack(free);
    sharePot(free);
    for (const key of ['paid', 'settle', 'prizes']) expect(free).not.toHaveProperty(key);
  });

  it('a champion: every entry is settled once, the parts add up to the pot and show on the prizes', () => {
    const d = finished(4, 500);
    d.prizes = cupWinners(coreOf(d)).map((p) => ({ ...p, state: 'due' as const }));
    const before = structuredClone(d.prizes);
    sharePot(d);
    expect(d.settle!.map((s) => s.entry).sort()).toEqual(['e-p1', 'e-p2', 'e-p3', 'e-p4']);
    expect(d.settle!.some((s) => 'back' in s)).toBe(false);
    expect(sum(d.settle!.map((s) => s.coins))).toBe(2_000);
    // the finished page still shows the pot
    expect(Object.keys(d.paid!)).toHaveLength(4);
    expect(d.prizes!.map(({ pot: _pot, ...p }) => p)).toEqual(before);
    for (const p of d.prizes!) expect(p.pot).toBe(d.settle!.find((s) => s.user === p.id)!.coins);
    expect(cupPrizes(4, false)[0]).toBe(d.prizes![0].coins);
  });

  it('a cup too small for prizes still gives the pot, as a prize of its own', () => {
    const d = lobbyOf(3, 500);
    startCup(d, rand, all, 1);
    for (let i = 0; i < 5; i++) for (const m of d.matches) if (m.status === 'ready' && m.slots.some((s) => s.side === 'p3')) noShow(coreOf(d), m.id, ['p3'], rand);
    playOut(d);
    d.prizes = [];
    sharePot(d);
    expect(d.prizes).toEqual([{ id: 'p1', place: 1, coins: 0, state: 'due', pot: 1_500 }]);
    expect(sum(d.settle!.map((s) => s.coins))).toBe(1_500);
  });

  it('nobody who played stayed: everyone gets their entry back', () => {
    const d = finished(3, 500, {}, ['p1', 'p2', 'p3']);
    sharePot(d);
    expect(d).not.toHaveProperty('paid');
    expect(d.settle!.every((s) => s.back === 'ended' && s.coins === 500)).toBe(true);
    expect(d.settle).toHaveLength(3);
  });

  it('someone in the cup without an entry takes no part of the pot', () => {
    const d = finished(3, 500);
    delete d.paid!.p1;
    sharePot(d);
    expect(d.settle!.map((s) => s.user).sort()).toEqual(['p2', 'p3']);
    expect(sum(d.settle!.map((s) => s.coins))).toBe(1_000);
  });
});

describe('open cups: who has played', () => {
  /** an open cup of p1..pn, entries in */
  const evening = (n: number) => {
    const d = lobbyOf(n, 500, { format: 'open', leagueSize: 4, games: { mode: 'one', list: [{ game: 'bluff' }] }, closeAt: 9e12 });
    openDoors(d, rand, 1);
    return d;
  };
  const game = (d: CupDoc, ...sides: string[]) => {
    addGames(coreOf(d), [{ sides, pick: { game: 'bluff' } }], rand);
    return d.matches[d.matches.length - 1];
  };

  it('a game that counted, or one that is on; not a game made but not started, nor one that was dropped', () => {
    const d = evening(4);
    const m = game(d, 'p1', 'p2');
    expect(['p1', 'p2', 'p3'].map((id) => playedOpen(d, id))).toEqual([false, false, false]);
    tableStarted(coreOf(d), m.id, 0, 'g1');
    expect(['p1', 'p2', 'p3'].map((id) => playedOpen(d, id))).toEqual([true, true, false]);
    // over at once, so it gives nothing: they haven't played
    dropGame(coreOf(d), m.id, [], rand);
    expect(['p1', 'p2'].map((id) => playedOpen(d, id))).toEqual([false, false]);
    const next = game(d, 'p1', 'p3');
    reportGame(coreOf(d), next.id, { places: [['p1'], ['p3']], at: 1, gameId: 'g2' }, rand);
    expect(['p1', 'p2', 'p3', 'p4'].map((id) => playedOpen(d, id))).toEqual([true, false, true, false]);
  });

  it('walking out of a first game is still a game: neither of the two gets the entry back at closing time', () => {
    const d = evening(3);
    const m = game(d, 'p1', 'p2');
    tableStarted(coreOf(d), m.id, 0, 'g1');
    sideLeft(coreOf(d), 'p2', rand);
    expect(m.result?.how).toBe('walkover');
    expect(m.games).toEqual([]);
    unplayedBack(d);
    expect(Object.keys(d.paid!).sort()).toEqual(['p1', 'p2']);
    expect(d.settle).toEqual([{ user: 'p3', entry: 'e-p3', coins: 500, back: 'unplayed' }]);
  });

  it('closing time waits for those in a game; coming back is free while the entry is in', () => {
    const d = evening(3);
    const m = game(d, 'p1', 'p2');
    unplayedBack(d, new Set(['p1', 'p2']));
    expect(d.settle!.map((s) => s.user)).toEqual(['p3']);
    dropGame(coreOf(d), m.id, [], rand);
    unplayedBack(d);
    expect(d.settle!.map((s) => s.user)).toEqual(['p3', 'p1', 'p2']);
    expect(d).not.toHaveProperty('paid');

    const back = evening(2);
    back.entrants[1].left = true;
    expect(entryDue(back, 'p2')).toBe(0);
    joinOpenCup(back, who('p2'), 5, rand);
    expect(entryDue(back, 'p2')).toBe(0);
  });
});

describe('what apps see', () => {
  const view = (d: CupDoc) => viewOf(d, () => true, () => [], 5);
  const secret = /"settle"|"paid":\{|e-p\d/;

  it('the pot and who has paid, never the entries themselves', () => {
    const d = lobbyOf(3, 500);
    entryBack(d, 'p3', 'removed');
    const v = view(d);
    expect(v.pot).toBe(1_000);
    expect(v.settings.entry).toBe(500);
    expect(v.entrants.map((e) => e.paid)).toEqual([true, true, undefined]);
    for (const key of ['paid', 'settle']) expect(v).not.toHaveProperty(key);
    for (const card of [cardOf(d, 'p1'), cardOf(d, null), cardOf(d, 'p9'), cardOf(d, null, { name: 'F', avatar: null })]) {
      expect(card).toMatchObject({ entry: 500, pot: 1_000 });
      expect(JSON.stringify(card)).not.toMatch(secret);
    }
    expect(JSON.stringify(v)).not.toMatch(secret);
    allBack(d);
    expect(view(d)).not.toHaveProperty('pot');
    expect(cardOf(d, null)).not.toHaveProperty('pot');
    expect(JSON.stringify([view(d), cardOf(d, 'p1')])).not.toMatch(secret);
  });

  it('a free cup and one from before entries look the way they always did', () => {
    const old = lobbyOf(3, 0);
    delete old.settings.entry;
    for (const d of [lobbyOf(3, 0), old]) {
      const v = view(d);
      expect(v).not.toHaveProperty('pot');
      expect(v.entrants.some((e) => 'paid' in e)).toBe(false);
      for (const key of ['entry', 'pot']) expect(cardOf(d, 'p1')).not.toHaveProperty(key);
    }
  });

  it('won on a card: the prize if it was paid, and the part of the entries', () => {
    const d = finished(3, 500);
    d.prizes = [
      { id: 'p1', place: 1, coins: 17_000, state: 'paid', pot: 858 },
      { id: 'p2', place: 2, coins: 8_500, state: 'limit', pot: 428 },
      { id: 'p3', place: 3, coins: 4_500, state: 'limit' },
    ];
    expect(['p1', 'p2', 'p3', 'p9'].map((id) => cardOf(d, id).won)).toEqual([17_858, 428, undefined, undefined]);
    d.prizes = [{ id: 'p1', place: 1, coins: 0, state: 'paid', pot: 1_500 }];
    expect(cardOf(d, 'p1').won).toBe(1_500);
  });

  it('says what to pay in plain words', () => {
    expect(CUP_TEXT.entryShown(500)).toBe('This cup costs 500 coins to join. Reload the app and join again');
    expect(CUP_TEXT.entryShort(500, 120)).toBe('You need 500 coins to join. You have 120');
    expect(CUP_TEXT.entryShort(10_000, 1_200, true)).toBe('You need 10,000 coins to make this cup. You have 1,200');
    expect(CUP_TEXT.entryMax(10_000)).toBe('The entry can be up to 10,000 coins');
    expect(CUP_PUSH_TEXT.inviteBody('Ravi Cup', 50_000)).toBe('Ravi Cup · free entry, win up to 50,000 coins');
    expect(CUP_PUSH_TEXT.inviteBody('Ravi Cup', 52_287, 500)).toBe('Ravi Cup · Entry 500 coins. Win up to 52,287 coins');
    expect(CUP_PUSH_TEXT.inviteBody('Ravi Cup', 52_287, 0, true)).toBe('Ravi Cup · Your entry is still in. Win up to 52,287 coins');
  });

  it('leaving a lobby the ordinary way keeps the others in', () => {
    const d = lobbyOf(3, 500);
    entryBack(d, 'p2', 'left');
    dropEntrant(d, 'p2');
    expect(view(d)).toMatchObject({ pot: 1_000, entrants: [{ id: 'p1', paid: true }, { id: 'p3', paid: true }] });
  });
});
