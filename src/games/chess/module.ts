import type { GameModule } from '../module.js';
import { CHESS_TIMING, type ChessTable } from './game.js';
import { chessBots } from './pool.js';
import { chessRules, jobOf } from './rules.js';

export { jobOf, parseChessMove } from './rules.js';

/** chess at a server table: the pure rules plus bots thinking in the worker pool */
export const chessModule: GameModule<ChessTable> = {
  ...chessRules,
  async botThink(g, botId, rand) {
    const job = jobOf(g, botId, Math.floor(rand() * 2 ** 31));
    const left = g.timeLeft(g.colorOf(botId)!);
    const started = Date.now();
    const ply = g.uci.length;
    // one think waits per game: a newer position takes its place in the pool
    const uci = await chessBots().think(job, g);
    // never instant: a short pause, shorter as the bot's clock runs down
    const pause = Math.min(CHESS_TIMING.botMinMs, left === null ? Infinity : left / 40) - (Date.now() - started);
    if (pause > 0) await new Promise((r) => setTimeout(r, pause));
    return { type: 'move', uci, ply };
  },
  offThread: true,
  // the moves so far and a takeback asked for: draw offers come and go without a new think
  thinkKey: (g) => `${g.uci.join(' ')}|${g.takebackOffer ?? ''}`,
};
