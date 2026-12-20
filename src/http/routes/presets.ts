import { ObjectId } from 'mongodb';
import type { Router } from 'express';
import type { Store } from '../../services/store.js';
import { GAME_CATALOG, PRESET_NAME_MAX, seatLimitOf, seatRulesOf, type GameConfig, type GameKind, type PresetsResponse, type RoomPreset } from '../../types.js';
import { asPayload, parseConfig } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser } from '../middleware.js';

const isGame = (v: unknown): v is GameKind => typeof v === 'string' && GAME_CATALOG.some((g) => g.kind === v);

function parsePresetName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/\p{Cc}/gu, '').replace(/\s+/g, ' ').trim() : '';
  if (name.length < 1 || name.length > PRESET_NAME_MAX) throw new ApiError(400, `Preset name must be 1 to ${PRESET_NAME_MAX} characters`);
  return name;
}

/** bots seated with the preset: none for games without bots, never every seat (the table's seats: up to 8 casual, 5 ranked or Pair up) */
function parsePresetBots(value: unknown, config: GameConfig): number {
  const game = config.game;
  const info = GAME_CATALOG.find((g) => g.kind === game);
  const max = info?.bots ? seatLimitOf(game, seatRulesOf(config)) - 1 : game === 'bluff' || game === 'crazy7' || game === 'rang' ? 4 : 0;
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > max) throw new ApiError(400, `Bots must be 0 to ${max}`);
  return value as number;
}

/** saved room settings on /api/me (already behind requireUser): list, save, delete */
export function addPresetRoutes(r: Router, store: Store): void {
  // ?game=ludo for one game's presets; without it, every game's
  r.get(
    '/presets',
    ah(async (req, res) => {
      const game = req.query.game;
      if (game !== undefined && !isGame(game)) throw new ApiError(400, 'Unknown game');
      const body: PresetsResponse = { presets: await store.presets.list(currentUser(res)._id, game) };
      res.json(body);
    }),
  );

  // { name, config (as room:config), bots }: the same name for the same game replaces it
  r.post(
    '/presets',
    ah(async (req, res) => {
      const p = asPayload(req.body);
      const name = parsePresetName(p.name);
      const config = parseConfig(asPayload(p.config));
      const bots = parsePresetBots(p.bots, config);
      const me = currentUser(res)._id;
      const preset: RoomPreset = await store.presets.save(me, { name, config, bots });
      const body: PresetsResponse & { preset: RoomPreset } = { preset, presets: await store.presets.list(me, config.game) };
      res.json(body);
    }),
  );

  r.delete(
    '/presets/:id',
    ah(async (req, res) => {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id) || id.length !== 24) throw new ApiError(404, 'Preset not found');
      const me = currentUser(res)._id;
      const game = await store.presets.remove(me, new ObjectId(id));
      if (!game) throw new ApiError(404, 'Preset not found');
      const body: PresetsResponse = { presets: await store.presets.list(me, game) };
      res.json(body);
    }),
  );
}
