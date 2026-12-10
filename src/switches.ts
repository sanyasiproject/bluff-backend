import { BlockedWords, cleanBlockedList } from './blockedWords.js';
import { GameError } from './game.js';
import {
  BANNER_MAX,
  BLOCKED_WORD_LEN,
  BLOCKED_WORDS_MAX,
  GAME_CATALOG,
  type AppBanner,
  type AppChat,
  type AppMaintenance,
  type GameConfig,
  type GameKind,
  type GameSwitch,
  type PublicSeason,
  type PublicSettings,
  type SettingsPatch,
} from './types.js';

/** the saved part of the remote switches (in the settings document) */
export interface SwitchesState {
  games: Partial<Record<GameKind, GameSwitch>>;
  banner: AppBanner | null;
  maintenance: AppMaintenance;
  /** chat switches; missing: all on */
  chat?: Partial<AppChat>;
  /** blocked words for names and chat (cleaned, lower case); missing: none */
  blockedWords?: string[];
  updatedAt: Date | null;
}

const KINDS = GAME_CATALOG.map((g) => g.kind);
const ON: GameSwitch = { enabled: true, hidden: false, isNew: null };
const CHAT_ON: AppChat = { room: true, quick: true, dm: true, voice: true, cupVoice: true };
const CHAT_KEYS = ['room', 'quick', 'dm', 'voice', 'cupVoice'] as const;

/** remote switches held in memory: every room create, start and game switch checks them for free */
export class Switches {
  private state: SwitchesState = { games: {}, banner: null, maintenance: { on: false }, updatedAt: null };
  /** the ranked season, read live from the settings (none on a guest-only server) */
  seasonInfo: (() => PublicSeason) | null = null;
  /** the blocked words, ready to check names and mask chat */
  readonly words = new BlockedWords();
  /** games by plays in the last POPULAR_DAYS days, most first (set by the server's timer) */
  popular: GameKind[] = [];

  /** replaces everything (loaded from the database) */
  set(state: Partial<SwitchesState>): void {
    this.state = {
      games: state.games ?? {},
      banner: state.banner ?? null,
      maintenance: state.maintenance ?? { on: false },
      chat: { ...CHAT_ON, ...state.chat },
      blockedWords: state.blockedWords ?? [],
      updatedAt: state.updatedAt ?? null,
    };
    this.words.set(this.state.blockedWords ?? []);
  }

  /** room chat, quick chat and private messages, filled in with defaults (all on) */
  chat(): AppChat {
    return { ...CHAT_ON, ...this.state.chat };
  }

  get saved(): SwitchesState {
    return this.state;
  }

  /** every game's switch, filled in with defaults */
  games(): Record<GameKind, GameSwitch> {
    return Object.fromEntries(KINDS.map((k) => [k, { ...ON, ...this.state.games[k] }])) as Record<GameKind, GameSwitch>;
  }

  gameOf(kind: GameKind): GameSwitch {
    return { ...ON, ...this.state.games[kind] };
  }

  enabled(kind: GameKind): boolean {
    return this.gameOf(kind).enabled;
  }

  get maintenanceOn(): boolean {
    return this.state.maintenance.on;
  }

  /** a new room's opts: the game's saved defaults */
  defaultsOf(kind: GameKind): GameConfig['opts'] | undefined {
    const d = this.state.games[kind]?.defaults;
    return d && Object.keys(d).length > 0 ? { ...d } : undefined;
  }

  /** what apps read; an expired banner is left out */
  publicView(now = Date.now()): PublicSettings {
    const banner = this.state.banner && (this.state.banner.until === undefined || this.state.banner.until > now) ? { ...this.state.banner } : null;
    const games = Object.fromEntries(
      KINDS.map((k) => {
        const s = this.gameOf(k);
        const isNew = typeof s.isNew === 'boolean' ? s.isNew : !!GAME_CATALOG.find((g) => g.kind === k)?.isNew;
        return [k, { enabled: s.enabled, hidden: s.hidden, isNew, ...(s.defaults && Object.keys(s.defaults).length > 0 ? { defaults: { ...s.defaults } } : {}) }];
      }),
    ) as PublicSettings['games'];
    const season = this.seasonInfo?.();
    const popular = this.popular.length > 0 ? { popular: [...this.popular] } : {};
    return { games, banner, maintenance: { ...this.state.maintenance }, chat: this.chat(), ...(season ? { season } : {}), ...popular, updatedAt: this.state.updatedAt?.toISOString() ?? null };
  }

