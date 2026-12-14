'use strict';

// The ID map: IMDb / TMDB id -> CinemaBox id, static shards published by
// CinemaBox_Library (scripts/export-idmap.mjs, branch "idmap").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const missing = () => ({ ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' });

function load(route) {
  const calls = [];
  const logs = [];
  const sandbox = {
    URL, setTimeout, clearTimeout, module: { exports: {} }, TMDB_API_KEY: 'k',
    console: { log(...a) { logs.push(a.join(' ')); }, error(...a) { logs.push(a.join(' ')); } },
    fetch: async (input) => { const url = String(input); calls.push(url); return route(url) || missing(); }
  };
  vm.runInNewContext(source + '\nmodule.exports.__test = { idMapKey, resolveMappedId };', sandbox, { filename: 'index.js' });
  return { api: sandbox.module.exports.__test, getStreams: sandbox.module.exports.getStreams, calls, logs };
}

test('ids map to the same shards as the library export (last two digits)', () => {
  const { api } = load(() => null);
  assert.equal(api.idMapKey('tt0944947', 'series').path, 'imdb/47.json');
  assert.equal(api.idMapKey('imdb:TT0944947', 'series').ext, 'tt0944947');
  assert.equal(api.idMapKey('1399', 'series').path, 'tmdb/tv/99.json');
  assert.equal(api.idMapKey('tmdb:5', 'movie').path, 'tmdb/movie/05.json');
  assert.equal(api.idMapKey('cbx_1', 'movie'), null);
  assert.equal(api.idMapKey('kitsu:1', 'movie'), null);
});

test('the IMDb id is looked up first and wins over the TMDB id', async () => {
  const { api, calls } = load((url) => {
    if (url.endsWith('/idmap/imdb/47.json')) return ok({ tt0944947: [120, 'series', 0] });
    if (url.endsWith('/idmap/tmdb/tv/99.json')) return ok({ 1399: [999, 0] });
    return null;
  });
  const hit = await api.resolveMappedId(['1399', 'tt0944947'], 'series', Date.now() + 30000);
  assert.equal(hit.id, 'cbx_120');
  assert.equal(hit.via, 'imdb:tt0944947');
  assert.ok(!calls.some((u) => u.includes('/tmdb/')), 'TMDB shard not needed');
});

test('an IMDb id missing from the map falls to the TMDB id', async () => {
  const { api } = load((url) => {
    if (url.endsWith('/idmap/imdb/47.json')) return ok({});
    if (url.endsWith('/idmap/tmdb/tv/99.json')) return ok({ 1399: [120, 0] });
    return null;
  });
  assert.equal((await api.resolveMappedId(['tt0944947', '1399'], 'series', Date.now() + 30000)).id, 'cbx_120');
});

test('an IMDb row of the other type is not used', async () => {
  const { api } = load((url) => url.endsWith('/idmap/imdb/47.json') ? ok({ tt0944947: [120, 'series', 0] }) : null);
  const miss = await api.resolveMappedId(['tt0944947'], 'movie', Date.now() + 30000);
  assert.equal(miss.id, null);
  assert.equal(miss.reachable, true);
});

test('jsDelivr serves the shard when GitHub raw fails, and shards are cached', async () => {
  const { api, calls } = load((url) => url.startsWith('https://cdn.jsdelivr.net/') && url.endsWith('/imdb/47.json') ? ok({ tt0944947: [120, 'series', 0] }) : null);
  assert.equal((await api.resolveMappedId(['tt0944947'], 'series', Date.now() + 30000)).id, 'cbx_120');
  assert.equal((await api.resolveMappedId(['tt0944947'], 'series', Date.now() + 30000)).id, 'cbx_120');
  assert.equal(calls.filter((u) => u.endsWith('/imdb/47.json')).length, 2, 'raw once, jsDelivr once, then cached');
});

test('getStreams plays the mapped title: no TMDB, no Cinemeta, no library, no title search', async () => {
  const { getStreams, calls } = load((url) => {
    if (url.endsWith('/idmap/imdb/93.json')) return ok({ tt0133093: [11861, 'movie', 0] });
    if (url.includes('/shows/shows/dynamic/11861')) return ok({ post_info: { id: 11861, type: 'MOVIE', title: 'The Matrix', episode_id: 7 } });
    if (url.includes('/shows/episodes/player/7')) return ok({ videos: [{ url: 'https://cdn.example/m.mp4', quality: '1080p' }] });
    return null;
  });
  const streams = await getStreams({ tmdbId: '603', imdbId: 'tt0133093', mediaType: 'movie', title: 'Matrix' });
  assert.equal(streams.length, 1);
  assert.ok(!calls.some((u) => /themoviedb|cinemeta|\/_cbx\/|\/search\?/.test(u)));
});

test('an id nobody maps gets no stream and a clear diagnostic, never a title guess', async () => {
  const { getStreams, calls, logs } = load((url) => url.includes('/idmap/') ? ok({}) : null);
  const streams = await getStreams({ tmdbId: 'tt7777777', mediaType: 'movie', title: 'Some Film', year: 2020 });
  assert.deepEqual(Array.from(streams), []);
  assert.ok(!calls.some((u) => /\/search\?|themoviedb|cinemeta/.test(u)));
  assert.ok(logs.some((l) => l.includes('NOT_ON_CINEMABOX')));
});

test('an unreachable map still uses the live library registry by id', async () => {
  const { getStreams, calls, logs } = load((url) => {
    if (url.includes('/_cbx/xref/imdb/tt0133093.json')) return ok({ id: 'cbx_11861', type: 'movie' });
    if (url.includes('/shows/shows/dynamic/11861')) return ok({ post_info: { id: 11861, type: 'MOVIE', title: 'The Matrix', episode_id: 7 } });
    if (url.includes('/shows/episodes/player/7')) return ok({ videos: [{ url: 'https://cdn.example/m.mp4', quality: '1080p' }] });
    return null;
  });
  assert.equal((await getStreams({ tmdbId: 'tt0133093', mediaType: 'movie' })).length, 1);
  assert.ok(calls.some((u) => u.includes('/idmap/imdb/93.json')));
  assert.ok(!calls.some((u) => /\/search\?/.test(u)));
});
