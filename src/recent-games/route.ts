import type { Handler } from 'hono';
import type { Bindings } from '../config';
import { isImageContentType } from '../presence/images';
import { gameImageKey, gameImageUrl } from './images';
import { listRecentGames } from './storage';

const DEFAULT_LIMIT = 3;
const MAX_LIMIT = 50;

export const recentGamesRoute: Handler<{ Bindings: Bindings }> = async (c) => {
  c.header('Cache-Control', 'no-store');
  const db = c.env?.RECENT_GAMES_DB;
  if (!db) return c.json({ error: 'recent_games_disabled' }, 404);

  const limits = c.req.queries('limit');
  let limit = DEFAULT_LIMIT;
  if (limits) {
    const [value] = limits;
    limit = Number(value);
    if (limits.length !== 1 || !/^[1-9][0-9]*$/.test(value) || limit > MAX_LIMIT) {
      return c.json({ error: 'invalid_limit' }, 400);
    }
  }

  try {
    const hasImages = !!c.env.RECENT_GAMES_IMAGES;
    const items = (await listRecentGames(db, limit)).map(({ imageKey, ...game }) => ({
      ...game,
      imageUrl: hasImages && imageKey === gameImageKey(game.titleId) ? gameImageUrl(game.titleId) : null,
    }));
    return c.json({ items }, 200, { 'Cache-Control': 'public, max-age=60' });
  } catch {
    console.warn('recent_games_db_unavailable');
    return c.json({ error: 'recent_games_unavailable' }, 503);
  }
};

export const gameImageRoute: Handler<{ Bindings: Bindings }> = async (c) => {
  c.header('Cache-Control', 'no-store');
  const bucket = c.env?.RECENT_GAMES_IMAGES;
  const titleId = c.req.param('titleId');
  if (!c.env?.RECENT_GAMES_DB || !bucket || !titleId || !/^[0-9a-f]{16}$/.test(titleId)) {
    return c.json({ error: 'game_image_not_found' }, 404);
  }

  try {
    const etag = c.req.header('If-None-Match');
    const onlyIf = etag ? new Headers({ 'If-None-Match': etag }) : undefined;
    const object = await bucket.get(gameImageKey(titleId), { onlyIf });
    if (!object) return c.json({ error: 'game_image_not_found' }, 404);

    const contentType = object.httpMetadata?.contentType;
    if (!isImageContentType(contentType)) {
      if ('body' in object) void object.body.cancel().catch(() => {});
      return c.json({ error: 'game_image_not_found' }, 404);
    }

    const headers = {
      'Cache-Control': 'public, max-age=86400',
      'Content-Type': contentType,
      'ETag': object.httpEtag,
      'X-Content-Type-Options': 'nosniff',
    };
    return 'body' in object ? c.body(object.body, 200, headers) : c.body(null, 304, headers);
  } catch {
    console.warn('recent_games_image_unavailable');
    return c.json({ error: 'game_image_unavailable' }, 503);
  }
};
