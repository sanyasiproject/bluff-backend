import { BLOCKED_MASK } from './types.js';

/** look-alike characters people type to slip past a filter */
const LOOKALIKE: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's' };
const KEEP = /[\p{L}\p{M}\p{N}]/u;
/** marks and blanks that only decorate a letter (strike-through, accents, unseen joiners and fillers); Indian scripts' own signs are not here */
const DECOR = /[\u0300-\u036f\u0483-\u0489\u115f\u1160\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe00-\ufe0f\ufe20-\ufe2f\u{e0100}-\u{e01ef}]/u;
const keeps = (ch: string) => KEEP.test(ch) && !DECOR.test(ch);
/** Cyrillic and Greek letters that look like Latin ones (after lower case) */
const CONFUSABLE: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ԛ: 'q', ԝ: 'w',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', μ: 'u', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
};
/** an admin word made of one repeated letter ("aa", "11") would match almost everything */
export const BLOCKED_ONE_LETTER = 'A blocked word can’t be one letter repeated';

/** normalized text: runs of one character are one, with where each run came from in the original (end not included) and how often it was typed */
interface Mapped {
  text: string;
  from: number[];
  /** end of the run's first unbroken stretch, and how many characters that is */
  to: number[];
  count: number[];
  /** the same with repeats spelled out on their own ("a.s.s") */
  toAll: number[];
  countAll: number[];
}

const fold = (ch: string) => LOOKALIKE[ch] ?? CONFUSABLE[ch] ?? ch;
const kept = (ch: string | undefined) => ch !== undefined && [...ch.normalize('NFKC').toLowerCase()].some((c) => keeps(fold(c)));

/** NFKC (full-width and styled letters), lower case, look-alikes swapped, only letters and numbers, runs of one character made one; with the original spans */
function normalizeMapped(input: string): Mapped {
  const m: Mapped = { text: '', from: [], to: [], count: [], toAll: [], countAll: [] };
  const out: string[] = [];
  const chars = [...input];
  let i = 0;
  // something was dropped since the last kept character
  let gap = false;
  for (const [n, ch] of chars.entries()) {
    const start = i;
    i += ch.length;
    for (const low of ch.normalize('NFKC').toLowerCase()) {
      const c = fold(low);
      if (!keeps(c)) {
        gap = true;
        continue;
      }
      const last = out.length - 1;
      // a repeat of the last kept character is one; right next to it, it stretches its span ("baaad", not "bad day")
      if (last >= 0 && out[last] === c) {
        const alone = gap && !kept(chars[n - 1]) && !kept(chars[n + 1]);
        if (!gap) {
          m.to[last] = i;
          m.count[last]++;
        }
        if (!gap || alone) {
          m.toAll[last] = i;
          m.countAll[last]++;
        }
        continue;
      }
      gap = false;
      out.push(c);
      m.from.push(start);
      m.to.push(i);
      m.toAll.push(i);
      m.count.push(1);
      m.countAll.push(1);
    }
  }
  m.text = out.join('');
  return m;
}

/** a blocked word: its folded letters, and which of them it doubles ("ass" needs a double s, so "Asha" is fine) */
interface BlockedWord {
  text: string;
  /** 1, or 2 for a letter typed twice or more */
  need: number[];
}

/** every place the word starts in the text (indexes of its folded letters) */
function findWord(m: Mapped, w: BlockedWord): number[] {
  const hits: number[] = [];
  for (let at = m.text.indexOf(w.text); at !== -1; at = m.text.indexOf(w.text, at + 1)) {
    if (w.need.every((n, k) => m.countAll[at + k] >= n)) hits.push(at);
  }
  return hits;
}

/** the form blocked words are matched in: "B@d", "b.a.d" and "baaad" all become "bad" */
export function normalizeForBlock(text: string): string {
  return normalizeMapped(text).text;
}

/** the admin's blocked words, held in memory: names are checked, chat is masked */
export class BlockedWords {
  private words: BlockedWord[] = [];

  /** replaces the list (already cleaned by the settings patch) */
  set(list: readonly string[]): void {
    const words = new Map<string, BlockedWord>();
    for (const raw of list) {
      const m = normalizeMapped(raw);
      if (m.text.length === 0) continue;
      const need = m.countAll.map((n) => Math.min(n, 2));
      words.set(`${m.text}:${need.join('')}`, { text: m.text, need });
    }
    this.words = [...words.values()];
  }

  get size(): number {
    return this.words.length;
  }

  /** the text has a blocked word somewhere, however it was spaced or spelled */
  hasBlocked(text: string): boolean {
    if (this.words.length === 0) return false;
    const m = normalizeMapped(text);
    return this.words.some((w) => findWord(m, w).length > 0);
  }

  /** each blocked word in the text, from its first to its last letter, shown as the mask; the rest stays as typed */
  mask(text: string): string {
    if (this.words.length === 0) return text;
    const m = normalizeMapped(text);
    const spans: [number, number][] = [];
    // where a match's last letter ends: past the spelled-out repeats only when the word needs them
    const ends = new Map<number, number>();
    for (const w of this.words) {
      for (const at of findWord(m, w)) {
        const last = at + w.need.length - 1;
        spans.push([at, last]);
        const end = m.count[last] >= w.need[w.need.length - 1] ? m.to[last] : m.toAll[last];
        ends.set(last, Math.max(ends.get(last) ?? 0, end));
      }
    }
    if (spans.length === 0) return text;
    spans.sort((a, b) => a[0] - b[0]);
    // overlapping or touching matches become one masked span
    const merged: [number, number][] = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && s[0] <= last[1] + 1) last[1] = Math.max(last[1], s[1]);
      else merged.push([s[0], s[1]]);
    }
    let out = '';
    let pos = 0;
    for (const [a, b] of merged) {
      out += text.slice(pos, m.from[a]) + BLOCKED_MASK;
      pos = ends.get(b)!;
    }
    return out + text.slice(pos);
  }
}

/** cleans an admin's list: trimmed, lower case, no empties or repeats; an error when a word is too short or long, or there are too many */
export function cleanBlockedList(list: readonly string[], maxWords: number, maxLen: number): { words: string[] } | { error: string } {
  const words = [...new Set(list.map((w) => w.trim().toLowerCase()).filter((w) => w.length > 0))];
  if (words.some((w) => [...w].length < 2 || [...w].length > maxLen)) return { error: `Each blocked word is 2 to ${maxLen} characters` };
  if (words.some((w) => normalizeForBlock(w).length < 2)) return { error: BLOCKED_ONE_LETTER };
  if (words.length > maxWords) return { error: `Up to ${maxWords} blocked words` };
  return { words };
}
