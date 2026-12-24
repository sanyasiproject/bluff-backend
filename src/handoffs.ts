// Opening the other app (Wide ↔ Upright) with the same login and seat: what each one-time key in such a link stands for.
// Kept in memory only: a restart forgets the keys, and the player logs in there as usual.
import { hashToken } from './auth/tokens.js';
import { HANDOFF_SECONDS, type HandoffSeat } from './types.js';

interface Handoff {
  /** the login that asked; null for a guest, who brings a seat only */
  login: string | null;
  seat: HandoffSeat | null;
}

/** a copy of its own: a short piece cut out of a long text keeps all of that text in memory */
const own = (s: string): string => Buffer.from(s).toString();

/** keys kept at once; past this the oldest go first */
const MAX_OPEN = 5_000;

export class Handoffs {
  /** by the key's hash, oldest first */
  private readonly open = new Map<string, Handoff & { until: number }>();

  /** false when the key is open already */
  put(key: string, what: Handoff, now = Date.now()): boolean {
    for (const [id, h] of this.open) {
      if (h.until > now && this.open.size < MAX_OPEN) break;
      this.open.delete(id);
    }
    const id = hashToken(key);
    if (this.open.has(id)) return false;
    const { login, seat } = what;
    this.open.set(id, {
      login: login && own(login),
      seat: seat && { code: own(seat.code), token: own(seat.token), name: own(seat.name) },
      until: now + HANDOFF_SECONDS * 1000,
    });
    return true;
  }

  /** what the key stands for; it works once */
  take(key: string, now = Date.now()): Handoff | null {
    const id = hashToken(key);
    const h = this.open.get(id);
    this.open.delete(id);
    return h && h.until > now ? { login: h.login, seat: h.seat } : null;
  }

  get size(): number {
    return this.open.size;
  }
}
