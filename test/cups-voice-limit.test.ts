// Cup voice: at most CUP_VOICE_MAX_MICS mics on at once in one cup (no database)
import { describe, expect, it } from 'vitest';
import { CupVoice } from '../src/cups/voice.js';
import { CUP_VOICE_MAX_MICS, CUP_VOICE_TEXT } from '../src/types.js';

const ids = Array.from({ length: CUP_VOICE_MAX_MICS + 2 }, (_, i) => `acct${i}`);
const info = { hostId: ids[0], players: ids };
const who = (i: number) => ({ socketId: `s${i}`, name: `P${i}`, username: `p${i}`, avatar: null });

describe('cup voice mic limit', () => {
  it('the 11th mic is refused; listening is not; a free spot opens when someone turns theirs off', () => {
    const v = new CupVoice();
    for (let i = 0; i < CUP_VOICE_MAX_MICS; i++) v.join('c1', info, ids[i], who(i), true);
    expect(() => v.join('c1', info, ids[10], who(10), true)).toThrow(CUP_VOICE_TEXT.full);
    expect(() => v.join('c1', info, ids[10], who(10), false)).not.toThrow();
    // someone already talking can rejoin with the mic still on
    expect(() => v.join('c1', info, ids[3], who(3), true)).not.toThrow();
    v.join('c1', info, ids[3], who(3), false);
    expect(() => v.join('c1', info, ids[10], who(10), true)).not.toThrow();
    expect(v.state('c1')!.people.filter((p) => p.mic)).toHaveLength(CUP_VOICE_MAX_MICS);
    // another cup has its own 10
    expect(() => v.join('c2', info, ids[11], who(11), true)).not.toThrow();
  });
});

describe('cup voice host switches saved with the cup', () => {
  it('a fresh server starts from the saved switches, and the current ones can be read to save', () => {
    const v = new CupVoice();
    v.join('c1', { ...info, saved: { watchTalk: false, muted: [ids[2]] } }, ids[1], who(1), false);
    const st = v.state('c1')!;
    expect(st.watchTalk).toBe(false);
    expect(st.people[0].username).toBe('p1');
    expect(() => v.join('c1', info, ids[2], who(2), true)).toThrow(CUP_VOICE_TEXT.muted);
    v.setMuted('c1', info, ids[0], ids[2], false);
    v.setWatchTalk('c1', info, ids[0], true);
    expect(v.settingsOf('c1')).toEqual({ watchTalk: true, muted: [] });
  });
});
