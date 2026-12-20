import { describe, expect, it } from 'vitest';
import type { Rand, RangAction, RangSeatView } from '../src/rang/bot-models.js';
import { candidates, fallback, makePersonality, RANG_STYLES, seededRand, think } from '../src/rang/brain.js';
import { buildRangDeck, isWild, RangGame } from '../src/rang/game.js';
import { RangMemory } from '../src/rang/memory.js';
import type { GameEvent } from '../src/models.js';
import { Room } from '../src/rooms.js';
import type { GameConfig, RangCard, RangColor, RangValue } from '../src/types.js';
import { parseCardId, parseConfig, parseRangCardId } from '../src/validate.js';
import { buildDeck } from '../src/cards.js';

const CONFIG: GameConfig = parseConfig({ game: 'rang', decks: 1, bluffRule: 'one', stake: 0 });
const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const rc = (color: RangColor, value: RangValue, d = 1): RangCard => ({ id: `rg-${color}-${value}-${d}`, color, value });

/** the table as one seat sees it: the same fields Room.view sends */
function viewFor(g: RangGame, id: string): RangSeatView {
  return {
    meId: id,
    turnId: g.turnId,
    config: g.config,
    players: g.order.map((p) => ({ id: p, cardCount: g.hand(p).length })),
    rang: {
      hand: [...g.hand(id)],
      top: g.top(),
      under: g.pile.slice(-4, -1),
      color: g.color,
      pileCount: g.pile.length,
      deckCount: g.deck.length,
      dir: g.dir,
      penalty: g.penalty,
      chain: g.penalty > 0 ? [g.penalty] : [],
      msLeft: null,
      timedOut: g.timedOut,
      picks: g.picks,
      maxPicks: g.maxPicks(),
      playable: g.playable(id).map((x) => x.id),
      canPick: g.canPick(id),
      canPass: g.canPass(id),
      canCall: g.canCall(id),
      canChallenge: g.canChallenge(id),
      picked: g.turnId === id ? [...g.picked] : [],
      called: [...g.called],
      missed: [...g.missed],
      atRisk: g.atRisk,
      last: g.last ? { ...g.last } : null,
      turn: g.turnSeq,
      auto: g.autoDue,
      topBy: g.topBy,
      watch: null,
    },
  };
}

/** first card that fits (a wild names red, a 7 swaps with the next player), else pick, else pass */
function greedy(v: RangSeatView): RangAction {
  const r = v.rang;
  if (r.playable.length === 0) return r.canPick ? { kind: 'pick' } : { kind: 'pass' };
  const card = r.hand.find((x) => x.id === r.playable[0])!;
  const a: RangAction = { kind: 'play', cardId: card.id };
  if (isWild(card)) a.color = 'red';
  if (v.config.rangSwap && card.value === '7' && r.hand.length > 1) a.targetId = v.players.find((p) => p.id !== v.meId && p.cardCount > 0)!.id;
  return a;
}

/** a whole game through the real rules, "last card" said like the driver */
function playGame(config: GameConfig, kinds: ('bot' | 'greedy')[], seed: number) {
  const rand: Rand = seededRand(seed);
  const ids = kinds.map((_, i) => `p${i}`);
  const g = new RangGame(ids, config, (max) => Math.floor(rand() * max));
  const mems = new Map(ids.map((id) => [id, new RangMemory(id, g.config, ids)]));
  const people = new Map(ids.map((id, i) => [id, makePersonality(RANG_STYLES[i % 4], rand)]));
  const feed = (events: GameEvent[]) => mems.forEach((m) => m.observe(events));
  feed(g.opening);
  let moves = 0;
  while (!g.over && moves++ < 8000) {
    const id = g.turnId!;
    mems.forEach((m) => m.see(g.hand(m.meId)));
    const late = g.atRisk;
    if (late && g.canCall(late)) feed(g.call(late));
    const view = viewFor(g, id);
    const mem = mems.get(id)!;
    mem.sync(view);
    const bot = kinds[ids.indexOf(id)] === 'bot';
    const a = bot ? think({ view, mem, me: people.get(id)!, rand, budgetMs: 1, maxPlayouts: 3 }).action : greedy(view);
    if (bot) expect([...candidates(view, mem, people.get(id)!), fallback(view)]).toContainEqual(a);
    const events: GameEvent[] = [];
    if (a.kind === 'play') {
      if (g.hand(id).length === 2 && g.canCall(id)) events.push(...g.call(id));
      events.push(...g.play(id, a.cardId, { color: a.color, targetId: a.targetId, extra: a.extra }));
      if (!g.over && g.atRisk === id && g.canCall(id)) events.push(...g.call(id));
    } else if (a.kind === 'pick') events.push(...g.pick(id));
    else if (a.kind === 'pass') events.push(...g.pass(id));
    else events.push(...g.challenge(id));
    feed(events);
  }
  return { g, moves };
}