  /** the state after a patch, and a line per change ("games.ludo.hidden: false → true"); nothing is applied */
  preview(patch: SettingsPatch, now = new Date()): { next: SwitchesState; changes: string[] } {
    const changes: string[] = [];
    const show = (v: unknown) => (v === undefined || v === null ? '–' : JSON.stringify(v));
    const games = { ...this.state.games };
    for (const [kind, part] of Object.entries(patch.games ?? {}) as [GameKind, Partial<GameSwitch>][]) {
      const before = this.gameOf(kind);
      const after: GameSwitch = { ...before, ...part };
      if (part.defaults !== undefined && Object.keys(part.defaults ?? {}).length === 0) delete after.defaults;
      for (const f of ['enabled', 'hidden', 'isNew', 'defaults'] as const) {
        if (show(before[f]) !== show(after[f])) changes.push(`games.${kind}.${f}: ${show(before[f])} → ${show(after[f])}`);
      }
      games[kind] = after;
    }
    let banner = this.state.banner;
    if (patch.banner !== undefined && show(patch.banner) !== show(banner)) {
      changes.push(`banner: ${show(banner)} → ${show(patch.banner)}`);
      banner = patch.banner;
    }
    let maintenance = this.state.maintenance;
    if (patch.maintenance !== undefined && show(patch.maintenance) !== show(maintenance)) {
      changes.push(`maintenance: ${show(maintenance)} → ${show(patch.maintenance)}`);
      maintenance = patch.maintenance;
    }
    const chat = this.chat();
    for (const f of CHAT_KEYS) {
      const v = patch.chat?.[f];
      if (v !== undefined && v !== chat[f]) {
        changes.push(`chat.${f}: ${show(chat[f])} → ${show(v)}`);
        chat[f] = v;
      }
    }
    let blockedWords = this.state.blockedWords ?? [];
    if (patch.blockedWords !== undefined) {
      const before = new Set(blockedWords);
      const after = new Set(patch.blockedWords);
      const added = patch.blockedWords.filter((w) => !before.has(w));
      const removed = blockedWords.filter((w) => !after.has(w));
      if (added.length > 0 || removed.length > 0) {
        changes.push(`blockedWords: +${added.length} (${added.join(', ')}) −${removed.length} (${removed.join(', ')})`);
        blockedWords = [...patch.blockedWords];
      }
    }
    return { next: { games, banner, maintenance, chat, blockedWords, updatedAt: changes.length > 0 ? now : this.state.updatedAt }, changes };
  }
}

const bool = (v: unknown, what: string): boolean => {
  if (typeof v !== 'boolean') throw new GameError(`${what} must be on or off`);
  return v;
};

const text = (v: unknown, what: string, required: boolean): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new GameError(`${what} is empty`);
    return undefined;
  }
  if (typeof v !== 'string') throw new GameError(`${what} must be text`);
  // no markup: apps show it as plain text anyway
  const t = v.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  if (required && !t) throw new GameError(`${what} is empty`);
  if (t.length > BANNER_MAX) throw new GameError(`${what} is longer than ${BANNER_MAX} characters`);
  return t || undefined;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** one game's option defaults: only that game's option ids with one of their choices */
export function parseDefaults(kind: GameKind, v: unknown): GameConfig['opts'] {
  if (!isObject(v)) throw new GameError('Option defaults must be a list of settings');
  const specs = GAME_CATALOG.find((g) => g.kind === kind)?.options ?? [];
  const out: Record<string, string | number | boolean> = {};
  for (const [id, value] of Object.entries(v)) {
    const spec = specs.find((o) => o.id === id);
    if (!spec) throw new GameError(`${kind} has no setting "${id}"`);
    if (!spec.choices.some((c) => c.value === value)) throw new GameError(`${kind}: "${String(value)}" is not a choice for ${id}`);
    out[id] = value as string | number | boolean;
  }
  return out;
}

