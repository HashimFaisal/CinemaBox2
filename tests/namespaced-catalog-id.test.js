'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

test('TMDB catalog IDs bypass the CinemaBox-only cross-reference', async () => {
  const calls = [];
  const sandbox = {
    URL,
    module: { exports: {} },
    TMDB_API_KEY: 'test-key',
    console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = new URL(String(input));
      calls.push(url.hostname + url.pathname);
      let payload = {};
      if (url.hostname === 'cinemabox-library.pages.dev') {
        throw new Error('TMDB catalog must not call the CinemaBox-only xref');
      }
      if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/tv/1396') {
        payload = {
          id: 1396,
          name: 'Breaking Bad',
          original_name: 'Breaking Bad',
          first_air_date: '2008-01-20',
          external_ids: { imdb_id: 'tt0903747' }
        };
      } else if (url.hostname === 'cinema.albox.co' && url.pathname === '/api/v4/search') {
        payload = { results: [] };
      } else {
        throw new Error('Unexpected mocked request: ' + url.href);
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    }
  };

  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  const streams = await sandbox.module.exports.getStreams({
    tmdbId: 'tmdb:1396',
    mediaType: 'tv',
    season: 1,
    episode: 1
  });

  assert.deepEqual(Array.from(streams), []);
  assert.ok(calls.includes('api.themoviedb.org/3/tv/1396'));
  assert.ok(!calls.some((call) => call.startsWith('cinemabox-library.pages.dev/')));
  assert.ok(!calls.some((call) => call.includes('/3/tv/tmdb%3A1396')));
  assert.ok(calls.includes('cinema.albox.co/api/v4/search'));
});


test('CinemaBox cbx IDs open the native show directly without TMDB metadata', async () => {
  const calls = [];
  const sandbox = {
    URL,
    module: { exports: {} },
    TMDB_API_KEY: 'test-key',
    console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = new URL(String(input));
      calls.push(url.hostname + url.pathname);
      if (url.hostname === 'api.themoviedb.org') {
        throw new Error('CinemaBox cbx IDs must never be sent to TMDB');
      }
      if (url.hostname === 'cinema.albox.co' &&
          url.pathname === '/api/v4/shows/shows/dynamic/27121') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            post_info: { type: 'SERIES', title: 'Test Series', season_number: 1 },
            sections: []
          })
        };
      }
      throw new Error('Unexpected mocked request: ' + url.href);
    }
  };

  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  const streams = await sandbox.module.exports.getStreams({
    id: 'cbx_27121',
    mediaType: 'tv',
    season: 1,
    episode: 1
  });

  assert.deepEqual(Array.from(streams), []);
  assert.ok(calls.includes('cinema.albox.co/api/v4/shows/shows/dynamic/27121'));
  assert.ok(!calls.some((call) => call.startsWith('api.themoviedb.org/')));
});
