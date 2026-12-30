'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function load(fetchImpl) {
  const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, fetch: fetchImpl, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { resolveLibraryId, libraryXrefPath };', sandbox, { filename: 'index.js' });
  return sandbox.module.exports.__test;
}

const json = (body, status = 200) => Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

test('universal ids map to the library xref endpoints', () => {
  const api = load(() => json({}));
  assert.equal(api.libraryXrefPath('tt0903747', 'series'), 'imdb/tt0903747.json?type=series');
  assert.equal(api.libraryXrefPath('1396', 'series'), 'tmdb/tv/1396.json');
  assert.equal(api.libraryXrefPath('tmdb:299534', 'movie'), 'tmdb/movie/299534.json');
  assert.equal(api.libraryXrefPath('cbx_12', 'movie'), null);
  assert.equal(api.libraryXrefPath('kitsu:1', 'movie'), null);
});

test('a known IMDb id resolves to the CinemaBox title; the answer is cached', async () => {
  const urls = [];
  const api = load((url) => { urls.push(url); return json({ cbx: 21315, id: 'cbx_21315', type: 'series' }); });
  assert.equal(await api.resolveLibraryId(['tt0903747'], 'series', Date.now() + 30000), 'cbx_21315');
  assert.equal(await api.resolveLibraryId(['tt0903747'], 'series', Date.now() + 30000), 'cbx_21315');
  assert.deepEqual(urls, ['https://hashimfaisal.github.io/CinemaBox_Library/_cbx/xref/imdb/tt0903747.json?type=series']);
});

test('misses, type mismatches, errors and slow answers fall back (null)', async () => {
  const urls = [];
  const miss = load((url) => { urls.push(url); return json({ error: 'not_found' }, 404); });
  assert.equal(await miss.resolveLibraryId(['tt1', 'tt0000001', '99'], 'movie', Date.now() + 30000), null);
  assert.equal(urls.length, 2, 'tries the IMDb id then the TMDB id');
  const wrongType = load(() => json({ cbx: 1, id: 'cbx_1', type: 'series' }));
  assert.equal(await wrongType.resolveLibraryId(['tt0903747'], 'movie', Date.now() + 30000), null);
  const failing = load(() => Promise.reject(new Error('offline')));
  assert.equal(await failing.resolveLibraryId(['tt0903747'], 'series', Date.now() + 30000), null);
  const slow = load(() => new Promise(() => {}));
  const t0 = Date.now();
  assert.equal(await slow.resolveLibraryId(['tt0903747'], 'series', Date.now() + 30000), null);
  assert.ok(Date.now() - t0 < 2500, 'gives up after 1.5 s');
  const late = load(() => json({ cbx: 1, id: 'cbx_1', type: 'movie' }));
  assert.equal(await late.resolveLibraryId(['tt0903747'], 'movie', Date.now() + 1000), null, 'no lookup when the budget is nearly spent');
});

test('getStreams plays the library title first; other copies by name only after it fails', async () => {
  const calls = [];
  const sandbox = {
    URL, setTimeout, clearTimeout, module: { exports: {} }, TMDB_API_KEY: 'k', console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/_cbx/xref/tmdb/tv/1396.json')) return { ok: true, status: 200, json: async () => ({ cbx: 21315, id: 'cbx_21315', type: 'series' }) };
      return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
    }
  };
  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  await sandbox.module.exports.getStreams({ tmdbId: '1396', mediaType: 'tv', season: 1, episode: 1 });
  assert.ok(calls[0].endsWith('/_cbx/xref/tmdb/tv/1396.json') || calls.some((u) => u.endsWith('/_cbx/xref/tmdb/tv/1396.json')));
  const read = calls.findIndex((u) => u.includes('/shows/shows/dynamic/21315'));
  assert.ok(read >= 0, 'reads the CinemaBox title');
  const tmdb = calls.findIndex((u) => u.includes('themoviedb.org'));
  const search = calls.findIndex((u) => /\/api\/v4\/search\?/.test(u));
  assert.ok(tmdb < 0 || tmdb > read, 'no TMDB request before the library title was tried');
  assert.ok(search < 0 || search > read, 'no title search before the library title was tried');
});

function runEntry(args, responder) {
  const calls = [];
  const sandbox = {
    URL, setTimeout, clearTimeout, module: { exports: {} }, TMDB_API_KEY: 'k', console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = String(input);
      calls.push(url);
      const body = responder(url);
      if (body) return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
      return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
    }
  };
  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  return sandbox.module.exports.getStreams(args).then(() => calls);
}

