// Named cups and trophy tiers: the cup's kind from its format, and a tier from its players and the champion's wins.
import { CUP_KIND_NAMES, CUP_TIER_MIN, CUP_TIERS, CUPS, type CupCore, type CupFormat, type CupKind, type CupSettings, type CupTier, type CupTrophy, type CupTrophyLook, type CupView } from '../../types.js';
import { planShape } from './plan.js';

/** the named cup for these settings: knockout games of 3 or 4 make a Tables Cup */
export function cupKindOf(s: Pick<CupSettings, 'format' | 'koSize'>): CupKind {
  if (s.format === 'league') return 'league';
  if (s.format === 'groups') return 'groups';
  if (s.format === 'open') return 'open';
  return s.koSize > 2 ? 'tables' : 'knockout';
}

/** "Knockout Cup", "Team League Shield" */
export function cupKindName(kind: CupKind, teams: boolean): string {
  const name = CUP_KIND_NAMES[kind] ?? CUP_KIND_NAMES.knockout;
  return teams ? `Team ${name}` : name;
}

/** the tier for a cup of this many players whose champion won this many matches */
export function cupTier(players: number, wins: number): CupTier {
  const score = players + 2 * wins;
  let tier: CupTier = 'bronze';
  for (const t of CUP_TIERS) if (score >= CUP_TIER_MIN[t]) tier = t;
  return tier;
}

/** players in a cup of this many sides (a team counts both) */
export const cupPlayers = (sides: number, teams: boolean): number => sides * (teams ? 2 : 1);

/** matches the champion side won: decided matches of 2 or more sides where it shares 1st (free passes don't count); an open cup counts at most CUPS.openBest, from its table */
export function championWins(cup: Pick<CupCore, 'matches' | 'championId'> & Partial<Pick<CupCore, 'settings'> & Pick<CupView, 'tables'>>): number {
  const champ = cup.championId;
  if (!champ) return 0;
  const row = cup.tables?.league?.find((r) => r.side === champ);
  if (cup.settings?.format === 'open' && row) return Math.min(CUPS.openBest, row.won);
  const won = cup.matches.filter((m) => {
    const r = m.result;
    if (!r || r.how === 'bye' || r.how === 'void' || m.slots.length < 2) return false;
    return m.slots.some((x) => x.side === champ) && (r.places[0] ?? []).includes(champ);
  }).length;
  return cup.settings?.format === 'open' ? Math.min(CUPS.openBest, won) : won;
}

/** the most matches a champion can win in a cup of this many sides (one a round in each stage; the biggest group) */
export function cupMostWins(s: CupSettings, sides: number): number {
  if (s.format === 'open') return CUPS.openBest;
  const core = planShape(s, sides);
  let groups = 0;
  let rest = 0;
  for (const st of core.stages) {
    const rounds = new Set(core.matches.filter((m) => m.stage === st.id && m.slots.length >= 2 && m.label !== 'Third place').map((m) => m.round)).size;
    if (st.kind === 'group') groups = Math.max(groups, rounds);
    else rest += rounds;
  }
  return groups + rest;
}

/** the best tier a cup with these settings and sides can give */
export function cupTopTier(s: CupSettings, sides: number): CupTier {
  return cupTier(cupPlayers(sides, s.teams), cupMostWins(s, Math.max(2, sides)));
}

/** the old trophy look that fits each named cup (settings.trophy, kept for older apps) */
export const CUP_KIND_LOOK: Record<CupKind, CupTrophyLook> = { knockout: 'gold', tables: 'silver', league: 'kalash', groups: 'diamond', open: 'gold' };

/** a won trophy's named cup; older trophies go by their format */
export function trophyKind(t: Pick<CupTrophy, 'kind' | 'format'>): CupKind {
  if (t.kind) return t.kind;
  const byFormat: Record<CupFormat, CupKind> = { knockout: 'knockout', league: 'league', groups: 'groups', open: 'open' };
  return byFormat[t.format] ?? 'knockout';
}

/** a won trophy's tier; older trophies go by their size alone */
export function trophyTier(t: Pick<CupTrophy, 'tier' | 'sides' | 'teams'>): CupTier {
  return t.tier ?? cupTier(cupPlayers(t.sides, t.teams), 0);
}
