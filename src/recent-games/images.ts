import { isImageContentType, type DownloadedImage } from '../presence/images';

export function gameImageKey(titleId: string) {
  return 'games/' + titleId;
}

export function gameImageUrl(titleId: string) {
  return '/api/games/' + titleId + '/image';
}

export async function storeGameImage(
  bucket: R2Bucket,
  titleId: string,
  loadImage: () => Promise<DownloadedImage | null>,
): Promise<string | null> {
  const key = gameImageKey(titleId);
  const existing = await bucket.head(key);
  if (existing) return isImageContentType(existing.httpMetadata?.contentType) ? key : null;

  const image = await loadImage();
  if (!image) return null;
  const stored = await bucket.put(key, image.bytes, {
    onlyIf: new Headers({ 'If-None-Match': '*' }),
    httpMetadata: { contentType: image.contentType },
  });
  // Another isolate may have stored the image after the first HEAD.
  const object = stored ?? await bucket.head(key);
  return isImageContentType(object?.httpMetadata?.contentType) ? key : null;
}
