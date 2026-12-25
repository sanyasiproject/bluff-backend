import { MongoClient, ObjectId, type Collection } from 'mongodb';
import { io as connect } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { istDay } from '../src/days.js';
import type { Collections, RankedDoc, UserDoc } from '../src/db/documents.js';
import type { GameRecord, GameRecordPlayer, MemberAccount } from '../src/models.js';
import { Game } from '../src/game.js';
import type { ChessTable } from '../src/games/chess/game.js';
import { thinkMove } from '../src/games/chess/think.js';
import { maybeModule } from '../src/games/registry.js';
import { mulberry32 } from '../src/rand.js';
import { DEFAULT_RATING } from '../src/rating.js';
import { Room } from '../src/rooms.js';
import { createBluffServer } from '../src/server.js';
import { nextStanding, rankBadgeOf, rankedSeats, rankViewOf, ratingAfter, seasonsPlayed, seasonStartPoints, standingIn, type RankedSeat } from '../src/services/ranked.js';
import { createStore, type Store } from '../src/services/store.js';
import {
  DEFAULT_CARD_BACK,
  GAME_CATALOG,
  nextRankStep,
  RANK_KICK_WAIT_MS,
  rankName,
  rankTier,
  tierStarts,
  DEFAULT_TABLE_THEME,
  VOTE_ERROR_TEXT,
  type Announcement,
  type AuditEntry,
  type ChessView,
  type CoinResult,
  type GameConfig,
  type GameKind,
  type PublicUser,
  type RoomView,
} from '../src/types.js';
import { parseConfig } from '../src/validate.js';
import { cupRules, dropDb, fresh, lobby as cupLobby, matchOf, player as joined, send, startServer, until, wait, type Player } from './cups-socket-helpers.js';
import { step } from './persist/movers.js';

// run with TEST_MONGODB_URI=mongodb://127.0.0.1:27099 (a throwaway database is created and dropped)
const MONGO = process.env.TEST_MONGODB_URI;
const DB = `bluff_ranked_test_${Date.now()}`;
const ADMIN_KEY = 'test-admin-key-ranked';

// Thursday 19 Nov 2026, 09:30 IST, and the next day
const THU = new Date('2026-11-19T04:00:00Z');
const FRI = new Date('2026-11-20T04:00:00Z');
const DAY = istDay(THU);

/** a stored standing with these fields changed */
const standing = (over: Partial<RankedDoc> = {}): RankedDoc => ({ season: 1, ...DEFAULT_RATING, points: 0, floor: 0, games: 0, wins: 0, day: DAY, today: 0, ...over });
/** hidden skill going from 25 to 25 + gain */
const move = (gain: number) => [{ mu: 25, sigma: 6 }, { mu: 25 + gain, sigma: 5.9 }] as const;

/** one player of a saved game: a logged-in person without a place, unless said otherwise */
const player = (memberId: string, over: Partial<GameRecordPlayer> = {}): GameRecordPlayer => ({
  memberId, userId: `u-${memberId}`, name: memberId, place: null, loser: false, kicked: false, won: false, bot: false, secret: null,
  stats: { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 },
  ...over,
});
const finished = (...players: GameRecordPlayer[]) => rankedSeats({ status: 'finished', players });
const stopped = (by: string | undefined, ...players: GameRecordPlayer[]) => rankedSeats({ status: 'ended_early', stoppedBy: by, players });
/** the finishing ranks by member */
const ranksIn = (seats: RankedSeat[]) => Object.fromEntries(seats.map((s) => [s.memberId, s.rank]));
/** how far each one's hidden skill moves; everyone comes in level unless said otherwise. null: this game decides nothing for them */
function moved(seats: RankedSeat[], from: Record<string, number> = {}): Record<string, number | null> {
  const before = new Map(seats.map((s) => [s.memberId, { mu: from[s.memberId] ?? DEFAULT_RATING.mu, sigma: DEFAULT_RATING.sigma }]));
  return Object.fromEntries(seats.map((s) => {
    const mine = before.get(s.memberId)!;
    const after = ratingAfter(s, seats, before, mine);
    return [s.memberId, after && after.mu - mine.mu];
  }));
}

