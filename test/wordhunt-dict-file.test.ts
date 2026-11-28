import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { dictFingerprint, encodeDict, readDictFile, type DictArrays } from '../src/games/wordhunt/dictFile.js';
import { buildDict, DICT_LEVELS, dictionary, readWordList, tierOf } from '../src/games/wordhunt/dictionary.js';

const dir = mkdtempSync(join(tmpdir(), 'wordhunt-dict-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const built = buildDict(readWordList());
const fp = dictFingerprint(DICT_LEVELS);
// the built server's file, when this checkout has been built
const DIST = fileURLToPath(new URL('../dist/wordhunt-dict.bin', import.meta.url));

/** same trie: every array byte for byte, and the counts */
function expectSame(a: DictArrays, b: DictArrays) {
  expect(a.nodes).toBe(b.nodes);
  expect(a.words).toBe(b.words);
  for (const k of ['letter', 'firstChild', 'nextSibling', 'tier'] as const) {
    expect(a[k].constructor).toBe(b[k].constructor);
    expect(Buffer.from(a[k].buffer, a[k].byteOffset, a[k].byteLength).equals(Buffer.from(b[k].buffer, b[k].byteOffset, b[k].byteLength)), k).toBe(true);
  }
}

describe('Word Grid Hunt prebuilt dictionary file', () => {
  it('reads back the same tries and tiers as the runtime build', () => {
    const file = join(dir, 'dict.bin');
    writeFileSync(file, encodeDict(built, fp));
    const read = readDictFile(file, fp)!;
    expect(read).not.toBeNull();
    expectSame(read, built);
    const d = { ...read, loadMs: 0, heapMb: 0, bytes: 0 };
    for (const [w, t] of [...readWordList()].filter((_, i) => i % 97 === 0)) expect(tierOf(d, w)).toBe(t);
  });

  it('the runtime dictionary matches the build', () => {
    expectSame(dictionary(), built);
  });

  it.skipIf(!existsSync(DIST))('dist/wordhunt-dict.bin (npm run build) matches the runtime build', () => {
    expectSame(readDictFile(DIST, fp)!, built);
  });

  it('is not used when missing, cut short or built with other filters', () => {
    expect(readDictFile(join(dir, 'none.bin'), fp)).toBeNull();
    const full = encodeDict(built, fp);
    writeFileSync(join(dir, 'short.bin'), full.subarray(0, full.length - 1));
    expect(readDictFile(join(dir, 'short.bin'), fp)).toBeNull();
    writeFileSync(join(dir, 'other.bin'), full);
    expect(readDictFile(join(dir, 'other.bin'), fp ^ 1)).toBeNull();
    expect(dictFingerprint([10, 20])).not.toBe(fp);
  });
});
