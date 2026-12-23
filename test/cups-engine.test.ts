import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CUP_DRAW_INFO,
  CUP_FORMAT_INFO,
  CUP_PLAYOFF_INFO,
  CUP_POINTS_INFO,
  cupPlaceOf,
  koRoundName,
  liveSides,
  matchSides,
  noShow,
  ordinal,
  phaseName,
  readyMatches,
  reportGame,
  resultText,
  sideLeft,
  sideName,
  srcText,
  standings,
} from '../src/cups/engine/index.js';
import type { CupCore, CupView } from '../src/types.js';
import { match, rules, start } from './cups-helpers.js';

const ENGINE = new URL('../src/cups/engine/', import.meta.url);
let gameNo = 0;
/** plays ready matches (first listed side wins) while pick says so */
const playWhile = (cup: CupCore, pick: (stage: string) => boolean) => {
  for (let i = 0; i < 500; i++) {
    const m = readyMatches(cup).find((x) => pick(x.stage));
    if (!m) return;
    reportGame(cup, m.id, { places: liveSides(cup, m).map((s) => [s]), at: 1, gameId: `e${++gameNo}` }, () => 0);
  }
};

describe('the engine stays pure and shareable', () => {
  it('imports only its own files and the shared types, with no Node, clock or Math.random', () => {
    const files = readdirSync(ENGINE).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual(['flow.ts', 'index.ts', 'labels.ts', 'match.ts', 'open.ts', 'plan.ts', 'play.ts', 'prize.ts', 'settings.ts', 'status.ts', 'table.ts', 'trophy.ts']);
    for (const f of files) {
      const text = readFileSync(new URL(f, ENGINE), 'utf8');
      for (const [, spec] of text.matchAll(/(?:from|import) '([^']+)'/g)) expect(spec, f).toMatch(/^(\.\/[a-z]+\.js|\.\.\/\.\.\/types\.js)$/);
      expect(text, f).not.toMatch(/process\.|require\(|Date\.now\(|Math\.random\(|from 'node:/);
    }
  });
});

describe('labels', () => {
  it('names knockout rounds from the end', () => {
    expect([4, 3, 2, 1].map((left, r) => koRoundName(left, 16 >> r, r))).toEqual(['Round of 16', 'Quarter-finals', 'Semi-finals', 'Final']);
    expect([5, 4, 3, 2, 1].map((left, r) => koRoundName(left, [16, 10, 6, 4, 2][r], r))).toEqual(['Round 1', 'Round 2', 'Quarter-finals', 'Semi-finals', 'Final']);
    expect(['final', 'semi', 'quarter', 'r16', 'r2', 'league', 'groups', 'playoffs'].map(phaseName)).toEqual([
      'Final',
      'Semi-finals',
      'Quarter-finals',
      'Round of 16',
      'Round 2',
      'Points table',
      'Groups',
      'Playoffs',
    ]);
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th']);
  });

  it('says where an empty spot comes from', () => {
    const ko = start(rules({ thirdPlace: true }), 12).cup;
    const sf1 = match(ko, 'Semi-final 1');
    expect(srcText(ko, sf1.slots[0].src!)).toBe('Winner of Quarter-final 1');
    expect(srcText(ko, match(ko, 'Third place').slots[1].src!)).toBe('Loser of Semi-final 2');
    // labels shared by several matches give way to the match number; a bye passes on its own source
    const r16 = ko.matches.filter((m) => m.label === 'Round of 16');
    expect(r16.length).toBe(4);
    expect(srcText(ko, { match: r16[1].id, place: 1 })).toBe(`Winner of Match ${r16[1].no}`);
    expect(srcText(ko, { match: ko.matches.find((m) => m.label === 'Free pass')!.id, place: 1 })).toBe('Free pass');
    const heats = start(rules({ koSize: 3, koAdvance: 2, koDuelFinals: true }), 5).cup;
    expect(heats.matches.map((m) => m.label)).toEqual(['Quarter-final 1', 'Quarter-final 2', 'Free pass', 'Semi-final', 'Final']);
    expect(srcText(heats, match(heats, 'Final').slots[0].src!)).toBe('Winner of Quarter-final 1');
    expect(srcText(heats, { match: heats.matches[0].id, place: 2 })).toBe('2nd in Quarter-final 1');
    const groups = start(rules({ format: 'groups' }), 8).cup;
    expect(srcText(groups, match(groups, 'Semi-final 1').slots[1].src!)).toBe('Group B · 2nd');
    const ipl = start(rules({ format: 'league', playoff: 'ipl4' }), 6).cup;
    expect(match(ipl, 'Qualifier 2').slots.map((s) => srcText(ipl, s.src!))).toEqual(['Loser of Qualifier 1', 'Winner of Eliminator']);
    expect(srcText(ipl, match(ipl, 'Qualifier 1').slots[0].src!)).toBe('Points table · 1st');
  });

  it('names sides and describes formats, playoffs and points', () => {
    const view = {
      entrants: [{ id: 'u1', name: 'Ravi' }] as CupView['entrants'],
      teams: [{ id: 't1', name: 'Team Sher', emoji: '🦁', color: '#ff8a3d', members: ['u1', 'u2'] as [string, string] }],
    };
    expect([sideName(view, 't1'), sideName(view, 'u1'), sideName(view, 'zz')]).toEqual(['Team Sher', 'Ravi', 'Someone']);
    for (const info of Object.values(CUP_FORMAT_INFO)) expect(info.howTo.length).toBeGreaterThanOrEqual(3);
    expect(Object.fromEntries(Object.entries(CUP_PLAYOFF_INFO).map(([k, v]) => [k, v.top]))).toEqual({ none: 0, final: 2, ladder3: 3, semis4: 4, ipl4: 4, table3: 3, table4: 4 });
    expect(Object.keys(CUP_POINTS_INFO)).toEqual(['classic', 'winner']);
    expect([CUP_FORMAT_INFO.league.name, CUP_DRAW_INFO.random.name, CUP_DRAW_INFO.host.name]).toEqual(['Points table', 'Random', 'I arrange']);
    // plain words everywhere: no byes, walkovers, matchdays, seeds or turning up
    const words: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') words.push(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk([CUP_FORMAT_INFO, CUP_PLAYOFF_INFO, CUP_POINTS_INFO, CUP_DRAW_INFO]);
    expect(words.join(' | ')).not.toMatch(/\b(bye|walkover|matchday|seed|turn up|league)/i);
  });

  it('says how a match was decided in one plain line', () => {
    const names = ['Ravi', 'Amit', 'Priya', 'Neha'];
    const view = (cup: CupCore) => ({ ...cup, entrants: cup.sides.map((id, i) => ({ id, name: names[i] ?? id })) as CupView['entrants'], teams: [] });
    const ko = start(rules({ format: 'knockout', bestOf: 3 }), 4);
    const [sf1, sf2] = [match(ko.cup, 'Semi-final 1'), match(ko.cup, 'Semi-final 2')];
    const v = view(ko.cup);
    const [a, b] = matchSides(sf1);
    expect(resultText(v, sf1)).toBe('');
    reportGame(ko.cup, sf1.id, { places: [[a], [b]], at: 1, gameId: 'r1' }, () => 0);
    reportGame(ko.cup, sf1.id, { places: [[a], [b]], at: 1, gameId: 'r2' }, () => 0);
    expect(resultText(v, sf1)).toBe(`${sideName(v, a)} beat ${sideName(v, b)} 2–0`);
    const [c, d] = matchSides(sf2);
    noShow(ko.cup, sf2.id, [c], ko.rand);
    expect(resultText(v, sf2)).toBe(`${sideName(v, d)} won, ${sideName(v, c)} didn't come`);
    const odd = start(rules({ format: 'knockout' }), 3);
    expect(resultText(view(odd.cup), odd.cup.matches.find((m) => m.label === 'Free pass')!)).toBe(`Free pass for ${sideName(view(odd.cup), odd.cup.sides[0])}`);
    const heat = start(rules({ format: 'knockout', koSize: 4, koAdvance: 2 }), 8);
    const g = heat.cup.matches[0];
    const [p, q, r, s] = matchSides(g);
    sideLeft(heat.cup, s, heat.rand);
    reportGame(heat.cup, g.id, { places: [[q], [p], [r]], at: 1, gameId: 'h1' }, () => 0);
    expect(resultText(view(heat.cup), g)).toBe(`${sideName(view(heat.cup), q)} and ${sideName(view(heat.cup), p)} go on`);
    const table = start(rules({ format: 'league', playoff: 'none' }), 4);
    const day = readyMatches(table.cup)[0];
    reportGame(table.cup, day.id, { places: [matchSides(day)], at: 1, gameId: 'd1' }, () => 0);
    expect(resultText(view(table.cup), day)).toBe(`${matchSides(day).map((x) => sideName(view(table.cup), x)).join(' and ')} drew`);
    const none = readyMatches(table.cup)[0];
    noShow(table.cup, none.id, matchSides(none), table.rand);
    expect(resultText(view(table.cup), none)).toBe('Nobody came');
  });
});

describe('stages', () => {
  it('a knockout match fed by tables waits only for its own groups', () => {
    const { cup } = start(rules({ format: 'groups', groupCount: 4, groupAdvance: 2, rounds: 3 }), 16);
    playWhile(cup, (st) => st === 'gA' || st === 'gB');
    expect(cup.stages.filter((s) => s.done).map((s) => s.id)).toEqual(['gA', 'gB']);
    const [qf1, qf2, qf3] = ['Quarter-final 1', 'Quarter-final 2', 'Quarter-final 3'].map((l) => match(cup, l));
    expect([qf1.status, qf2.status, qf3.status]).toEqual(['ready', 'waiting', 'ready']);
    expect(matchSides(qf1)).toEqual([standings(cup, 'gA')[0].side, standings(cup, 'gB')[1].side]);
  });

  it('places group exits behind everyone who went on', () => {
    const { cup } = start(rules({ format: 'groups', groupCount: 2, groupAdvance: 2, rounds: 3 }), 8);
    playWhile(cup, (st) => st.startsWith('g'));
    const a = standings(cup, 'gA');
    expect([cupPlaceOf(cup, a[0].side), cupPlaceOf(cup, a[2].side), cupPlaceOf(cup, a[3].side)]).toEqual([null, 5, 7]);
    playWhile(cup, () => true);
    expect(cupPlaceOf(cup, cup.championId!)).toBe(1);
    expect(cupPlaceOf(cup, a[3].side)).toBe(7);
  });

  it('never puts a side twice in one round', () => {
    for (const format of ['knockout', 'league', 'groups'] as const) {
      const { cup } = start(rules({ format, thirdPlace: true, playoff: 'ipl4', koSize: 2 }), 12);
      playWhile(cup, () => true);
      const seen = new Map<string, string[]>();
      for (const m of cup.matches) {
        const key = `${m.stage}:${m.round}`;
        const sides = [...(seen.get(key) ?? []), ...matchSides(m)];
        expect(new Set(sides).size, `${format} ${key}`).toBe(sides.length);
        seen.set(key, sides);
      }
    }
  });
});
