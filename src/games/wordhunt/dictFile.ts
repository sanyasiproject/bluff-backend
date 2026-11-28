import { existsSync, readFileSync } from 'node:fs';
import { endianness } from 'node:os';
import { BLOCKED_STEMS, BLOCKED_WORDS } from './blocklist.js';

/** the trie arrays as stored in the prebuilt file */
export interface DictArrays {
  letter: Uint8Array;
  firstChild: Int32Array;
  nextSibling: Int32Array;
  tier: Uint8Array;
  words: number;
  nodes: number;
}

/** the built server's prebuilt trie: dist/wordhunt-dict.bin, written by tools/build-dict.mjs after tsc */
export const DICT_FILE = new URL('../../wordhunt-dict.bin', import.meta.url);

const MAGIC = 0x31444857; // "WHD1"
const HEADER = 16;

/** a fingerprint of the word filters, so a file built with another blocklist or levels is not used */
export function dictFingerprint(levels: readonly number[]): number {
  const s = `${levels.join(',')}|${BLOCKED_WORDS.join(',')}|${BLOCKED_STEMS.join(',')}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** header (magic, nodes, words, fingerprint), then firstChild, nextSibling, letter, tier; little-endian */
export function encodeDict(d: DictArrays, fingerprint: number): Buffer {
  const n = d.nodes;
  const buf = Buffer.alloc(HEADER + n * 10);
  buf.writeUInt32LE(MAGIC, 0);
  buf.writeUInt32LE(n, 4);
  buf.writeUInt32LE(d.words, 8);
  buf.writeUInt32LE(fingerprint, 12);
  for (let i = 0; i < n; i++) {
    buf.writeInt32LE(d.firstChild[i], HEADER + i * 4);
    buf.writeInt32LE(d.nextSibling[i], HEADER + n * 4 + i * 4);
  }
  buf.set(d.letter, HEADER + n * 8);
  buf.set(d.tier, HEADER + n * 9);
  return buf;
}

/** the trie straight from the file's bytes (typed-array views, no parsing); null when the file is missing or doesn't fit */
export function readDictFile(file: URL | string, fingerprint: number): DictArrays | null {
  if (endianness() !== 'LE' || !existsSync(file)) return null;
  let buf = readFileSync(file);
  if (buf.length < HEADER || buf.readUInt32LE(0) !== MAGIC || buf.readUInt32LE(12) !== fingerprint) return null;
  const nodes = buf.readUInt32LE(4);
  if (buf.length !== HEADER + nodes * 10) return null;
  // Int32Array views need a 4-byte aligned offset; a large read is its own buffer at 0
  if (buf.byteOffset % 4 !== 0) buf = Buffer.from(buf);
  const at = buf.byteOffset;
  return {
    firstChild: new Int32Array(buf.buffer, at + HEADER, nodes),
    nextSibling: new Int32Array(buf.buffer, at + HEADER + nodes * 4, nodes),
    letter: new Uint8Array(buf.buffer, at + HEADER + nodes * 8, nodes),
    tier: new Uint8Array(buf.buffer, at + HEADER + nodes * 9, nodes),
    words: buf.readUInt32LE(8),
    nodes,
  };
}
