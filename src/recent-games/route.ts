import type { Handler } from 'hono';
import type { Bindings } from '../config';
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
    const items = await listRecentGames(db, limit);
    return c.json({ items }, 200, { 'Cache-Control': 'public, max-age=60' });
  } catch {
    console.warn('recent_games_db_unavailable');
    return c.json({ error: 'recent_games_unavailable' }, 503);
  }
};
