'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function load(fetchImpl) {
  const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, fetch: fetchImpl || (() => Promise.reject(new Error('offline'))), console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { searchMatches, titleParts, seasonFromName, stripSeason, resolveAllBySearch };', sandbox, { filename: 'index.js' });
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


test('CinemaBox title fallback starts two title searches in parallel and stops after an exact batch', async () => {
  const pending = [];
  const calls = [];
  const t = load((input) => {
    const url = String(input);
    if (url.includes('api.themoviedb.org/3/movie/5?')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: async () => ({
          title: 'The Good Doctor',
          original_title: 'Good Doctor',
          release_date: '2017-01-01',
          alternative_titles: { titles: [] },
          translations: { translations: [] }
        })
      });
    }
    if (url.includes('/search?')) {
      calls.push(url);
      return new Promise((resolve) => pending.push(resolve));
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' });
  });
  const resultPromise = t.resolveAllBySearch(['5'], 'movie',
    { name: 'Alpha Title', original_name: 'Beta Title', year: '2017' },
    Date.now() + 60000);

  for (let i = 0; i < 20 && calls.length < 2; i++) await Promise.resolve();
  assert.equal(calls.length, 2, 'the first two CinemaBox searches start before either response settles');
  const body = { results: [{ id: 41828, type: 'MOVIE', year: 2017, title: 'Alpha Title' }] };
  pending[0]({
    ok: true, status: 200, headers: { get: () => 'application/json' },
    json: async () => body, text: async () => JSON.stringify(body)
  });
  pending[1]({
    ok: true, status: 200, headers: { get: () => 'application/json' },
    json: async () => ({ results: [] }), text: async () => JSON.stringify({ results: [] })
  });
  const found = await resultPromise;
  assert.deepEqual(Array.from(found), ['cbx_41828']);
  assert.equal(calls.length, 2, 'later title variants are not requested after an exact match');
});
