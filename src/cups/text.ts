// What cups say: refusals, room notes, feed lines and notifications (plain English; the apps add the Hindi).
import { istClock } from '../days.js';
import { CUPS } from '../types.js';

const amount = (n: number): string => `${n.toLocaleString('en-IN')} coins`;

/** refusals players see */
export const CUP_TEXT = {
  noAccounts: 'Cups need accounts on this server',
  logIn: 'Log in to play cups',
  notFound: 'No cup with that code',
  busy: 'The cup is busy, try again',
  hostOnly: 'Only the host can do that',
  notIn: "You're not in this cup",
  started: 'This cup has already started',
  notRunning: "This cup isn't running",
  over: 'This cup is over',
  full: 'This cup is full',
  memberLimit: `You're in ${CUPS.memberLimit} cups. Finish one first`,
  hostLimit: `You host ${CUPS.hostLimit} cups. Finish one first`,
  tooFast: 'Too fast, slow down',
  /** any seat, host or settings change in a cup match room */
  roomLocked: 'This is a cup match: the cup decides who plays',
  noMatch: 'That match is not in this cup',
  matchDone: 'That match is over',
  notReady: "That match isn't ready yet",
  notYours: "You're not playing this match",
  boardDone: 'Your board is done. Watch the other one',
  captains: 'Your captains play the decider',
  noRoom: "That match hasn't started yet",
  paused: (game: string) => `Paused: ${game} is switched off`,
  updateApp: (game: string) => `Update the app (reload it) to play ${game}`,
  ownMatch: 'This is your own match: wait until its time to join runs out',
  nobodyHere: 'Nobody is here yet',
  notInMatch: "That player isn't in this match",
  teamsOnly: 'Teams are for team cups',
  seedsHost: 'Turn on "I arrange" to arrange who plays whom',
  seedsSolo: 'In team cups the team order is who plays whom',
  oddPlayers: 'Teams need an even number of players',
  teamsMax: (n: number) => `This cup takes up to ${n} teams`,
  oneTeam: 'Each player can be in one team',
  orderAll: 'Put every player in the order once',
  tooFewSides: (min: number, noun: string) => `Need at least ${min} ${noun} to start`,
  maxBelowJoined: (n: number, noun: string) => `${n} ${noun} have joined. Pick ${n} or more`,
  selfRemove: 'Use Leave to leave the cup',
  notEntrant: "They're not in this cup",
  friendsOnly: 'You can only invite friends',
  alreadyIn: 'Your friend is already in this cup',
  invitedJust: 'You just invited them. Try again in a few seconds',
  friendOffline: "Your friend is offline and hasn't turned on notifications. Send the WhatsApp link instead",
  friendOfflineNoPush: 'Your friend is offline. Send the WhatsApp link instead',
  nudgedJust: 'You just nudged them. Try again in a minute',
  nobodyMissing: 'Everyone is here',
  againState: 'A new cup can start once this one is over',
  closed: 'This cup has closed',
  openMake: 'An open cup is made new. Create one instead',
  openOnly: 'Play now is for open cups',
  openRuns: 'An open cup makes its own games',
  haveGame: 'You already have a game in this cup',
  mostGames: `You've played ${CUPS.openMax} games here, the most one cup allows`,
  removed: 'The host took you out of this cup',
  /** cups with an entry: more to pay than the app showed (older apps show nothing) */
  entryShown: (entry: number) => `This cup costs ${amount(entry)} to join. Reload the app and join again`,
  entryShort: (entry: number, have: number, host = false) => `You need ${amount(entry)} to ${host ? 'make this cup' : 'join'}. You have ${have.toLocaleString('en-IN')}`,
  entryMax: (most: number) => `The entry can be up to ${amount(most)}`,
  entryOff: 'Cups are free to join right now. Make the entry free',
} as const;

