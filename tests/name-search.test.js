'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function load(fetchImpl) {
  const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, fetch: fetchImpl || (() => Promise.reject(new Error('offline'))), console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { searchMatches, titleParts, seasonFromName, stripSeason, resolveAllBySearch, tmdbNamesFor };', sandbox, { filename: 'index.js' });
  return sandbox.module.exports.__test;
}

const ids = (list) => Array.from(list, (m) => m.id);

test('title parts split "Original- Arabic" with or without spaces', () => {
  const t = load();
  assert.deepEqual(Array.from(t.titleParts('Susuz Yaz- صيف جاف')).slice(1), ['susuz yaz', 'صيف جاف']);
  assert.deepEqual(Array.from(t.titleParts('Esref Tek-أشرف تيك')).slice(1), ['esref tek', 'اشرف تيك']);
  assert.equal(t.titleParts('The Blood on Satan\'s Claw')[0], 'blood on satans claw', 'leading article dropped');
});

test('matches: exact names (all copies), subtitles only with the same year, never another type', () => {
  const t = load();
  const results = [
    { id: 1, type: 'MOVIE', year: 2015, title: 'Love & Mercy' },
    { id: 2, type: 'MOVIE', year: 2014, title: 'Love & Mercy' },
    { id: 3, type: 'MOVIE', year: 2026, title: 'Mercy' },
    { id: 4, type: 'SERIES', year: 2015, title: 'Love & Mercy' }
  ];
  assert.deepEqual(ids(t.searchMatches(results, ['Love & Mercy'], 2015, 'movie')), [1, 2]);
  const sub = [
    { id: 10, type: 'MOVIE', year: 2026, title: 'Blades of the Guardians: Wind Rises in the Desert' },
    { id: 11, type: 'SERIES', year: 2023, title: 'Biao Ren: Blades of the Guardians' }
  ];
  assert.deepEqual(ids(t.searchMatches(sub, ['Blades of the Guardians'], 2026, 'movie')), [10]);
  assert.deepEqual(ids(t.searchMatches(sub, ['Blades of the Guardians'], 2020, 'movie')), [], 'subtitle match needs the same year');
});

test('anime season names', () => {
  const t = load();
  assert.equal(t.seasonFromName('Attack on Titan Season 2'), 2);
  assert.equal(t.seasonFromName('Mob Psycho 100 III'), null);
  assert.equal(t.seasonFromName('Kaguya-sama: Love is War 2nd Season'), 2);
  assert.equal(t.stripSeason('Attack on Titan Season 2'), 'Attack on Titan');
});

test('a search that answers 500 is tried again', async () => {
  let searches = 0;
  const t = load(async (input) => {
    const url = String(input);
    if (url.includes('themoviedb.org')) return { ok: true, status: 200, json: async () => ({ id: 5, title: 'Saccharine', original_title: 'Saccharine', release_date: '2026-01-01' }) };
    if (url.includes('/search?')) {
      searches++;
      if (searches <= 2) return { ok: false, status: 500, json: async () => ({}), text: async () => '<html>500</html>' };
      const body = { results: [{ id: 41828, type: 'MOVIE', year: 2026, title: 'Saccharine' }] };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' };
  });
  const found = await t.resolveAllBySearch(['5'], 'movie', null, Date.now() + 60000);
  assert.deepEqual(Array.from(found), ['cbx_41828']);
});


test('TMDB fallback retrieves English, Arabic and alternative titles in one request', async () => {
  const calls = [];
  const t = load(async (input) => {
    const url = String(input);
    calls.push(url);
    if (!url.includes('/tv/71712?')) return { ok: false, status: 404, json: async () => ({}) };
    return {
      ok: true, status: 200,
      json: async () => ({
        name: 'The Good Doctor',
        original_name: 'Good Doctor',
        first_air_date: '2017-09-25',
        alternative_titles: { results: [{ iso_3166_1: 'KR', title: 'Good Doctor' }] },
        translations: { translations: [
          { iso_639_1: 'ar', data: { name: 'الطبيب الجيد' } },
          { iso_639_1: 'tr', data: { name: 'İyi Doktor' } }
        ] }
      })
    };
  });
  const result = await t.tmdbNamesFor(['71712'], 'series', null);
  assert.equal(calls.length, 1, 'one TMDB detail request supplies all supported title variants');
  assert.ok(result.names.includes('The Good Doctor'));
  assert.ok(result.names.includes('الطبيب الجيد'));
  assert.ok(result.names.includes('İyi Doktor'));
  assert.equal(result.year, 2017);
});
