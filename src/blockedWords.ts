import { BLOCKED_MASK } from './types.js';

/** look-alike characters people type to slip past a filter */
const LOOKALIKE: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's' };
const KEEP = /[\p{L}\p{M}\p{N}]/u;
/** Cyrillic and Greek letters that look like Latin ones (after lower case) */
const CONFUSABLE: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ԛ: 'q', ԝ: 'w',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', μ: 'u', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
};
/** an admin word made of one repeated letter ("aa", "11") would match almost everything */
export const BLOCKED_ONE_LETTER = 'A blocked word can’t be one letter repeated';

/** normalized text, with where each character came from in the original (start and end, end not included) */
interface Mapped {
  text: string;
  from: number[];
  to: number[];
}

/** NFKC (full-width and styled letters), lower case, look-alikes swapped, only letters and numbers, runs of one character made one; with the original spans */
function normalizeMapped(input: string): Mapped {
  const out: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  // something was dropped since the last kept character
  let gap = false;
  for (const ch of input) {
    const start = i;
    i += ch.length;
    for (const low of ch.normalize('NFKC').toLowerCase()) {
      const c = LOOKALIKE[low] ?? CONFUSABLE[low] ?? low;
      if (!KEEP.test(c)) {
        gap = true;
        continue;
      }
      // a repeat of the last kept character is one; right next to it, it stretches its span ("baaad", not "bad day")
      if (out.length > 0 && out[out.length - 1] === c) {
        if (!gap) to[to.length - 1] = i;
        continue;
      }
      gap = false;
      out.push(c);
      from.push(start);
      to.push(i);
    }
  }
  return { text: out.join(''), from, to };
}

/** the form blocked words are matched in: "B@d", "b.a.d" and "baaad" all become "bad" */
export function normalizeForBlock(text: string): string {
  return normalizeMapped(text).text;
}

/** the admin's blocked words, held in memory: names are checked, chat is masked */
export class BlockedWords {
  private words: string[] = [];

  /** replaces the list (already cleaned by the settings patch) */
  set(list: readonly string[]): void {
    this.words = [...new Set(list.map(normalizeForBlock).filter((w) => w.length > 0))];
  }

  get size(): number {
    return this.words.length;
  }

  /** the text has a blocked word somewhere, however it was spaced or spelled */
  hasBlocked(text: string): boolean {
    if (this.words.length === 0) return false;
    const norm = normalizeForBlock(text);
    return this.words.some((w) => norm.includes(w));
  }

  /** each blocked word in the text, from its first to its last letter, shown as the mask; the rest stays as typed */
  mask(text: string): string {
    if (this.words.length === 0) return text;
    const m = normalizeMapped(text);
    const spans: [number, number][] = [];
    for (const w of this.words) {
      for (let at = m.text.indexOf(w); at !== -1; at = m.text.indexOf(w, at + 1)) spans.push([at, at + w.length - 1]);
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
      pos = m.to[b];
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