/** notes in a cup match room */
export const CUP_ROOM_TEXT = {
  allHere: 'All here! Starting…',
  noCount: "This game won't count",
  hostReplay: "The host restarted this game. This one won't count",
  hostGave: (name: string) => `The host gave this match to ${name}`,
  ended: 'The host ended the cup',
  decided: (line: string) => `🏆 ${line}`,
  nextGame: (sec: number) => `Next game in ${sec} s`,
  decider: 'Boards level: the captains play the decider',
  draw: 'A draw: playing again',
  tie: 'A tie for the last spot: playing again',
  stopped: 'The game stopped: playing again',
  updateApp: (name: string, game: string) => `${name} must update the app (reload it) to play ${game}`,
  /** room:kicked reasons */
  closedOver: 'This cup match is over',
  closedMoved: 'This cup match moved to another room',
  closedEnded: 'The cup has ended',
  /** open cups */
  tooShort: 'Too short: that game gives no points',
  timeUp: 'The cup is closing: this game took too long to count',
} as const;

/** lines in the cup's feed */
export const CUP_FEED_TEXT = {
  start: (n: number, noun: string) => `🏁 The cup has started with ${n} ${noun}`,
  ready: (label: string) => `▶ ${label} is ready`,
  replay: (label: string, why: 'draw' | 'tie' | 'stopped' | 'host') =>
    why === 'draw' ? `${label}: a draw, playing again` : why === 'tie' ? `${label}: a tie for the last spot, playing again` : why === 'host' ? `${label}: the host restarted the game` : `${label}: the game stopped, playing again`,
  decider: (label: string) => `${label}: boards level, the captains play the decider`,
  toss: (label: string, name: string) => `🪙 ${label}: the coin picked ${name}`,
  nobody: (label: string) => `${label}: nobody came. The host decides`,
  paused: (label: string, game: string) => `${label} is paused: ${game} is switched off`,
  left: (name: string) => `${name} left the cup`,
  teamOut: (name: string, team: string) => `${name} left: ${team} is out`,
  hostNow: (name: string) => `👑 ${name} is the host now`,
  champion: (name: string) => `🏆 ${name} won the cup!`,
  joined: (name: string) => `👋 ${name} joined`,
  removed: (name: string) => `The host took ${name} out of the cup`,
  open: (closeAt: number) => `🌙 The cup is open until ${istClock(closeAt)}`,
  meet: "⏰ It's time to meet: tap Play now",
  closing: '🔔 Time is up: games on now still count',
  notEnough: `Nobody won: it takes 2 players with ${CUPS.openMin} games each`,
  waits: (n: number) => `⏰ It's time! ${n === 1 ? '1 more player' : `${n} more players`} and it starts`,
  cantStart: (why: string) => `⏰ It's time, but it can't start yet: ${why}`,
  late: '⏰ The start time passed with nobody here. The host can start it',
  overNoChampion: 'The cup is over',
  ended: (why: string) => (why === 'host' ? 'The host ended the cup' : why === 'idle' ? 'The cup ended: no games for a long time' : 'The cup ended: it never started'),
} as const;

/** push notifications */
export const CUP_PUSH_TEXT = {
  readyTitle: (label: string) => `🏆 Your ${label} is ready`,
  readyBody: (cup: string, wait: string | null) => (wait ? `${cup} · join within ${wait}` : `${cup} · tap to play`),
  prizeTitle: (coins: number) => `🪙 You won ${coins.toLocaleString('en-IN')} coins!`,
  prizeBody: (cup: string, place: number) => (place === 0 ? `For playing ${cup} to the end` : `${place === 1 ? '🥇 1st' : place === 2 ? '🥈 2nd' : '🥉 3rd'} in ${cup}`),
  soonTitle: (cup: string, min: number) => (min > 0 ? `⏰ ${cup} ${min === 1 ? 'in 1 minute' : `in ${min} minutes`}` : `⏰ ${cup}: it's time!`),
  soonBody: (at: number, open: boolean) => (open ? `Everyone meets at ${istClock(at)}. Tap to play` : `It starts at ${istClock(at)}. Be there or you lose your match`),
  callTitle: (name: string) => `🎮 ${name} wants a game`,
  callBody: (cup: string) => `${cup} · tap to play now`,
  inviteTitle: (from: string) => `${from} invited you to a cup`,
  /** paid: their entry is still in, so coming back costs nothing */
  inviteBody: (cup: string, top: number, entry = 0, paid = false) =>
    paid ? `${cup} · Your entry is still in. Win up to ${amount(top)}` : entry > 0 ? `${cup} · Entry ${amount(entry)}. Win up to ${amount(top)}` : `${cup} · free entry, win up to ${amount(top)}`,
} as const;
