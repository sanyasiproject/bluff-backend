import { BlockedWords, cleanBlockedList } from './blockedWords.js';
import { GameError } from './game.js';
import {
  BANNER_MAX,
  BLOCKED_WORD_LEN,
  BLOCKED_WORDS_MAX,
  COIN_RULES,
  COIN_RULES_MAX,
  CUPS,
  EXTRA_KINDS,
  GAME_CATALOG,
  gameGives,
  gamePrices,
  type AppBanner,
  type AppChat,
  type AppMaintenance,
  type CoinPrices,
  type CoinRules,
  type ExtraKind,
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
  /** coin prices; missing parts: COIN_RULES */
  coins?: Partial<CoinRules>;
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
  /** coins can be paid here (a server with accounts); off: everything is free and apps get no prices */
  paid = false;
  private priced: { state: SwitchesState; popular: GameKind[]; prices: CoinPrices } | null = null;

  /** replaces everything (loaded from the database) */
  set(state: Partial<SwitchesState>): void {
    this.state = {
      games: state.games ?? {},
      banner: state.banner ?? null,
      maintenance: state.maintenance ?? { on: false },
      chat: { ...CHAT_ON, ...state.chat },
      blockedWords: state.blockedWords ?? [],
      coins: state.coins ?? {},
      updatedAt: state.updatedAt ?? null,
    };
    this.words.set(this.state.blockedWords ?? []);
  }

  /** the admin's coin prices, filled in with defaults */
  coinRules(): CoinRules {
    const c = this.state.coins ?? {};
    return { ...COIN_RULES, ...c, fixed: { ...c.fixed } };
  }

  /** what games, messages and cup entries cost now (worked out again when the switches or the plays change) */
  prices(): CoinPrices {
    if (!this.paid) return { games: {}, emoji: 0, ready: 0, typed: 0, cupEntryMax: 0, guestsFree: true };
    if (this.priced?.state !== this.state || this.priced.popular !== this.popular) {
      const r = this.coinRules();
      const games = gamePrices(r, this.popular, (k) => this.enabled(k));
      const gives = gameGives(r, this.popular, (k) => this.enabled(k));
      const extras = Object.fromEntries(EXTRA_KINDS.map((k) => [k, r[k]])) as Record<ExtraKind, number>;
      this.priced = { state: this.state, popular: this.popular, prices: { games, ...(Object.keys(gives).length > 0 && { gives }), emoji: r.emoji, ready: r.ready, typed: r.typed, cupEntryMax: r.cupEntryMax, guestsFree: r.guestsFree, ...extras } };
    }
    return this.priced.prices;
  }

  /** coins each player pays when a game of this kind starts now (0: free) */
  priceOf(kind: GameKind): number {
    return this.prices().games[kind] ?? 0;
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
    const coins = this.paid ? { coins: this.prices() } : {};
    return { games, banner, maintenance: { ...this.state.maintenance }, chat: this.chat(), ...(season ? { season } : {}), ...popular, ...coins, updatedAt: this.state.updatedAt?.toISOString() ?? null };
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
    let coins = this.state.coins ?? {};
    if (patch.coins !== undefined) {
      const before = this.coinRules();
      const { fixed, ...rest } = patch.coins;
      const after: CoinRules = { ...before, ...rest, fixed: { ...before.fixed } };
      for (const [kind, n] of Object.entries(fixed ?? {}) as [GameKind, number | null][]) {
        if (n === null) delete after.fixed[kind];
        else after.fixed[kind] = n;
        if (show(before.fixed[kind]) !== show(after.fixed[kind])) changes.push(`coins.fixed.${kind}: ${show(before.fixed[kind])} → ${show(after.fixed[kind])}`);
      }
      for (const f of COIN_KEYS) if (before[f] !== after[f]) changes.push(`coins.${f}: ${show(before[f])} → ${show(after[f])}`);
      if (after.top > 0 && after.low > after.top) throw new GameError('The lowest price is above the highest one');
      if (after.giveTop > 0 && after.giveLow > after.giveTop) throw new GameError('The least a game gives is above the most one gives');
      coins = after;
    }
    return { next: { games, banner, maintenance, chat, blockedWords, coins, updatedAt: changes.length > 0 ? now : this.state.updatedAt }, changes };
  }
}

/** the coin rules besides the games' own prices, in the order changes are listed */
const COIN_KEYS = ['allFree', 'top', 'low', 'share', 'giveTop', 'giveLow', 'giveShare', 'emoji', 'ready', 'typed', ...EXTRA_KINDS, 'cupEntryMax', 'guestsFree'] as const;