describe('rank points from a rated game', () => {
  it('End game: points step down by place, those still holding cards ranked by card value left; equal values move equally', () => {
    const c = (rank: 'Q' | 'K' | '6' | '7' | '8' | '9', suit = 'S' as const) => ({ id: `${rank}${suit}${Math.random()}`, rank, suit });
    const q = c('Q');
    const g = new Game(['a', 'b', 'c', 'd', 'e'], parseConfig({ decks: 1, bluffRule: 'all' }));
    // b K + Q = 25, c 6, d 7 + 8 = 15, e 9 + 6 = 15
    const hands = { a: [q], b: [c('K'), c('Q')], c: [c('6')], d: [c('7'), c('8')], e: [c('9'), c('6')] };
    for (const [id, h] of Object.entries(hands)) g.hands.set(id, h);
    g.turnId = 'a';
    g.play('a', [q.id], 'Q');
    for (const id of ['b', 'c', 'd', 'e']) g.pass(id);
    g.endEarly();
    const ids = ['a', 'b', 'c', 'd', 'e'];
    expect(ids.map((id) => g.placeOf(id))).toEqual([1, 5, 2, 3, 3]);
    const seats = finished(...ids.map((id) => player(id, { won: g.winners().includes(id), place: g.placeOf(id) })));
    // everyone level going in, all in Silver on 500
    const level = new Map(ids.map((id) => [id, { ...DEFAULT_RATING }]));
    const points = seats.map((s) => nextStanding(standing({ points: 500, floor: 300 }), 1, DEFAULT_RATING, ratingAfter(s, seats, level, DEFAULT_RATING)!, s.won, DAY).doc.points);
    const [pa, pb, pc, pd, pe] = points;
    expect(pa).toBeGreaterThan(pc);
    expect(pc).toBeGreaterThan(pd);
    expect(pd).toBe(pe);
    expect(pd).toBeGreaterThan(pb);
    expect(pb).toBeLessThan(500);
  });

  it('starts a season at 0 and moves points by 40 x the change in skill', () => {
    const [before, after] = move(2.6354);
    const { doc, result } = nextStanding(null, 3, before, after, true, DAY);
    expect(result).toEqual({ before: 0, after: 105, division: 'bronze', held: null });
    expect(doc).toEqual({ season: 3, mu: after.mu, sigma: after.sigma, points: 105, floor: 0, games: 1, wins: 1, day: DAY, today: 105, debt: 0 });
    // a loss from 0 can't go below the Bronze floor; the hidden skill still drops
    const lost = nextStanding(null, 3, before, { mu: 22, sigma: 5.9 }, false, DAY);
    expect(lost.result).toEqual({ before: 0, after: 0, division: 'bronze', held: 'floor' });
    expect(lost.doc).toMatchObject({ mu: 22, points: 0, games: 1, wins: 0, today: 0 });
  });

  it('has no daily limit: every win and loss counts in full, and today just adds them up', () => {
    const [b, a] = move(2);
    // +80 in skill is +72 in Silver, even with 400 already won today
    let s = nextStanding(standing({ points: 400, floor: 300, today: 400 }), 1, b, a, true, DAY);
    expect(s.result).toEqual({ before: 400, after: 472, division: 'silver', held: null });
    expect(s.doc.today).toBe(472);
    // in Silver a loss weighs 30% of a full win: -100 in skill is -30 points
    s = nextStanding(s.doc, 1, b, { mu: 22.5, sigma: 5.9 }, false, DAY);
    expect(s.result).toEqual({ before: 472, after: 442, division: 'silver', held: null });
    expect(s.doc.today).toBe(442);
    // a big loss is taken in full: -400 in skill is -132 in Gold (868 is still Gold: Gold starts at 700)
    s = nextStanding(standing({ points: 1000, floor: 700, today: -300 }), 1, b, { mu: 15, sigma: 5.9 }, false, DAY);
    expect(s.result).toEqual({ before: 1000, after: 868, division: 'gold', held: null });
    expect(s.doc.today).toBe(-432);
    // a new day starts today at 0
    const next = istDay(FRI);
    s = nextStanding(standing({ points: 430, floor: 300, today: 150 }), 1, b, a, true, next);
    expect(s.doc).toMatchObject({ points: 502, day: next, today: 72 });
  });

  it('keeps the division shown until points are 50 below its start; points themselves always move', () => {
    const [b] = move(0);
    // Gold 720 loses 26 (-80 in skill at 33%): 694 is under Gold's 700 but within the 50-point protection
    let s = nextStanding(standing({ points: 720, floor: 700 }), 1, b, { mu: 23, sigma: 5.9 }, false, DAY);
    expect(s.result).toEqual({ before: 720, after: 694, division: 'gold', held: 'grace' });
    expect(s.doc).toMatchObject({ points: 694, floor: 700, today: -26, mu: 23 });
    // 650 is the last point of the protection; one more loss drops to Silver
    s = nextStanding(standing({ points: 690, floor: 700 }), 1, b, { mu: 22, sigma: 5.9 }, false, DAY);
    expect(s.result).toEqual({ before: 690, after: 650, division: 'gold', held: 'grace' });
    s = nextStanding(s.doc, 1, b, { mu: 22, sigma: 5.9 }, false, DAY);
    expect(s.result).toEqual({ before: 650, after: 610, division: 'silver', held: null });
    expect(s.doc).toMatchObject({ points: 610, floor: 300, today: -80 });
    // a win inside the protection climbs back with Gold's rates (80% of +80)
    s = nextStanding(standing({ points: 650, floor: 700 }), 1, b, { mu: 27, sigma: 5.9 }, true, DAY);
    expect(s.result).toEqual({ before: 650, after: 714, division: 'gold', held: null });
    // reaching Silver shows Silver
    s = nextStanding(standing({ points: 290 }), 1, b, { mu: 25.5, sigma: 5.9 }, true, DAY);
    expect(s.doc).toMatchObject({ points: 310, floor: 300 });
    expect(s.result.division).toBe('silver');
  });

  it('stops a loss at 0 with nothing owed, so the next win counts in full', () => {
    const lost = nextStanding(standing(), 1, DEFAULT_RATING, { mu: 22.5, sigma: 5.9 }, false, DAY);
    expect(lost.result).toEqual({ before: 0, after: 0, division: 'bronze', held: 'floor' });
    expect(lost.doc.debt).toBe(0);
    const won = nextStanding(lost.doc, 1, { mu: 22.5, sigma: 5.8 }, { mu: 25, sigma: 5.8 }, true, DAY);
    expect(won.result).toEqual({ before: 0, after: 100, division: 'bronze', held: null });
    // a loss that only partly fits above 0 takes what's there
    const part = nextStanding(standing({ points: 10 }), 1, DEFAULT_RATING, { mu: 22.5, sigma: 5.9 }, false, DAY);
    expect(part.result).toEqual({ before: 10, after: 0, division: 'bronze', held: 'floor' });
    // owed points from older games are dropped, never taken from a win
    const old = nextStanding(standing({ points: 200, debt: 80 }), 1, DEFAULT_RATING, { mu: 26, sigma: 5.9 }, true, DAY);
    expect(old.result).toMatchObject({ after: 240, held: null });
    expect(old.doc.debt).toBe(0);
  });

  it('weighs a loss 1:4 against a win in Bronze, rising step by step to 1:1.5 at the top, while wins shrink', () => {
    const win = { mu: 27.5, sigma: 5.9 };
    const loss = { mu: 22.5, sigma: 5.9 };
    // the same +100 / -100 in skill, from early in each division
    const moves = [100, 300, 700, 1200, 1800, 2500].map((points) => {
      const from = standing({ points, floor: points });
      return [nextStanding(from, 1, DEFAULT_RATING, win, true, DAY).result.after - points, nextStanding({ ...from, floor: 0 }, 1, DEFAULT_RATING, loss, false, DAY).result.after - points];
    });
    expect(moves).toEqual([
      [100, -25],
      [90, -30],
      [80, -33],
      [70, -35],
      [60, -35],
      [50, -33],
    ]);
  });

  it('a Rank Shield stops a loss that would cost points, and only then', () => {
    const [b] = move(0);
    const s = nextStanding(standing({ points: 500, floor: 300 }), 1, b, { mu: 23, sigma: 5.9 }, false, DAY, true);
    expect(s.shielded).toBe(true);
    expect(s.result).toEqual({ before: 500, after: 500, division: 'silver', held: 'shield' });
    // nothing is owed for it, the skill still drops
    expect(s.doc).toMatchObject({ points: 500, debt: 0, today: 0, mu: 23, games: 1 });
    // a win, or a loss at 0 points that costs nothing anyway, keeps the shield
    expect(nextStanding(standing({ points: 500, floor: 300 }), 1, b, { mu: 26, sigma: 5.9 }, true, DAY, true).shielded).toBe(false);
    const floor = nextStanding(standing({ points: 0 }), 1, b, { mu: 23, sigma: 5.9 }, false, DAY, true);
    expect([floor.shielded, floor.result.held]).toEqual([false, 'floor']);
  });

  it('starts everyone at Bronze 0 and carries a standing into later seasons 1.5 divisions lower', () => {
    const doc = standing({ season: 2, points: 845, floor: 700, games: 9, wins: 4, today: -30 });
    expect(rankViewOf(doc, 2, THU)).toMatchObject({ season: 2, points: 845, division: 'gold', floor: 700, games: 9, wins: 4, today: -30 });
    // another day: nothing moved today yet
    expect(rankViewOf(doc, 2, FRI).today).toBe(0);
    // never played: Bronze 0
    expect(rankViewOf(undefined, 2, THU)).toMatchObject({ season: 2, points: 0, division: 'bronze', floor: 0, games: 0, wins: 0, today: 0 });
    expect(rankBadgeOf(undefined, 2)).toEqual({ division: 'bronze', points: 0 });
    // the next season: Gold 845 (2.29 divisions up the scale) starts at 0.79, Bronze 237; games count again
    expect(rankViewOf(doc, 3, THU)).toMatchObject({ season: 3, points: 237, division: 'bronze', floor: 0, games: 0, wins: 0, today: 0 });
    expect(rankBadgeOf(doc, 3)).toEqual({ division: 'bronze', points: 237 });
    // two seasons on, it dropped twice
    expect(standingIn(doc, 4)).toMatchObject({ season: 4, points: 0, mu: doc.mu });
    // a standing from a later season (a game read before a new season) is none
    expect(rankBadgeOf(doc, 1)).toEqual({ division: 'bronze', points: 0 });
    expect(rankBadgeOf(doc, 2)).toEqual({ division: 'gold', points: 845 });
  });

  it('splits divisions into tiers climbing from 1, for display only', () => {
    expect(tierStarts('bronze')).toEqual([0, 100, 200]);
    expect(tierStarts('silver')).toEqual([300, 434, 567]);
    expect(tierStarts('gold')).toEqual([700, 825, 950, 1075]);
    expect(tierStarts('platinum')).toEqual([1200, 1350, 1500, 1650]);
    expect(tierStarts('diamond')).toEqual([1800, 1940, 2080, 2220, 2360]);
    expect(tierStarts('badshah')).toEqual([2500]);
    expect([0, 99, 100, 299].map((p) => rankName(p, 'bronze'))).toEqual(['Bronze 1', 'Bronze 1', 'Bronze 2', 'Bronze 3']);
    expect([700, 824, 825, 1199].map((p) => rankName(p, 'gold'))).toEqual(['Gold 1', 'Gold 1', 'Gold 2', 'Gold 4']);
    // inside Gold's protection, under 700: still Gold 1
    expect(rankName(680, 'gold')).toBe('Gold 1');
    expect(rankName(3000, 'badshah')).toBe('Bluff Badshah');
    expect(rankTier(3000, 'badshah')).toBe(null);
    // the next step: a tier in the same division, then the next division's first tier, then nothing
    expect(nextRankStep(760, 'gold')).toEqual({ name: 'Gold 2', emoji: '🥇', at: 825 });
    expect(nextRankStep(1100, 'gold')).toEqual({ name: 'Platinum 1', emoji: '💠', at: 1200 });
    expect(nextRankStep(2400, 'diamond')).toEqual({ name: 'Bluff Badshah', emoji: '👑', at: 2500 });
    expect(nextRankStep(2600, 'badshah')).toBe(null);
  });

  it('drops 1.5 divisions at a new season, never below 0', () => {
    expect([200, 750, 1500, 1900, 2600, 5000].map(seasonStartPoints)).toEqual([0, 180, 700, 1021, 1586, 3950]);
    // a carried Gold standing keeps Gold's floor
    expect(standingIn(standing({ season: 1, points: 2600, floor: 2500, games: 30 }), 2)).toMatchObject({ points: 1586, floor: 1200, games: 0 });
  });

  it('lists earlier seasons newest first, with one not yet moved into the season now on', () => {
    const saved = [{ season: 1, division: 'silver' as const, points: 420, games: 8, wins: 5 }];
    const u = { ranked: standing({ season: 2, points: 750, games: 6, wins: 4 }), rankHistory: saved };
    expect(seasonsPlayed(u, 3)).toEqual([{ season: 2, division: 'gold', points: 750, games: 6, wins: 4 }, ...saved]);
    // in its own season it isn't history yet; a season with no games isn't listed
    expect(seasonsPlayed(u, 2)).toEqual(saved);
    expect(seasonsPlayed({ ranked: standing({ season: 2, games: 0 }) }, 3)).toEqual([]);
  });
});

