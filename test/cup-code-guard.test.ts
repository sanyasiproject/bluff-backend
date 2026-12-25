// Wrong cup codes count like wrong room codes: the same count per network, then every code is refused for a while (MongoDB)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUP_TEXT } from '../src/cups/text.js';
import { CODE_GUESSES, CODE_LOCK_TEXT } from '../src/pinGuard.js';
import { coinServer, MONGO, send, type CoinServer } from './coins-helpers.js';

describe.skipIf(!MONGO)('guessing cup codes', () => {
  let s: CoinServer;
  beforeAll(async () => {
    s = await coinServer('cup_codes');
  }, 60_000);
  afterAll(() => s?.close(), 60_000);

  it(`after ${CODE_GUESSES.max} codes that are no cup, cup and room codes are both refused`, async () => {
    const a = await s.person('Asha');
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    for (let i = 0; i < CODE_GUESSES.max; i++) {
      const event = i % 2 === 0 ? 'cup:open' : 'cup:join';
      expect(await send(a, event, { code: `ZZZZ${letters[i]}`, entry: 0 }), `guess ${i}`).toEqual({ ok: false, error: CUP_TEXT.notFound });
    }
    const locked = { ok: false, error: CODE_LOCK_TEXT(10) };
    expect(await send(a, 'cup:open', { code: 'ZZZZX' })).toEqual(locked);
    expect(await send(a, 'cup:join', { code: 'ZZZZX', entry: 0 })).toEqual(locked);
    expect(await send(a, 'room:join', { code: 'ZZZZ', name: 'Asha' })).toEqual(locked);
  });
});
