'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function load(fetchImpl) {
  const sandbox = { URL, module: { exports: {} }, fetch: fetchImpl, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { reportLibrarySeasons, seasonCardIds };', sandbox, { filename: 'index.js' });
  return sandbox.module.exports.__test;
}

const details = {
  post_info: { id: 23823, current_season_id: 12309, season_number: 1 },
  sections: [{ section_type: 'seasons', data: [
    { id: 12309, card_type: 'seasonPoster', title: 'Season 1' },
    { id: 20101, card_type: 'seasonPoster', title: 'Season 2' },
    { id: 23001, card_type: 'seasonPoster', title: 'Season 3' },
    { id: 5, card_type: 'normalPoster', title: 'Other show' }
  ] }]
};

test('season ids seen in Iraq are reported once to CinemaBox Library', async () => {
  const urls = [];
  const api = load((url) => { urls.push(url); return Promise.resolve({ ok: true }); });
  assert.deepEqual(Array.from(api.seasonCardIds(details)), [12309, 20101, 23001]);
  api.reportLibrarySeasons(23823, details);
  api.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(urls, ['https://cinemabox-library.pages.dev/_cbx/report/23823/12309,20101,23001.json']);
});

test('no report for single-season lists and report failures are ignored', async () => {
  const urls = [];
  const api = load((url) => { urls.push(url); return Promise.reject(new Error('offline')); });
  api.reportLibrarySeasons(1, { sections: [{ data: [{ id: 9, card_type: 'seasonPoster' }] }] });
  assert.equal(urls.length, 0);
  assert.doesNotThrow(() => api.reportLibrarySeasons(23823, details));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(urls.length, 1);
});

test('no report when CinemaBox Library already knows every season', async () => {
  const urls = [];
  const sandbox = { URL, module: { exports: {} }, fetch: (url) => { urls.push(url); return Promise.resolve({ ok: true }); }, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { reportLibrarySeasons, librarySeasonsByShow };', sandbox, { filename: 'index.js' });
  const api = sandbox.module.exports.__test;
  api.librarySeasonsByShow[23823] = [12309, 20101, 23001];
  api.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(urls.length, 0);
  api.librarySeasonsByShow[23823] = [12309, 20101];
  api.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(urls, ['https://cinemabox-library.pages.dev/_cbx/report/23823/12309,20101,23001.json'], 'a new season is reported');
});