describe('who a finished game rates, and how far each one moves', () => {
  it.each([2, 3, 4, 5, 8])('%i places: each one moves better than the next, the first up the most and the last down the most', (n) => {
    const ids = Array.from({ length: n }, (_, i) => `p${i + 1}`);
    const seats = finished(...ids.map((id, i) => player(id, { place: i + 1, won: i === 0, loser: i === n - 1 })));
    const ranks = ids.map((id) => ranksIn(seats)[id]);
    expect(ranks[0]).toBe(1);
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    expect(new Set(ranks).size).toBe(n);
    const by = ids.map((id) => moved(seats)[id]!);
    for (let i = 1; i < n; i++) expect(by[i], `place ${i + 1}`).toBeLessThan(by[i - 1]);
    expect(by[0]).toBeGreaterThan(0);
    expect(by[n - 1]).toBeLessThan(0);
    // nothing comes from nowhere: what some win the others lose
    expect(by.reduce((sum, m) => sum + m, 0)).toBeCloseTo(0, 9);
    // and so do the points they see, all from Silver 500
    const points = ids.map((_, i) => nextStanding(standing({ points: 500, floor: 300 }), 1, DEFAULT_RATING, { mu: DEFAULT_RATING.mu + by[i], sigma: 6 }, i === 0, DAY).doc.points);
    for (let i = 1; i < n; i++) expect(points[i]).toBeLessThan(points[i - 1]);
  });

  it('equal places move equally', () => {
    const by = moved(finished(player('a', { won: true, place: 1 }), player('b', { place: 2 }), player('c', { place: 2 }), player('d', { place: 4 })));
    expect(by.b).toBeCloseTo(by.c!, 9);
    expect(by.a).toBeGreaterThan(by.b!);
    expect(by.d).toBeLessThan(by.c!);
  });

  it('walk-outs tie last, also when the game gave them a place or a win; so does anyone left without a place', () => {
    const seats = finished(
      player('a', { won: true, place: 1 }),
      player('b', { place: 2, left: true }),
      player('c', { place: 3 }),
      player('d', { place: 4, left: true }),
      player('e', { loser: true }),
    );
    const ranks = ranksIn(seats);
    expect(ranks.a).toBe(1);
    expect(ranks.c).toBeGreaterThan(1);
    expect(ranks.b).toBeGreaterThan(ranks.c);
    expect([ranks.d, ranks.e]).toEqual([ranks.b, ranks.b]);
    const by = moved(seats);
    expect(by.b).toBeCloseTo(by.d!, 9);
    expect(by.c).toBeGreaterThan(by.b!);
    expect(finished(player('a', { won: true, place: 1, left: true }), player('b', { place: 2 })).map((s) => [s.memberId, s.won, s.rank < 50])).toEqual([['a', false, false], ['b', false, true]]);
  });

  it('a draw ties: level players move nothing, the weaker one gains on the stronger', () => {
    const draw = finished(player('a', { place: 1 }), player('b', { place: 1 }));
    expect(draw.map((s) => s.won)).toEqual([false, false]);
    expect(ranksIn(draw).a).toBe(ranksIn(draw).b);
    expect(moved(draw).a).toBeCloseTo(0, 9);
    const uneven = moved(draw, { a: 32, b: 22 });
    expect(uneven.a).toBeLessThan(0);
    expect(uneven.b).toBeGreaterThan(0);
  });

  it('2v2: partners move together whatever their own places say, and a bot partner changes nothing', () => {
    const [a, b, c, d] = [
      player('a', { team: 0, won: true, place: 1 }),
      player('b', { team: 1, place: 2 }),
      player('c', { team: 0, won: true, place: 4 }),
      player('d', { team: 1, place: 3, loser: true }),
    ];
    const seats = finished(a, b, c, d);
    expect(ranksIn(seats)).toEqual({ a: 1, b: 2, c: 1, d: 2 });
    const by = moved(seats);
    expect(by.a).toBeGreaterThan(0);
    expect(by.c).toBeCloseTo(by.a!, 9);
    expect(by.b).toBeCloseTo(-by.a!, 9);
    expect(by.d).toBeCloseTo(by.b!, 9);
    // d is a bot: it counts as a new player, so everyone else moves the same
    const withBot = moved(finished(a, b, c, { ...d, bot: true, userId: null }));
    expect(Object.keys(withBot)).toEqual(['a', 'b', 'c']);
    for (const id of ['a', 'b', 'c']) expect(withBot[id]).toBeCloseTo(by[id]!, 9);
  });

  it('2v2: who walked out of the winning team is last, and their partner wins in full', () => {
    const full = moved(finished(player('a', { team: 0, won: true }), player('b', { team: 1 }), player('c', { team: 0, won: true }), player('d', { team: 1 })));
    const seats = finished(player('a', { team: 0, won: true }), player('b', { team: 1 }), player('c', { team: 0, won: true, left: true }), player('d', { team: 1 }));
    expect(seats.find((s) => s.memberId === 'c')!.won).toBe(false);
    const by = moved(seats);
    expect(by.a).toBeCloseTo(full.a!, 9);
    expect([by.b, by.d]).toEqual([full.b, full.d]);
    expect(by.c).toBeLessThan(0);
  });

  it('a shared seat counts as one player: both people on it move like one person would', () => {
    const duel = moved(finished(player('a', { won: true, place: 1 }), player('b', { place: 2 })));
    const seats = finished(player('a', { side: 0, won: true, place: 1 }), player('c', { side: 0, won: true, place: 1 }), player('b', { side: 1, place: 2 }));
    expect(new Set(seats.map((s) => s.side)).size).toBe(2);
    const by = moved(seats);
    for (const [id, one] of [['a', duel.a], ['c', duel.a], ['b', duel.b]] as const) expect(by[id]).toBeCloseTo(one!, 9);
    // the pair is as strong as the two are on average
    const strong = moved(seats, { a: 35, c: 15, b: 25 });
    expect(strong.b).toBeLessThan(0);
    expect(strong.c).toBeGreaterThan(strong.a!);
  });

  it('a shared seat somebody left: they are last, the one who played on is not hurt and nor is their rival', () => {
    const duel = moved(finished(player('a', { won: true, place: 1 }), player('b', { place: 2 })));
    // c left the seat a won with
    const won = moved(finished(player('a', { side: 0, won: true, place: 1 }), player('c', { side: 0, left: true }), player('b', { side: 1, place: 2 })));
    expect(won.a).toBeCloseTo(duel.a!, 9);
    expect(won.b).toBeCloseTo(duel.b!, 9);
    expect(won.c).toBeLessThan(0);
    // c left the seat a lost with: both lose, b wins over the one who stayed
    const lost = moved(finished(player('a', { side: 0, place: 2 }), player('c', { side: 0, left: true }), player('b', { side: 1, won: true, place: 1 })));
    expect(lost.a).toBeCloseTo(duel.b!, 9);
    expect(lost.b).toBeCloseTo(duel.a!, 9);
    expect(lost.c).toBeLessThan(0);
  });

  it('guests, bots and removed players are never rated, and nobody is without two sides of people', () => {
    const guest = player('g', { userId: null, won: true, place: 1 });
    const bot = player('t', { userId: null, bot: true, place: 4 });
    const kicked = player('k', { kicked: true, place: 5 });
    expect(ranksIn(finished(guest, player('a', { place: 2 }), player('b', { place: 3 }), bot, kicked))).toEqual({ a: 3, b: 4 });
    // one person against bots or a guest, or with everyone else removed
    expect(finished(player('a', { won: true, place: 1 }), bot)).toEqual([]);
    expect(finished(player('a', { place: 2 }), guest)).toEqual([]);
    expect(finished(player('a', { won: true, place: 1 }), kicked)).toEqual([]);
    // both people in one team, or on one seat, against bots
    expect(finished(player('a', { team: 0, won: true }), { ...bot, team: 1 }, player('c', { team: 0, won: true }), player('u', { bot: true, userId: null, team: 1 }))).toEqual([]);
    expect(finished(player('a', { side: 0, won: true, place: 1 }), player('c', { side: 0, won: true, place: 1 }), { ...bot, side: 1 })).toEqual([]);
    expect(finished()).toEqual([]);
  });
});

describe('who a stopped game rates', () => {
  it('whoever stopped it is last; everyone still playing wins something, the same for each', () => {
    for (const n of [2, 3, 4, 5, 8]) {
      const rest = Array.from({ length: n - 1 }, (_, i) => `p${i}`);
      const seats = stopped('s', player('s'), ...rest.map((id) => player(id)));
      expect(seats).toHaveLength(n);
      expect(seats.every((s) => !s.won)).toBe(true);
      const by = moved(seats);
      expect(by.s, `${n} players`).toBeLessThan(0);
      for (const id of rest) {
        expect(by[id], `${n} players`).toBeGreaterThan(0);
        expect(by[id]).toBeCloseTo(by[rest[0]]!, 9);
      }
    }
  });

  it('those still playing never lose, however strong they are or however many had finished', () => {
    // a strong player level with weak ones would lose by the maths
    const strong = moved(stopped('s', player('s'), player('a'), player('b'), player('c')), { a: 45, b: 10, c: 10, s: 10 });
    expect(strong.a === null || strong.a > 0).toBe(true);
    for (const id of ['b', 'c']) expect(strong[id]).toBeGreaterThan(0);
    // two had finished ahead of them
    const late = moved(stopped('s', player('x', { place: 1 }), player('y', { place: 2 }), player('a'), player('s')));
    expect(late.a === null || late.a > 0).toBe(true);
    expect(late.s).toBeLessThan(0);
  });

  it('people who had finished keep their place, ahead of those still playing; earlier leavers are last with the one who stopped it', () => {
    const seats = stopped('s', player('x', { place: 1 }), player('y', { place: 2 }), player('a'), player('s'), player('l', { left: true, place: 5 }));
    const r = ranksIn(seats);
    expect(r.x).toBeLessThan(r.y);
    expect(r.y).toBeLessThan(r.a);
    expect(r.a).toBeLessThan(r.s);
    expect(r.l).toBe(r.s);
    const by = moved(seats);
    expect(by.x).toBeGreaterThan(by.y!);
    expect(by.x).toBeGreaterThan(0);
    expect(by.l).toBeCloseTo(by.s!, 9);
    expect(by.s).toBeLessThan(0);
  });

  it('an offline player who still holds a seat is left out: no gain, no loss', () => {
    const seats = stopped('s', player('s'), player('a'), player('o', { offline: true }));
    expect(seats.map((s) => s.memberId)).toEqual(['s', 'a']);
    // but offline after finishing keeps the place, and offline after walking out is still a walk-out
    expect(stopped('s', player('s'), player('x', { place: 1, offline: true }), player('l', { left: true, offline: true })).map((s) => s.memberId)).toEqual(['s', 'x', 'l']);
  });

  it('stopping costs nothing when nobody else is there; they still gain on those who walked out', () => {
    expect(stopped('s', player('s'), player('o', { offline: true }))).toEqual([]);
    const seats = stopped('s', player('s'), player('o', { offline: true }), player('l', { left: true }));
    expect(seats.map((s) => s.memberId)).toEqual(['s', 'l']);
    const by = moved(seats);
    expect(by.s).toBeGreaterThan(0);
    expect(by.l).toBeLessThan(0);
    // against bots, guests and removed players only
    expect(stopped('s', player('s'), player('t', { bot: true, userId: null }), player('g', { userId: null }), player('k', { kicked: true }))).toEqual([]);
  });

  it('a watcher or somebody who had finished may stop it for free: nobody still playing moves', () => {
    const seats = stopped('x', player('x', { place: 1 }), player('a'), player('b'));
    const by = moved(seats);
    expect(by.x).toBeGreaterThan(0);
    expect([by.a, by.b]).toEqual([null, null]);
    // a host who only watched: no places and no walk-outs yet, so nothing is decided
    expect(Object.values(moved(stopped('host', player('a'), player('b'))))).toEqual([null, null]);
  });

  it("the partner of whoever stopped it is untouched, in 2v2 and on a shared seat; the other side wins", () => {
    const teams = stopped('s', player('s', { team: 0 }), player('a', { team: 1 }), player('p', { team: 0 }), player('b', { team: 1 }));
    expect(teams.map((s) => s.memberId)).toEqual(['s', 'a', 'b']);
    const t = moved(teams);
    expect(t.s).toBeLessThan(0);
    expect(t.a).toBeGreaterThan(0);
    expect(t.b).toBeCloseTo(t.a!, 9);
    const pairs = stopped('s', player('s', { side: 0 }), player('p', { side: 0 }), player('a', { side: 1 }), player('b', { side: 1 }));
    expect(pairs.map((s) => s.memberId)).toEqual(['s', 'a', 'b']);
    const duel = moved(stopped('s', player('s'), player('a')));
    const by = moved(pairs);
    for (const id of ['a', 'b']) expect(by[id]).toBeCloseTo(duel.a!, 9);
    expect(by.s).toBeCloseTo(duel.s!, 9);
  });

  it('a game an admin, an error or an empty room ended names nobody, and moves nobody', () => {
    expect(stopped(undefined, player('a', { place: 1 }), player('b'), player('l', { left: true }))).toEqual([]);
  });
});

const account = (name: string): MemberAccount => ({
  userId: `user-${name}`,
  username: name.toLowerCase(),
  coins: 1000,
  level: 1,
  stats: null,
  avatar: null,
  back: DEFAULT_CARD_BACK,
  table: DEFAULT_TABLE_THEME,
  habits: null,
});

