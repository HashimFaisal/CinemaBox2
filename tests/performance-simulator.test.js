'use strict';

// Synthetic latency simulator for the real Nuvio plugin entry point.
// It exercises the actual index.js in an isolated VM and delays each upstream
// response, so phase ordering and the total wait are measurable without
// depending on CinemaBox uptime or using live user traffic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (status, body) => ({
  ok: status < 400,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const VIDEOS = [
  { url: 'https://cdn.example/movie-1080.mp4', quality: '1080p' },
  { url: 'https://cdn.example/movie-720.mp4', quality: '720p' },
  { url: 'https://cdn.example/movie-480.mp4', quality: '480p' },
];

test('simulator: measures the real cold movie-open path and all three qualities', async (t) => {
  const phaseLatency = {
    xref: Number(process.env.CBX_SIM_XREF_MS || 80),
    details: Number(process.env.CBX_SIM_DETAILS_MS || 110),
    player: Number(process.env.CBX_SIM_PLAYER_MS || 120),
  };
  const calls = [];
  const sandbox = {
    URL, setTimeout, clearTimeout, Date,
    module: { exports: {} },
    console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = String(input);
      const phase = url.includes('/_cbx/xref/') ? 'xref'
        : url.includes('/shows/shows/dynamic/') ? 'details'
        : url.includes('/shows/episodes/player/') ? 'player'
        : 'other';
      const startedAt = performance.now();
      calls.push({ phase, url, startedAt });
      await delay(phaseLatency[phase] || 0);
      if (phase === 'xref') return response(200, { id: 'cbx_3413', type: 'movie' });
      if (phase === 'details') return response(200, {
        post_info: { id: 3413, type: 'MOVIE', title: 'Avengers: Endgame', episode_id: 777 },
      });
      if (phase === 'player') return response(200, { videos: VIDEOS });
      return response(404, {});
    },
  };

  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  const startedAt = performance.now();
  const streams = await sandbox.module.exports.getStreams({
    tmdbId: 'tt4154796',
    mediaType: 'movie',
  });
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual(Array.from(streams, (stream) => stream.quality), ['1080p', '720p', '480p']);
  assert.deepEqual(calls.map((call) => call.phase), ['xref', 'details', 'player']);
  assert.ok(calls[0].startedAt < calls[1].startedAt && calls[1].startedAt < calls[2].startedAt,
    'cold path currently waits for each upstream stage before starting the next');

  t.diagnostic(
    'CBX synthetic cold-open benchmark: ' +
    JSON.stringify({
      elapsedMs: Math.round(elapsedMs),
      phaseLatencyMs: phaseLatency,
      observedOrder: calls.map((call) => call.phase),
      qualities: streams.map((stream) => stream.quality),
      idealParallelFloorMs: Math.max(...Object.values(phaseLatency)),
      serialFloorMs: Object.values(phaseLatency).reduce((sum, value) => sum + value, 0),
    }),
  );
});


test('simulator: verified metadata id removes the xref round trip', async (t) => {
  const phaseLatency = { details: 110, player: 120 };
  const calls = [];
  const sandbox = {
    URL, setTimeout, clearTimeout, Date,
    module: { exports: {} },
    console: { log() {}, error() {} },
    fetch: async (input) => {
      const url = String(input);
      const phase = url.includes('/shows/shows/dynamic/') ? 'details'
        : url.includes('/shows/episodes/player/') ? 'player'
        : 'other';
      const startedAt = performance.now();
      calls.push({ phase, url, startedAt });
      await delay(phaseLatency[phase] || 0);
      if (phase === 'details') return response(200, {
        post_info: { id: 3413, type: 'MOVIE', title: 'Avengers: Endgame', episode_id: 777 },
      });
      if (phase === 'player') return response(200, { videos: VIDEOS });
      return response(404, {});
    },
  };

  vm.runInNewContext(source, sandbox, { filename: 'index.js' });
  const startedAt = performance.now();
  const streams = await sandbox.module.exports.getStreams({
    tmdbId: 'tt4154796',
    mediaType: 'movie',
    meta: { name: 'Avengers: Endgame', cinemaboxId: 'cbx_3413' },
  });
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual(Array.from(streams, (stream) => stream.quality), ['1080p', '720p', '480p']);
  assert.deepEqual(calls.map((call) => call.phase), ['details', 'player']);
  assert.ok(!calls.some((call) => call.url.includes('/_cbx/xref/')));

  t.diagnostic(
    'CBX synthetic warm-metadata benchmark: ' +
    JSON.stringify({
      elapsedMs: Math.round(elapsedMs),
      phaseLatencyMs: phaseLatency,
      observedOrder: calls.map((call) => call.phase),
      qualities: Array.from(streams, (stream) => stream.quality),
      savedRoundTripMs: 80,
    }),
  );
});
