import { IMAGE_TIMEOUT_MS } from '../config';
import { readLimitedBody } from '../utils/read-limited-body';

export interface DownloadedImage {
  bytes: Uint8Array;
  contentType: string;
}

const IMAGE_HOSTS = new Set([
  'atum-img-lp1.cdn.nintendo.net',
  'cdn-image-e0d67c509fb203858ebcb2fe3f88c2aa.baas.nintendo.com',
]);
const MAX_AVATAR_BYTES = 512 * 1024;
const MAX_GAME_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PROXY_RESOURCE = /^\/api\/presence\/resources\/(baas|atum)\/[\w.-]+$/;

function isAllowedImage(url: URL, presenceOrigin: string | undefined): boolean {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  return IMAGE_HOSTS.has(url.hostname)
    || (url.origin === presenceOrigin && PROXY_RESOURCE.test(url.pathname) && !url.search);
}

export function isImageContentType(contentType: string | undefined): contentType is string {
  return contentType !== undefined && IMAGE_MIME_TYPES.has(contentType);
}

async function loadImage(source: string | null, presenceOrigin: string | undefined, maxBytes: number): Promise<DownloadedImage | null> {
  if (!source) return null;

  try {
    const url = new URL(source);
    if (!isAllowedImage(url, presenceOrigin)) return null;

    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (!response.ok || !isImageContentType(contentType)) {
      void response.body?.cancel().catch(() => {});
      return null;
    }

    const bytes = await readLimitedBody(response, maxBytes);
    return bytes.byteLength > 0 ? { bytes, contentType } : null;
  } catch {
    return null;
  }
}

export function loadAvatarImage(source: string | null, presenceOrigin?: string) {
  return loadImage(source, presenceOrigin, MAX_AVATAR_BYTES);
}

export function loadGameImage(source: string | null, presenceOrigin?: string) {
  return loadImage(source, presenceOrigin, MAX_GAME_IMAGE_BYTES);
}
