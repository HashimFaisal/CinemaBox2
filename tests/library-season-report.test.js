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

test('season ids seen in Iraq are reported to Original Catalog and CinemaBox Library once', async () => {
  const urls = [];
  const api = load((url) => { urls.push(url); return Promise.resolve({ ok: true }); });
  assert.deepEqual(Array.from(api.seasonCardIds(details)), [12309, 20101, 23001]);
  api.reportLibrarySeasons(23823, details);
  api.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(urls, [
    'https://original-catalog.hashimxcxc.workers.dev/_oc/report/23823/12309,20101,23001.json',
    'https://hashimfaisal.github.io/CinemaBox_Library/_cbx/report/23823/12309,20101,23001.json'
  ]);
});

test('no report for single-season lists and report failures are ignored', async () => {
  const urls = [];
  const api = load((url) => { urls.push(url); return Promise.reject(new Error('offline')); });
  api.reportLibrarySeasons(1, { sections: [{ data: [{ id: 9, card_type: 'seasonPoster' }] }] });
  assert.equal(urls.length, 0);
  assert.doesNotThrow(() => api.reportLibrarySeasons(23823, details));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(urls.length, 2);
});

test('Original Catalog still receives season IDs when CinemaBox Library already knows them', async () => {
  const urls = [];
  const sandbox = { URL, module: { exports: {} }, fetch: (url) => { urls.push(url); return Promise.resolve({ ok: true }); }, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { reportLibrarySeasons, librarySeasonsByShow, librarySeasonsReported };', sandbox, { filename: 'index.js' });
  const api = sandbox.module.exports.__test;
  api.librarySeasonsByShow[23823] = [12309, 20101, 23001];
  api.librarySeasonsReported[23823] = true;
  api.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(urls, [
    'https://original-catalog.hashimxcxc.workers.dev/_oc/report/23823/12309,20101,23001.json'
  ]);

  const secondUrls = [];
  const secondSandbox = { URL, module: { exports: {} }, fetch: (url) => { secondUrls.push(url); return Promise.resolve({ ok: true }); }, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { reportLibrarySeasons, librarySeasonsByShow, librarySeasonsReported };', secondSandbox, { filename: 'index.js' });
  const secondApi = secondSandbox.module.exports.__test;
  secondApi.librarySeasonsByShow[23823] = [12309, 20101];
  secondApi.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(secondUrls, [
    'https://original-catalog.hashimxcxc.workers.dev/_oc/report/23823/12309,20101,23001.json',
    'https://hashimfaisal.github.io/CinemaBox_Library/_cbx/report/23823/12309,20101,23001.json'
  ], 'the original catalog always receives reports, and Library receives new IDs');
});

test('a probed (unreported) library season list does not skip the Library report', async () => {
  const urls = [];
  const sandbox = { URL, module: { exports: {} }, fetch: (url) => { urls.push(url); return Promise.resolve({ ok: true }); }, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { reportLibrarySeasons, librarySeasonsByShow, librarySeasonsReported };', sandbox, { filename: 'index.js' });
  const api = sandbox.module.exports.__test;
  api.librarySeasonsByShow[23823] = [12309, 20101, 23001];
  api.librarySeasonsReported[23823] = false;
  api.reportLibrarySeasons(23823, details);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(urls.includes('https://hashimfaisal.github.io/CinemaBox_Library/_cbx/report/23823/12309,20101,23001.json'));
});