test('cbx_ ids with an embedded season:episode suffix open the CinemaBox show directly', async () => {
  const calls = await runEntry({ id: 'cbx_42785:1:2', type: 'series' }, () => null);
  assert.ok(!calls.some((u) => u.includes('/_cbx/xref/')), 'no xref lookup for cbx_ ids');
  assert.ok(!calls.some((u) => u.includes('themoviedb.org') || u.includes('cinemeta')), 'no external metadata');
  assert.ok(calls.some((u) => u.includes('/shows/shows/dynamic/42785')), 'reads the CinemaBox title');
});

test('Arabic series with an IMDb id resolve through the library instead of the English Cinemeta title', async () => {
  const calls = await runEntry({ tmdbId: 'tt7035576', mediaType: 'tv', season: 1, episode: 1 }, (url) =>
    url.includes('/_cbx/xref/imdb/tt7035576.json') ? { cbx: 21289, id: 'cbx_21289', type: 'series' } : null);
  assert.ok(!calls.some((u) => u.includes('cinemeta')), 'no English-only Cinemeta lookup');
  assert.ok(!calls.some((u) => /\/api\/v4\/search\?/.test(u)), 'no title search');
  assert.ok(calls.some((u) => u.includes('/shows/shows/dynamic/21289')), 'reads the CinemaBox title');
});

test('an id neither the ID map nor the library knows falls back to name search', async () => {
  const calls = await runEntry({ tmdbId: 'tmdb:1396', mediaType: 'tv', season: 1, episode: 1 }, () => null);
  assert.ok(calls.some((u) => u.endsWith('/idmap/tmdb/tv/96.json')), 'the ID map receives the numeric id');
  assert.ok(calls.some((u) => u.endsWith('/_cbx/xref/tmdb/tv/1396.json')));
  assert.ok(calls.some((u) => /themoviedb\.org/.test(u)), 'TMDB names for the name search');
});

test('xref season ids open a season CinemaBox hides outside Iraq', async () => {
  const urls = [];
  const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, console: { log() {}, error() {} },
    fetch: (url) => {
      urls.push(url);
      if (url.includes('/_cbx/xref/')) return json({ cbx: 17412, id: 'cbx_17412', type: 'series', seasons: [5449, 7001, 9002] });
      const m = url.match(/season_id=(\d+)/);
      const season = { 5449: 1, 7001: 2, 9002: 3 }[m && m[1]];
      if (season) return json({ post_info: { current_season_id: Number(m[1]), season_number: season }, sections: [] });
      return json({});
    } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { resolveLibraryId, findLibrarySeasonId, librarySeasonsByShow, librarySeasonsReported };', sandbox, { filename: 'index.js' });
  const api = sandbox.module.exports.__test;
  assert.equal(await api.resolveLibraryId(['tt4574334'], 'series', Date.now() + 30000), 'cbx_17412');
  assert.deepEqual(Array.from(api.librarySeasonsByShow[17412]), [5449, 7001, 9002]);
  assert.equal(await api.findLibrarySeasonId(17412, 3, 5449, Date.now() + 30000), 9002);
  assert.equal(await api.findLibrarySeasonId(17412, 7, 5449, Date.now() + 30000), null);
});

test('a CinemaBox Library id loads the season list only when a season is hidden', async () => {
  const urls = [];
  const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, console: { log() {}, error() {} },
    fetch: (url) => {
      urls.push(url);
      if (url.includes('/_cbx/xref/cbx/17412.json')) return json({ cbx: 17412, id: 'cbx_17412', type: 'series', seasons: [5449, 9002] });
      const m = url.match(/season_id=(\d+)/);
      const season = { 5449: 1, 9002: 3 }[m && m[1]];
      if (season) return json({ post_info: { current_season_id: Number(m[1]), season_number: season }, sections: [] });
      return json({});
    } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { findLibrarySeasonId };', sandbox, { filename: 'index.js' });
  const api = sandbox.module.exports.__test;
  assert.equal(await api.findLibrarySeasonId(17412, 3, 5449, Date.now() + 30000), 9002);
  assert.equal(await api.findLibrarySeasonId(17412, 3, 5449, Date.now() + 30000), 9002);
  assert.equal(urls.filter((u) => u.includes('/_cbx/xref/cbx/')).length, 1, 'list asked once');
});
