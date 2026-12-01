import type { Bindings } from './config';
import app from './index';
import { refreshPresence } from './jobs/refresh-presence';
import { PresenceError } from './presence/error';
import { observePresence } from './presence/provider';
import { recordRecentGame } from './recent-games/storage';

// KV metadata covers already-finished runs. This guard covers overlap in the same isolate.
let refreshInProgress = false;

async function refreshCard(env: Bindings, scheduledTime: number, loadPresence: () => ReturnType<typeof observePresence>) {
  if (refreshInProgress) return;
  refreshInProgress = true;
  try {
    await refreshPresence(env, scheduledTime, loadPresence);
  } finally {
    refreshInProgress = false;
  }
}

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
    let observation: ReturnType<typeof observePresence> | undefined;
    const loadPresence = () => observation ??= observePresence(env);
    const db = env.RECENT_GAMES_DB;
    const [card, recentGames] = await Promise.allSettled([
      refreshCard(env, scheduledTime, loadPresence),
      db && loadPresence().then(({ presence }) => recordRecentGame(db, presence.game, scheduledTime)),
    ]);

    if (card.status === 'rejected') logRefreshFailure('presence_refresh_failed', card.reason);
    if (recentGames.status === 'rejected') logRefreshFailure('recent_games_refresh_failed', recentGames.reason);
    if (card.status === 'rejected') throw new Error('Presence refresh failed');
    if (recentGames.status === 'rejected') throw new Error('Recent games refresh failed');
  },
} satisfies ExportedHandler<Bindings>;
