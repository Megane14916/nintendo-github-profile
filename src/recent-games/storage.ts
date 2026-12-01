import type { GamePresence } from '../model/presence';

interface RecentGameRow {
  titleId: string;
  title: string;
  totalPlayTimeMinutes: number | null;
  lastObservedAtMs: number;
  imageKey: string | null;
}

export async function recordRecentGame(db: D1Database, game: GamePresence['game'], fetchedAt: string) {
  if (!game?.titleId) return;

  await db.prepare(`
    INSERT INTO recent_games (title_id, title, total_play_time_minutes, last_observed_at_ms)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (title_id) DO UPDATE SET
      title = excluded.title,
      total_play_time_minutes = COALESCE(excluded.total_play_time_minutes, recent_games.total_play_time_minutes),
      last_observed_at_ms = excluded.last_observed_at_ms
    WHERE excluded.last_observed_at_ms > recent_games.last_observed_at_ms
  `).bind(game.titleId, game.title, game.totalPlayTimeMinutes, Date.parse(fetchedAt)).run();
}

export async function linkRecentGameImage(db: D1Database, titleId: string, key: string) {
  await db.prepare(`
    UPDATE recent_games SET image_key = ? WHERE title_id = ? AND image_key IS NULL
  `).bind(key, titleId).run();
}

export async function listRecentGames(db: D1Database, limit: number) {
  const { results } = await db.prepare(`
    SELECT title_id AS titleId, title, total_play_time_minutes AS totalPlayTimeMinutes,
      last_observed_at_ms AS lastObservedAtMs, image_key AS imageKey
    FROM recent_games
    ORDER BY last_observed_at_ms DESC, title_id ASC
    LIMIT ?
  `).bind(limit).all<RecentGameRow>();

  return results.map(({ lastObservedAtMs, ...game }) => ({
    ...game,
    lastObservedAt: new Date(lastObservedAtMs).toISOString(),
  }));
}