/** a lobby with these people online (the first hosts); names in guests join without an account */
function lobby(names: string[], { guests = [], ...config }: { guests?: string[]; game?: GameKind; stake?: number; teams?: boolean; pairs?: boolean } = {}) {
  const r = new Room('RANK');
  const add = (name: string) => {
    const m = r.addMember(name, guests.includes(name) ? null : account(name));
    m.socketId = `s-${name}`;
    if (config.game) m.games = [config.game];
    m.hasRang = m.hasPairs = true;
    return m;
  };
  const host = add(names[0]);
  r.setConfig(host.id, parseConfig({ decks: 1, bluffRule: 'one', ...config }));
  const people = [host, ...names.slice(1).map(add)];
  return { r, host, people, ids: people.map((m) => m.id) };
}

/** what stopping the game now would do to each person's rank, as the saved game says it */
const ifStoppedBy = (r: Room, by: string) => rankedSeats({ ...r.snapshot('ended_early')!, stoppedBy: by });

describe('ranked rooms', () => {
  it("shows each person's division on their seat; guests and bots have none", () => {
    const r = new Room('RANK');
    const asha = r.addMember('Asha', { ...account('Asha'), rank: { division: 'gold', points: 980 } });
    const ravi = r.addMember('Ravi', account('Ravi'));
    const guest = r.addMember('Guest');
    const { bot } = r.addBot(asha.id, 'Tara');
    const players = r.view(asha.id).players;
    expect(players.find((p) => p.id === asha.id)!.rank).toEqual({ division: 'gold', points: 980 });
    // a logged-in player the server knows no rank for starts at Bronze 0
    expect(players.find((p) => p.id === ravi.id)!.rank).toEqual({ division: 'bronze', points: 0 });
    for (const m of [guest, bot]) expect(players.find((p) => p.id === m.id)!.rank).toBe(null);
  });

  it('every game is ranked once two people with accounts sit, whatever the game; the view says so to everyone', () => {
    for (const game of ['bluff', 'crazy7', 'rang', 'ludo', 'nim'] as GameKind[]) {
      const { r, host, people } = lobby(['Asha', 'Ravi'], { game });
      expect(r.ranked, game).toBe(true);
      const watcher = r.addMember('Wani', null, true);
      expect([host, people[1], watcher].map((m) => r.view(m.id).ranked)).toEqual([true, true, true]);
      r.start(host.id);
      expect([r.ranked, r.view(watcher.id).ranked]).toEqual([true, true]);
    }
  });

  it('has no switch: an older app that still sends one changes nothing', () => {
    for (const ranked of [true, false, 'no']) expect(parseConfig({ decks: 1, bluffRule: 'one', ranked })).toEqual(parseConfig({ decks: 1, bluffRule: 'one' }));
    const { r, host } = lobby(['Asha', 'Ravi']);
    r.setConfig(host.id, parseConfig({ decks: 1, bluffRule: 'one', ranked: false }));
    expect(r.ranked).toBe(true);
    expect(r.config).not.toHaveProperty('ranked');
  });

  it('bots and guests may sit and start; a result needs two people with accounts, seated', () => {
    const solo = lobby(['Asha']);
    expect(solo.r.ranked).toBe(false);
    solo.r.addBot(solo.host.id, 'Tara');
    expect(solo.r.ranked).toBe(false);
    solo.r.start(solo.host.id);
    expect(solo.r.phase).toBe('playing');
    expect(solo.r.ranked).toBe(false);
    expect(solo.r.view(solo.host.id).ranked).toBe(false);

    const guest = lobby(['Asha', 'Gita'], { guests: ['Gita'] });
    expect(guest.r.ranked).toBe(false);
    guest.r.start(guest.host.id);
    expect(guest.r.ranked).toBe(false);

    const all = lobby(['Asha', 'Ravi', 'Gita'], { guests: ['Gita'] });
    all.r.addBot(all.host.id, 'Tara');
    expect(all.r.ranked).toBe(true);
    // watching: only one account plays
    all.r.setWatching(all.host.id, all.ids[1], true);
    expect(all.r.ranked).toBe(false);
    all.r.setWatching(all.host.id, all.ids[1], false);
    all.r.start(all.host.id);
    expect(all.r.game!.order).toHaveLength(4);
    expect(all.r.ranked).toBe(true);
    // only the two accounts are rated
    expect(ifStoppedBy(all.r, all.host.id).map((s) => s.userId)).toEqual(['user-Asha', 'user-Ravi']);
  });

  it('partners alone against bots are not ranked, in 2 vs 2 and with Pair up', () => {
    // 2 vs 2: seats 1 and 3 are one team, 2 and 4 the other
    const teams = lobby(['Asha', 'Ravi'], { teams: true });
    expect(teams.r.ranked).toBe(true);
    teams.r.moveToSlot(teams.ids[1], 2);
    expect(teams.r.ranked).toBe(false);
    for (const name of ['Tara', 'Raju']) teams.r.addBot(teams.host.id, name);
    teams.r.start(teams.host.id);
    expect(teams.r.game!.teams!.some((t) => teams.ids.every((id) => t.includes(id)))).toBe(true);
    expect(teams.r.ranked).toBe(false);

    const pairs = lobby(['Asha', 'Ravi'], { game: 'nim', pairs: true });
    expect(pairs.r.ranked).toBe(true);
    // the bot sits with Asha, who then moves over to Ravi
    const { bot } = pairs.r.addBot(pairs.host.id, 'Tara');
    expect(pairs.r.view(pairs.host.id).sides).toEqual([[pairs.ids[0], bot.id], [pairs.ids[1]]]);
    expect(pairs.r.ranked).toBe(true);
    pairs.r.moveToSide(pairs.host.id, 1);
    expect(pairs.r.ranked).toBe(false);
    pairs.r.start(pairs.host.id);
    expect([pairs.r.ranked, pairs.r.stopCostsRank(pairs.host.id)]).toEqual([false, false]);
  });

  it('someone who left still counts, someone removed does not', () => {
    const { r, host, ids } = lobby(['Asha', 'Ravi', 'Meena']);
    r.start(host.id);
    r.removeMember(ids[1]);
    r.removeMember(ids[2]);
    expect(r.phase).toBe('over');
    expect(r.ranked).toBe(true);
    const rated = rankedSeats(r.snapshot('finished')!);
    expect(rated.map((s) => s.userId).sort()).toEqual(['user-Asha', 'user-Meena', 'user-Ravi']);
    expect(rated.find((s) => s.memberId === ids[0])).toMatchObject({ rank: 1, won: true });
    expect(new Set(rated.filter((s) => s.memberId !== ids[0]).map((s) => s.rank)).size).toBe(1);

    const other = lobby(['Asha', 'Ravi']);
    other.r.start(other.host.id);
    other.r.adminRemove(other.ids[1]);
    expect(other.r.ranked).toBe(false);
    expect(rankedSeats(other.r.snapshot('finished')!)).toEqual([]);
  });
});

describe('Stop in a ranked room', () => {
  it('says so while it would put them last: only in a game, and only with somebody else really there', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi', 'Meena']);
    expect(ids.map((id) => r.stopCostsRank(id))).toEqual([false, false, false]);
    expect(r.view(host.id)).not.toHaveProperty('stopCostsRank');
    r.start(host.id);
    expect(ids.map((id) => r.stopCostsRank(id))).toEqual([true, true, true]);
    expect(r.view(host.id).stopCostsRank).toBe(true);
    // both others offline: free to stop
    people[1].socketId = people[2].socketId = null;
    expect(r.stopCostsRank(host.id)).toBe(false);
    expect(r.view(host.id)).not.toHaveProperty('stopCostsRank');
    // Meena is out already: she keeps her place whoever stops, also while offline
    r.game!.places.push(ids[2]);
    r.game!.hands.set(ids[2], []);
    expect(r.stopCostsRank(ids[2])).toBe(false);
    expect(r.stopCostsRank(host.id)).toBe(true);
    // watchers and people who walked out have nothing to lose
    const watcher = r.addMember('Wani', account('Wani'), true);
    expect(r.stopCostsRank(watcher.id)).toBe(false);
    expect(r.stopCostsRank('nobody')).toBe(false);
  });

  it('never against bots, guests or a partner only', () => {
    const bots = lobby(['Asha']);
    bots.r.addBot(bots.host.id, 'Tara');
    bots.r.start(bots.host.id);
    expect(bots.r.stopCostsRank(bots.host.id)).toBe(false);
    const guest = lobby(['Asha', 'Gita'], { guests: ['Gita'] });
    guest.r.start(guest.host.id);
    expect(guest.ids.map((id) => guest.r.stopCostsRank(id))).toEqual([false, false]);
  });

  it('in a real game: the stopper is last, whoever still plays gains, and who had finished keeps the place', () => {
    const { r, host, ids } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    r.start(host.id);
    // Ravi is out first, Kabir has walked out
    r.game!.places.push(ids[1]);
    r.game!.hands.set(ids[1], []);
    r.removeMember(ids[3]);
    const seats = ifStoppedBy(r, host.id);
    const rank = (i: number) => seats.find((s) => s.memberId === ids[i])!.rank;
    expect(rank(1)).toBeLessThan(rank(2));
    expect(rank(2)).toBeLessThan(rank(0));
    expect(rank(3)).toBe(rank(0));
    const by = moved(seats);
    expect(by[ids[1]]).toBeGreaterThan(0);
    expect(by[ids[0]]).toBeLessThan(0);
    // a game an admin or an error ended says nobody stopped it
    expect(rankedSeats(r.snapshot('ended_early')!)).toEqual([]);
  });

  it('2 vs 2 and shared seats: the partner of whoever stops is left out', () => {
    const teams = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], { teams: true });
    teams.r.start(teams.host.id);
    const mate = teams.r.game!.teams!.find((t) => t.includes(teams.host.id))!.find((id) => id !== teams.host.id)!;
    expect(ifStoppedBy(teams.r, teams.host.id).map((s) => s.memberId)).not.toContain(mate);
    expect(ifStoppedBy(teams.r, teams.host.id)).toHaveLength(3);
    const pairs = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], { game: 'nim', pairs: true });
    pairs.r.start(pairs.host.id);
    expect(ifStoppedBy(pairs.r, pairs.ids[0]).map((s) => s.memberId).sort()).toEqual([pairs.ids[0], pairs.ids[1], pairs.ids[3]].sort());
    expect(pairs.ids.map((id) => pairs.r.stopCostsRank(id))).toEqual([true, true, true, true]);
  });

  it('what the room says and what the saved game does always agree, whoever is offline, out, gone, a guest, a bot or a partner', () => {
    const random = mulberry32(11);
    const rand = (n: number) => Math.floor(random() * n);
    const names = ['Asha', 'Ravi', 'Meena', 'Kabir', 'Dev'];
    const seen = { yes: 0, no: 0, ranked: 0, not: 0 };
    for (let i = 0; i < 400; i++) {
      const teams = i % 3 === 1;
      const pairs = i % 3 === 2;
      const n = teams ? 4 : 2 + rand(4);
      const guests = names.filter(() => rand(4) === 0);
      const { r, host, ids } = lobby(names.slice(0, n), { guests, teams, pairs, ...(pairs && { game: 'nim' }) });
      if (!teams && n < 5 && rand(2) === 0) r.addBot(host.id, 'Tara');
      r.start(host.id);
      for (const id of ids) {
        const what = rand(6);
        if (what === 0) r.members.find((m) => m.id === id)!.socketId = null;
        if (what === 1 && r.phase === 'playing') r.removeMember(id);
        // out of cards: a place of their own
        if (what === 2 && r.phase === 'playing' && !teams && !pairs && r.game!.order.filter((x) => r.game!.hand(x).length > 0).length > 2) {
          r.game!.places.push(id);
          r.game!.hands.set(id, []);
        }
      }
      if (r.phase !== 'playing') continue;
      const about = `game ${i}: ${JSON.stringify(r.snapshot('ended_early')!.players.map(({ memberId, userId, place, team, side, left, offline }) => ({ memberId, userId, place, team, side, left, offline })))}`;
      expect(r.ranked, about).toBe(rankedSeats(r.snapshot('finished')!).length > 0);
      seen[r.ranked ? 'ranked' : 'not']++;
      for (const m of r.members.filter((x) => !x.bot)) {
        const mine = ifStoppedBy(r, m.id).find((s) => s.memberId === m.id);
        const costs = !!mine && !mine.safe && (teams || r.table!.placeOf(r.seatOf(m.id)) === null);
        expect(r.stopCostsRank(m.id), `${m.id} in ${about}`).toBe(costs);
        seen[costs ? 'yes' : 'no']++;
      }
    }
    // both answers came up often enough to mean something
    for (const [k, times] of Object.entries(seen)) expect(times, k).toBeGreaterThan(30);
  });
});

