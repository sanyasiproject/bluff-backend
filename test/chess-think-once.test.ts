import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ChessTable, CHESS_TIMING, forgetRematches } from '../src/games/chess/game.js';
import { chessModule as mod, jobOf } from '../src/games/chess/module.js';
import { ChessBotPool, chessBots, stopChessBots } from '../src/games/chess/pool.js';
import { PluggedDriver } from '../src/games/driver.js';
import { Room } from '../src/rooms.js';
import type { GameEvent } from '../src/tableTypes.js';
import { parseConfig } from '../src/validate.js';

const CHESS = { decks: 1, bluffRule: 'one', game: 'chess', opts: { time: 'none', color: 'white' } };
const pools: ChessBotPool[] = [];
afterAll(() => Promise.all([...pools.map((p) => p.close()), stopChessBots()]));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Asha (White) against a bot at a real table; the pool's thinks are held until the test answers them */
function table() {
  vi.useFakeTimers();
  forgetRematches();
  const room = new Room('CHESS');
  const asha = room.addMember('Asha');
  asha.socketId = 's-asha';
  asha.games = ['chess'];
  room.setConfig(asha.id, parseConfig(CHESS));
  const { bot } = room.addBot(asha.id, 'Bot');
  room.start(asha.id);
  const g = room.plugged as unknown as ChessTable;
  const thinks: { moves: string[]; answer(uci: string): void }[] = [];
  vi.spyOn(chessBots(), 'think').mockImplementation((job) => new Promise<string>((answer) => thinks.push({ moves: [...job.moves], answer })));
  const events: GameEvent[] = [];
  const driver: PluggedDriver = new PluggedDriver(
    {
      onMove: (r, evs) => {
        events.push(...evs);
        driver.wake(r);
      },
      onChat: () => undefined,
    },
    () => true,
  );
  /** Asha's move, then what the socket layer does after any move */
  const move = (raw: unknown) => {
    events.push(...mod.move(g, asha.id, raw));
    driver.wake(room);
  };
  const play = (uci: string) => move({ type: 'move', uci, ply: g.uci.length });
  const answers = (e: GameEvent[]) => e.flatMap((x) => (x.kind === 'chess' && x.ev.type === 'offer' ? [`${x.ev.playerId === bot.id ? 'bot' : 'asha'} ${x.ev.offer} ${x.ev.answer}`] : []));
  driver.wake(room);
  return { room, g, driver, thinks, events, move, play, answers, bot };
}

describe('a chess bot thinks once per position', () => {
  it('toggling a draw offer on the bot\'s turn starts no new think; the bot still moves', async () => {
    const { g, driver, thinks, events, move, play, answers } = table();
    play('e2e4');
    expect(thinks).toHaveLength(1);
    thinks[0].answer('e7e5');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botMinMs + 50);
    expect(g.uci).toEqual(['e2e4', 'e7e5']);
    play('g1f3');
    expect(thinks).toHaveLength(2);
    // six times a second, for a long while
    for (let i = 0; i < 60; i++) {
      move({ type: 'draw', offer: true });
      await vi.advanceTimersByTimeAsync(80);
      move({ type: 'draw', offer: false });
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(thinks).toHaveLength(2);
    expect(thinks[1].moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
    // the one think lands although offers came and went since it was asked
    move({ type: 'draw', offer: true });
    thinks[1].answer('b8c6');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botMinMs + 50);
    expect(g.uci).toEqual(['e2e4', 'e7e5', 'g1f3', 'b8c6']);
    // moving answered the offer with no
    expect(g.drawOffer).toBeNull();
    expect(g.over).toBe(false);
    expect(answers(events).filter((a) => a.startsWith('bot'))).toEqual([]);
    driver.stop();
  });

  it('an offer left standing is declined after the usual pause, with no second think', async () => {
    const { g, driver, thinks, events, move, play, answers } = table();
    play('e2e4');
    thinks[0].answer('e7e5');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botMinMs + 50);
    play('g1f3');
    move({ type: 'draw', offer: true });
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botAnswerMs + 50);
    expect(answers(events)).toContain('bot draw no');
    expect(g.drawOffer).toBeNull();
    expect(thinks).toHaveLength(2);
    thinks[1].answer('b8c6');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botMinMs + 50);
    expect(g.uci).toHaveLength(4);
    driver.stop();
  });

  it('a takeback asked while the bot thinks is still granted: the old think never lands, the new position gets its own', async () => {
    const { g, driver, thinks, events, move, play, answers } = table();
    play('e2e4');
    thinks[0].answer('e7e5');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botMinMs + 50);
    play('g1f3');
    move({ type: 'takeback' });
    thinks[1].answer('b8c6');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botAnswerMs + CHESS_TIMING.botMinMs + 50);
    expect(answers(events)).toContain('bot takeback yes');
    expect(g.uci).toEqual(['e2e4', 'e7e5']);
    // the same number of moves, another position: a fresh think
    play('b1c3');
    expect(thinks).toHaveLength(3);
    expect(thinks[2].moves).toEqual(['e2e4', 'e7e5', 'b1c3']);
    thinks[2].answer('g8f6');
    await vi.advanceTimersByTimeAsync(CHESS_TIMING.botMinMs + 50);
    expect(g.uci).toEqual(['e2e4', 'e7e5', 'b1c3', 'g8f6']);
    driver.stop();
  });
});

describe('the chess bot pool keeps one waiting think per game', () => {
  /** a level-1 bot's job in the starting position */
  const job = (seed: number) => {
    forgetRematches();
    const t = new ChessTable(['w1', 'b1'], parseConfig(CHESS), () => 0, ['w1', 'b1']);
    t.botLevels.set('w1', 1);
    return { ...jobOf(t, 'w1', seed), maxMs: 20 };
  };

  it('a newer think of the same game replaces the one waiting; other games keep theirs', async () => {
    const pool = new ChessBotPool(1);
    pools.push(pool);
    const [g1, g2] = [{}, {}];
    const running = pool.think(job(1), g1);
    const replaced: Promise<unknown>[] = [];
    let last = pool.think(job(2), g1);
    const other = pool.think(job(3), g2);
    for (let i = 0; i < 40; i++) {
      replaced.push(expect(last).rejects.toThrow('replaced'));
      last = pool.think(job(10 + i), g1);
      expect(pool.waiting).toBe(2);
    }
    await Promise.all(replaced);
    const legal = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
    expect(await running).toMatch(legal);
    expect(await last).toMatch(legal);
    expect(await other).toMatch(legal);
    expect(pool.waiting).toBe(0);
    // thinks without an owner still all run
    expect(await Promise.all([pool.think(job(90)), pool.think(job(91)), pool.think(job(92))])).toHaveLength(3);
  }, 60_000);
});
