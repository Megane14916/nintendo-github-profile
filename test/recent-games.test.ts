import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getPlatformProxy, type PlatformProxy } from 'wrangler';
import offline from '../fixtures/offline.json';
import playing from '../fixtures/playing.json';
import app from '../src/index';
import { recordRecentGame } from '../src/recent-games/storage';
import { memoryKv } from './helpers/memory-kv';

const path = '/api/recent-games';
const endpoint = 'https://presence.example.invalid/json';
const now = Date.parse('2026-12-02T03:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
const id = (value: number) => value.toString(16).padStart(16, '0');
const titleId = id(1);
const imagePath = `/api/games/${titleId}/image`;
const imageKey = `games/${titleId}`;
const cover = 'https://atum-img-lp1.cdn.nintendo.net/game.png';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP8gAAAAASUVORK5CYII=';
const imageBytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
const interval = 120_000;
const game = { ...playing.friend.presence.game, shopUri: 'https://ec.nintendo.com/apps/' + titleId };
const observation = {
  friend: { ...playing.friend, presence: { ...playing.friend.presence, game } },
};

let platform: PlatformProxy<{ RECENT_GAMES_DB: D1Database; RECENT_GAMES_IMAGES: R2Bucket }>;
let migration: string[];
let worker: typeof import('../src/worker').default;

beforeAll(async () => {
  const dir = new URL('../migrations/', import.meta.url);
  const files = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  const sql = (await Promise.all(files.map((file) => readFile(new URL(file, dir), 'utf8')))).join('\n');
  migration = sql.split(';').map((statement) => statement.trim()).filter(Boolean);
  platform = await getPlatformProxy({
    configPath: fileURLToPath(new URL('./fixtures/wrangler.recent-games.json', import.meta.url)),
    persist: false,
    remoteBindings: false,
  });
});

beforeEach(async () => {
  vi.resetModules();
  worker = (await import('../src/worker')).default;
  vi.setSystemTime(now);
  const db = platform.env.RECENT_GAMES_DB;
  await db.batch(migration.map((statement) => db.prepare(statement)));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await platform?.env.RECENT_GAMES_DB.exec('DROP TABLE IF EXISTS recent_games');
  await platform?.env.RECENT_GAMES_IMAGES.delete(imageKey);
});

afterAll(async () => platform?.dispose());

function tick(scheduledTime = now) {
  return { scheduledTime, cron: '*/2 * * * *', noRetry: vi.fn() };
}

function mockPresence(getObservation: () => unknown = () => observation) {
  const fetch = vi.fn(async (url: string) => String(url) === endpoint
    ? Response.json(getObservation())
    : new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function d1Only() {
  return { RECENT_GAMES_DB: platform.env.RECENT_GAMES_DB };
}

function mockCover(imageResponse = () => new Response(imageBytes, { headers: { 'Content-Type': 'image/png' } })) {
  const fetch = vi.fn(async (url: string) => {
    if (String(url) === endpoint) return Response.json({
      friend: { ...observation.friend, presence: { ...observation.friend.presence, game: { ...game, imageUri: cover } } },
    });
    if (String(url) === cover) return imageResponse();
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function overrideBucket(overrides: { put?: R2Bucket['put']; get?: R2Bucket['get'] }) {
  return new Proxy(platform.env.RECENT_GAMES_IMAGES, {
    get: (target, key) => Reflect.get(overrides, key) ?? Reflect.get(target, key),
  });
}

it('returns distinct titles newest first with a default of three and a caller-selected limit', async () => {
  const db = platform.env.RECENT_GAMES_DB;
  for (const [value, time] of [[2, now - 2], [1, now - 2], [3, now - 3], [4, now - 4]]) {
    await recordRecentGame(db, { title: 'Game ' + value, titleId: id(value), totalPlayTimeMinutes: 6, imageUrl: null }, iso(time));
  }

  const request = async (query = '') => (await app.request(path + query, {}, d1Only())).json();
  expect(await request()).toMatchObject({ items: [{ titleId: id(1) }, { titleId: id(2) }, { titleId: id(3) }] });
  expect(await request('?limit=50')).toMatchObject({ items: [{ titleId: id(1) }, { titleId: id(2) }, { titleId: id(3) }, { titleId: id(4) }] });

  const replay = { title: 'Updated title', titleId: id(4), totalPlayTimeMinutes: null, imageUrl: 'https://private.invalid/image' };
  await recordRecentGame(db, replay, iso(now));
  await recordRecentGame(db, { ...replay, title: 'Older title', totalPlayTimeMinutes: 7 }, iso(now - 1));
  await recordRecentGame(db, { ...replay, title: 'Duplicate observation' }, iso(now));
  expect(await request('?limit=1')).toEqual({ items: [{
    titleId: id(4), title: 'Updated title', totalPlayTimeMinutes: 6, lastObservedAt: iso(now), imageUrl: null,
  }] });
});

it('distinguishes disabled and empty history and rejects invalid limits', async () => {
  const disabled = await app.request(path);
  expect(disabled.status).toBe(404);
  expect(disabled.headers.get('Cache-Control')).toBe('no-store');
  expect(await disabled.json()).toEqual({ error: 'recent_games_disabled' });

  const empty = await app.request(path, {}, d1Only());
  expect(empty.status).toBe(200);
  expect(empty.headers.get('Cache-Control')).toBe('public, max-age=60');
  expect(await empty.json()).toEqual({ items: [] });

  for (const query of ['', '0', '-1', '51', '01', '3.0', '1e1', '%203', '3%0A', '1&limit=2']) {
    const invalid = await app.request(path + '?limit=' + query, {}, d1Only());
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('Cache-Control')).toBe('no-store');
    expect(await invalid.json()).toEqual({ error: 'invalid_limit' });
  }
});

it('records fetch time and skips duplicate ticks, offline states and games without an ID', async () => {
  const kv = memoryKv();
  const env = { ...d1Only(), PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
  let payload: unknown = observation;
  const fetch = mockPresence(() => payload);

  const scheduledTime = now - 120_000;
  await worker.scheduled(tick(scheduledTime), env);
  await worker.scheduled(tick(scheduledTime), env);
  expect(kv.put).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.filter(([url]) => url.toString() === endpoint)).toHaveLength(1);
  payload = offline;
  await worker.scheduled(tick(now + 120_000), env);
  payload = playing;
  await worker.scheduled(tick(now + 240_000), env);

  expect(await (await app.request(path, {}, env)).json()).toEqual({ items: [{
    titleId, title: game.name, totalPlayTimeMinutes: 125, lastObservedAt: iso(now), imageUrl: null,
  }] });
});

it('records history even when the card KV read fails', async () => {
  const kv = memoryKv();
  kv.getWithMetadata.mockRejectedValueOnce(new Error('private KV detail'));
  const env = { ...platform.env, PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
  mockCover();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(worker.scheduled(tick(), env)).rejects.toThrow('Presence refresh failed');
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ titleId, imageUrl: imagePath }] });
  expect(kv.put).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledExactlyOnceWith('presence_refresh_failed', {
    stage: 'storage', code: 'request-failed', status: undefined,
  });
});

it('updates the card and stores the cover when D1 fails and serves a generic JSON error for reads', async () => {
  await platform.env.RECENT_GAMES_DB.exec('DROP TABLE recent_games');
  const kv = memoryKv();
  const env = { ...platform.env, PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
  mockCover();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  await expect(worker.scheduled(tick(), env)).rejects.toThrow('Recent games refresh failed');
  expect(kv.put).toHaveBeenCalledOnce();
  expect(await platform.env.RECENT_GAMES_IMAGES.head(imageKey)).not.toBeNull();
  expect(log).toHaveBeenCalledExactlyOnceWith('recent_games_refresh_failed', {
    stage: 'storage', code: 'request-failed', status: undefined,
  });
  const response = await app.request(path, {}, env);
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'recent_games_unavailable' });
});

it('shares the cover download with SVG, writes it once, and streams it with cache and ETag headers', async () => {
  const bucket = platform.env.RECENT_GAMES_IMAGES;
  const put = vi.fn(bucket.put.bind(bucket));
  const env = { ...platform.env, RECENT_GAMES_IMAGES: overrideBucket({ put }), PRESENCE_KV: memoryKv(), NXAPI_PRESENCE_URL: endpoint };
  const fetch = mockCover();

  await worker.scheduled(tick(), env);
  expect(fetch.mock.calls.filter(([url]) => String(url) === endpoint)).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => String(url) === cover)).toHaveLength(1);
  expect(await (await app.request('/card.svg', {}, env)).text()).toContain('data:image/png;base64,' + png);
  expect(await (await app.request(path, {}, env)).json()).toEqual({ items: [{
    titleId, title: game.name, totalPlayTimeMinutes: 125, lastObservedAt: iso(now), imageUrl: imagePath,
  }] });
  expect(await (await app.request(path, {}, d1Only())).json()).toMatchObject({ items: [{ imageUrl: null }] });

  const response = await app.request(imagePath, {}, env);
  const etag = response.headers.get('ETag');
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('image/png');
  expect(response.headers.get('Cache-Control')).toBe('public, max-age=86400');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(etag).toMatch(/^".+"$/);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(imageBytes);

  const cached = await app.request(imagePath, { headers: { 'If-None-Match': etag! } }, env);
  expect(cached.status).toBe(304);
  expect(cached.headers.get('ETag')).toBe(etag);
  expect(cached.headers.get('Cache-Control')).toBe('public, max-age=86400');
  expect(await cached.text()).toBe('');

  vi.setSystemTime(now + interval);
  await worker.scheduled(tick(now + interval), env);
  expect(put).toHaveBeenCalledOnce();
});

