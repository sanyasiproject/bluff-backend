// writes dist/wordhunt-dict.bin: Word Grid Hunt's trie, built by the compiled server's own code (run after tsc)
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { DICT_LEVELS, buildDict, readWordList } = await import('../dist/games/wordhunt/dictionary.js');
const { DICT_FILE, dictFingerprint, encodeDict } = await import('../dist/games/wordhunt/dictFile.js');

const d = buildDict(readWordList());
const buf = encodeDict(d, dictFingerprint(DICT_LEVELS));
writeFileSync(DICT_FILE, buf);
console.log(`Word list: ${d.words} words, ${d.nodes} nodes -> ${fileURLToPath(DICT_FILE)} (${Math.round(buf.length / 1024)} KB)`);
