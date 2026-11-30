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

function loadSync(fetchImpl) {
  const sandbox = { URL, module: { exports: {} }, fetch: fetchImpl, console: { log() {}, error() {} } };
  vm.runInNewContext(source + '\nmodule.exports.__test = { startLibrarySync, librarySync };', sandbox, { filename: 'index.js' });
  return sandbox.module.exports.__test;
}

function jsonResponse(body, status = 200) {
  return Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(body) });
}

const seasonsOf = { 700: [7001, 7002], 701: [7011], 702: [7021, 7022, 7023], 900: [9001, 9002] };
function iraqDetails(id) {
  return { post_info: { id }, sections: [{ section_type: 'seasons', data: (seasonsOf[id] || []).map(s => ({ id: s, card_type: 'seasonPoster' })) }] };
}

test('library sync reads the opened series first, then wanted and listed series, from cinema.albox.co only', async () => {
  const urls = [];
  let nextCalls = 0;
  const api = loadSync((url, init) => {
    urls.push(url);
    if (url.startsWith('https://cinemabox-library.pages.dev/_cbx/sync/next.json')) {
      nextCalls++;
      return jsonResponse(nextCalls === 1 ? { page: 3, wanted: [702] } : { page: 4, wanted: [] });
    }
    if (url.startsWith('https://cinemabox-library.pages.dev/_cbx/report/')) return jsonResponse({ added: 1 });
    assert.ok(url.startsWith('https://cinema.albox.co/api/v4/'), url);
    if (url.includes('/search?')) {
      const page = Number(url.match(/page_number=(\d+)/)[1]);
      return jsonResponse(page === 3
        ? { pagination: { total_pages: 4 }, results: [{ id: 700, type: 'SERIES' }, { id: 701, type: 'SERIES' }, { id: 5, type: 'MOVIE' }] }
        : { pagination: { total_pages: 4 }, results: [] });
    }
    return jsonResponse(iraqDetails(Number(url.split('/').pop())));
  });
  await api.startLibrarySync({}, '900');
  const details = urls.filter(u => u.includes('/shows/shows/dynamic/')).map(u => Number(u.split('/').pop()));
  assert.deepEqual(details.slice(0, 1), [900]);
  assert.deepEqual(details.slice().sort(), [700, 701, 702, 900]);
  const reports = urls.filter(u => u.includes('/_cbx/report/')).sort();
  assert.deepEqual(reports, [
    'https://cinemabox-library.pages.dev/_cbx/report/700/7001,7002.json',
    'https://cinemabox-library.pages.dev/_cbx/report/702/7021,7022,7023.json',
    'https://cinemabox-library.pages.dev/_cbx/report/900/9001,9002.json'
  ]);
  assert.ok(urls.some(u => u.endsWith('next.json?total=4')));
  assert.equal(api.librarySync.running, false);
  // A second run right away does nothing (minimum gap), unless a series is opened.
  const before = urls.length;
  await api.startLibrarySync({});
  assert.equal(urls.length, before);
});

test('library sync stops outside Iraq and never uses the public host', async () => {
  const urls = [];
  const api = loadSync((url) => {
    urls.push(url);
    if (url.startsWith('https://cinemabox-library.pages.dev/_cbx/sync/next.json')) return jsonResponse({ page: 1, wanted: [] });
    if (url.startsWith('https://cinema.albox.co/')) return jsonResponse(null, 404);
    throw new Error('unexpected ' + url);
  });
  await api.startLibrarySync({}, '900');
  assert.ok(urls.every(u => !u.includes('pucinema')));
  assert.ok(urls.every(u => !u.includes('/_cbx/report/')));
  assert.equal(api.librarySync.running, false);
});
