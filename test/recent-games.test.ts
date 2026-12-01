import { readFile } from 'node:fs/promises';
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
const game = { ...playing.friend.presence.game, shopUri: 'https://ec.nintendo.com/apps/' + titleId };
const observation = {
  friend: { ...playing.friend, presence: { ...playing.friend.presence, game } },
};

let platform: PlatformProxy<{ RECENT_GAMES_DB: D1Database }>;
let migration: string[];
let worker: typeof import('../src/worker').default;

beforeAll(async () => {
  const sql = await readFile(new URL('../migrations/0001_create_recent_games.sql', import.meta.url), 'utf8');
  migration = sql.split(';').map((statement) => statement.trim()).filter(Boolean);
  platform = await getPlatformProxy({
    configPath: fileURLToPath(new URL('./fixtures/wrangler.d1.json', import.meta.url)),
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

it('returns distinct titles newest first with a default of three and a caller-selected limit', async () => {
  const db = platform.env.RECENT_GAMES_DB;
  for (const [value, time] of [[2, now - 2], [1, now - 2], [3, now - 3], [4, now - 4]]) {
    await recordRecentGame(db, { title: 'Game ' + value, titleId: id(value), totalPlayTimeMinutes: 6, imageUrl: null }, iso(time));
  }

  const request = async (query = '') => (await app.request(path + query, {}, platform.env)).json();
  expect(await request()).toMatchObject({ items: [{ titleId: id(1) }, { titleId: id(2) }, { titleId: id(3) }] });
  expect(await request('?limit=50')).toMatchObject({ items: [{ titleId: id(1) }, { titleId: id(2) }, { titleId: id(3) }, { titleId: id(4) }] });

  const replay = { title: 'Updated title', titleId: id(4), totalPlayTimeMinutes: null, imageUrl: 'https://private.invalid/image' };
  await recordRecentGame(db, replay, iso(now));
  await recordRecentGame(db, { ...replay, title: 'Older title', totalPlayTimeMinutes: 7 }, iso(now - 1));
  await recordRecentGame(db, { ...replay, title: 'Duplicate observation' }, iso(now));
  expect(await request('?limit=1')).toEqual({ items: [{
    titleId: id(4), title: 'Updated title', totalPlayTimeMinutes: 6, lastObservedAt: iso(now),
  }] });
});

it('distinguishes disabled and empty history and rejects invalid limits', async () => {
  const disabled = await app.request(path);
  expect(disabled.status).toBe(404);
  expect(disabled.headers.get('Cache-Control')).toBe('no-store');
  expect(await disabled.json()).toEqual({ error: 'recent_games_disabled' });

  const empty = await app.request(path, {}, platform.env);
  expect(empty.status).toBe(200);
  expect(empty.headers.get('Cache-Control')).toBe('public, max-age=60');
  expect(await empty.json()).toEqual({ items: [] });

  for (const query of ['', '0', '-1', '51', '01', '3.0', '1e1', '%203', '3%0A', '1&limit=2']) {
    const invalid = await app.request(path + '?limit=' + query, {}, platform.env);
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('Cache-Control')).toBe('no-store');
    expect(await invalid.json()).toEqual({ error: 'invalid_limit' });
  }
});

it('records fetch time and skips duplicate ticks, offline states and games without an ID', async () => {
  const kv = memoryKv();
  const env = { ...platform.env, PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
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
    titleId, title: game.name, totalPlayTimeMinutes: 125, lastObservedAt: new Date(now).toISOString(),
  }] });
});

it('records history even when the card KV read fails', async () => {
  const kv = memoryKv();
  kv.getWithMetadata.mockRejectedValueOnce(new Error('private KV detail'));
  const env = { ...platform.env, PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
  mockPresence();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(worker.scheduled(tick(), env)).rejects.toThrow('Presence refresh failed');
  expect(await (await app.request(path, {}, env)).json()).toMatchObject({ items: [{ titleId }] });
  expect(kv.put).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledExactlyOnceWith('presence_refresh_failed', {
    stage: 'storage', code: 'request-failed', status: undefined,
  });
});

it('updates the card when D1 fails and serves a generic JSON error for reads', async () => {
  await platform.env.RECENT_GAMES_DB.exec('DROP TABLE recent_games');
  const kv = memoryKv();
  const env = { ...platform.env, PRESENCE_KV: kv, NXAPI_PRESENCE_URL: endpoint };
  mockPresence();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  await expect(worker.scheduled(tick(), env)).rejects.toThrow('Recent games refresh failed');
  expect(kv.put).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledExactlyOnceWith('recent_games_refresh_failed', {
    stage: 'storage', code: 'request-failed', status: undefined,
  });
  const response = await app.request(path, {}, env);
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'recent_games_unavailable' });
});
