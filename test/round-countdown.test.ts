import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluggedDriver } from '../src/games/driver.js';
import { Room } from '../src/rooms.js';
import type { GameKind } from '../src/types.js';
import { parseConfig } from '../src/validate.js';

describe('Ank and Word Hunt: the next round’s countdown reaches the phones', () => {
  afterEach(() => void vi.useRealTimers());

  for (const kind of ['ank', 'wordhunt'] as GameKind[]) {
    it(kind, () => {
      vi.useFakeTimers();
      const r = new Room('ROUND');
      const ms = ['Host', 'Asha'].map((n, i) => {
        const m = r.addMember(n);
        m.socketId = `s${i}`;
        m.games = [kind];
        return m;
      });
      r.setConfig(ms[0].id, parseConfig({ decks: 1, bluffRule: 'one', game: kind }));
      r.start(ms[0].id);
      const seen: string[] = [];
      const phase = () => {
        const v = r.view(ms[0].id).plugged as unknown as Record<string, { phase: string; round: number }>;
        return `${v[kind].phase} ${v[kind].round}`;
      };
      const driver: PluggedDriver = new PluggedDriver({ onMove: (room: Room) => { seen.push(phase()); driver.wake(room); }, onError: () => {} } as never, () => true);
      driver.wake(r);
      vi.advanceTimersByTime(6 * 60_000);
      expect(seen.slice(0, 4)).toEqual(['play 1', 'reveal 1', 'countdown 2', 'play 2']);
    });
  }
});
