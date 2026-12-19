// Every class a live room can hold, so the codec can rebuild it after a restart.
import { secureRandom } from '../cards.js';
import { Position } from '../chess/position.js';
import { Board } from '../chess/core/board.js';
import { CarromSim } from '../carrom/physics.js';
import { Crazy7Game } from '../crazy7/game.js';
import { Game } from '../game.js';
import { AnkGame } from '../games/ank/game.js';
import { BingoGame } from '../games/bingo/game.js';
import { BombGame } from '../games/bomb/game.js';
import { seeded } from '../games/bomb/tasks.js';
import { CarromGame } from '../games/carrom/game.js';
import { ChessTable } from '../games/chess/game.js';
import { ColorWarGame } from '../games/colorwar/game.js';
import { DotsGame } from '../games/dots/game.js';
import { FruitGame } from '../games/fruit/game.js';
import { GomokuGame } from '../games/gomoku/game.js';
import { GotiGame } from '../games/goti/game.js';
import { KancheGame } from '../games/kanche/game.js';
import { NimGame } from '../games/nim/game.js';
import { WythoffGame } from '../games/wythoff/game.js';
import { FibNimGame } from '../games/fibnim/game.js';
import { GrundyGame } from '../games/grundy/game.js';
import { StaircaseGame } from '../games/staircase/game.js';
import { CoinRowGame } from '../games/coinrow/game.js';
import { StoneRowGame } from '../games/stonerow/game.js';
import { ChompGame } from '../games/chomp/game.js';
import { DomineeringGame } from '../games/domineering/game.js';
import { AainaGame } from '../games/aaina/game.js';
import { KhazanaGame } from '../games/khazana/game.js';
import { HawaGame } from '../games/hawa/game.js';
import { BandarGame } from '../games/bandar/game.js';
import { HissaGame } from '../games/hissa/game.js';
import { ImliGame } from '../games/imli/game.js';
import { JhoomarGame } from '../games/jhoomar/game.js';
import { KhotaSikkaGame } from '../games/khotasikka/game.js';
import { MirchiGame } from '../games/mirchi/game.js';
import { DhoopGame } from '../games/dhoop/game.js';
import { RaatBazaarGame } from '../games/raatbazaar/game.js';
import { BarsaatGame } from '../games/barsaat/game.js';
import { HaddGame } from '../games/hadd/game.js';
import { MelaGame } from '../games/mela/game.js';
import { LudoGame } from '../games/ludo/game.js';
import { NavaGame } from '../games/nava/game.js';
import { RastaGame } from '../games/rasta/game.js';
import { RmcsGame } from '../games/rmcs/game.js';
import { SeaGame } from '../games/seabattle/game.js';
import { SikkaGame } from '../games/sikka/game.js';
import { SnakesGame } from '../games/snakes/game.js';
import { SpikesGame } from '../games/spikes/game.js';
import { SprintGame } from '../games/sprint/game.js';
import { TapuGame } from '../games/tapu/game.js';
import { UtttCore } from '../games/uttt/core.js';
import { UtttGame } from '../games/uttt/game.js';
import { dictionary } from '../games/wordhunt/dictionary.js';
import { WordHuntGame } from '../games/wordhunt/game.js';
import { RangGame } from '../rang/game.js';
import { ReplayRecorder } from '../replay.js';
import { Room } from '../rooms.js';
import { Codec, type ClassSpec } from './codec.js';
import { chessHistory, dartsSaved, plain } from './specs.js';
import { MindDuel } from '../games/mindkit/duel.js';

/** a pile game: field by field, then MindDuel.revive */
const mind = (name: string, ctor: ClassSpec['ctor']): ClassSpec => ({ name, ctor, revive: (o) => MindDuel.revive(o as unknown as MindDuel) });

export const ROOM_CLASSES: ClassSpec[] = [
  plain('Room', Room),
  plain('ReplayRecorder', ReplayRecorder),
  plain('Game', Game),
  plain('Crazy7Game', Crazy7Game),
  plain('RangGame', RangGame),
  plain('LudoGame', LudoGame),
  plain('SnakesGame', SnakesGame),
  plain('RmcsGame', RmcsGame),
  dartsSaved,
  plain('DotsGame', DotsGame),
  plain('ColorWarGame', ColorWarGame),
  plain('FruitGame', FruitGame),
  plain('SpikesGame', SpikesGame),
  plain('ChessTable', ChessTable),
  plain('CarromGame', CarromGame),
  plain('CarromSim', CarromSim),
  plain('BombGame', BombGame),
  plain('SeaGame', SeaGame),
  plain('GomokuGame', GomokuGame),
  plain('KancheGame', KancheGame),
  plain('GotiGame', GotiGame),
  plain('UtttGame', UtttGame),
  plain('SikkaGame', SikkaGame),
  plain('UtttCore', UtttCore),
  plain('WordHuntGame', WordHuntGame),
  plain('BingoGame', BingoGame),
  plain('NavaGame', NavaGame),
  plain('RastaGame', RastaGame),
  plain('AnkGame', AnkGame),
  plain('TapuGame', TapuGame),
  plain('SprintGame', SprintGame),
  // a knockout saved before round winners plays on with none
  mind('NimGame', NimGame),
  mind('WythoffGame', WythoffGame),
  mind('FibNimGame', FibNimGame),
  mind('GrundyGame', GrundyGame),
  mind('StaircaseGame', StaircaseGame),
  plain('CoinRowGame', CoinRowGame),
  plain('StoneRowGame', StoneRowGame),
  plain('ChompGame', ChompGame),
  // a game saved before L corners plays on with dominoes only
  { name: 'DomineeringGame', ctor: DomineeringGame, revive: (o) => DomineeringGame.revive(o as unknown as DomineeringGame) },
  plain('AainaGame', AainaGame),
  plain('KhazanaGame', KhazanaGame),
  plain('HawaGame', HawaGame),
  plain('BandarGame', BandarGame),
  plain('HissaGame', HissaGame),
  plain('ImliGame', ImliGame),
  plain('JhoomarGame', JhoomarGame),
  plain('KhotaSikkaGame', KhotaSikkaGame),
  plain('MirchiGame', MirchiGame),
  plain('DhoopGame', DhoopGame),
  plain('RaatBazaarGame', RaatBazaarGame),
  plain('BarsaatGame', BarsaatGame),
  plain('HaddGame', HaddGame),
  plain('MelaGame', MelaGame),
  plain('Position', Position as unknown as ClassSpec['ctor']),
  plain('Board', Board),
  chessHistory,
];

/** fresh function fields by name: clocks read real time, random sources start anew */
export const FIELD_FUNCTIONS: Record<string, () => unknown> = {
  now: () => () => Date.now(),
  rand: () => secureRandom,
  jitter: () => Math.random,
  tr: () => seeded(secureRandom(2 ** 31)),
};

const isDict = (v: object) => 'firstChild' in v && 'nextSibling' in v && 'tier' in v && v === dictionary();

export const roomCodec = new Codec(ROOM_CLASSES, FIELD_FUNCTIONS, [{ name: 'wordList', is: isDict, get: dictionary }]);
