import { describe, expect, it } from 'vitest';
import type { Crazy7Action, Rand, SeatView } from '../src/crazy7/bot-models.js';
import { candidates, CRAZY7_STYLES, makePersonality, seededRand, think } from '../src/crazy7/brain.js';
import { Crazy7Game } from '../src/crazy7/game.js';
import { Crazy7Memory } from '../src/crazy7/memory.js';
import type { GameEvent } from '../src/models.js';
import { Room } from '../src/rooms.js';
import type { Card, GameConfig, Rank, Suit } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const CONFIG: GameConfig = parseConfig({ game: 'crazy7', decks: 1, bluffRule: 'one', stake: 0, handSize: 7, maxPicks: 1, stack7: true });
const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const c = (rank: Rank, suit: Suit, d = 1): Card => ({ id: `${rank}${suit}${d}`, rank, suit });

/** the table as one seat sees it: the same fields Room.view sends */
function viewFor(g: Crazy7Game, id: string): SeatView {
  return {
    meId: id,
    turnId: g.turnId,
    config: g.config,
    hand: [...g.hand(id)],
    players: g.order.map((p) => ({ id: p, cardCount: g.hand(p).length })),
    c7: {
      top: g.top(),
      under: g.pile.slice(-4, -1),
      pileCount: g.pile.length,
      deckCount: g.deck.length,
      penalty: g.penalty,
      picks: g.picks,
      playable: g.playable(id).map((x) => x.id),
      canPick: g.canPick(id),
      canPass: g.canPass(id),
      canCall: g.canCall(id),
      picked: g.turnId === id ? [...g.picked] : [],
      called: [...g.called],
      missed: [...g.missed],
      atRisk: g.atRisk,
      last: g.last ? { ...g.last } : null,
      turn: g.turnSeq,
      topBy: g.topBy,
      auto: g.autoDue,
      wish: g.wish,
      dir: g.dir,
    },
  };
}

/** first matching card, else pick, else pass */
const greedy = (v: SeatView): Crazy7Action =>
  v.c7.playable.length > 0 ? { kind: 'play', cardId: v.c7.playable[0] } : v.c7.canPick ? { kind: 'pick' } : { kind: 'pass' };

/** a whole game through the real rules, bots saying "last card" like the driver */
function playGame(config: GameConfig, kinds: ('bot' | 'greedy')[], seed: number) {
  const rand: Rand = seededRand(seed);
  const ids = kinds.map((_, i) => `p${i}`);
  const g = new Crazy7Game(ids, config, (max) => Math.floor(rand() * max));
  const mems = new Map(ids.map((id) => [id, new Crazy7Memory(id, g.config)]));
  const people = new Map(ids.map((id, i) => [id, makePersonality(CRAZY7_STYLES[i % 4], rand)]));
  const feed = (events: GameEvent[]) => mems.forEach((m) => m.observe(events));
  feed(g.opening);
  let moves = 0;
  while (!g.over && moves++ < 5000) {
    const id = g.turnId!;
    const view = viewFor(g, id);
    const mem = mems.get(id)!;
    mem.sync(view.c7);
    const bot = kinds[ids.indexOf(id)] === 'bot';
    const action = bot ? think({ view, mem, me: people.get(id)!, rand, budgetMs: 1, maxPlayouts: 3 }).action : greedy(view);
    if (bot) expect(candidates(view)).toContainEqual(action);
    const events: GameEvent[] = [];
    if (action.kind === 'play') {
      if (g.hand(id).length === 2 && g.canCall(id)) events.push(...g.call(id));
      events.push(...g.play(id, action.cardId, action.suit));
      if (g.atRisk === id && g.canCall(id)) events.push(...g.call(id));
    } else events.push(...(action.kind === 'pick' ? g.pick(id) : g.pass(id)));
    feed(events);
  }
  return { g, moves };
}

