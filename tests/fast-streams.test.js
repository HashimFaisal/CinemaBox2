'use strict';

// Opening a title must reach its streams without waiting on background work:
// the season sync starts only after the streams were returned, library ids are
// looked up together, and a movie opened again skips the details request.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

const response = (status, body) => ({
  ok: status < 400, status,
  json: async () => body,
  text: async () => JSON.stringify(body)
});

const VIDEOS = [
  { url: 'https://cdn.example/m1080.mp4', quality: '1080p' },
  { url: 'https://cdn.example/m720.mp4', quality: '720p' },
  { url: 'https://cdn.example/m480.mp4', quality: '480p' }
];

function load(route, clock) {
  const calls = [];
  const RealDate = Date;
  const FakeDate = clock ? class extends RealDate {
    static now() { return RealDate.now() + clock.offset; }
  } : RealDate;
  const sandbox = {
    URL, setTimeout, clearTimeout, Date: FakeDate,
    module: { exports: {} }, console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = String(input);
      calls.push({ url, at: RealDate.now() });
      return route(url);
    }
  };
  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  return { getStreams: sandbox.module.exports.getStreams, calls };
}

function movieRoute(url) {
  if (url.includes('/_cbx/xref/imdb/tt4154796.json')) return response(200, { id: 'cbx_3413', type: 'movie' });
  if (url.includes('/_cbx/sync/next.json')) return response(200, { page: 1, wanted: [] });
  if (url.includes('/search?type=SERIES')) return response(200, { results: [] });
  if (url.includes('/shows/shows/dynamic/3413')) return response(200, { post_info: { id: 3413, type: 'MOVIE', title: 'Avengers: Endgame', episode_id: 777 } });
  if (url.includes('/shows/episodes/player/777')) return response(200, { videos: VIDEOS });
  return response(404, {});
}

test('the season sync never runs while streams are being resolved', async () => {
  const { getStreams, calls } = load(movieRoute);
  const streams = await getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  assert.equal(streams.length, 3, 'all three qualities are returned');
  const playerIndex = calls.findIndex((c) => c.url.includes('/episodes/player/777'));
  const syncIndex = calls.findIndex((c) => c.url.includes('/_cbx/sync/next.json'));
  assert.ok(playerIndex >= 0, 'player read');
  assert.ok(syncIndex === -1 || syncIndex > playerIndex, 'sync starts only after the player answered');
});

test('the season sync stops when another title is opened', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let syncSeriesReads = 0;
  const { getStreams } = load(async (url) => {
    if (url.includes('/_cbx/sync/next.json')) return response(200, { page: 1, wanted: [] });
    if (url.includes('/search?type=SERIES')) return response(200, { results: Array.from({ length: 50 }, (_, i) => ({ id: 9000 + i, type: 'SERIES' })) });
    if (/dynamic\/9\d{3}/.test(url)) { syncSeriesReads++; await gate; return response(200, { post_info: {}, sections: [] }); }
    return movieRoute(url);
  });
  await getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  // Let the background sync reach its series reads.
  for (let i = 0; i < 20 && syncSeriesReads === 0; i++) await new Promise((r) => setTimeout(r, 5));
  const readsBefore = syncSeriesReads;
  assert.ok(readsBefore > 0 && readsBefore <= 4, 'sync started after the first title');
  const second = getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  release();
  assert.equal((await second).length, 3);
  assert.ok(syncSeriesReads <= readsBefore + 4, 'no new sync work while the second title resolves');
});

test('library ids are looked up together, not one after the other', async () => {
  let pending = 0;
  let peak = 0;
  const { getStreams } = load(async (url) => {
    if (url.includes('/_cbx/xref/')) {
      pending++; peak = Math.max(peak, pending);
      await new Promise((r) => setTimeout(r, 20));
      pending--;
      if (url.includes('/tmdb/movie/299534.json')) return response(200, { id: 'cbx_3413', type: 'movie' });
      return response(404, {});
    }
    return movieRoute(url);
  });
  const streams = await getStreams({ tmdbId: '299534', imdbId: 'tt0000001', mediaType: 'movie' });
  assert.equal(streams.length, 3);
  assert.equal(peak, 2, 'IMDb and TMDB ids asked at the same time');
});

test('the IMDb library id still wins when both ids are known', async () => {
  const { getStreams, calls } = load(async (url) => {
    if (url.includes('/_cbx/xref/imdb/tt4154796.json')) return response(200, { id: 'cbx_3413', type: 'movie' });
    if (url.includes('/_cbx/xref/tmdb/movie/1.json')) return response(200, { id: 'cbx_1', type: 'movie' });
    return movieRoute(url);
  });
  await getStreams({ tmdbId: '1', imdbId: 'tt4154796', mediaType: 'movie' });
  assert.ok(calls.some((c) => c.url.includes('/shows/shows/dynamic/3413')));
  assert.ok(!calls.some((c) => c.url.includes('/shows/shows/dynamic/1')));
});

test('Cinemeta metadata is fetched while the library is asked', async () => {
  let xrefDone = false;
  let metaBeforeXref = false;
  const { getStreams } = load(async (url) => {
    if (url.includes('/_cbx/xref/')) { await new Promise((r) => setTimeout(r, 30)); xrefDone = true; return response(404, {}); }
    if (url.includes('cinemeta')) { if (!xrefDone) metaBeforeXref = true; return response(200, { meta: { name: 'Avengers: Endgame', year: '2019' } }); }
    if (url.includes('/api/v4/search')) return response(200, { results: [{ id: 3413, type: 'MOVIE', title: 'Avengers: Endgame', year: '2019' }], pagination: { total_pages: 1 } });
    return movieRoute(url);
  });
  const streams = await getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  assert.ok(metaBeforeXref, 'metadata request did not wait for the library');
  assert.equal(streams.length, 3);
});

test('a movie opened again goes straight to the player', async () => {
  const clock = { offset: 0 };
  const { getStreams, calls } = load(movieRoute, clock);
  assert.equal((await getStreams({ tmdbId: 'cbx_3413', mediaType: 'movie' })).length, 3);
  clock.offset = 60 * 60 * 1000; // details and player caches expired
  const before = calls.filter((c) => c.url.includes('/shows/shows/dynamic/3413')).length;
  const streams = await getStreams({ tmdbId: 'cbx_3413', mediaType: 'movie' });
  assert.equal(streams.length, 3);
  assert.equal(calls.filter((c) => c.url.includes('/shows/shows/dynamic/3413')).length, before, 'no second details request');
  assert.ok(streams.every((s) => /Avengers: Endgame/.test(s.title + ' ' + s.name)), 'title kept');
});

test('a remembered movie whose player stops answering is read again next time', async () => {
  const clock = { offset: 0 };
  let broken = false;
  const { getStreams, calls } = load((url) => {
    if (broken && url.includes('/episodes/player/777')) return response(200, { videos: [] });
    return movieRoute(url);
  }, clock);
  await getStreams({ tmdbId: 'cbx_3413', mediaType: 'movie' });
  broken = true;
  clock.offset = 60 * 60 * 1000;
  assert.equal((await getStreams({ tmdbId: 'cbx_3413', mediaType: 'movie' })).length, 0);
  broken = false;
  clock.offset = 2 * 60 * 60 * 1000;
  const details = () => calls.filter((c) => c.url.includes('/shows/shows/dynamic/3413')).length;
  const before = details();
  assert.equal((await getStreams({ tmdbId: 'cbx_3413', mediaType: 'movie' })).length, 3);
  assert.equal(details(), before + 1, 'details read again');
});