it('keeps both history and the SVG when image download or storage fails, and retries on later ticks', async () => {
  const bucket = platform.env.RECENT_GAMES_IMAGES;
  const put = vi.fn(bucket.put.bind(bucket)).mockRejectedValueOnce(new Error('private R2 detail'));
  const kv = memoryKv();
  const env = { ...platform.env, RECENT_GAMES_IMAGES: overrideBucket({ put }), PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockCover(() => new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } }));

  await worker.scheduled(tick(), env);
  expect(put).not.toHaveBeenCalled();
  expect(kv.put).toHaveBeenCalledOnce();
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ titleId, imageUrl: null }] });

  mockCover();
  vi.setSystemTime(now + interval);
  await worker.scheduled(tick(now + interval), env);
  expect(log).toHaveBeenCalledExactlyOnceWith('recent_games_image_store_failed');
  expect(kv.put).toHaveBeenCalledTimes(2);
  expect(await (await app.request('/card.svg', {}, env)).text()).toContain('data:image/png;base64,' + png);
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ imageUrl: null }] });

  vi.setSystemTime(now + 2 * interval);
  await worker.scheduled(tick(now + 2 * interval), env);
  expect(put).toHaveBeenCalledTimes(2);
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ imageUrl: imagePath }] });
});

it('links an already saved cover after the D1 image-key update fails', async () => {
  const { RECENT_GAMES_DB: db, RECENT_GAMES_IMAGES: bucket } = platform.env;
  await db.prepare(`
    CREATE TRIGGER fail_image_link BEFORE UPDATE OF image_key ON recent_games
    BEGIN SELECT RAISE(FAIL, 'private database detail'); END
  `).run();
  const put = vi.fn(bucket.put.bind(bucket));
  const env = { ...platform.env, RECENT_GAMES_IMAGES: overrideBucket({ put }), PRESENCE_KV: memoryKv(), NXAPI_PRESENCE_URL: endpoint };
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockCover();

  await worker.scheduled(tick(), env);
  expect(await bucket.head(imageKey)).not.toBeNull();
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ titleId, imageUrl: null }] });
  expect(log).toHaveBeenCalledExactlyOnceWith('recent_games_image_link_failed');

  await db.exec('DROP TRIGGER fail_image_link');
  vi.setSystemTime(now + interval);
  await worker.scheduled(tick(now + interval), env);
  expect(put).toHaveBeenCalledOnce();
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ imageUrl: imagePath }] });
});

