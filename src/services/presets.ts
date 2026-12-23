import { ObjectId } from 'mongodb';
import type { Collections, PresetDoc } from '../db/documents.js';
import { ApiError } from '../http/errors.js';
import { gameInfo, GAME_CATALOG, PRESETS_PER_GAME, type GameConfig, type GameKind, type RoomPreset } from '../types.js';

export interface PresetInput {
  name: string;
  config: GameConfig;
  bots: number;
}

/** the same settings without choices that cost coins (Ludo's two dice): those go back to their setting's default */
function freeConfig(config: GameConfig): GameConfig {
  if (!config.opts) return config;
  const specs = gameInfo(config.game).options;
  const free = Object.entries(config.opts).filter(([id, v]) => !specs.find((o) => o.id === id)?.choices.find((c) => c.value === v)?.extra);
  return { ...config, opts: Object.fromEntries(free) };
}

const toPreset = (d: PresetDoc): RoomPreset => ({ id: d._id.toHexString(), name: d.name, game: d.game, config: freeConfig(d.config), bots: d.bots, updatedAt: d.updatedAt.toISOString() });

/** saved lobby settings per account: PRESETS_PER_GAME per game, saving an existing name replaces it */
export class PresetService {
  constructor(private readonly cols: Collections) {}

  /** one game's presets (or every game's), newest first */
  async list(userId: ObjectId, game?: GameKind): Promise<RoomPreset[]> {
    const docs = await this.cols.presets
      .find({ userId, ...(game ? { game } : {}) })
      .sort({ updatedAt: -1 })
      .limit(GAME_CATALOG.length * PRESETS_PER_GAME)
      .toArray();
    return docs.map(toPreset);
  }

  async save(userId: ObjectId, input: PresetInput, now = new Date()): Promise<RoomPreset> {
    const game = input.config.game;
    const key = input.name.toLowerCase();
    const set = { name: input.name, config: freeConfig(input.config), bots: input.bots, updatedAt: now };
    const replaced = await this.cols.presets.findOneAndUpdate({ userId, game, key }, { $set: set }, { returnDocument: 'after' });
    if (replaced) return toPreset(replaced);
    if ((await this.cols.presets.countDocuments({ userId, game })) >= PRESETS_PER_GAME) {
      throw new ApiError(409, `You can keep ${PRESETS_PER_GAME} presets per game. Delete one first`);
    }
    const doc: PresetDoc = { _id: new ObjectId(), userId, game, key, ...set };
    try {
      await this.cols.presets.insertOne(doc);
    } catch (err) {
      // the same name saved twice at once: the other save wins
      if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'That preset was just saved. Try again');
      throw err;
    }
    return toPreset(doc);
  }

  /** the deleted preset's game, or null when it wasn't theirs */
  async remove(userId: ObjectId, id: ObjectId): Promise<GameKind | null> {
    const doc = await this.cols.presets.findOneAndDelete({ _id: id, userId });
    return doc?.game ?? null;
  }
}