describe('Rang at 6 to 8 players', () => {
  it('a second deck numbers its copies on; one deck is the same 108 cards as before', () => {
    const one = buildRangDeck();
    const two = buildRangDeck(2);
    expect(one).toHaveLength(108);
    expect(two).toHaveLength(216);
    expect(new Set(two.map((x) => x.id)).size).toBe(216);
    expect(two.slice(0, 108)).toEqual(one);
    // every card of both decks is a move the server accepts (a second deck's wilds are copies 5 to 8)
    for (const c of two) expect(parseRangCardId(c.id)).toBe(c.id);
    expect(() => parseRangCardId('rg-w-wild4-9')).toThrow('Invalid card');
    for (const c of buildDeck(2)) expect(parseCardId(c.id)).toBe(c.id);
  });

  it('deals from two decks at 6 or more; 2 to 5 always one deck, as before', () => {
    for (const n of [6, 7, 8]) {
      for (const rangHand of [5, 7, 10] as const) {
        const g = new RangGame(IDS.slice(0, n), { ...CONFIG, rangHand }, undefined, true, true);
        expect(g.config.decks).toBe(2);
        expect(IDS.slice(0, n).map((p) => g.hand(p).length)).toEqual(Array(n).fill(rangHand));
        const all = [...[...g.hands.values()].flat(), ...g.deck, ...g.pile].map((x) => x.id);
        expect(new Set(all).size).toBe(216);
        expect(g.deck).toHaveLength(216 - n * rangHand - 1);
      }
    }
    expect(new RangGame(IDS.slice(0, 5), CONFIG).config).toBe(CONFIG);
    // a room left on Bluff's 2 decks still plays Rang with one up to 5
    const left = new RangGame(IDS.slice(0, 3), { ...CONFIG, decks: 2 }, undefined, true, true);
    expect(left.config.decks).toBe(1);
    expect(left.deck).toHaveLength(108 - 21 - 1);
    expect(() => new RangGame([...IDS, 'i'], CONFIG)).toThrow('Need 2 to 8 players');
  });

  it('turns go round all 8 seats and back; a Reverse at 8 turns it the other way', () => {
    const hands = Object.fromEntries(IDS.map((id, i) => [id, [rc('red', '2', i + 1), rc('red', '3', i + 1), rc('blue', '9', i + 1)]]));
    const state = {
      order: IDS, config: { ...CONFIG, decks: 2 as const }, hands: new Map(Object.entries(hands)), deck: [rc('green', '9')], pile: [rc('red', '5')], turnId: 'a',
      penalty: 0, picks: 0, picked: [], called: new Set<string>(), missed: new Set<string>(), atRisk: null, over: false, places: [], color: 'red' as RangColor, dir: 1 as const, topBy: null, challengeable: null,
    };
    const g = RangGame.fromState(state);
    const seen: string[] = [];
    for (let i = 0; i < 9; i++) {
      const id = g.turnId!;
      seen.push(id);
      g.play(id, g.hand(id)[0].id);
    }
    expect(seen).toEqual([...IDS, 'a']);
    const r = RangGame.fromState({ ...state, hands: new Map(Object.entries({ ...hands, c: [rc('red', 'reverse', 3), ...hands.c] })), turnId: 'c' });
    r.play('c', 'rg-red-reverse-3');
    expect(r.turnId).toBe('b');
    r.play('b', r.hand('b')[0].id);
    expect(r.turnId).toBe('a');
    r.play('a', r.hand('a')[0].id);
    expect(r.turnId).toBe('h');
  });

  it('bots finish whole games at 6, 7 and 8 seats with every setting; places run from 1', () => {
    let seed = 1;
    const configs: GameConfig[] = [
      CONFIG,
      { ...CONFIG, rangSwap: true, rangDoubles: true },
      { ...CONFIG, rangStack: false, rangForce: true, rangHand: 10 },
      { ...CONFIG, rangChallenge: false, rangPicks: 3, rangHand: 5 },
    ];
    for (const n of [6, 7, 8]) {
      for (const config of configs) {
        const { g, moves } = playGame(config, Array(n).fill('bot'), seed++);
        expect(g.over).toBe(true);
        expect(moves).toBeLessThan(8000);
        expect(g.winners()).toHaveLength(1);
        const places = g.order.map((id) => g.placeOf(id)!);
        expect(places.filter((p) => p === 1)).toHaveLength(1);
        expect(places.every((p) => p >= 1 && p <= n)).toBe(true);
      }
    }
    for (let i = 0; i < 4; i++) expect(playGame(CONFIG, ['bot', 'greedy', 'bot', 'greedy', 'bot', 'greedy', 'bot', 'greedy'], 100 + i).g.over).toBe(true);
  }, 120_000);

  it('a casual room of a person and 7 bots starts with two decks; the view, replay and saved game have all 8', () => {
    const room = new Room('RGEIGHT');
    const asha = room.addMember('Asha');
    asha.hasRang = true;
    room.setConfig(asha.id, CONFIG);
    for (let i = 0; i < 7; i++) room.addBot(asha.id, `Bot${i}`);
    room.start(asha.id);
    const g = room.rang!;
    expect(g.order).toHaveLength(8);
    const v = room.view(asha.id);
    expect(v.config.decks).toBe(2);
    expect(v.players).toHaveLength(8);
    expect(v.rang!.hand).toHaveLength(7);
    expect(v.players.every((p) => p.cardCount === 7)).toBe(true);
    expect(room.replay!.toReplay().players).toHaveLength(8);
    expect(room.snapshot('ended_early')!.config.decks).toBe(2);
  });
});
