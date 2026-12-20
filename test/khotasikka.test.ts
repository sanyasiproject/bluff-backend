import { describe, expect, it } from 'vitest';
import { KhotaSikkaGame } from '../src/games/khotasikka/game.js';
import { khotasikkaModule } from '../src/games/khotasikka/module.js';
import { mulberry32 } from '../src/rand.js';
import type { GameEvent } from '../src/tableTypes.js';
import { KHOTA_COINS, KHOTA_WEIGHINGS, type KhotaSikkaView } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = (expert = 'off') => parseConfig({ decks: 1, bluffRule: 'one', game: 'khotasikka', opts: { expert } });
const name = (id: string | null) => id ?? '?';
const said = (g: KhotaSikkaGame, events: GameEvent[]) => events.map((e) => khotasikkaModule.describe(g, e, name)).filter((x) => x !== null).map((x) => x![1]);
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const mv = (g: KhotaSikkaGame, id: string, m: object) => khotasikkaModule.move(g, id, m);

/** A, B, C (or the given players) with known dealt coins: A 1 2 3, B 4 5 6, C 7 8 9, D 10 11 12, E 13 14 15; A weighs first */
function table(players = ['A', 'B', 'C'], expert = 'off'): KhotaSikkaGame {
  const g = new KhotaSikkaGame(players, cfg(expert), () => 0);
  players.forEach((id, s) => (g.dealt[id] = [s * 3 + 1, s * 3 + 2, s * 3 + 3]));
  g.startWith(players[0]);
  return g;
}
/** forges: [coin, dir] per player in seat order */
function forged(g: KhotaSikkaGame, picks: [number, 1 | -1][]): GameEvent[] {
  return g.order.flatMap((id, i) => mv(g, id, { type: 'forge', coin: picks[i][0], dir: picks[i][1] }));
}
const passAll = (g: KhotaSikkaGame) => g.waiting().flatMap((id) => mv(g, id, { type: 'pass' }));

describe('Khota Sikka deal and forge', () => {
  it('deals 3 secret coins each, never one coin twice; coins 12 / 12 / 15 / 15', () => {
    for (const n of [2, 3, 4, 5]) {
      for (let seed = 1; seed <= 20; seed++) {
        const r = mulberry32(seed);
        const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, n);
        const g = new KhotaSikkaGame(ids, cfg(), (m) => Math.floor(r() * m));
        const all = ids.flatMap((id) => g.dealt[id]);
        expect(all).toHaveLength(3 * n);
        expect(new Set(all).size).toBe(3 * n);
        expect(Math.max(...all)).toBeLessThanOrEqual(KHOTA_COINS[n]);
        expect(g.view('A', true).weighsLeft.A).toBe(KHOTA_WEIGHINGS[n]);
      }
    }
  });

  it('forge is a lock-in: own coins only, heavy or light, a lock is final, resolves when everyone locked', () => {
    const g = table();
    expect(g.phase).toBe('forge');
    expect(g.turnId).toBeNull();
    expect(err(() => mv(g, 'A', { type: 'forge', coin: 4, dir: 1 }))).toBe("That's not your coin");
    expect(err(() => mv(g, 'A', { type: 'forge', coin: 1, dir: 0 }))).toBe('Pick heavy or light');
    mv(g, 'A', { type: 'forge', coin: 2, dir: 1 });
    expect(err(() => mv(g, 'A', { type: 'forge', coin: 3, dir: 1 }))).toBe('Already locked');
    expect(g.view('B', true).lock.locked).toEqual(['A']);
    expect(g.view('A', true).myLock).toEqual({ forge: { coin: 2, dir: 1 }, claim: null });
    expect(g.view('B', true).myLock).toBeNull();
    mv(g, 'B', { type: 'forge', coin: 5, dir: -1 });
    const evs = mv(g, 'C', { type: 'forge', coin: 9, dir: 1 });
    expect(said(g, evs)).toEqual(['Every coin is forged. A weighs first']);
    expect(g.phase).toBe('weigh');
    expect(g.turnId).toBe('A');
    expect(g.forgery).toEqual({ A: { coin: 2, dir: 1 }, B: { coin: 5, dir: -1 }, C: { coin: 9, dir: 1 } });
  });

  it('the deadline forges at random for anyone still choosing, marked auto', () => {
    const g = table();
    mv(g, 'A', { type: 'forge', coin: 1, dir: 1 });
    const evs = khotasikkaModule.auto(g)!.run();
    const autos = evs.flatMap((e) => (e.kind === 'khotasikka' && e.ev.type === 'lock' && e.ev.auto ? [e.ev.playerId] : []));
    expect(autos).toEqual(['B', 'C']);
    expect(g.dealt.B).toContain(g.forgery.B!.coin);
    expect(g.phase).toBe('weigh');
  });
});

