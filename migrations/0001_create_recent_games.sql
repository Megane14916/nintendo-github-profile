CREATE TABLE recent_games (
  title_id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  total_play_time_minutes INTEGER,
  last_observed_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX recent_games_order ON recent_games (last_observed_at_ms DESC, title_id ASC);
