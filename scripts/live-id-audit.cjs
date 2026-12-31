#!/usr/bin/env node
'use strict';

// Live integration audit: external ID -> provider metadata -> CinemaBox title match
// -> CinemaBox details/player. Never prints playback URLs.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const runtimeLogs = [];
const quietConsole = { log(...args) { runtimeLogs.push(args.join(' ')); }, warn(...args) { runtimeLogs.push(args.join(' ')); }, error(...args) { runtimeLogs.push(args.join(' ')); } };
const sandbox = {
  URL, setTimeout, clearTimeout, fetch: globalThis.fetch.bind(globalThis),
  console: quietConsole, module: { exports: {} }
};
vm.runInNewContext(
  source + '\nmodule.exports.__liveAudit = { tmdbNamesFor, resolveAllBySearch, getStreamsForNuvio };',
  sandbox,
  { filename: 'index.js' }
);
const api = sandbox.module.exports.__liveAudit;

const cases = [
  { id: 'tt0133093', type: 'movie', label: 'IMDb movie — The Matrix' },
  { id: '603', type: 'movie', label: 'TMDB movie — The Matrix' },
  { id: 'tt0213338', type: 'series', label: 'IMDb series — Cowboy Bebop' },
  { id: '30991', type: 'series', label: 'TMDB series — Cowboy Bebop' },
  { id: 'tvdb:76885', type: 'series', label: 'TVDB series — Cowboy Bebop' },
  { id: 'kitsu:1', type: 'series', label: 'Kitsu anime' },
  { id: 'mal:1', type: 'series', label: 'MyAnimeList anime' },
  { id: 'anilist:1', type: 'series', label: 'AniList anime' }
];

async function runOne(item) {
  const started = Date.now();
  const deadline = started + 55000;
  const result = { id: item.id, type: item.type, label: item.label };
  const logStart = runtimeLogs.length;
  try {
    const metadata = await api.tmdbNamesFor([item.id], item.type, null);
    result.metadata = {
      status: metadata && metadata.names && metadata.names.length ? 'OK' : 'NO_METADATA',
      names: metadata && metadata.names ? metadata.names.slice(0, 5) : [],
      year: metadata && metadata.year || null
    };
    if (result.metadata.status !== 'OK') {
      result.cinemabox = 'NOT_TESTED';
      result.playback = 'NOT_TESTED';
      return Object.assign(result, { elapsedMs: Date.now() - started });
    }

    const matches = await api.resolveAllBySearch([item.id], item.type, null, deadline);
    result.cinemabox = matches.length ? 'MATCHED' : 'NO_MATCH';
    result.cinemaboxIds = matches.slice(0, 5);
    if (!matches.length) {
      result.playback = 'NOT_TESTED';
      return Object.assign(result, { elapsedMs: Date.now() - started });
    }

    const streamArgs = { id: matches[0], type: item.type };
    if (item.type === 'series') {
      streamArgs.season = Number(matches.season || 1);
      streamArgs.episode = 1;
    }
    const streams = await api.getStreamsForNuvio(streamArgs);
    result.playback = streams.length ? 'STREAMS_FOUND' : 'NO_STREAMS';
    result.streamCount = streams.length;
  } catch (error) {
    result.error = String(error && error.message || error).slice(0, 300);
    result.status = 'ERROR';
  }
  result.runtimeTrace = runtimeLogs.slice(logStart).filter(line => /RESOLVED SHOW|DETAILS FETCH|HTTP TIMING|PLAYER DIAGNOSTICS|PLAYER VIDEO|STREAMS|SKIP STREAMS|ERROR/.test(line)).slice(-12);
  result.elapsedMs = Date.now() - started;
  return result;
}

(async () => {
  const results = [];
  // Sequential execution avoids hammering metadata and CinemaBox APIs.
  for (const item of cases) {
    const result = await runOne(item);
    results.push(result);
    process.stdout.write(JSON.stringify(result) + '\n');
  }
  const summary = {
    total: results.length,
    metadataOk: results.filter(x => x.metadata && x.metadata.status === 'OK').length,
    cinemaboxMatched: results.filter(x => x.cinemabox === 'MATCHED').length,
    streamsFound: results.filter(x => x.playback === 'STREAMS_FOUND').length,
    noMetadata: results.filter(x => x.metadata && x.metadata.status === 'NO_METADATA').length,
    noMatch: results.filter(x => x.cinemabox === 'NO_MATCH').length,
    noStreams: results.filter(x => x.playback === 'NO_STREAMS').length,
    errors: results.filter(x => x.status === 'ERROR').length
  };
  process.stdout.write('SUMMARY ' + JSON.stringify(summary) + '\n');
  // This is diagnostic, not a release gate: upstream availability can vary.
})().catch(error => {
  process.stderr.write(String(error && error.stack || error) + '\n');
  process.exitCode = 1;
});