describe('Khota Sikka weighing', () => {
  it('needs equal pans of 1..4 distinct coins; reads heavy minus light notches; the claim window opens for all', () => {
    const g = table();
    forged(g, [[1, 1], [4, -1], [7, 1]]);
    expect(err(() => mv(g, 'B', { type: 'weigh', left: [1], right: [2] }))).toBe('Not your turn');
    expect(err(() => mv(g, 'A', { type: 'weigh', left: [1, 2], right: [3] }))).toBe('Every pan needs the same number of coins');
    expect(err(() => mv(g, 'A', { type: 'weigh', left: [1, 2, 3, 4, 5], right: [6, 7, 8, 9, 10] }))).toBe('Put 1 to 4 coins on each pan');
    expect(err(() => mv(g, 'A', { type: 'weigh', left: [1], right: [1] }))).toBe('A coin can go on one pan only');
    expect(err(() => mv(g, 'A', { type: 'weigh', left: [0], right: [1] }))).toBe('No such coin');
    // left: heavy 1 and light 4 -> +1 -1 = 0; right: heavy 7 -> -1
    const evs = mv(g, 'A', { type: 'weigh', left: [1, 4], right: [7, 10] });
    expect(said(g, evs)).toEqual(['A weighed 1 4 against 7 10: right pan down 1']);
    const v = g.view('B', true);
    expect(v.phase).toBe('claim');
    expect(v.turnId).toBeNull();
    expect(v.history).toEqual([{ by: 'A', pans: [[1, 4], [7, 10]], ask: 'tilt', reading: -1, result: [], flipped: null }]);
    expect(v.weighsLeft.A).toBe(KHOTA_WEIGHINGS[3] - 1);
    expect(v.lock.endsAt).toBeGreaterThan(v.lock.now);
  });

  it('turns go on in seat order from the starter; the game ends when weighings run out', () => {
    const g = table(['A', 'B']);
    g.startWith('B');
    forged(g, [[1, 1], [4, 1]]);
    const seen: string[] = [];
    while (!g.over) {
      seen.push(g.turnId!);
      mv(g, g.turnId!, { type: 'weigh', left: [2], right: [3] });
      passAll(g);
    }
    expect(seen).toEqual(['B', 'A', 'B', 'A', 'B', 'A', 'B', 'A']);
    // both forgeries hidden: +4 each
    expect(g.scores).toEqual({ A: 4, B: 4 });
    expect(g.winners().sort()).toEqual(['A', 'B']);
    expect(g.view('A', true).places).toEqual({ A: 1, B: 1 });
  });
});

