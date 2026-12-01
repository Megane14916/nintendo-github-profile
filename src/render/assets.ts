import { Buffer } from 'node:buffer';
import type { GamePresence } from '../model/presence';
import { loadAvatarImage, type DownloadedImage } from '../presence/images';

export interface CardAssets {
  avatarDataUri: string | null;
  gameImageDataUri: string | null;
}

function dataUri(image: DownloadedImage | null): string | null {
  if (!image) return null;
  const { bytes, contentType } = image;
  return 'data:' + contentType + ';base64,' + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export async function loadCardAssets(
  presence: GamePresence,
  imageProxyOrigin: string | undefined,
  loadGameImage: () => Promise<DownloadedImage | null>,
): Promise<CardAssets> {
  const [avatar, gameImage] = await Promise.all([
    loadAvatarImage(presence.user.avatarUrl, imageProxyOrigin),
    loadGameImage(),
  ]);
  return { avatarDataUri: dataUri(avatar), gameImageDataUri: dataUri(gameImage) };
}
