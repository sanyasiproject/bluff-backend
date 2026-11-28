import { afterAll, describe, expect, it } from 'vitest';
import { ChessTable, forgetRematches } from '../src/games/chess/game.js';
import { jobOf } from '../src/games/chess/module.js';
import { ChessBotPool } from '../src/games/chess/pool.js';
import { parseConfig } from '../src/validate.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pools: ChessBotPool[] = [];
afterAll(() => Promise.all(pools.map((p) => p.close())));

/** a level-1 bot's job in the starting position */
function job(seed: number) {
  forgetRematches();
  const g = new ChessTable(['w1', 'b1'], parseConfig({ decks: 1, bluffRule: 'one', game: 'chess', opts: { time: 'none', color: 'white' } }), () => 0, ['w1', 'b1']);
  g.botLevels.set('w1', 1);
  return { ...jobOf(g, 'w1', seed), maxMs: 20 };
}

const legal = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

describe('chess bot pool idle shutdown', () => {
  it('stops an idle worker after the idle time and starts a new one on the next think', async () => {
    const pool = new ChessBotPool(1, 300);
    pools.push(pool);
    expect(pool.workers).toBe(0);
    expect(await pool.think(job(1))).toMatch(legal);
    expect(pool.workers).toBe(1);
    await sleep(100);
    // still within the idle time
    expect(pool.workers).toBe(1);
    await sleep(500);
    expect(pool.workers).toBe(0);
    expect(await pool.think(job(2))).toMatch(legal);
    expect(pool.workers).toBe(1);
  }, 30_000);

  it('a think keeps the worker: the idle time starts again after each one', async () => {
    const pool = new ChessBotPool(1, 400);
    pools.push(pool);
    for (let i = 0; i < 4; i++) {
      expect(await pool.think(job(i))).toMatch(legal);
      await sleep(250);
      expect(pool.workers).toBe(1);
    }
    await sleep(600);
    expect(pool.workers).toBe(0);
  }, 30_000);

  it('loses and doubles no think around the idle stop', async () => {
    const pool = new ChessBotPool(1, 40);
    pools.push(pool);
    const answers: string[] = [];
    // thinks land just before, at and after the idle stop, some at once
    for (let i = 0; i < 20; i++) {
      await sleep(30 + (i % 5) * 5);
      const batch = await Promise.all(Array.from({ length: 1 + (i % 3) }, (_, k) => pool.think(job(i * 10 + k))));
      answers.push(...batch);
    }
    expect(answers.length).toBe(20 + 7 + 6 * 2);
    for (const a of answers) expect(a).toMatch(legal);
    await sleep(200);
    expect(pool.workers).toBe(0);
  }, 60_000);
});