/** PUT /api/admin/settings: every field is checked; unknown games or fields are refused */
export function parseSettingsPatch(body: unknown, now = Date.now()): SettingsPatch {
  if (!isObject(body)) throw new GameError('Invalid request body');
  const patch: SettingsPatch = {};
  for (const key of Object.keys(body)) if (!['games', 'banner', 'maintenance', 'chat', 'blockedWords'].includes(key)) throw new GameError(`Unknown setting "${key}"`);
  if (body.games !== undefined) {
    if (!isObject(body.games)) throw new GameError('games must be a list by game');
    patch.games = {};
    for (const [kind, raw] of Object.entries(body.games)) {
      if (!KINDS.includes(kind as GameKind)) throw new GameError(`Unknown game "${kind}"`);
      if (!isObject(raw)) throw new GameError(`${kind}: invalid switch`);
      const part: Partial<GameSwitch> = {};
      for (const [f, v] of Object.entries(raw)) {
        if (f === 'enabled' || f === 'hidden') part[f] = bool(v, `${kind} ${f}`);
        else if (f === 'isNew') part.isNew = v === null ? null : bool(v, `${kind} NEW`);
        else if (f === 'defaults') part.defaults = v === null ? {} : parseDefaults(kind as GameKind, v);
        else throw new GameError(`${kind}: unknown field "${f}"`);
      }
      patch.games[kind as GameKind] = part;
    }
  }
  if (body.banner !== undefined) {
    if (body.banner === null) patch.banner = null;
    else {
      if (!isObject(body.banner)) throw new GameError('Invalid banner');
      const b = body.banner;
      if (b.kind !== 'info' && b.kind !== 'warn') throw new GameError('Banner kind must be info or warn');
      const until = b.until === undefined || b.until === null ? undefined : b.until;
      if (until !== undefined && (typeof until !== 'number' || !Number.isFinite(until) || until <= now)) throw new GameError('Banner end must be in the future');
      const textHi = text(b.textHi, 'Hindi banner text', false);
      patch.banner = { text: text(b.text, 'Banner text', true)!, kind: b.kind, ...(textHi ? { textHi } : {}), ...(until !== undefined ? { until: until as number } : {}) };
    }
  }
  if (body.maintenance !== undefined) {
    if (!isObject(body.maintenance)) throw new GameError('Invalid maintenance');
    const m = body.maintenance;
    const t = text(m.text, 'Maintenance text', false);
    const tHi = text(m.textHi, 'Hindi maintenance text', false);
    patch.maintenance = { on: bool(m.on, 'Maintenance'), ...(t ? { text: t } : {}), ...(tHi ? { textHi: tHi } : {}) };
  }
  if (body.chat !== undefined) {
    if (!isObject(body.chat)) throw new GameError('Invalid chat switches');
    const chat: Partial<AppChat> = {};
    for (const [f, v] of Object.entries(body.chat)) {
      if (!(CHAT_KEYS as readonly string[]).includes(f)) throw new GameError(`chat: unknown field "${f}"`);
      chat[f as keyof AppChat] = bool(v, `Chat ${f}`);
    }
    if (Object.keys(chat).length > 0) patch.chat = chat;
  }
  if (body.blockedWords !== undefined) {
    if (!Array.isArray(body.blockedWords) || body.blockedWords.some((w) => typeof w !== 'string')) throw new GameError('Blocked words must be a list of words');
    const clean = cleanBlockedList(body.blockedWords as string[], BLOCKED_WORDS_MAX, BLOCKED_WORD_LEN);
    if ('error' in clean) throw new GameError(clean.error);
    patch.blockedWords = clean.words;
  }
  if (Object.keys(patch).length === 0) throw new GameError('Nothing to change');
  return patch;
}

/** a game's name for messages */
export const gameName = (kind: GameKind): string => GAME_CATALOG.find((g) => g.kind === kind)?.name ?? kind;

/** refused messages players see */
export const SWITCH_TEXT = {
  disabled: (kind: GameKind) => `${gameName(kind)} is switched off for now. Pick another game`,
  maintenance: 'The app is under maintenance right now. New rooms are paused, try again soon',
  roomChat: 'Chat is turned off for now',
  quickChat: 'Quick chat is turned off for now',
  dm: 'Private messages are turned off for now',
  voice: 'Voice is turned off for now',
  cupVoice: 'Voice is turned off in cups for now',
} as const;