/** an extra's name when its price is refused */
const EXTRA_NAMES: Record<ExtraKind, string> = {
  sound: 'The sound button price',
  big: 'The big message price',
  throwAll: 'The price to throw at everyone',
  throwBack: 'The price to throw 3 back',
  comeback: 'The Bomb Pass come back price',
  rethrow: 'The Darts throw again price',
  radar: 'The Sea Battle radar price',
  twoDice: 'The two dice price',
  hardMission: 'The hard mission price',
};

/** a whole number of coins (or percent) from min to max */
const whole = (v: unknown, what: string, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new GameError(`${what} must be a whole number from ${min} to ${max.toLocaleString('en-IN')}`);
  return v;
};

/** coin prices: only known fields; the biggest a host's entry can be is 0 (off) or at least the smallest */
function parseCoinRules(v: unknown): NonNullable<SettingsPatch['coins']> {
  if (!isObject(v)) throw new GameError('Invalid coin prices');
  const out: NonNullable<SettingsPatch['coins']> = {};
  for (const [f, raw] of Object.entries(v)) {
    if (f === 'allFree') out.allFree = bool(raw, 'All games free');
    else if (f === 'guestsFree') out.guestsFree = bool(raw, 'Free for guests');
    else if (f === 'top') out.top = whole(raw, 'The highest game price', 0, COIN_RULES_MAX.game);
    else if (f === 'low') out.low = whole(raw, 'The lowest game price', 1, COIN_RULES_MAX.game);
    else if (f === 'share') out.share = whole(raw, 'Games that cost coins', 0, 100);
    else if (f === 'giveTop') out.giveTop = whole(raw, 'The most a game gives', 0, COIN_RULES_MAX.game);
    else if (f === 'giveLow') out.giveLow = whole(raw, 'The least a game gives', 1, COIN_RULES_MAX.game);
    else if (f === 'giveShare') out.giveShare = whole(raw, 'Games that give coins', 0, 100);
    else if (f === 'emoji') out.emoji = whole(raw, 'The emoji price', 0, COIN_RULES_MAX.message);
    else if (f === 'ready') out.ready = whole(raw, 'The ready message price', 0, COIN_RULES_MAX.message);
    else if (f === 'typed') out.typed = whole(raw, 'The own message price', 0, COIN_RULES_MAX.message);
    else if ((EXTRA_KINDS as readonly string[]).includes(f)) out[f as ExtraKind] = whole(raw, EXTRA_NAMES[f as ExtraKind], 0, COIN_RULES_MAX.extra);
    else if (f === 'cupEntryMax') {
      out.cupEntryMax = whole(raw, 'The highest cup entry', 0, COIN_RULES_MAX.cupEntry);
      if (out.cupEntryMax > 0 && out.cupEntryMax < CUPS.entryMin) throw new GameError(`The highest cup entry must be 0 (off) or at least ${CUPS.entryMin}`);
    } else if (f === 'fixed') {
      if (!isObject(raw)) throw new GameError('Game prices must be a list by game');
      out.fixed = {};
      for (const [kind, n] of Object.entries(raw)) {
        if (!KINDS.includes(kind as GameKind)) throw new GameError(`Unknown game "${kind}"`);
        out.fixed[kind as GameKind] = n === null ? null : whole(n, `${kind}'s price`, -COIN_RULES_MAX.game, COIN_RULES_MAX.game);
      }
    } else throw new GameError(`coins: unknown field "${f}"`);
  }
  return out;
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
    const choice = spec.choices.find((c) => c.value === value);
    if (!choice) throw new GameError(`${kind}: "${String(value)}" is not a choice for ${id}`);
    // nobody pays for a choice they didn't make themselves
    if (choice.extra) throw new GameError(`${kind}: "${choice.label}" costs coins, so it can't be what every room starts with`);
    out[id] = value as string | number | boolean;
  }
  return out;
}

/** PUT /api/admin/settings: every field is checked; unknown games or fields are refused */
export function parseSettingsPatch(body: unknown, now = Date.now()): SettingsPatch {
  if (!isObject(body)) throw new GameError('Invalid request body');
  const patch: SettingsPatch = {};
  for (const key of Object.keys(body)) if (!['games', 'banner', 'maintenance', 'chat', 'blockedWords', 'coins'].includes(key)) throw new GameError(`Unknown setting "${key}"`);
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
  if (body.coins !== undefined) {
    const coins = parseCoinRules(body.coins);
    if (Object.keys(coins).length > 0) patch.coins = coins;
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