describe("the host's Remove in a ranked game", () => {
  const LATE = RANK_KICK_WAIT_MS;
  /** nobody has moved for this long */
  const idle = (r: Room, ms: number) => (r.movedAt = new Date(Date.now() - ms));

  it('is refused while the game moves on, so nobody dodges a loss', () => {
    const { r, host, ids } = lobby(['Asha', 'Ravi', 'Meena']);
    // the lobby: anyone may go
    const late = r.addMember('Dev', account('Dev'));
    expect(r.hostKick(host.id, late.id).kicked).toBe(late);
    r.start(host.id);
    for (const turn of ids) {
      r.game!.turnId = turn;
      expect(() => r.hostKick(host.id, ids[1])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    }
    expect(() => r.hostKick(ids[1], ids[2])).toThrow('Only the host');
    // a watcher may always go
    const watcher = r.addMember('Wani', null, true);
    expect(r.hostKick(host.id, watcher.id).kicked).toBe(watcher);
  });

  it('is refused when a phone drops: a losing host would cancel the game that way, and the seat forfeits by itself', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi']);
    r.start(host.id);
    r.game!.turnId = ids[1];
    people[1].socketId = null;
    expect(() => r.hostKick(host.id, ids[1])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    expect(r.phase).toBe('playing');
    // back in time: nothing happened to them
    expect(r.game!.kicked.size + r.game!.forfeited.size).toBe(0);
  });

  it('a removed player is not rated, and nobody loses rank to them', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi', 'Meena']);
    r.start(host.id);
    r.game!.turnId = ids[1];
    idle(r, LATE);
    expect(r.hostKick(host.id, ids[1]).kicked).toBe(people[1]);
    expect(r.game!.kicked.has(ids[1])).toBe(true);
    expect(r.phase).toBe('playing');
    expect(ifStoppedBy(r, host.id).map((s) => s.memberId)).toEqual([ids[0], ids[2]]);
  });

  it('is allowed once nobody has moved for 2 minutes, on their own turn only', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi', 'Meena']);
    r.start(host.id);
    r.game!.turnId = ids[1];
    idle(r, LATE - 5_000);
    expect(() => r.hostKick(host.id, ids[1])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    idle(r, LATE);
    // it is Ravi who holds the game up, not Meena
    expect(() => r.hostKick(host.id, ids[2])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    r.game!.turnId = host.id;
    expect(() => r.hostKick(host.id, ids[1])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    r.game!.turnId = ids[1];
    expect(r.hostKick(host.id, ids[1]).kicked).toBe(people[1]);
    // a new game starts the wait again
    r.backToLobby(host.id);
    idle(r, LATE);
    r.start(host.id);
    r.game!.turnId = ids[2];
    expect(() => r.hostKick(host.id, ids[2])).toThrow(VOTE_ERROR_TEXT.rankedKick);
  });

  it('counts a game where everyone moves at once as nobody\'s turn', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi', 'Meena'], { game: 'bandar' });
    r.start(host.id);
    expect(r.table!.turnId).toBe(null);
    expect(() => r.hostKick(host.id, ids[1])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    idle(r, LATE);
    expect(r.hostKick(host.id, ids[1]).kicked).toBe(people[1]);
  });

  it("nobody is removed while their last cards can still be called, by the host or by a vote: that would void a win", () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir']);
    r.start(host.id);
    const g = r.game!;
    g.turnId = ids[1];
    g.hands.set(ids[1], g.hand(ids[1]).slice(0, 1));
    const last = g.hand(ids[1])[0];
    g.play(ids[1], [last.id], last.rank);
    expect(g.goingOut()).toBe(ids[1]);
    // gone offline and nobody moving: still not a reason
    people[1].socketId = null;
    idle(r, LATE);
    expect(() => r.hostKick(host.id, ids[1])).toThrow(VOTE_ERROR_TEXT.lastCards);
    expect(() => r.startVote(ids[2], ids[1], 0)).toThrow(VOTE_ERROR_TEXT.lastCards);
    // the cards stand: they are out first, and keep that place when they are removed now
    for (const id of [ids[2], ids[3], ids[0]]) g.pass(id);
    expect(g.places).toEqual([ids[1]]);
    expect(r.hostKick(host.id, ids[1]).kicked).toBe(people[1]);
    const seats = ifStoppedBy(r, host.id);
    expect(Math.min(...seats.map((s) => s.rank))).toBe(seats.find((s) => s.memberId === ids[1])!.rank);
    expect(moved(seats)[ids[1]]).toBeGreaterThan(0);
  });

  it('a shared seat holds the game up on its own turn only', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'], { game: 'nim', pairs: true });
    r.start(host.id);
    const seat = r.seatOf(ids[3]);
    expect(seat).toBe(ids[1]);
    const g = r.table as unknown as { turnId: string };
    idle(r, LATE);
    g.turnId = ids[0];
    expect(() => r.hostKick(host.id, ids[3])).toThrow(VOTE_ERROR_TEXT.rankedKick);
    g.turnId = seat;
    expect(r.hostKick(host.id, ids[3]).kicked).toBe(people[3]);
  });

  it('stays free where no rank is at stake: a guest, or friends on one side', () => {
    const { r, host, people, ids } = lobby(['Asha', 'Gita'], { guests: ['Gita'] });
    r.start(host.id);
    expect(r.hostKick(host.id, ids[1]).kicked).toBe(people[1]);
  });

  it('a passed vote removes them with nothing lost or won, not as a walk-out', () => {
    for (const guests of [[], ['Asha', 'Ravi', 'Meena']]) {
      const { r, host, ids } = lobby(['Asha', 'Ravi', 'Meena'], { guests });
      r.start(host.id);
      r.startVote(ids[1], ids[2], 0);
      expect(r.settleVote(0)).toMatchObject({ outcome: 'approve' });
      r.approveVote(host.id, true, 1);
      const ranked = guests.length === 0;
      expect(r.voteOut(ids[2]).forfeit).toBe(!ranked);
      expect([r.game!.kicked.has(ids[2]), r.game!.forfeited.has(ids[2])]).toEqual([ranked, !ranked]);
      expect(r.phase).toBe('playing');
      if (ranked) expect(ifStoppedBy(r, host.id).map((s) => s.memberId)).toEqual([ids[0], ids[1]]);
    }
  });
});

describe('every game, played to the end by people with accounts', () => {
  afterEach(() => vi.restoreAllMocks());

  /** a room with this game on; the bots' own brains choose every move, the people only sit there. next plays one step and moves the clock on */
  function table(kind: GameKind, n: number) {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { r, host } = lobby(['Asha', 'Ravi', 'Meena', 'Kabir'].slice(0, n), { game: kind });
    const mod = maybeModule(kind);
    if (mod) {
      // games where everyone moves at once play their bots inside their own steps
      const create = mod.create.bind(mod);
      vi.spyOn(mod, 'create').mockImplementation((order, config, rand) => create(order, config, rand, [...order]));
    }
    r.start(host.id);
    const rand = mulberry32(7);
    let steps = 0;
    const next = () => {
      steps++;
      if (!mod) return void step(r, rand);
      const g = r.plugged!;
      const auto = mod.auto(g);
      now += Math.max(1, auto?.delayMs ?? 500);
      if (auto) return void auto.run();
      const id = g.turnId!;
      if (kind !== 'chess') return void mod.move(g, id, mod.botMove(g, id, 'normal', rand));
      const c = g as unknown as ChessTable;
      mod.move(g, id, { type: 'move', uci: thinkMove({ variant: c.variant, initialFen: c.initialFen, moves: [...c.uci], level: 1, maxMs: 5, seed: steps }), ply: c.uci.length });
    };
    return { r, next, steps: () => steps };
  }

  /** what a player reads about Stop and what stopping really does agree, and it never costs anyone but the stopper */
  function checkStop(r: Room, what: string) {
    for (const by of r.table!.order) {
      const seats = ifStoppedBy(r, by);
      const change = moved(seats);
      const mine = seats.find((s) => s.memberId === by);
      expect(r.stopCostsRank(by), what).toBe(!!mine && Math.max(...seats.map((s) => s.rank)) === mine.rank && change[by] !== null && change[by]! < 0 && r.table!.placeOf(by) === null);
      for (const s of seats) if (s.memberId !== by && r.table!.placeOf(s.memberId) === null) expect(change[s.memberId] ?? 0, `${what}: ${s.memberId}`).toBeGreaterThanOrEqual(0);
    }
  }

  it.each(GAME_CATALOG.map((g) => [g.name, g] as const))('%s: the finishing order is the rank order, winners first', (_, info) => {
    const most = info.kind === 'domineering' ? 2 : Math.min(4, info.maxPlayers);
    for (const n of new Set([Math.max(2, info.minPlayers), most])) {
      const { r, next, steps } = table(info.kind, n);
      while (!r.table!.over) {
        // now and then: what would stopping do here?
        if ([0, 1, 3, 10, 30, 100, 300].includes(steps())) checkStop(r, `${info.name}, ${n} players, step ${steps()}`);
        next();
        if (steps() > 60_000) throw new Error(`${info.name} did not end`);
      }
      const g = r.table!;
      expect(g.aborted).toBe(false);
      const seats = rankedSeats(r.snapshot('finished')!);
      expect(seats.map((s) => s.memberId)).toEqual(g.order);
      const winners = g.winners();
      const rank = new Map(seats.map((s) => [s.memberId, s.rank]));
      for (const s of seats) {
        expect(s.won).toBe(winners.includes(s.memberId));
        expect(s.rank === 1).toBe(s.won);
      }
      for (const a of g.order) for (const b of g.order) {
        const sameTeam = g.teams?.some((t) => t.includes(a) && t.includes(b));
        if (sameTeam) expect(rank.get(a)).toBe(rank.get(b));
        else if (!g.teams) expect(Math.sign(rank.get(a)! - rank.get(b)!), `${info.name}: ${g.order.map((id) => g.placeOf(id))}`).toBe(Math.sign(g.placeOf(a)! - g.placeOf(b)!));
      }
      vi.restoreAllMocks();
    }
  }, 60_000);
});

