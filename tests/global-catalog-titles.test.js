'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function ok(body) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}
function missing() {
  return { ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' };
}

// Minimal CinemaBox + TMDB + Cinemeta + library mock.
function run(args, { tmdb = {}, find = {}, cinemeta = {}, search = {} }) {
  const calls = [];
  const sandbox = {
    URL, setTimeout, clearTimeout, module: { exports: {} }, TMDB_API_KEY: 'k',
    console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/_cbx/')) return missing();
      let m = url.match(/themoviedb\.org\/3\/find\/(tt\d+)/);
      if (m) return find[m[1]] ? ok(find[m[1]]) : missing();
      m = url.match(/themoviedb\.org\/3\/(?:tv|movie)\/(\d+)\?/);
      if (m) return tmdb[m[1]] ? ok(tmdb[m[1]]) : missing();
      m = url.match(/cinemeta\.strem\.io\/meta\/\w+\/(tt\d+)\.json/);
      if (m) return cinemeta[m[1]] ? ok({ meta: cinemeta[m[1]] }) : missing();
      m = url.match(/\/api\/v4\/search\?.*term=([^&]+)/);
      if (m) {
        const term = decodeURIComponent(m[1].replace(/\+/g, ' '));
        return ok({ results: search[term] || [] });
      }
      return missing();
    }
  };
  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  return sandbox.module.exports.getStreams(args).then(() => calls);
}

const osmanSearch = {
  'المؤسس عثمان': [
    { id: 22766, type: 'SERIES', title: ' المؤسس عثمان مدبلج', year: 2019 },
    { id: 14310, type: 'SERIES', title: 'المؤسس عثمان', year: 2019 }
  ]
};

test('TMDB ids from global catalogs fall back to the Arabic TMDB title (Turkish series)', async () => {
  const calls = await run({ tmdbId: '94225', mediaType: 'tv', season: 1, episode: 1 }, {
    tmdb: {
      94225: {
        name: 'Establishment: Osman', original_name: 'Kuruluş: Osman', first_air_date: '2019-11-20',
        external_ids: { imdb_id: 'tt10102314' },
        translations: { translations: [{ iso_639_1: 'ar', data: { name: 'المؤسس عثمان' } }] }
      }
    },
    search: osmanSearch
  });
  assert.ok(calls.some((u) => /themoviedb\.org\/3\/tv\/94225\?.*append_to_response=external_ids,translations/.test(u)));
  assert.ok(calls.some((u) => u.includes('/shows/shows/dynamic/14310')), 'opens the subtitled original, not the dubbed copy');
  assert.ok(!calls.some((u) => u.includes('/shows/shows/dynamic/22766')));
});

test('IMDb ids with English-only Cinemeta titles look up the Arabic title through TMDB find', async () => {
  const calls = await run({ tmdbId: 'tt10102314', mediaType: 'tv', season: 1, episode: 1 }, {
    cinemeta: { tt10102314: { name: 'Establishment: Osman', year: '2019–' } },
    find: { tt10102314: { tv_results: [{ id: 94225 }] } },
    tmdb: {
      94225: {
        name: 'Establishment: Osman', original_name: 'Kuruluş: Osman', first_air_date: '2019-11-20',
        external_ids: { imdb_id: 'tt10102314' },
        translations: { translations: [{ iso_639_1: 'ar', data: { name: 'المؤسس عثمان' } }] }
      }
    },
    search: osmanSearch
  });
  assert.ok(calls.some((u) => u.includes('themoviedb.org/3/find/tt10102314')));
  assert.ok(calls.some((u) => u.includes('/shows/shows/dynamic/14310')));
});

test('a direct title hit makes no extra TMDB request', async () => {
  const calls = await run({ tmdbId: 'tt0903747', mediaType: 'tv', season: 1, episode: 1 }, {
    cinemeta: { tt0903747: { name: 'Breaking Bad', year: '2008–2013' } },
    search: { 'Breaking Bad': [{ id: 21315, type: 'SERIES', title: 'Breaking Bad', year: 2008 }] }
  });
  assert.ok(!calls.some((u) => u.includes('themoviedb.org')));
  assert.ok(calls.some((u) => u.includes('/shows/shows/dynamic/21315')));
});

test('a fuzzy movie title from another year is not played as the requested film', async () => {
  const calls = await run({ tmdbId: 'tt0097958', mediaType: 'movie' }, {
    cinemeta: { tt0097958: { name: "National Lampoon's Christmas Vacation", year: '1989' } },
    search: {
      "National Lampoon's Christmas Vacation": [{ id: 1, type: 'MOVIE', title: "National Lampoon's Vacation", year: 1983 }],
      "National Lampoon's Christmas Vacation 1989": [{ id: 1, type: 'MOVIE', title: "National Lampoon's Vacation", year: 1983 }]
    }
  });
  assert.ok(!calls.some((u) => u.includes('/shows/shows/dynamic/1')), 'wrong film is not opened');
});

test('apostrophes and release tags do not break exact matches', () => {
  const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__t = titleScore;', sandbox, { filename: 'index.js' });
  const titleScore = sandbox.module.exports.__t;
  assert.equal(titleScore("National Lampoon's Christmas Vacation", 'National Lampoons Christmas Vacation'), 1);
  assert.equal(titleScore('قيامة أرطغرل', 'قيامة ارطغرل مترجم'), 1);
});
