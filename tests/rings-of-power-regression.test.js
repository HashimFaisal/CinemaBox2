'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function response(payload, status = 200) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body
  };
}

function makeRingsOfPowerSandbox() {
  const calls = [];
  const searchTerms = [];
  const videos = [
    { url: 'https://media.example.test/rings-s01e01-1080.mp4', quality: '1080p' },
    { url: 'https://media.example.test/rings-s01e01-720.mp4', quality: '720p' },
    { url: 'https://media.example.test/rings-s01e01-480.mp4', quality: '480p' }
  ];

  const sandbox = {
    URL,
    module: { exports: {} },
    TMDB_API_KEY: 'test-key',
    console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = new URL(String(input));
      calls.push({ host: url.hostname, path: url.pathname, search: url.search });

      if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/tv/84773') {
        return response({
          id: 84773,
          name: 'The Lord of the Rings: The Rings of Power',
          original_name: 'The Lord of the Rings: The Rings of Power',
          first_air_date: '2022-09-01',
          external_ids: { imdb_id: 'tt7631058' }
        });
      }

      // The primary host returns the same plain-text 404 observed in live tests
      // outside the Iraqi network. The scraper must move to its fallback host.
      if (url.hostname === 'cinema.albox.co') return response('Not Found', 404);

      if (url.hostname === 'pucinema.albox.co' && url.pathname === '/api/v4/search') {
        const term = url.searchParams.get('term') || '';
        searchTerms.push(term);
        if (!term.toLowerCase().includes('the lord of the rings: the rings of power'.toLowerCase())) {
          return response({ results: [] });
        }
        return response({
          results: [{
            id: 27121,
            type: 'SERIES',
            title: 'The Lord of the Rings: The Rings of Power',
            year: 2022
          }]
        });
      }

      if (url.hostname === 'pucinema.albox.co' &&
          url.pathname === '/api/v4/shows/shows/dynamic/27121') {
        return response({
          sections: [],
          post_info: {
            id: 27121,
            type: 'SERIES',
            title: 'The Lord of the Rings: The Rings of Power',
            season_number: 1,
            current_season_id: 14712
          }
        });
      }

      if (url.hostname === 'pucinema.albox.co' &&
          url.pathname === '/api/v4/shows/seasons/player/14712') {
        return response({
          episodes: [{
            id: 546072,
            episode_number: 1,
            title: 'episode 1',
            videos
          }]
        });
      }

      if (url.hostname === 'pucinema.albox.co' &&
          url.pathname === '/api/v4/shows/episodes/player/546072') {
        // The live endpoint returns EPISODES_04 for these season-player IDs.
        // The plugin must use the videos already included in the season payload.
        return response({
          type: 'validation_errors',
          errors: [{ code: 'EPISODES_04', message: 'episode does not exist', field: 'id' }]
        }, 400);
      }

      throw new Error('Unexpected mocked request: ' + url.href);
    }
  };

  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  return { getStreams: sandbox.module.exports.getStreams, calls, searchTerms };
}

test('Rings of Power episode 1 resolves through TMDB, CinemaBox fallback, and season-player video fallback', async () => {
  const { getStreams, calls, searchTerms } = makeRingsOfPowerSandbox();

  const streams = await getStreams({
    tmdbId: 'tmdb:84773',
    mediaType: 'tv',
    season: 1,
    episode: 1,
    meta: {
      name: 'اسم مترجم لا يطابق اسم CinemaBox',
      original_name: 'A different localized catalog title',
      year: '2022'
    }
  });

  assert.equal(streams.length, 3);
  assert.deepEqual(
    Array.from(streams, (stream) => stream.quality).sort(),
    ['1080p', '480p', '720p']
  );
  assert.ok(calls.some((call) =>
    call.host === 'api.themoviedb.org' && call.path === '/3/tv/84773'
  ));
  assert.ok(calls.some((call) =>
    call.host === 'pucinema.albox.co' && call.path === '/api/v4/search'
  ));
  assert.ok(calls.some((call) =>
    call.host === 'pucinema.albox.co' && call.path === '/api/v4/shows/seasons/player/14712'
  ));
  assert.ok(calls.some((call) =>
    call.host === 'pucinema.albox.co' && call.path === '/api/v4/shows/episodes/player/546072'
  ));
  assert.ok(!calls.some((call) =>
    call.host === 'cinemabox-library.pages.dev'
  ));
  assert.ok(searchTerms.length > 0);
  assert.ok(searchTerms.every((term) =>
    term.toLowerCase().includes('the lord of the rings: the rings of power'.toLowerCase())
  ));
});

test('bare TMDB ids from other catalogs skip CinemaBox Library XREF and use canonical TMDB metadata', async () => {
  const { getStreams, calls, searchTerms } = makeRingsOfPowerSandbox();

  const streams = await getStreams({
    tmdbId: 84773,
    mediaType: 'tv',
    season: 1,
    episode: 1,
    meta: {
      name: 'Wrong catalog alias',
      original_name: 'Wrong catalog alias',
      year: '2022'
    }
  });

  assert.equal(streams.length, 3);
  assert.ok(calls.some((call) =>
    call.host === 'api.themoviedb.org' && call.path === '/3/tv/84773'
  ));
  assert.ok(!calls.some((call) =>
    call.host === 'cinemabox-library.pages.dev'
  ));
  assert.ok(searchTerms.length > 0);
  assert.ok(searchTerms.every((term) =>
    term.toLowerCase().includes('the lord of the rings: the rings of power'.toLowerCase())
  ));
});

test('Rings of Power show page without a selected episode returns no streams without making metadata requests', async () => {
  const { getStreams, calls } = makeRingsOfPowerSandbox();

  const streams = await getStreams({
    tmdbId: 'tmdb:84773',
    mediaType: 'tv',
    season: -1,
    episode: -1
  });

  assert.deepEqual(Array.from(streams), []);
  assert.equal(calls.length, 0);
});