describe('Khota Sikka claims', () => {
  it('+3 alone, +2 each shared, -1 wrong; a caught coin turns face-up and leaves the pans', () => {
    const g = table(['A', 'B', 'C', 'D']);
    forged(g, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    mv(g, 'A', { type: 'weigh', left: [4], right: [5] });
    expect(err(() => mv(g, 'B', { type: 'claim', coin: 4, dir: -1 }))).toBe("You can't claim your own fake");
    mv(g, 'A', { type: 'claim', coin: 4, dir: -1 });
    mv(g, 'C', { type: 'claim', coin: 4, dir: -1 });
    mv(g, 'B', { type: 'claim', coin: 7, dir: -1 });
    const evs = mv(g, 'D', { type: 'claim', coin: 1, dir: 1 });
    expect(said(g, evs)).toEqual(['D caught coin 1 (heavy): +3. A and C caught coin 4 (light): +2 each. B was wrong about coin 7 (light): −1']);
    expect(g.scores).toEqual({ A: 2, B: -1, C: 2, D: 3 });
    const v = g.view('C', true);
    expect(v.caught).toEqual([{ coin: 1, dir: 1, owner: 'A' }, { coin: 4, dir: -1, owner: 'B' }]);
    expect(v.lastClaims!.map((c) => [c.by, c.right, c.points])).toEqual([['A', true, 2], ['B', false, -1], ['C', true, 2], ['D', true, 3]]);
    expect(v.turnId).toBe('B');
    expect(err(() => mv(g, 'B', { type: 'weigh', left: [4], right: [5] }))).toBe('Caught coins stay off the pans');
    mv(g, 'B', { type: 'weigh', left: [2], right: [3] });
    expect(err(() => mv(g, 'C', { type: 'claim', coin: 1, dir: 1 }))).toBe('That coin is already caught');
  });

  it('ends once every forgery is caught; nothing hidden pays', () => {
    const g = table(['A', 'B']);
    forged(g, [[1, 1], [4, 1]]);
    mv(g, 'A', { type: 'weigh', left: [1], right: [4] });
    mv(g, 'A', { type: 'claim', coin: 4, dir: 1 });
    const evs = mv(g, 'B', { type: 'claim', coin: 1, dir: 1 });
    expect(g.over).toBe(true);
    expect(g.scores).toEqual({ A: 3, B: 3 });
    expect(said(g, evs).at(-1)).toBe('Game over. A and B share first with 3 points 🎉');
    expect(g.view('B', false).forgeries).toEqual({ A: { coin: 1, dir: 1 }, B: { coin: 4, dir: 1 } });
  });

  it('a timed-out claim is a pass, never a guess', () => {
    const g = table();
    forged(g, [[1, 1], [4, 1], [7, 1]]);
    mv(g, 'A', { type: 'weigh', left: [4], right: [5] });
    khotasikkaModule.auto(g)!.run();
    expect(g.scores).toEqual({ A: 0, B: 0, C: 0 });
    expect(g.lastClaims).toEqual([]);
    expect(g.turnId).toBe('B');
  });
});

describe('Khota Sikka expert options', () => {
  it('Jugaad: armed, the first weighing with my coin on a pan reads it the other way; flipped shows only at the end', () => {
    const g = table(['A', 'B'], 'jugaad');
    expect(err(() => mv(table(), 'A', { type: 'jugaad', armed: true }))).toBe('Jugaad is off at this table');
    forged(g, [[1, 1], [4, 1]]);
    mv(g, 'B', { type: 'jugaad', armed: true });
    expect(g.view('B', true).myJugaad).toBe('armed');
    expect(g.view('A', true).myJugaad).toBe('ready');
    mv(g, 'A', { type: 'weigh', left: [4], right: [5] });
    // heavy 4 read as light
    expect(g.history[0].reading).toBe(-1);
    expect(g.view('B', true).myJugaad).toBe('used');
    expect(g.view('A', true).history[0].flipped).toBeNull();
    expect(err(() => mv(g, 'B', { type: 'jugaad', armed: true }))).toBe('Your Jugaad is used up');
    // the claim is judged on the true weight
    mv(g, 'A', { type: 'claim', coin: 4, dir: 1 });
    mv(g, 'B', { type: 'pass' });
    expect(g.scores.A).toBe(3);
    while (!g.over) {
      mv(g, g.turnId!, { type: 'weigh', left: [2], right: [3] });
      passAll(g);
    }
    expect(g.view('A', true).history[0].flipped).toEqual(['B']);
  });

  it('Three pans: uses a weighing and one of two scales uses; names the heaviest or middle pan', () => {
    const g = table(['A', 'B'], 'scales');
    const plain = table(['A', 'B']);
    forged(plain, [[1, 1], [4, 1]]);
    expect(err(() => mv(plain, 'A', { type: 'scales', pans: [[1], [2], [3]], ask: 'heaviest' }))).toBe('Three pans is an expert option');
    forged(g, [[1, 1], [4, -1]]);
    const evs = mv(g, 'A', { type: 'scales', pans: [[1], [4], [7]], ask: 'heaviest' });
    expect(said(g, evs)).toEqual(['A weighed three pans A (1), B (4), C (7): heaviest: pan A']);
    expect(g.history[0].result).toEqual([0]);
    expect(g.scalesLeft.A).toBe(1);
    expect(g.weighsLeft.A).toBe(KHOTA_WEIGHINGS[2] - 1);
    passAll(g);
    mv(g, 'B', { type: 'scales', pans: [[2], [3], [5]], ask: 'middle' });
    expect(g.history[1].result).toEqual([0, 1, 2]);
    expect(said(g, [{ kind: 'khotasikka', ev: { type: 'weigh', playerId: 'B', ask: 'middle', pans: [[2], [3], [5]], reading: 0, result: [0, 1, 2], auto: false } }])).toEqual(['B weighed three pans A (2), B (3), C (5): all three level']);
  });
});

describe('Khota Sikka secrets and seats', () => {
  it('dealt coins, my forgery and my lock go to my seat only; watchers see none until the end', () => {
    const g = table();
    forged(g, [[1, 1], [4, -1], [7, 1]]);
    const a = g.view('A', true);
    expect([a.myDealt, a.myForgery]).toEqual([[1, 2, 3], { coin: 1, dir: 1 }]);
    const w: KhotaSikkaView = g.view('W', false);
    expect([w.myDealt, w.myForgery, w.myLock, w.forgeries, w.myJugaad]).toEqual([[], null, null, null, 'off']);
    const json = JSON.stringify(g.view('B', true));
    expect(json).not.toContain('"coin":1,');
    expect((khotasikkaModule.watchView!(g) as { khotasikka: KhotaSikkaView }).khotasikka.myDealt).toEqual([]);
  });

  it('a leaver drops out of the lock step; with one left the game is a walk-out', () => {
    const g = table();
    forged(g, [[1, 1], [4, -1], [7, 1]]);
    mv(g, 'A', { type: 'weigh', left: [2], right: [3] });
    mv(g, 'A', { type: 'pass' });
    mv(g, 'B', { type: 'pass' });
    g.leave('C');
    expect(g.phase).toBe('weigh');
    expect(g.turnId).toBe('B');
    g.leave('B');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['A']);
    expect(g.places).toEqual(['A', 'B', 'C']);
  });

  it('the turn key moves with every lock, so the room re-plans bots and deadlines', () => {
    const g = table();
    const k0 = khotasikkaModule.turnKey(g);
    mv(g, 'A', { type: 'forge', coin: 1, dir: 1 });
    expect(khotasikkaModule.turnKey(g)).not.toBe(k0);
  });

  it('bots lock through auto() one by one, then the weigher plays by turn', () => {
    const r = mulberry32(5);
    const g = new KhotaSikkaGame(['P', 'B1', 'B2'], cfg('both'), (m) => Math.floor(r() * m), ['B1', 'B2']);
    khotasikkaModule.auto(g)!.run();
    khotasikkaModule.auto(g)!.run();
    expect(g.locked.sort()).toEqual(['B1', 'B2']);
    // only the person left: the deadline step
    const a = khotasikkaModule.auto(g)!;
    expect(a.delayMs).toBeGreaterThan(10_000);
    mv(g, 'P', { type: 'forge', coin: g.dealt.P[0], dir: 1 });
    expect(g.phase).toBe('weigh');
    expect(khotasikkaModule.auto(g)).toBeNull();
  });
});