describe.skipIf(!MONGO)('ranked (MongoDB)', () => {
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let raw: MongoClient;
  let users: Collection<UserDoc>;

  beforeAll(async () => {
    store = await createStore(
      MONGO!,
      { db: DB, users: 'users', sessions: 'sessions', games: 'games', audit: 'audit_log', friends: 'friends', settings: 'settings' },
      { defaultCoins: 1000, sessionTtlDays: 30 },
    );
    server = createBluffServer({ store, adminApiKey: ADMIN_KEY, authAttempts: 1000 });
    raw = new MongoClient(MONGO!);
    await raw.connect();
    users = raw.db(DB).collection<UserDoc>('users');
  });

  afterAll(async () => {
    server.close();
    await raw.db(DB).dropDatabase();
    await raw.close();
    await store.close();
  });

  const api = () => request(server.app);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  let made = 0;
  async function account(username = `rk_${++made}`) {
    const res = await api().post('/api/auth/register').send({ username, password: 'secret-pass-1' });
    expect(res.status).toBe(201);
    const user = res.body.user as PublicUser;
    // everyone starts at Bronze 0
    expect(user.rank).toMatchObject({ points: 0, division: 'bronze', games: 0 });
    return { id: user.id, oid: new ObjectId(user.id), token: res.body.token as string, username };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  const rankDoc = async (a: Account) => (await users.findOne({ _id: a.oid }))!.ranked;
  const myRank = async (a: Account) => ((await api().get('/api/me').set(bearer(a.token))).body.user as PublicUser).rank;
  const cardRank = async (viewer: Account, of: Account) => (await api().get(`/api/players/${of.username}`).set(bearer(viewer.token))).body.profile.rank;
  /** a standing for the season now on */
  const setRank = (a: Account, over: Partial<RankedDoc>) =>
    users.updateOne({ _id: a.oid }, { $set: { ranked: standing({ season: store.settings.rankedSeason, day: istDay(), ...over }) } });

  const CONFIG: GameConfig = parseConfig({ decks: 1, bluffRule: 'one' });
  const zero = { bluffs: 0, caught: 0, goodCalls: 0, wrongCalls: 0, pickedUp: 0, plays: 0, chances: 0 };
  type Seat = Partial<GameRecordPlayer> & { memberId: string };
  /** a saved game's results by member id */
  async function play(seats: Seat[], opts: { seconds?: number; stoppedBy?: string | null; game?: GameKind; teams?: boolean } = {}) {
    const record: GameRecord = {
      roomCode: 'RANK',
      config: { ...CONFIG, game: opts.game ?? 'bluff', teams: opts.teams ?? false },
      // stoppedBy null: ended by an admin or an error
      status: opts.stoppedBy === undefined ? 'finished' : 'ended_early',
      ...(opts.stoppedBy && { stoppedBy: opts.stoppedBy }),
      startedAt: new Date(Date.now() - (opts.seconds ?? 90) * 1000),
      endedAt: new Date(),
      players: seats.map((s) => ({
        userId: null, name: s.memberId, place: null, loser: false, kicked: false, won: false, bot: false, secret: null, ...s,
        stats: { ...zero, ...s.stats },
      })),
      awards: [],
      bets: [],
      catches: [],
    };
    return new Map((await store.games.save(record)).map((r) => [r.playerId, r] as [string, CoinResult]));
  }
  /** a two-player game: a wins, b loses */
  const duel = (a: Account, b: Account) =>
    play([
      { memberId: 'a', userId: a.id, won: true, place: 1 },
      { memberId: 'b', userId: b.id, loser: true },
    ]);

  it('rates a finished game and shows the new rank in the results, PublicUser and player cards', async () => {
    const [ana, bo, cy] = [await account(), await account(), await account()];
    const res = await duel(ana, bo);
    expect(res.get('a')!.rank).toEqual({ before: 0, after: 105, division: 'bronze', held: null });
    // a loss from 0 is held by the Bronze floor
    expect(res.get('b')!.rank).toEqual({ before: 0, after: 0, division: 'bronze', held: 'floor' });
    const doc = (await rankDoc(ana))!;
    expect(doc).toMatchObject({ season: 1, points: 105, floor: 0, games: 1, wins: 1, day: istDay(), today: 105 });
    expect(doc.mu).toBeGreaterThan(27.6);
    expect(doc.sigma).toBeLessThan(DEFAULT_RATING.sigma);
    expect(await rankDoc(bo)).toMatchObject({ points: 0, games: 1, wins: 0, today: 0 });
    expect(doc.mu + (await rankDoc(bo))!.mu).toBeCloseTo(50, 9);

    expect(await myRank(ana)).toMatchObject({ season: 1, points: 105, division: 'bronze', floor: 0, games: 1, wins: 1, today: 105, history: [] });
    expect(await cardRank(cy, ana)).toEqual({ division: 'bronze', points: 105 });
    expect(await cardRank(ana, bo)).toEqual({ division: 'bronze', points: 0 });
    // no ranked game yet: Bronze 0
    expect(await myRank(cy)).toMatchObject({ points: 0, division: 'bronze', games: 0 });
    expect(await cardRank(ana, cy)).toEqual({ division: 'bronze', points: 0 });
  });

  it('orders players by where they finished; kicked players and guests are not rated', async () => {
    const [cy, di, ed, fa] = [await account(), await account(), await account(), await account()];
    const res = await play([
      { memberId: 'cy', userId: cy.id, won: true, place: 1 },
      { memberId: 'di', userId: di.id, place: 2 },
      { memberId: 'ed', userId: ed.id, loser: true },
      { memberId: 'fa', userId: fa.id, kicked: true },
      { memberId: 'guest' },
    ]);
    const [c, d, e] = ['cy', 'di', 'ed'].map((m) => res.get(m)!.rank!);
    expect(c.after).toBeGreaterThan(d.after);
    expect(d.after).toBeGreaterThan(0);
    expect(e).toMatchObject({ after: 0, held: 'floor' });
    expect(res.get('fa')!.rank).toBe(null);
    expect(res.get('guest')!.rank).toBe(null);
    expect(await rankDoc(fa)).toBeUndefined();
  });

  it('rates 2v2 as the winning pair against the losing pair', async () => {
    const [ga, gb, gc, gd] = [await account(), await account(), await account(), await account()];
    for (const a of [ga, gb, gc, gd]) await setRank(a, { points: 500, floor: 300 });
    const res = await play(
      [
        { memberId: 'ga', userId: ga.id, team: 0, won: true, place: 4 },
        { memberId: 'gc', userId: gc.id, team: 1, loser: true },
        { memberId: 'gb', userId: gb.id, team: 0, won: true, place: 1 },
        { memberId: 'gd', userId: gd.id, team: 1, place: 2 },
      ],
      { teams: true },
    );
    const [a, b, c, d] = ['ga', 'gb', 'gc', 'gd'].map((m) => res.get(m)!.rank!);
    // partners move together, whoever went out first
    expect(a.after).toBeGreaterThan(500);
    expect(b.after).toBe(a.after);
    expect(c.after).toBeLessThan(500);
    expect(d.after).toBe(c.after);
  });

  it('every one of the games moves rank points, cups and free tables alike', async () => {
    const [gi, ha] = [await account(), await account()];
    for (const { kind, name } of GAME_CATALOG) {
      const res = await play([{ memberId: 'gi', userId: gi.id, won: true, place: 1 }, { memberId: 'ha', userId: ha.id, loser: true, place: 2 }], { game: kind });
      const rank = res.get('gi')!.rank!;
      expect(rank.after, name).toBeGreaterThan(rank.before);
      expect(res.get('ha')!.rank, name).not.toBe(null);
    }
    expect(await rankDoc(gi)).toMatchObject({ games: GAME_CATALOG.length, wins: GAME_CATALOG.length });
    expect(await rankDoc(ha)).toMatchObject({ games: GAME_CATALOG.length, wins: 0 });
  }, 30_000);

  it('moves nothing in a game under 15 s, or without two people with accounts', async () => {
    const [gi, ha] = [await account(), await account()];
    const win = { memberId: 'gi', userId: gi.id, won: true, place: 1 };
    for (const res of [
      await play([win, { memberId: 'ha', userId: ha.id, loser: true }], { seconds: 14 }),
      await play([win, { memberId: 'bot', bot: true, loser: true }]),
      await play([win, { memberId: 'guest', loser: true }], { game: 'ludo' }),
      await play([win, { memberId: 'ha', userId: ha.id, kicked: true }], { game: 'rang' }),
    ]) {
      expect(res.get('gi')!.rank).toBe(null);
    }
    expect(await rankDoc(gi)).toBeUndefined();
    expect(await rankDoc(ha)).toBeUndefined();
    // 15 s is enough
    expect((await play([win, { memberId: 'ha', userId: ha.id, loser: true }], { seconds: 15 })).get('gi')!.rank!.after).toBeGreaterThan(0);
  });

  it('a stopped game: from 15 s on whoever stopped it goes down and the rest go up; no coins, no wins, nothing finished', async () => {
    const [st, pa, qa] = [await account(), await account(), await account()];
    for (const a of [st, pa, qa]) await setRank(a, { points: 500, floor: 300 });
    const table = [{ memberId: 'st', userId: st.id }, { memberId: 'pa', userId: pa.id }, { memberId: 'qa', userId: qa.id }];
    // stopped before 15 s with no coins in it: not kept at all, so nothing comes back
    expect((await play(table, { seconds: 14, stoppedBy: 'st', game: 'ludo' })).size).toBe(0);
    const none = await play(table, { seconds: 90, stoppedBy: null, game: 'ludo' });
    expect(table.map((t) => none.get(t.memberId)!.rank)).toEqual([null, null, null]);
    expect(await rankDoc(st)).toMatchObject({ points: 500, games: 0 });
    const res = await play(table, { seconds: 15, stoppedBy: 'st', game: 'ludo' });
    expect(res.get('st')!.rank!.after).toBeLessThan(500);
    expect(res.get('pa')!.rank!.after).toBeGreaterThan(500);
    expect(res.get('qa')!.rank!.after).toBe(res.get('pa')!.rank!.after);
    expect([...res.values()].map((r) => [r.change, r.bonus])).toEqual([[0, 0], [0, 0], [0, 0]]);
    expect(await rankDoc(pa)).toMatchObject({ games: 1, wins: 0 });
    expect(await myRank(st)).toMatchObject({ games: 1, wins: 0, points: res.get('st')!.rank!.after });
  });

  /** seats for store.ranked.rate: the first wins, the second loses */
  const seats = (winner: Account, loser: Account) => [
    { memberId: winner.username, userId: winner.id, won: true, rank: 1, side: winner.username },
    { memberId: loser.username, userId: loser.id, won: false, rank: 2, side: loser.username },
  ];

  it('has no daily limit: a long night of wins keeps climbing, and losses keep counting', async () => {
    const [ia, jo] = [await account(), await account()];
    await setRank(jo, { points: 1000, floor: 700, day: istDay(THU) });
    let res = await store.ranked.rate(seats(ia, jo), THU);
    expect(res.get(ia.username)).toEqual({ before: 0, after: 105, division: 'bronze', held: null });
    const jo1 = res.get(jo.username)!;
    expect(jo1).toMatchObject({ before: 1000, division: 'gold', held: null });
    expect(jo1.after).toBeLessThan(1000);
    for (let i = 0; i < 4; i++) res = await store.ranked.rate(seats(ia, jo), THU);
    // well past the old 150 a day, nothing held
    const ia5 = res.get(ia.username)!;
    expect(ia5.held).toBe(null);
    expect(ia5.after).toBeGreaterThan(300);
    expect(res.get(jo.username)!.after).toBeLessThan(jo1.after);
    expect(rankViewOf(await rankDoc(ia), store.settings.rankedSeason, THU)).toMatchObject({ points: ia5.after, today: ia5.after, games: 5, wins: 5 });
    // Friday: today starts again at 0
    res = await store.ranked.rate(seats(ia, jo), FRI);
    expect(await rankDoc(ia)).toMatchObject({ day: istDay(FRI), today: res.get(ia.username)!.after - ia5.after, games: 6 });
  });

  it('keeps showing a division within 50 points of its start, then drops it', async () => {
    const [ka, lu] = [await account(), await account()];
    await setRank(ka, { points: 705, floor: 700, games: 12, wins: 6 });
    let res = await duel(lu, ka);
    // the points really drop under 700; Gold stays on show
    expect(res.get('b')!.rank).toEqual({ before: 705, after: 670, division: 'gold', held: 'grace' });
    expect(await rankDoc(ka)).toMatchObject({ points: 670, floor: 700, games: 13, wins: 6 });
    expect(await myRank(ka)).toMatchObject({ points: 670, division: 'gold', floor: 700, today: -35 });
    expect(await cardRank(lu, ka)).toEqual({ division: 'gold', points: 670 });
    // under 650: Silver
    res = await duel(lu, ka);
    expect(res.get('b')!.rank).toMatchObject({ before: 670, division: 'silver', held: null });
    expect(res.get('b')!.rank!.after).toBeLessThan(650);
    expect(await myRank(ka)).toMatchObject({ division: 'silver', floor: 300 });
  });

  /** runs fn the first time the ranked service writes a user, just before that write */
  async function beforeFirstWrite<T>(fn: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
    const col = (store.ranked as unknown as { cols: Collections }).cols.users as unknown as { updateOne: (...args: unknown[]) => Promise<unknown> };
    const original = col.updateOne;
    let done = false;
    col.updateOne = async (...args: unknown[]) => {
      if (!done) {
        done = true;
        await fn();
      }
      return original.apply(col, args);
    };
    try {
      return await run();
    } finally {
      col.updateOne = original;
    }
  }

  it('keeps every write when games land together, and builds on a standing that changed since it was read', async () => {
    const [ma, ne] = [await account(), await account()];
    await Promise.all([store.ranked.rate(seats(ma, ne)), store.ranked.rate(seats(ma, ne))]);
    expect(await rankDoc(ma)).toMatchObject({ games: 2, wins: 2 });
    expect(await rankDoc(ne)).toMatchObject({ games: 2, wins: 0 });
    // another game lands between the read and the write: the write loses, reads again and builds on it
    const res = await beforeFirstWrite(
      () => users.updateOne({ _id: ma.oid }, { $set: { 'ranked.games': 7, 'ranked.points': 500, 'ranked.floor': 300, 'ranked.today': 0 } }),
      () => store.ranked.rate(seats(ma, ne)),
    );
    expect(res.get(ma.username)).toMatchObject({ before: 500, held: null });
    expect(await rankDoc(ma)).toMatchObject({ games: 8, wins: 3 });
    expect((await rankDoc(ma))!.points).toBeGreaterThan(500);
  });

  it('lets an admin book a new season 7 days out; it starts by itself and each player moves into it 1.5 divisions lower', async () => {
    const [boss, oli, pia, qi] = [await account('rk_boss'), await account(), await account(), await account()];
    const season = store.settings.rankedSeason;
    // admins only
    expect((await api().post('/api/admin/ranked/season')).status).toBe(401);
    expect((await api().post('/api/admin/ranked/season').set(bearer(boss.token))).status).toBe(403);
    await api().post('/api/admin/make-admin').set('X-Admin-Key', ADMIN_KEY).send({ username: boss.username });

    // booked, not started: the season now on carries on for 7 days
    const asked = Date.now();
    const booked = await api().post('/api/admin/ranked/season').set(bearer(boss.token)).send({ from: season });
    expect(booked.status).toBe(200);
    expect(booked.body.season).toBe(season);
    const at = new Date(booked.body.nextSeasonAt as string);
    expect(at.getTime() - asked).toBeGreaterThan(7 * 86_400_000 - 60_000);
    expect(at.getTime() - asked).toBeLessThan(7 * 86_400_000 + 60_000);
    expect(store.settings.rankedSeason).toBe(season);
    expect((await api().get('/api/admin/settings').set(bearer(boss.token))).body.settings).toMatchObject({ rankedSeason: season, nextSeasonAt: at.toISOString() });
    expect(await myRank(oli)).toMatchObject({ season, nextAt: at.toISOString() });
    const seasons = raw.db(DB).collection('ranked_seasons');
    expect(await seasons.findOne({ _id: (season + 1) as never })).toMatchObject({ startsAt: at, endsAt: null, scheduledBy: boss.oid });
    let history = (await api().get(`/api/admin/users/${boss.id}/history`).set(bearer(boss.token))).body.history as AuditEntry[];
    expect(history[0]).toMatchObject({ action: 'settings', by: boss.username, detail: `Ranked season ${season + 1} booked to start on ${at.toISOString().slice(0, 10)}` });
    // one booking at a time; a stale screen can't book one either
    expect((await api().post('/api/admin/ranked/season').set(bearer(boss.token))).status).toBe(409);
    expect((await api().post('/api/admin/ranked/season').set(bearer(boss.token)).send({ from: season - 1 })).status).toBe(409);

    // called off, then booked again
    expect((await api().post('/api/admin/ranked/season/cancel').set(bearer(boss.token))).status).toBe(204);
    expect(store.settings.nextSeasonAt).toBe(null);
    expect(await seasons.findOne({ _id: (season + 1) as never })).toBe(null);
    history = (await api().get(`/api/admin/users/${boss.id}/history`).set(bearer(boss.token))).body.history as AuditEntry[];
    expect(history[0]).toMatchObject({ detail: `Ranked season ${season + 1} called off` });
    expect((await api().post('/api/admin/ranked/season/cancel').set(bearer(boss.token))).status).toBe(409);
    const again = await api().post('/api/admin/ranked/season').set(bearer(boss.token));
    const start = new Date(again.body.nextSeasonAt as string);

    // standings in the season now on
    await duel(oli, pia);
    await setRank(pia, { points: 750, floor: 700, games: 6, wins: 4 });
    await setRank(qi, { points: 1900, floor: 1800, games: 20, wins: 12 });

    // nothing happens before its time; then it starts in one go
    expect(await store.ranked.startDueSeason(new Date(start.getTime() - 1000))).toBe(null);
    expect(await store.ranked.startDueSeason(start)).toBe(season + 1);
    expect(store.settings.rankedSeason).toBe(season + 1);
    expect(store.settings.nextSeasonAt).toBe(null);
    expect(await store.ranked.startDueSeason(new Date(start.getTime() + 1000))).toBe(null);
    expect(await seasons.findOne({ _id: season as never })).toMatchObject({ endsAt: start });
    expect(await seasons.findOne({ _id: (season + 1) as never })).toMatchObject({ startsAt: start, endsAt: null });

    // opening the app moves Pia into the new season: Gold 750 drops to Bronze 180, and last season goes into the history
    const piaRank = await myRank(pia);
    expect(piaRank).toMatchObject({ season: season + 1, points: 180, division: 'bronze', games: 0, wins: 0 });
    expect(piaRank!.history).toEqual([{ season, division: 'gold', points: 750, games: 6, wins: 4 }]);
    expect(await rankDoc(pia)).toMatchObject({ season: season + 1, points: 180, games: 0 });
    expect((await users.findOne({ _id: pia.oid }))!.rankHistory).toEqual([{ season, division: 'gold', points: 750, games: 6, wins: 4 }]);
    // opening it again changes nothing
    expect((await myRank(pia))!.history).toHaveLength(1);
    // Qi hasn't opened the app: their card already shows where the new season puts them, and last season
    expect(await cardRank(pia, qi)).toEqual({ division: 'gold', points: 1021 });
    const card = (await api().get(`/api/players/${qi.username}`).set(bearer(pia.token))).body.profile;
    expect(card.seasons).toEqual([{ season, division: 'diamond', points: 1900, games: 20, wins: 12 }]);
    // Qi's first game of the new season moves them in too, from 1021
    const res = await duel(qi, oli);
    expect(res.get('a')!.rank).toMatchObject({ before: 1021, division: 'gold' });
    expect(await rankDoc(qi)).toMatchObject({ season: season + 1, games: 1, wins: 1 });
    expect((await users.findOne({ _id: qi.oid }))!.rankHistory).toEqual([{ season, division: 'diamond', points: 1900, games: 20, wins: 12 }]);
    expect((await myRank(oli))!.history).toEqual([{ season, division: 'bronze', points: 105, games: 1, wins: 1 }]);

    // a game read before the next season starts belongs to the old one: it never writes over a standing of the new season
    await api().post('/api/admin/ranked/season').set(bearer(boss.token));
    const res2 = await beforeFirstWrite(async () => {
      await store.ranked.startDueSeason(new Date(Date.now() + 8 * 86_400_000));
      await users.updateOne({ _id: pia.oid }, { $set: { ranked: standing({ season: season + 2, points: 40, games: 1, wins: 1, day: istDay(), today: 40 }) } });
    }, () => store.ranked.rate(seats(pia, oli)));
    expect(res2.get(pia.username)).toBeUndefined();
    expect(await rankDoc(pia)).toMatchObject({ season: season + 2, points: 40, games: 1, wins: 1 });
    const settings = await raw.db(DB).collection('settings').findOne({ _id: 'app' as never });
    expect(settings).toMatchObject({ rankedSeason: season + 2, guestsAllowed: true, nextSeasonAt: null });
  });
});

describe.skipIf(!MONGO)('ranked over sockets (MongoDB)', () => {
  const SOCKET_DB = `${DB}_sockets`;
  let store: Store;
  let server: ReturnType<typeof createBluffServer>;
  let url = '';
  let raw: MongoClient;
  let users: Collection<UserDoc>;
  type Heard = Player & { notes: string[] };
  const everyone: Heard[] = [];

  beforeAll(async () => {
    ({ store, server, url } = await startServer(SOCKET_DB));
    raw = new MongoClient(MONGO!);
    await raw.connect();
    users = raw.db(SOCKET_DB).collection<UserDoc>('users');
  }, 60_000);

  afterAll(async () => {
    for (const p of everyone) p.socket.disconnect();
    server?.close();
    await store?.close();
    await raw?.close();
    await dropDb(SOCKET_DB);
  }, 60_000);

  /** someone with an account and 500 rank points, and what the room tells them */
  async function join(name: string): Promise<Heard> {
    const p = await joined(url, server.app, `rs_${everyone.length + 1}`, name, ['gomoku', 'chess'], { ready: false });
    const heard: Heard = Object.assign(p, { notes: [] as string[] });
    p.socket.on('announce', (a: Announcement) => heard.notes.push(a.text));
    await users.updateOne({ _id: new ObjectId(p.id) }, { $set: { ranked: standing({ season: store.settings.rankedSeason, points: 500, floor: 300, day: istDay() }) } });
    everyone.push(heard);
    return heard;
  }
  const pointsOf = async (p: Player) => (await users.findOne({ _id: new ObjectId(p.id) }))!.ranked!.points;
  const chessOf = (p: Player) => (p.state!.plugged as { chess: ChessView }).chess;
  /** these people in a new room with this game on; the first hosts */
  async function started(people: Player[], config: object): Promise<Room> {
    const { code } = await send(people[0], 'room:create', { name: people[0].name });
    for (const p of people.slice(1)) expect((await send(p, 'room:join', { code, name: p.name })).error).toBeUndefined();
    expect(await send(people[0], 'room:config', { decks: 1, bluffRule: 'one', ...config })).toEqual({ ok: true });
    await start(people);
    return server.rooms.get(code!);
  }
  async function start(people: Player[]) {
    expect(await send(people[0], 'room:start')).toEqual({ ok: true });
    await until(() => people.every((p) => p.state?.phase === 'playing'), 4000, 'the game');
  }
  const saved = async (code: string, n: number) => {
    for (let i = 0; i < 400 && (await raw.db(SOCKET_DB).collection('games').countDocuments({ roomCode: code })) < n; i++) await wait(10);
  };

  it('Stop without a stake: nothing moves in the first 15 s; after that the lobby hears whose rank points moved, and the seats show them', async () => {
    const people = [await join('Asha'), await join('Ravi'), await join('Meena')];
    const [asha, ravi] = people;
    const room = await started(people, { game: 'gomoku' });
    for (const p of people) expect(p.state).toMatchObject({ ranked: true, stopCostsRank: true, strict: false, stopEndsAll: false });
    expect(await send(asha, 'room:lobby')).toEqual({ ok: true });
    await saved(room.code, 1);
    await wait(100);
    expect(ravi.notes.some((t) => t.startsWith('Asha stopped the game'))).toBe(true);
    expect(ravi.notes.some((t) => t.startsWith('🏅'))).toBe(false);
    expect(await Promise.all(people.map(pointsOf))).toEqual([500, 500, 500]);

    await start(people);
    room.startedAt = new Date(Date.now() - 20_000);
    expect(await send(asha, 'room:lobby')).toEqual({ ok: true });
    const told = (p: Heard) => p.notes.find((t) => t.startsWith('🏅 Rank points: '));
    await until(() => people.every((p) => told(p)), 4000, 'the note about rank points');
    const [a, r, m] = await Promise.all(people.map(pointsOf));
    expect(a).toBeLessThan(500);
    expect(r).toBeGreaterThan(500);
    expect(m).toBe(r);
    expect(told(ravi)!.replace('🏅 Rank points: ', '').split(' · ').sort()).toEqual([`Asha −${500 - a}`, `Ravi +${r - 500}`, `Meena +${m - 500}`].sort());
    // back in the lobby, every seat shows its new points to everyone
    for (const p of people) {
      await until(() => people.every((x, i) => p.state!.players.find((s) => s.id === x.state!.meId)!.rank!.points === [a, r, m][i]), 4000, 'the new points on the seats');
      expect(p.state!.phase).toBe('lobby');
      expect(p.state).not.toHaveProperty('stopCostsRank');
    }
  }, 20_000);

  it('chess on a clock between two accounts always plays for the chess ratings, whatever an older app sends; untimed or with a guest never', async () => {
    const [asha, ravi] = [await join('Asha'), await join('Ravi')];
    const table = async (people: Player[], opts?: object) => {
      const room = await started(people, { game: 'chess', ...(opts && { opts }) });
      const view = [chessOf(people[0]).rated, people[0].state!.ranked, room.config.opts?.rated];
      for (const p of people) await send(p, 'room:leave');
      return view;
    };
    expect(await table([asha, ravi])).toEqual([true, true, undefined]);
    expect(await table([asha, ravi], { time: '3+2' })).toEqual([true, true, undefined]);
    expect(await table([asha, ravi], { time: '1+0', rated: 'no' })).toEqual([true, true, undefined]);
    expect(await table([asha, ravi], { time: 'none', rated: 'yes' })).toEqual([false, true, undefined]);
    const guest = connect(url, { transports: ['websocket'], forceNew: true, auth: { rang: true, games: ['chess'] } });
    const gita = { ...asha, name: 'Gita', socket: guest, state: null } as Player;
    guest.on('state', (s: RoomView) => (gita.state = s));
    await new Promise<void>((resolve) => guest.once('connect', () => resolve()));
    expect(await table([asha, gita], { time: '3+2' })).toEqual([false, false, undefined]);
    guest.disconnect();
  }, 20_000);

  it('a cup match moves rank points like any other game, and its chess stays out of the chess ratings', async () => {
    // Meena hosts and has the free pass; the other two meet in the semi-final
    const [meena, asha, ravi] = [await join('Meena'), await join('Asha'), await join('Ravi')];
    const cup = await cupLobby(meena, [asha, ravi], cupRules({ draw: 'host', games: { mode: 'one', list: [{ game: 'chess' }] } }));
    expect((await send(meena, 'cup:seeds', { id: cup.id, order: [meena.id, asha.id, ravi.id] })).error).toBeUndefined();
    expect((await send(meena, 'cup:start', { id: cup.id })).error).toBeUndefined();
    const match = matchOf(await fresh(meena, cup.code), asha.id, ravi.id);
    for (const p of [asha, ravi]) expect((await send(p, 'cup:play', { id: cup.id, match: match.id })).error).toBeUndefined();
    await until(() => [asha, ravi].every((p) => p.state?.phase === 'playing'), 6000, 'the cup match');
    expect(asha.state).toMatchObject({ ranked: true, stopCostsRank: true, strict: true });
    expect(chessOf(asha).rated).toBe(false);
    server.rooms.get(asha.state!.code).startedAt = new Date(Date.now() - 20_000);
    const white = [asha, ravi].find((p) => p.state!.meId === chessOf(asha).players.w)!;
    const black = white === asha ? ravi : asha;
    for (const [p, uci, ply] of [[white, 'e2e4', 0], [black, 'e7e5', 1]] as const) expect((await send(p, 'game:move', { kind: 'chess', move: { type: 'move', uci, ply } })).error).toBeUndefined();
    expect((await send(ravi, 'game:move', { kind: 'chess', move: { type: 'resign' } })).error).toBeUndefined();
    await saved(asha.state!.code, 1);
    for (let i = 0; i < 200 && (await pointsOf(asha)) === 500; i++) await wait(10);
    expect(await pointsOf(asha)).toBeGreaterThan(500);
    expect(await pointsOf(ravi)).toBeLessThan(500);
    for (const p of [asha, ravi]) expect((await store.chess.ratingsOf(p.id)).perfs).toEqual({});
  }, 30_000);
});
