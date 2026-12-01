import type { Bindings } from './config';
import app from './index';
import { refreshPresence } from './jobs/refresh-presence';
import { PresenceError } from './presence/error';
import { observePresence } from './presence/provider';
import { refreshRecentGames } from './recent-games/refresh';

// KV metadata deduplicates card writes across isolates. This guard covers all jobs in this isolate.
let refreshInProgress = false;
let lastStartedTick = -Infinity;

function logRefreshFailure(event: string, failure: unknown) {
  const safe = failure instanceof PresenceError ? failure : new PresenceError('storage', 'request-failed');
  console.error(event, { stage: safe.stage, code: safe.code, status: safe.status });
}

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },

  async scheduled(controller, env) {
    controller.noRetry();
    const { scheduledTime } = controller;
    if (refreshInProgress || scheduledTime <= lastStartedTick) return;
    refreshInProgress = true;
    lastStartedTick = scheduledTime;

    try {
      let observation: ReturnType<typeof observePresence> | undefined;
      const loadPresence = () => observation ??= observePresence(env);
      const db = env.RECENT_GAMES_DB;
      const [card, recentGames] = await Promise.allSettled([
        refreshPresence(env, scheduledTime, loadPresence),
        db && loadPresence().then((observed) => refreshRecentGames(db, env.RECENT_GAMES_IMAGES, observed)),
      ]);

      if (card.status === 'rejected') logRefreshFailure('presence_refresh_failed', card.reason);
      if (recentGames.status === 'rejected') logRefreshFailure('recent_games_refresh_failed', recentGames.reason);
      if (card.status === 'rejected') throw new Error('Presence refresh failed');
      if (recentGames.status === 'rejected') throw new Error('Recent games refresh failed');
    } finally {
      refreshInProgress = false;
    }
  },
} satisfies ExportedHandler<Bindings>;
