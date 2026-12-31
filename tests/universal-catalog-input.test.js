'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
function normalizeMediaTypeForTest(value) {
  const sandbox = { Object, module: { exports: {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = normalizeMediaType;', sandbox, { filename: 'index.js' });
  return sandbox.module.exports.__test(value);
}

function normalize(input, mediaType, season, episode) {
  const sandbox = { Object, module: { exports: {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { normalizeCatalogInput, normalizeMediaType };', sandbox, { filename: 'index.js' });
  return sandbox.module.exports.__test.normalizeCatalogInput(input, mediaType, season, episode);
}

test('normalizes common IMDb/TMDB/TVDB aliases from catalog-level fields', () => {
  const result = normalize({
    id: 'tt0944947', type: 'series', title: 'Game of Thrones',
    ids: { tmdb: '1399', tvdb: '121361' }
  });
  assert.equal(result.imdbId, 'tt0944947');
  assert.equal(result.tmdbId, '1399');
  assert.equal(result.tvdbId, '121361');
  assert.equal(result.meta.name, 'Game of Thrones');
});

test('normalizes nested external_ids and preserves supplied metadata', () => {
  const result = normalize({
    id: 'tmdb:603', mediaType: 'movie',
    meta: {
      name: 'The Matrix', original_name: 'The Matrix',
      releaseInfo: '1999-03-31',
      external_ids: { imdb_id: 'tt0133093', tvdb_id: '12345' }
    }
  });
  assert.equal(result.tmdbId, '603');
  assert.equal(result.imdbId, 'tt0133093');
  assert.equal(result.tvdbId, '12345');
  assert.equal(result.meta.name, 'The Matrix');
  assert.equal(result.meta.year, '1999-03-31');
});

test('accepts direct id aliases and top-level release metadata', () => {
  const result = normalize({
    id: 'tvdb:121361', media_type: 'tv',
    imdb_id: 'tt0944947', tmdb_id: '1399',
    originalTitle: 'Game of Thrones', year: 2011,
    season: 2, episode: 4
  });
  assert.equal(result.tvdbId, '121361');
  assert.equal(result.imdbId, 'tt0944947');
  assert.equal(result.tmdbId, '1399');
  assert.equal(result.meta.original_name, 'Game of Thrones');
  assert.equal(result.meta.year, 2011);
  assert.equal(result.season, 2);
  assert.equal(result.episode, 4);
});

test('keeps already normalized cbx ids and supports positional legacy arguments', () => {
  const direct = normalize({ id: 'cbx_123', mediaType: 'movie' });
  assert.equal(direct.id, 'cbx_123');
  const positional = normalize('603', 'movie', 1, 2);
  assert.equal(positional.tmdbId, '603');
  assert.equal(positional.mediaType, 'movie');
  assert.equal(positional.season, 1);
  assert.equal(positional.episode, 2);
});


test('accepts namespaced IMDb and TMDB IDs used by independent catalog adapters', () => {
  const imdb = normalize({
    id: 'imdb:tt0133093', type: 'movie',
    meta: { name: 'The Matrix', releaseInfo: '1999' }
  });
  assert.equal(imdb.imdbId, 'tt0133093');
  assert.equal(imdb.meta.name, 'The Matrix');
  const tmdbMovie = normalize({ id: 'tmdb:movie:603', type: 'movie', name: 'The Matrix' });
  assert.equal(tmdbMovie.tmdbId, '603');
  const tmdbSeries = normalize({ id: 'tmdb:tv:1399', type: 'series', name: 'Game of Thrones' });
  assert.equal(tmdbSeries.tmdbId, '1399');
});

test('accepts Stremio-style video IDs and nested episode coordinates', () => {
  const result = normalize({
    videoId: 'tt0944947:2:4',
    type: 'series',
    video: { seasonNumber: 2, episodeNumber: 4 },
    meta: { name: 'Game of Thrones', first_air_date: '2011-04-17' }
  });
  assert.equal(result.imdbId, 'tt0944947');
  assert.equal(result.season, 2);
  assert.equal(result.episode, 4);
  assert.equal(result.meta.year, '2011-04-17');
});

test('normalizes TVDB and anime namespace IDs without corrupting their scheme', () => {
  const tvdb = normalize({ id: 'tvdb:121361', type: 'series', title: 'Game of Thrones' });
  assert.equal(tvdb.tvdbId, '121361');
  const kitsu = normalize({ id: 'kitsu:12345:8', type: 'series', name: 'Anime' });
  assert.equal(kitsu.id, 'kitsu:12345:8');
});

test('normalizes common catalog media-type aliases to CinemaBox movie/series types', () => {
  const sandbox = { Object, module: { exports: {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = normalizeMediaType;', sandbox, { filename: 'index.js' });
  const normalizeType = sandbox.module.exports.__test;
  for (const alias of ['tv', 'show', 'series', 'tvshow', 'tv_show', 'anime', 'animated series']) {
    assert.equal(normalizeType(alias), 'series', alias);
  }
  for (const alias of ['movie', 'film', 'feature film']) {
    assert.equal(normalizeType(alias), 'movie', alias);
  }
});

test('reads media type from nested meta payloads and contentType aliases', () => {
  const nested = normalize({ id: 'tmdb:tv:1399', meta: { type: 'tvshow', name: 'Game of Thrones' } });
  assert.equal(normalize({ type: nested.mediaType }).mediaType, 'tvshow');
  assert.equal(normalizeMediaTypeForTest(nested.mediaType), 'series');
  const contentType = normalize({ id: 'tmdb:movie:603', contentType: 'film', name: 'The Matrix' });
  assert.equal(normalizeMediaTypeForTest(contentType.mediaType), 'movie');
});
