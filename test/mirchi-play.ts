// Plays whole Mirchi Maidan games between bot levels (bots tests and quick sims)
import { decide } from '../src/games/mirchi/brain.js';
import { MirchiGame } from '../src/games/mirchi/game.js';
import { mirchiModule } from '../src/games/mirchi/module.js';
import { mulberry32 } from '../src/rand.js';
import type { BotLevel } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

const cfg = () => parseConfig({ decks: 1, bluffRule: 'one', game: 'mirchi' });

/** plays one game to the end, every seat deciding by its own level; each move goes through the module */
export function playOut(ids: string[], levels: BotLevel[], seed: number): { g: MirchiGame; worst: number } {
  const r = mulberry32(seed);
  const g = new MirchiGame(ids, cfg(), (m) => Math.floor(r() * m));
  let worst = 0;
  let steps = 0;
  while (!g.over) {
    for (const id of g.waiting()) {
      if (g.over) break;
      const t0 = performance.now();
      const m = decide(g, id, levels[ids.indexOf(id)], r);
      worst = Math.max(worst, performance.now() - t0);
      mirchiModule.move(g, id, m);
    }
    if (++steps > 200) throw new Error('too many steps');
  }
  return { g, worst };
}

