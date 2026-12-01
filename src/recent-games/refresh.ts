import type { observePresence } from '../presence/provider';
import { storeGameImage } from './images';
import { linkRecentGameImage, recordRecentGame } from './storage';

export async function refreshRecentGames(
  db: D1Database,
  bucket: R2Bucket | undefined,
  { presence, loadGameImage }: Awaited<ReturnType<typeof observePresence>>,
) {
  const game = presence.game;
  if (!game?.titleId) return;
  const { titleId } = game;

  const [history, image] = await Promise.allSettled([
    recordRecentGame(db, game, presence.fetchedAt),
    bucket && storeGameImage(bucket, titleId, loadGameImage),
  ]);
  if (image.status === 'rejected') console.warn('recent_games_image_store_failed');
  if (history.status === 'rejected') throw history.reason;
  if (image.status !== 'fulfilled' || !image.value) return;

  try {
    await linkRecentGameImage(db, titleId, image.value);
  } catch {
    console.warn('recent_games_image_link_failed');
  }
}
