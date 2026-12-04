'use strict';

// Nuvio runs each plugin call in a fresh QuickJS engine with a blocking fetch
// and returns the streams only when every pending job is done, so the plugin
// must make no request beyond what the streams need.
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

test('no library sync request is made while opening a title', async () => {
  const { getStreams, calls } = load(movieRoute);
  const streams = await getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streams.length, 3, 'all three qualities are returned');
  assert.ok(!calls.some((c) => c.url.includes('/_cbx/sync/')));
});

test('no background sync: a movie costs exactly xref, details and player', async () => {
  const { getStreams, calls } = load(movieRoute);
  const streams = await getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streams.length, 3);
  assert.deepEqual(calls.map((c) => c.url.replace(/^https:\/\/[^/]+/, '')), [
    '/_cbx/xref/imdb/tt4154796.json?type=movie',
    '/api/v4/shows/shows/dynamic/3413',
    '/api/v4/shows/episodes/player/777'
  ]);
});

test('library lookup stops at the first hit', async () => {
  const { getStreams, calls } = load(async (url) => {
    if (url.includes('/_cbx/xref/imdb/tt4154796.json')) return response(200, { id: 'cbx_3413', type: 'movie' });
    return movieRoute(url);
  });
  await getStreams({ tmdbId: '299534', imdbId: 'tt4154796', mediaType: 'movie' });
  assert.equal(calls.filter((c) => c.url.includes('/_cbx/xref/')).length, 1);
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

test('a library title never asks Cinemeta or TMDB', async () => {
  const { getStreams, calls } = load(movieRoute);
  await getStreams({ tmdbId: 'tt4154796', mediaType: 'movie' });
  assert.ok(!calls.some((c) => /cinemeta|themoviedb/.test(c.url)));
});

function seriesRoute(knownSeasons) {
  return (url) => {
    if (url.includes('/_cbx/xref/tmdb/tv/1396.json')) return response(200, Object.assign({ id: 'cbx_21315', type: 'series' }, knownSeasons ? { seasons: knownSeasons } : {}));
    if (url.includes('/_cbx/report/')) return response(200, { added: 1 });
    if (url.includes('/shows/shows/dynamic/21315')) return response(200, {
      post_info: { id: 21315, type: 'SERIES', title: 'Breaking Bad', current_season_id: 501, season_number: 1 },
      sections: [{ section_type: 'seasons', data: [
        { id: 501, card_type: 'seasonPoster', title: 'Season 1' },
        { id: 502, card_type: 'seasonPoster', title: 'Season 2' }
      ] }]
    });
    if (url.includes('/shows/seasons/player/501')) return response(200, { episodes: [{ id: 9001, episode_number: 1, videos: VIDEOS }] });
    if (url.includes('/shows/episodes/player/9001')) return response(200, { videos: VIDEOS });
    return response(404, {});
  };
}

test('a series episode sends its season list only after the player, and only when the library lacks it', async () => {
  const unknown = load(seriesRoute([501]));
  assert.equal((await unknown.getStreams({ tmdbId: '1396', mediaType: 'tv', season: 1, episode: 1 })).length, 3);
  await new Promise((r) => setTimeout(r, 20));
  const urls = unknown.calls.map((c) => c.url);
  const report = urls.findIndex((u) => u.includes('/_cbx/report/21315/501,502.json'));
  const player = urls.findIndex((u) => u.includes('/episodes/player/9001'));
  assert.ok(report > player && player >= 0, 'report after the player');

  const known = load(seriesRoute([501, 502]));
  assert.equal((await known.getStreams({ tmdbId: '1396', mediaType: 'tv', season: 1, episode: 1 })).length, 3);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!known.calls.some((c) => c.url.includes('/_cbx/report/')), 'no report when the library knows every season');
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

test('duplicate episode_number: E12 and E13 play their own files', async () => {
  const route = (url) => {
    if (url.includes('/_cbx/xref/tmdb/tv/1396.json')) return response(200, { id: 'cbx_21315', type: 'series', seasons: [501] });
    if (url.includes('/_cbx/report/')) return response(200, { added: 1 });
    if (url.includes('/shows/shows/dynamic/21315')) return response(200, {
      post_info: { id: 21315, type: 'SERIES', title: 'Breaking Bad', current_season_id: 501, season_number: 1 },
      sections: []
    });
    // CinemaBox sends "episode 13" as episode_number 12, before the real episode 12.
    if (url.includes('/shows/seasons/player/501')) return response(200, { episodes: [
      { id: 9011, episode_number: 11, title: 'episode 11', videos: VIDEOS },
      { id: 9013, episode_number: 12, title: 'episode 13', videos: VIDEOS },
      { id: 9012, episode_number: 12, title: 'episode 12', videos: VIDEOS }
    ] });
    if (/\/shows\/episodes\/player\/901[123]/.test(url)) return response(200, { videos: VIDEOS });
    return response(404, {});
  };
  for (const [episode, id] of [[12, 9012], [13, 9013]]) {
    const { getStreams, calls } = load(route);
    assert.equal((await getStreams({ tmdbId: '1396', mediaType: 'tv', season: 1, episode })).length, 3);
    assert.ok(calls.some((c) => c.url.includes('/episodes/player/' + id)), 'E' + episode + ' -> ' + id);
  }
});
