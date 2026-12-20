import { GameError } from '../../errors.js';
import type { GameEvent } from '../../tableTypes.js';
import type { AnnounceKind, BotLevel } from '../../types.js';
import { contestOver } from '../mindkit/contest.js';
import { payload } from '../mindkit/kit.js';
import type { GameModule } from '../module.js';
import { decide, type KhotaInfo } from './brain.js';
import { KhotaSikkaGame, type KhotaTally } from './game.js';

/** a bot's pause before it locks a forge or a claim (ms at human pace) */
export const KHOTA_BOT_PAUSE: [number, number] = [900, 2200];

const points = (k: number) => `${k} point${k === 1 || k === -1 ? '' : 's'}`;
const list = (xs: number[]) => xs.join(' ');
const PAN = ['A', 'B', 'C'];
const and = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const heavy = (dir: number) => (dir > 0 ? 'heavy' : 'light');

/** what a bot (or a stand-in) reads; 2v2: also the weighing its partner's Jugaad flipped (the partner sees it happen) */
export const khotaInfo = (g: KhotaSikkaGame, id: string): KhotaInfo => {
  const mate = g.mateOf(id);
  return { view: g.view(id, true), me: id, myFlip: g.flipOf(id), mateFlip: mate ? g.flipOf(mate) : null };
};

/** plays a game:move payload: forge, weigh, scales, claim, pass, jugaad */
function play(g: KhotaSikkaGame, id: string, raw: unknown): GameEvent[] {
  const p = payload(raw);
  const auto = p.auto === true && !g.bots.has(id);
  switch (p.type) {
    case 'forge':
      return g.forge(id, p.coin, p.dir, auto);
    case 'weigh':
      return g.weigh(id, p.left, p.right, auto);
    case 'scales':
      return g.scales(id, p.pans, p.ask, auto);
    case 'claim':
      return g.claim(id, p.coin, p.dir, auto);
    case 'pass':
      return g.pass(id, auto);
    case 'jugaad':
      return g.setJugaad(id, p.armed);
    default:
      throw new GameError('Invalid move');
  }
}

/** a bot's lock: its own choice; anything refused falls back to a pass (or a random forge) */
export function botLock(g: KhotaSikkaGame, id: string, level: BotLevel, rand: () => number = Math.random): GameEvent[] {
  const forging = g.phase === 'forge';
  // Expert arms its one Jugaad while forging
  if (forging && level === 'expert' && g.jugaad[id] === 'ready') g.setJugaad(id, true);
  try {
    return play(g, id, decide(khotaInfo(g, id), level, rand));
  } catch (err) {
    if (!(err instanceof GameError)) throw err;
    return forging ? g.forge(id, g.dealt[id][0], 1) : g.pass(id);
  }
}

function describe(g: KhotaSikkaGame, e: GameEvent, n: (id: string | null) => string): [AnnounceKind, string] | null {
  if (e.kind === 'gameOver') {
    // 2v2: both partners named, or both teams tie
    if (g.teams) return contestOver(g, (id) => g.scoreOf(id), n);
    if (g.aborted) return ['over', 'Game stopped, not enough players left. No coins moved'];
    if (g.closed) return ['over', 'Game over. Only bots are left playing'];
    const won = g.winners();
    if (won.length === 0) return ['over', 'Game over'];
    if (g.walkout) return ['over', `Game over. ${n(won[0])} wins 🎉`];
    const k = g.scores[won[0]];
    return ['over', won.length > 1 ? `Game over. ${won.map(n).join(' and ')} share first with ${points(k)} 🎉` : `Game over. ${n(won[0])} wins with ${points(k)} 🎉`];
  }
  if (e.kind !== 'khotasikka') return null;
  const x = e.ev;
  if (x.type === 'lock') return null;
  if (x.type === 'forged') return ['round', g.turnId ? `Every coin is forged. ${n(g.turnId)} weighs first` : 'Every coin is forged'];
  if (x.type === 'weigh') {
    if (x.ask === 'tilt') {
      const r = x.reading;
      const read = r === 0 ? 'level' : r > 0 ? `left pan down ${r}` : `right pan down ${-r}`;
      return ['play', `${n(x.playerId)} weighed ${list(x.pans[0])} against ${list(x.pans[1])}: ${read}`];
    }
    const pans = x.pans.map((p, i) => `${PAN[i]} (${list(p)})`).join(', ');
    const read = x.result.length === 3 ? 'all three level' : x.result.length === 1 ? `${x.ask}: pan ${PAN[x.result[0]]}` : `${x.ask}: pans ${and(x.result.map((i) => PAN[i]))}`;
    return ['play', `${n(x.playerId)} weighed three pans ${pans}: ${read}`];
  }
  if (x.claims.length === 0) return null;
  const parts: string[] = [];
  for (const coin of x.caught) {
    const hits = x.claims.filter((c) => c.right && c.coin === coin);
    const pts = hits[0]?.points ?? 0;
    parts.push(`${and(hits.map((c) => n(c.by)))} caught coin ${coin} (${heavy(hits[0]?.dir ?? 1)}): +${pts}${hits.length > 1 ? ' each' : ''}`);
  }
  for (const c of x.claims.filter((c) => !c.right)) parts.push(`${n(c.by)} was wrong about coin ${c.coin} (${heavy(c.dir)}): −1`);
  return ['play', parts.join('. ')];
}

export const khotasikkaModule: GameModule<KhotaSikkaGame> = {
  kind: 'khotasikka',
  create: (order, config, rand, botIds) => new KhotaSikkaGame(order, config, rand, botIds),
  view: (g, meId, seated) => ({ kind: 'khotasikka', khotasikka: g.view(meId, seated) }),
  // watchers never see dealt coins or forgeries before the end
  watchView: (g) => ({ kind: 'khotasikka', khotasikka: g.view('', false) }),
  move(g, playerId, raw) {
    return play(g, playerId, raw);
  },
  describe,
  // lock steps: bots lock one by one after a pause, then the deadline plays stand-ins
  auto(g) {
    if (g.over || !g.locking) return null;
    const bot = g.waiting().find((id) => g.bots.has(id));
    if (bot) {
      const [lo, hi] = KHOTA_BOT_PAUSE;
      const delayMs = lo + ((g.stepSeq * 7919 + g.locked.length * 104729) % (hi - lo));
      return { delayMs, run: () => botLock(g, bot, g.config.botLevel) };
    }
    return { delayMs: Math.max(0, (g.endsAt ?? Date.now()) - Date.now()), run: () => g.timeout() };
  },
  clock: () => null,
  // a person's botMove is the turn timer's stand-in, from their own view
  botMove: (g, botId, level, rand) => ({ ...decide(khotaInfo(g, botId), level, rand), auto: !g.bots.has(botId) }),
  onStart(g, seats) {
    // Play again: the worst place last game weighs first (ties: the earliest seat)
    let pick: string | null = null;
    let worst = -Infinity;
    for (const id of g.order) {
      const p = seats.find((s) => s.id === id)?.lastPlace;
      if (typeof p === 'number' && p > worst) {
        worst = p;
        pick = id;
      }
    }
    if (pick) g.startWith(pick);
  },
  checkStart(_config, players) {
    if (players < 2 || players > 5) throw new GameError('Khota Sikka is for 2 to 5 players');
  },
  turnKey: (g) => `${g.stepSeq}|${g.phase}|${g.turnId}|${g.locked.length}`,
  inPlay: (g, id) => g.inPlay(id),
  tallies: (g, id) => ({ ...((g.stats.get(id)?.tallies as KhotaTally | undefined) ?? {}) }),
  missionCounts: () => ({}),
};