describe('Khota Sikka 2v2 (partners see both forgeries)', () => {
  const teamCfg = (teams = true, expert = 'off') => parseConfig({ decks: 1, bluffRule: 'one', game: 'khotasikka', teams, opts: { expert } });
  /** A, B, C, D with dealt coins A 1 2 3, B 4 5 6, C 7 8 9, D 10 11 12; A weighs first; teams A & C against B & D */
  function duo(teams = true, expert = 'off'): KhotaSikkaGame {
    const ids = ['A', 'B', 'C', 'D'];
    const g = new KhotaSikkaGame(ids, teamCfg(teams, expert), () => 0);
    ids.forEach((id, s) => (g.dealt[id] = [s * 3 + 1, s * 3 + 2, s * 3 + 3]));
    g.startWith('A');
    return g;
  }

  it('teams are seats 0 & 2 against 1 & 3; only partners see each other’s forgery and Jugaad, once forged', () => {
    const g = duo(true, 'jugaad');
    expect(g.teams).toEqual([['A', 'C'], ['B', 'D']]);
    mv(g, 'A', { type: 'forge', coin: 1, dir: 1 });
    expect(g.view('C', true).partnerForgery).toBeNull();
    mv(g, 'B', { type: 'forge', coin: 4, dir: -1 });
    mv(g, 'C', { type: 'forge', coin: 7, dir: 1 });
    mv(g, 'D', { type: 'forge', coin: 10, dir: -1 });
    const c = g.view('C', true);
    expect(c.teams).toEqual([['A', 'C'], ['B', 'D']]);
    expect(c.partnerForgery).toEqual({ coin: 1, dir: 1 });
    expect(c.partnerJugaad).toBe('ready');
    expect(g.view('A', true).partnerForgery).toEqual({ coin: 7, dir: 1 });
    expect(g.view('B', true).partnerForgery).toEqual({ coin: 10, dir: -1 });
    mv(g, 'A', { type: 'jugaad', armed: true });
    expect(g.view('C', true).partnerJugaad).toBe('armed');
    // opponents and watchers never see A's or C's coin
    for (const id of ['B', 'D']) {
      const v = g.view(id, true);
      expect([v.partnerForgery?.coin, v.myForgery?.coin]).not.toContain(1);
      expect(JSON.stringify(v)).not.toContain('"coin":1,');
      expect(JSON.stringify(v)).not.toContain('"coin":7,');
    }
    const w = g.view('W', false);
    expect([w.partnerForgery, w.partnerJugaad]).toEqual([null, null]);
    const sw = (khotasikkaModule.watchView!(g) as { khotasikka: KhotaSikkaView }).khotasikka;
    expect([sw.partnerForgery, sw.partnerJugaad]).toEqual([null, null]);
  });

  it("a partner's coin can't be claimed; scores pool by team, own points stay apart", () => {
    const g = duo();
    forged(g, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    mv(g, 'A', { type: 'weigh', left: [4], right: [5] });
    expect(err(() => mv(g, 'A', { type: 'claim', coin: 7, dir: 1 }))).toBe("That's your partner's coin");
    expect(err(() => mv(g, 'D', { type: 'claim', coin: 4, dir: -1 }))).toBe("That's your partner's coin");
    mv(g, 'A', { type: 'claim', coin: 4, dir: -1 });
    mv(g, 'B', { type: 'claim', coin: 2, dir: 1 });
    mv(g, 'C', { type: 'pass' });
    mv(g, 'D', { type: 'claim', coin: 1, dir: 1 });
    expect(g.scores).toEqual({ A: 3, B: -1, C: 0, D: 3 });
    const v = g.view('B', true);
    expect(v.teamScores).toEqual([3, 2]);
    expect(v.ownScores).toEqual({ A: 3, B: -1, C: 0, D: 3 });
    expect(v.scores).toEqual({ A: 3, B: 2, C: 3, D: 2 });
    expect(v.teamScores![0] + v.teamScores![1]).toBe(Object.values(v.ownScores!).reduce((a, b) => a + b, 0));
  });

  it('the team with more pooled points wins together: places 1 and 2, both partners in winnerIds', () => {
    const g = duo();
    forged(g, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    // B and D catch nothing; A catches 4 and 10 over two windows; 1 and 7 stay hidden (+4 each)
    mv(g, 'A', { type: 'weigh', left: [4], right: [5] });
    mv(g, 'A', { type: 'claim', coin: 4, dir: -1 });
    passAll(g);
    mv(g, 'B', { type: 'weigh', left: [10], right: [11] });
    mv(g, 'A', { type: 'claim', coin: 10, dir: -1 });
    let evs = passAll(g);
    while (!g.over) {
      mv(g, g.turnId!, { type: 'weigh', left: [2], right: [3] });
      evs = passAll(g);
    }
    expect(g.scores).toEqual({ A: 10, B: 0, C: 4, D: 0 });
    const v = g.view('D', true);
    expect(v.teamScores).toEqual([14, 0]);
    expect(v.winnerIds).toEqual(['A', 'C']);
    expect(v.places).toEqual({ A: 1, C: 1, B: 2, D: 2 });
    expect(g.losers()).toEqual(['B', 'D']);
    expect(g.places).toEqual(['A', 'C', 'B', 'D']);
    expect(said(g, evs).at(-1)).toBe('Game over. A and C win with 14 points 🎉');
  });

  it('equal team scores tie: everyone still in is 1st', () => {
    const g = duo();
    forged(g, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    let evs: GameEvent[] = [];
    while (!g.over) {
      mv(g, g.turnId!, { type: 'weigh', left: [2], right: [3] });
      evs = passAll(g);
    }
    expect(g.view('A', true).teamScores).toEqual([8, 8]);
    expect(g.winners().sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(g.view('A', true).places).toEqual({ A: 1, B: 1, C: 1, D: 1 });
    expect(said(g, evs).at(-1)).toBe('Game over. Both teams tie with 8 points 🤝');
  });

  it("a leaver's partner plays on; a whole team gone is a walk-out for the other; a kick that empties a team stops it", () => {
    const g = duo();
    forged(g, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    mv(g, 'A', { type: 'weigh', left: [2], right: [3] });
    passAll(g);
    expect(g.turnId).toBe('B');
    g.leave('B');
    expect(g.over).toBe(false);
    expect(g.turnId).toBe('C');
    mv(g, 'C', { type: 'weigh', left: [2], right: [3] });
    passAll(g);
    expect(g.turnId).toBe('D');
    g.leave('D');
    expect(g.over && g.walkout).toBe(true);
    expect(g.winners()).toEqual(['A', 'C']);
    expect(g.view('A', true).places).toEqual({ A: 1, C: 1, B: 2, D: 2 });
    expect(g.places).toEqual(['A', 'C', 'D', 'B']);
    expect(said(g, [{ kind: 'gameOver', loserId: null }])).toEqual(['Game over. A and C win 🎉']);
    const k = duo();
    forged(k, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    k.leave('A');
    k.removePlayer('C');
    expect(k.over && k.aborted).toBe(true);
    expect(k.winners()).toEqual([]);
    expect(said(k, [{ kind: 'gameOver', loserId: null }])).toEqual(['Game stopped, a team lost its players. No coins moved']);
  });

  it('teams off with 4 players plays solo as before', () => {
    const g = duo(false);
    expect(g.teams).toBeNull();
    forged(g, [[1, 1], [4, -1], [7, 1], [10, -1]]);
    mv(g, 'A', { type: 'weigh', left: [7], right: [8] });
    // C's coin is a rival's in solo
    mv(g, 'A', { type: 'claim', coin: 7, dir: 1 });
    passAll(g);
    const v = g.view('C', true);
    expect([v.teams, v.teamScores, v.ownScores, v.partnerForgery, v.partnerJugaad]).toEqual([null, null, null, null, null]);
    expect(v.scores).toEqual({ A: 3, B: 0, C: 0, D: 0 });
    g.leave('B');
    g.leave('C');
    expect(g.over).toBe(false);
  });
});
