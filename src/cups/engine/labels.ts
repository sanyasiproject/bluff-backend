// Words for cups in plain English ('league' is the "Points table", a bye a "free pass"): cards, round and side names, spot sources, times, results.
import { CUPS, type CupCore, type CupFormat, type CupMatchView, type CupPlayoff, type CupPointsRule, type CupSettings, type CupSrc, type CupView } from '../../types.js';

/** the formats as the wizard and the cup page show them ('league' is the "Points table") */
export const CUP_FORMAT_INFO: Record<CupFormat, { name: string; emoji: string; tagline: string; howTo: string[] }> = {
  knockout: {
    name: 'Knockout',
    emoji: '⚔️',
    tagline: "Win and go on. Lose and you're out",
    howTo: ['Play in games of 2, 3 or 4', 'Winners go on to the next round', 'Then the semi-finals and the final', 'Win the final to lift the cup'],
  },
  league: {
    name: 'Points table',
    emoji: '📊',
    tagline: 'Play every round, top the table',
    howTo: ['Everyone plays once each round', 'Wins and good places earn points', 'The table shows who leads', 'The top players go to the playoffs'],
  },
  groups: {
    name: 'Groups',
    emoji: '🧩',
    tagline: 'Small groups first, then a knockout',
    howTo: ['Players are split into 2 or 4 groups', 'Each group plays a small points table', 'The top 1 or 2 of each group go on', 'Then a knockout to the final'],
  },
  open: {
    name: 'Open cup',
    emoji: '🌙',
    tagline: 'Join any time, play whoever is free',
    howTo: ['It stays open all evening: join any time', 'Tap Play now to play whoever is free', `Your best ${CUPS.openBest} games count`, 'Top of the table when it closes wins'],
  },
};

/** what comes after a points table; top: how many go on from the table (0: the table's top wins) */
export const CUP_PLAYOFF_INFO: Record<CupPlayoff, { name: string; short: string; top: number; howTo: string }> = {
  none: { name: 'No playoffs', short: 'Top of the table wins', top: 0, howTo: 'Whoever tops the table after the last round wins the cup' },
  final: { name: 'Final', short: 'Top 2 play the final', top: 2, howTo: '1st plays 2nd in the final' },
  ladder3: { name: 'Ladder', short: 'Top 3 climb to the final', top: 3, howTo: '2nd plays 3rd. The winner plays 1st in the final' },
  semis4: { name: 'Semi-finals', short: 'Top 4: semis, then final', top: 4, howTo: '1st plays 4th and 2nd plays 3rd. The winners play the final' },
  ipl4: {
    name: 'IPL style',
    short: 'Top 2 get two chances',
    top: 4,
    howTo: '1st v 2nd: the winner goes to the final. 3rd v 4th: the loser is out. Then the two left play for the other final spot',
  },
  table3: { name: 'Final table of 3', short: 'Top 3 play one final game', top: 3, howTo: 'The top 3 play one final game. Whoever comes 1st wins the cup' },
  table4: { name: 'Final table of 4', short: 'Top 4 play one final game', top: 4, howTo: 'The top 4 play one final game. Whoever comes 1st wins the cup' },
};

/** how points-table and group games give points */
export const CUP_POINTS_INFO: Record<CupPointsRule, { name: string; short: string }> = {
  classic: { name: '3 · 2 · 1', short: 'Win 3, draw 1. Bigger games: 3 for 1st down to 0 for last' },
  winner: { name: 'Winner only', short: 'Only 1st scores: 3 points. A shared 1st gets 1' },
};

/** how a team match plays a game (cupTeamPlay's answer), as a badge and a hint */
export const CUP_TEAM_PLAY_INFO: Record<'pairs' | 'duo' | 'four' | 'boards', { badge: string; hint: string }> = {
  pairs: { badge: 'Pair up', hint: 'Each team shares one seat' },
  duo: { badge: '2v2', hint: 'Partners play one 2v2 game' },
  four: { badge: '4 in one game', hint: 'Both pairs in one game, places add up' },
  boards: { badge: '2 boards', hint: 'Two 1v1 games at once' },
};

/** team cups' Pair up switch (CupSettings.pairs) */
export const CUP_PAIRS_INFO = {
  name: 'Pair up',
  short: 'Pair up · each team shares one seat',
  howTo: "Either partner plays the team's seat. Games that can't be shared play the usual way",
} as const;

/** who plays whom: picked at random when the cup starts, or arranged by the host */
export const CUP_DRAW_INFO: Record<CupSettings['draw'], { name: string; short: string }> = {
  random: { name: 'Random', short: 'Who plays whom is picked at random' },
  host: { name: 'I arrange', short: 'You arrange who plays whom' },
};