it('holds the cron guard until R2 and D1 finish and skips late duplicate ticks', async () => {
  const bucket = platform.env.RECENT_GAMES_IMAGES;
  let startUpload!: () => void;
  let finishUpload!: () => void;
  const uploading = new Promise<void>((resolve) => { startUpload = resolve; });
  const pending = new Promise<void>((resolve) => { finishUpload = resolve; });
  const put = vi.fn(bucket.put.bind(bucket)).mockImplementationOnce(async (...args) => {
    startUpload();
    await pending;
    return bucket.put(...args);
  });
  const env = { ...platform.env, RECENT_GAMES_IMAGES: overrideBucket({ put }), PRESENCE_KV: memoryKv(), NXAPI_PRESENCE_URL: endpoint };
  const fetch = mockCover();

  const first = worker.scheduled(tick(), env);
  await uploading;
  try {
    await worker.scheduled(tick(), env);
    await worker.scheduled(tick(now + interval), env);
  } finally {
    finishUpload();
    await first;
  }
  await worker.scheduled(tick(), env);
  expect(fetch.mock.calls.filter(([url]) => String(url) === endpoint)).toHaveLength(1);
  expect(put).toHaveBeenCalledOnce();
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ imageUrl: imagePath, lastObservedAt: iso(now) }] });

  vi.setSystemTime(now + 2 * interval);
  await worker.scheduled(tick(now + 2 * interval), env);
  expect(fetch.mock.calls.filter(([url]) => String(url) === endpoint)).toHaveLength(2);
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ lastObservedAt: iso(now + 2 * interval) }] });
});

it('serves uncached errors for missing, disabled, invalid and unavailable images', async () => {
  const { RECENT_GAMES_IMAGES: bucket } = platform.env;
  const missing = await app.request(imagePath, {}, platform.env);
  await bucket.put(imageKey, '<svg/>', { httpMetadata: { contentType: 'image/svg+xml' } });
  const unsupported = await app.request(imagePath, {}, platform.env);
  const disabled = await app.request(imagePath, {}, d1Only());
  const bucketOnly = await app.request(imagePath, {}, { RECENT_GAMES_IMAGES: bucket });
  const invalid = await app.request('/api/games/not-a-title/image', {}, platform.env);
  for (const response of [missing, unsupported, disabled, bucketOnly, invalid]) {
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'game_image_not_found' });
  }

  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const get = vi.fn().mockRejectedValue(new Error('private R2 detail'));
  const env = { ...platform.env, RECENT_GAMES_IMAGES: overrideBucket({ get }) };
  const response = await app.request(imagePath, {}, env);
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'game_image_unavailable' });
  expect(log).toHaveBeenCalledExactlyOnceWith('recent_games_image_unavailable');
});
