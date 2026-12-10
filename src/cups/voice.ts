// Cup voice: one voice channel per cup for everyone who opened it (players and watchers), across its match rooms and its page.
// The server keeps who is in and passes connection messages between two accounts of the same cup; it never carries audio.
import { GameError } from '../game.js';
import { CUP_VOICE_MAX_MICS, CUP_VOICE_TEXT, type CupVoicePerson, type CupVoiceState } from '../types.js';

/** what voice needs to know about a cup */
export interface CupVoiceInfo {
  hostId: string;
  /** account ids of its players */
  players: string[];
  /** the host's switches saved with the cup (read when its voice first opens on this server) */
  saved?: { watchTalk: boolean; muted: string[] };
}

interface Person {
  socketId: string;
  name: string;
  username: string;
  avatar: string | null;
  mic: boolean;
}

interface Channel {
  people: Map<string, Person>;
  watchTalk: boolean;
  muted: Set<string>;
  info: CupVoiceInfo;
}

/** the socket.io room a cup's voice state goes to */
export const cupVoiceRoom = (cupId: string) => `cupvoice:${cupId}`;

export class CupVoice {
  private readonly channels = new Map<string, Channel>();

  /** the host's settings outlive an empty channel, so a cup keeps them while the server runs */
  private channel(cupId: string, info: CupVoiceInfo): Channel {
    let c = this.channels.get(cupId);
    if (!c) {
      c = { people: new Map(), watchTalk: info.saved?.watchTalk ?? true, muted: new Set(info.saved?.muted ?? []), info };
      this.channels.set(cupId, c);
    }
    c.info = info;
    return c;
  }

  /** may this account turn its mic on here */
  private canTalk(c: Channel, account: string): string | null {
    if (c.muted.has(account)) return CUP_VOICE_TEXT.muted;
    if (!c.info.players.includes(account) && account !== c.info.hostId && !c.watchTalk) return CUP_VOICE_TEXT.watchers;
    return null;
  }

  /** joins (or changes the mic of) one account; one cup voice per account, the newest connection wins. Returns the cups whose state changed */
  join(cupId: string, info: CupVoiceInfo, account: string, who: { socketId: string; name: string; username: string; avatar: string | null }, mic: boolean): string[] {
    const changed = this.leaveAll(account, cupId);
    const c = this.channel(cupId, info);
    if (mic) {
      const why = this.canTalk(c, account);
      if (why) throw new GameError(why);
      // at most CUP_VOICE_MAX_MICS on at once (someone already talking keeps theirs)
      const others = [...c.people].filter(([id, p]) => id !== account && p.mic).length;
      if (others >= CUP_VOICE_MAX_MICS && !c.people.get(account)?.mic) throw new GameError(CUP_VOICE_TEXT.full);
    }
    c.people.set(account, { ...who, mic });
    return [...changed, cupId];
  }

  /** leaves one cup's voice (only from the connection that is in it) */
  leave(cupId: string, account: string, socketId?: string): boolean {
    const p = this.channels.get(cupId)?.people.get(account);
    if (!p || (socketId && p.socketId !== socketId)) return false;
    this.channels.get(cupId)!.people.delete(account);
    return true;
  }

  /** leaves every cup's voice but one; the cups that changed */
  private leaveAll(account: string, except: string | null): string[] {
    const out: string[] = [];
    for (const [id, c] of this.channels) if (id !== except && c.people.delete(account)) out.push(id);
    return out;
  }

  /** a connection closed: out of any voice it was in; the cups that changed */
  dropSocket(socketId: string): string[] {
    const out: string[] = [];
    for (const [id, c] of this.channels) {
      for (const [account, p] of c.people) {
        if (p.socketId !== socketId) continue;
        c.people.delete(account);
        out.push(id);
      }
    }
    return out;
  }

  /** the connection an account is in this cup's voice with, or null */
  socketOf(cupId: string, account: string): string | null {
    return this.channels.get(cupId)?.people.get(account)?.socketId ?? null;
  }

  /** the host lets watchers talk or not; turning it off turns watchers' mics off */
  setWatchTalk(cupId: string, info: CupVoiceInfo, by: string, on: boolean): void {
    const c = this.channel(cupId, info);
    if (by !== info.hostId) throw new GameError(CUP_VOICE_TEXT.hostOnly);
    c.watchTalk = on;
    if (!on) for (const [account, p] of c.people) if (!info.players.includes(account) && account !== info.hostId) p.mic = false;
  }

  /** the host turns one person's mic off for the cup (or lets them talk again) */
  setMuted(cupId: string, info: CupVoiceInfo, by: string, account: string, muted: boolean): void {
    const c = this.channel(cupId, info);
    if (by !== info.hostId) throw new GameError(CUP_VOICE_TEXT.hostOnly);
    if (account === info.hostId) throw new GameError("You can't turn off your own mic here");
    if (muted) {
      c.muted.add(account);
      const p = c.people.get(account);
      if (p) p.mic = false;
    } else c.muted.delete(account);
  }

  /** the host's switches as they are now, to save with the cup */
  settingsOf(cupId: string): { watchTalk: boolean; muted: string[] } | null {
    const c = this.channels.get(cupId);
    return c ? { watchTalk: c.watchTalk, muted: [...c.muted] } : null;
  }

  /** everyone in the cup's voice, players first */
  state(cupId: string): CupVoiceState | null {
    const c = this.channels.get(cupId);
    if (!c) return null;
    const people: CupVoicePerson[] = [...c.people].map(([id, p]) => ({
      id,
      name: p.name,
      username: p.username,
      avatar: p.avatar,
      player: c.info.players.includes(id),
      host: id === c.info.hostId,
      mic: p.mic,
      muted: c.muted.has(id),
    }));
    people.sort((a, b) => Number(b.player) - Number(a.player) || a.name.localeCompare(b.name));
    return { cupId, people, watchTalk: c.watchTalk, hostId: c.info.hostId };
  }

  /** the admin turned voice off: everyone leaves every cup's voice; the cups that changed */
  clear(): string[] {
    const out: string[] = [];
    for (const [id, c] of this.channels) {
      if (c.people.size === 0) continue;
      c.people.clear();
      out.push(id);
    }
    return out;
  }
}
