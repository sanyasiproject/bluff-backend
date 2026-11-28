import { createHash } from 'node:crypto';

/** HyperLogLog with 2^HLL_BITS registers: about 6.5% error, no IDs kept */
export const HLL_BITS = 8;
export const HLL_M = 1 << HLL_BITS;

/** registers by index; only those above 0 are kept */
export type HllRegisters = Record<string, number>;

/** the register and its value for one ID; the ID itself is never stored */
export function hllSlot(id: string): { index: number; rank: number } {
  const h = createHash('sha256').update(`gb-uniq:${id}`).digest();
  const index = h[0] & (HLL_M - 1);
  // rank: position of the first 1 bit in the next 32 bits (1-based)
  const rest = h.readUInt32BE(1);
  const rank = rest === 0 ? 33 : Math.clz32(rest) + 1;
  return { index, rank };
}

/** adds an ID into registers in place */
export function hllAdd(regs: HllRegisters, id: string): void {
  const { index, rank } = hllSlot(id);
  const k = String(index);
  if ((regs[k] ?? 0) < rank) regs[k] = rank;
}

/** the union of several sets of registers */
export function hllMerge(all: (HllRegisters | undefined)[]): HllRegisters {
  const out: HllRegisters = {};
  for (const regs of all) for (const [k, v] of Object.entries(regs ?? {})) if ((out[k] ?? 0) < v) out[k] = v;
  return out;
}

/** estimated count of distinct IDs */
export function hllCount(regs: HllRegisters): number {
  const m = HLL_M;
  let sum = 0;
  let zeros = 0;
  for (let i = 0; i < m; i++) {
    const v = regs[String(i)] ?? 0;
    sum += 2 ** -v;
    if (v === 0) zeros++;
  }
  const alpha = 0.7213 / (1 + 1.079 / m);
  const raw = (alpha * m * m) / sum;
  // small counts: linear counting is far more accurate
  if (raw <= 2.5 * m && zeros > 0) return Math.round(m * Math.log(m / zeros));
  return Math.round(raw);
}