describe('Crazy 7 at 6 to 8 players', () => {
  it('deals from two decks at 6 or more, whatever the setting; 2 to 5 deal as before', () => {
    for (const n of [6, 7, 8]) {
      for (const handSize of [5, 7] as const) {
        // stepwise like a room: the first turn's automatic pick waits
        const g = new Crazy7Game(IDS.slice(0, n), { ...CONFIG, handSize }, undefined, true, true);
        expect(g.config.decks).toBe(2);
        expect(IDS.slice(0, n).map((p) => g.hand(p).length)).toEqual(Array(n).fill(handSize));
        const all = [...[...g.hands.values()].flat(), ...g.deck, ...g.pile].map((x) => x.id);
        expect(all).toHaveLength(104);
        expect(new Set(all).size).toBe(104);
        expect(g.deck).toHaveLength(104 - n * handSize - 1);
        expect(g.top()!.rank).not.toBe('7');
      }
    }
    const five = new Crazy7Game(IDS.slice(0, 5), CONFIG);
    expect(five.config).toBe(CONFIG);
    expect(five.deck).toHaveLength(52 - 35 - 1);
    expect(() => new Crazy7Game([...IDS, 'i'], CONFIG)).toThrow('Need 2 to 8 players');
  });

  it('turns go round all 8 seats and back to the first', () => {
    const hands = Object.fromEntries(IDS.map((id, i) => [id, [c('2', 'S', i + 1), c('3', 'S', i + 1), c('K', 'H', i + 1)]]));
    const g = Crazy7Game.fromState({
      order: IDS, config: { ...CONFIG, decks: 2 }, hands: new Map(Object.entries(hands)), deck: [c('9', 'D')], pile: [c('5', 'S')], turnId: 'a',
      penalty: 0, picks: 0, picked: [], called: new Set(), missed: new Set(), atRisk: null, over: false, places: [], wish: null, dir: 1,
    });
    const seen: string[] = [];
    for (let i = 0; i < 9; i++) {
      const id = g.turnId!;
      seen.push(id);
      g.play(id, g.hand(id)[0].id);
    }
    expect(seen).toEqual([...IDS, 'a']);
  });

  it('bots finish whole games at 6, 7 and 8 seats with every setting; places run from 1', () => {
    let seed = 1;
    for (const n of [6, 7, 8]) {
      for (const config of [CONFIG, { ...CONFIG, handSize: 5 as const, maxPicks: 3 }, { ...CONFIG, stack7: false, decks: 2 as const }, { ...CONFIG, c7Power: true }]) {
        const { g, moves } = playGame(config, Array(n).fill('bot'), seed++);
        expect(g.over).toBe(true);
        expect(moves).toBeLessThan(5000);
        expect(g.winners()).toHaveLength(1);
        const places = g.order.map((id) => g.placeOf(id)!);
        expect(places.filter((p) => p === 1)).toHaveLength(1);
        expect(places.every((p) => p >= 1 && p <= n)).toBe(true);
      }
    }
    // bots against simple players at a full table
    for (let i = 0; i < 4; i++) {
      const { g } = playGame(CONFIG, ['bot', 'greedy', 'bot', 'greedy', 'bot', 'greedy', 'bot', 'greedy'], 100 + i);
      expect(g.over).toBe(true);
    }
  }, 120_000);

  it('a casual room of a person and 7 bots starts with two decks; the view, replay and saved game have all 8', () => {
    const room = new Room('C7EIGHT');
    const asha = room.addMember('Asha');
    room.setConfig(asha.id, CONFIG);
    for (let i = 0; i < 7; i++) room.addBot(asha.id, `Bot${i}`);
    room.start(asha.id);
    const g = room.c7!;
    expect(g.order).toHaveLength(8);
    expect(room.config.decks).toBe(1);
    const v = room.view(asha.id);
    expect(v.config.decks).toBe(2);
    expect(v.players).toHaveLength(8);
    expect(v.hand).toHaveLength(7);
    expect(v.players.every((p) => p.cardCount === 7)).toBe(true);
    expect(room.replay!.toReplay().players).toHaveLength(8);
    expect(room.snapshot('ended_early')!.config.decks).toBe(2);
  });
});