/** a time to join a ready match: "5 min", "2 hours", "1 day"; 0 is "No limit" */
export function waitText(min: number): string {
  if (!min) return 'No limit';
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${min / 60} ${min === 60 ? 'hour' : 'hours'}`;
  return `${min / 1440} ${min === 1440 ? 'day' : 'days'}`;
}

/** 1st, 2nd, 3rd, 4th .. 11th, 12th, 13th, 21st */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

/** a knockout round's name, counted from the end: Final, Semi-finals, Quarter-finals, Round of 16, else Round 1, 2.. */
export function koRoundName(roundsLeft: number, sides: number, round: number): string {
  if (roundsLeft <= 1) return 'Final';
  if (roundsLeft === 2) return 'Semi-finals';
  if (roundsLeft === 3) return 'Quarter-finals';
  if (roundsLeft === 4 && sides === 16) return 'Round of 16';
  return `Round ${round + 1}`;
}

/** the phase key that picks a knockout round's game ('final', 'semi', 'quarter', 'r16', 'r1'..) */
export function koPhaseKey(roundsLeft: number, sides: number, round: number): string {
  const name = koRoundName(roundsLeft, sides, round);
  if (name === 'Final') return 'final';
  if (name === 'Semi-finals') return 'semi';
  if (name === 'Quarter-finals') return 'quarter';
  if (name === 'Round of 16') return 'r16';
  return `r${round + 1}`;
}

/** a phase key in words: 'semi' is "Semi-finals", 'r2' is "Round 2" */
export function phaseName(key: string): string {
  const fixed: Record<string, string> = {
    final: 'Final',
    semi: 'Semi-finals',
    quarter: 'Quarter-finals',
    r16: 'Round of 16',
    league: 'Points table',
    groups: 'Groups',
    playoffs: 'Playoffs',
  };
  const round = /^r(\d+)$/.exec(key);
  return fixed[key] ?? (round ? `Round ${round[1]}` : key);
}

/** an entrant's name (solo) or a team's name */
export function sideName(cup: Pick<CupView, 'entrants' | 'teams'>, side: string): string {
  return cup.teams.find((t) => t.id === side)?.name ?? cup.entrants.find((e) => e.id === side)?.name ?? 'Someone';
}

/** where an empty spot comes from: "Winner of Semi-final 1", "Loser of Qualifier 1", "Group A · 2nd", "Points table · 3rd" */
export function srcText(cup: CupCore, src: CupSrc): string {
  if ('stage' in src) return `${cup.stages.find((s) => s.id === src.stage)?.name ?? 'Table'} · ${ordinal(src.rank)}`;
  const m = cup.matches.find((x) => x.id === src.match);
  if (!m) return 'To be decided';
  // a free pass sends its one side straight on
  if (m.slots.length === 1) return m.slots[0].src ? srcText(cup, m.slots[0].src) : 'Free pass';
  const name = cup.matches.filter((x) => x.label === m.label).length > 1 ? `Match ${m.no}` : m.label;
  if (src.place === 1) return `Winner of ${name}`;
  if (src.place === 2 && m.advance === 1 && m.slots.length === 2) return `Loser of ${name}`;
  return `${ordinal(src.place)} in ${name}`;
}

/** "Ravi", "Ravi and Amit", "Ravi, Amit and Priya" */
const andList = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** a decided match in one plain line ("Ravi won, Amit didn't come"); '' while it's on */
export function resultText(cup: CupCore & Pick<CupView, 'entrants' | 'teams'>, m: CupMatchView): string {
  const r = m.result;
  if (!r) return '';
  const name = (s: string) => sideName(cup, s);
  const names = (xs: string[]) => andList(xs.map(name));
  if (r.how === 'bye') return `Free pass for ${names(r.places[0] ?? [])}`;
  const absent = m.absent ?? [];
  // an open cup drops a game when someone didn't come, or it was over at once (or never)
  if (r.how === 'void') return cup.settings.format !== 'open' ? 'Nobody came' : absent.length ? `${names(absent)} didn't come` : 'No points for this one';
  const order = r.places.flat().filter((s) => !absent.includes(s));
  const many = m.advance > 0 && m.slots.length > 2;
  const top = m.advance > 0 ? order.slice(0, m.advance) : (r.places[0] ?? []).filter((s) => !absent.includes(s));
  const did = many ? `${names(top)} ${top.length > 1 ? 'go on' : 'goes on'}` : `${names(top)} won`;
  if (r.how === 'toss') return `${did} on a coin toss`;
  if (r.how === 'walkover') {
    const missing = m.slots.flatMap((x) => (x.side && absent.includes(x.side) ? [x.side] : []));
    const away = missing.filter((s) => !cup.gone.includes(s));
    const left = missing.filter((s) => cup.gone.includes(s));
    return [did, away.length ? `${names(away)} didn't come` : '', left.length ? `${names(left)} left` : ''].filter(Boolean).join(', ');
  }
  if (m.slots.length !== 2) return did;
  if ((r.places[0]?.length ?? 0) > 1) return `${names(r.places[0])} drew`;
  const [winner, loser] = r.places.flat();
  const score = m.bestOf > 1 && loser ? ` ${m.score[winner] ?? 0}–${m.score[loser] ?? 0}` : '';
  return loser ? `${name(winner)} beat ${name(loser)}${score}` : did;
}
