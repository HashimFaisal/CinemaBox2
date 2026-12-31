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
  { id: 'tt0468569', type: 'movie', label: 'IMDb movie — The Dark Knight' },
  { id: '155', type: 'movie', label: 'TMDB movie — The Dark Knight' },
  { id: 'tt1375666', type: 'movie', label: 'IMDb movie — Inception' },
  { id: '27205', type: 'movie', label: 'TMDB movie — Inception' },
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
    if (item.type === 'movie') {
      const showId = String(matches[0]).replace(/^cbx_/, '');
      try {
        const detailResponse = await fetch('https://pucinema.albox.co/api/v4/shows/shows/dynamic/' + encodeURIComponent(showId), { headers: { Accept: 'application/json' } });
        const detailBody = detailResponse.ok ? await detailResponse.json() : null;
        const post = detailBody && detailBody.post_info || {};
        result.details = {
          status: detailBody ? 'OK' : 'HTTP_' + detailResponse.status,
          responseKeys: detailBody ? Object.keys(detailBody).slice(0, 20) : [],
          postInfoKeys: Object.keys(post).slice(0, 30),
          title: post.title || null,
          type: post.type || null,
          episodeIdPresent: post.episode_id != null && post.episode_id !== '',
          sections: Array.isArray(detailBody && detailBody.sections) ? detailBody.sections.map(section => ({
            title: section && (section.title || section.name) || null,
            cardType: section && section.card_type || null,
            itemCount: section && Array.isArray(section.data) ? section.data.length : 0,
            items: section && Array.isArray(section.data) ? section.data.slice(0, 5).map(item => ({
              id: item && (item.id || item.episode_id) || null,
              title: item && (item.title || item.name) || null,
              cardType: item && item.card_type || null,
              type: item && item.type || null,
              keys: item && typeof item === 'object' ? Object.keys(item).slice(0, 12) : []
            })) : []
          })) : []
        };
        const playerResponse = await fetch('https://pucinema.albox.co/api/v4/shows/episodes/player/' + encodeURIComponent(showId), { headers: { Accept: 'application/json' } });
        const playerBody = playerResponse.ok ? await playerResponse.json() : null;
        result.showIdPlayerProbe = {
          status: playerResponse.status,
          keys: playerBody && typeof playerBody === 'object' ? Object.keys(playerBody).slice(0, 20) : [],
          videosCount: playerBody && Array.isArray(playerBody.videos) ? playerBody.videos.length : 0,
          filePresent: !!(playerBody && playerBody.file)
        };
        // Cross-check the legacy production host used by another public
        // CinemaBox integration. The current API host may differ by region.
        const legacyHeaders = {
          'Accept': 'application/json',
          'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 14; Pixel 7 Build/UP1A.231005.007)',
          'Accept-Language': 'en',
          'Device-Id': '0123456789abcdef',
          'Device-Model': 'Pixel 7',
          'Device-OS-Version': '14',
          'Device-Store': 'googleplay',
          'App-Version': '4.6.12',
          'X-Hide-Sensitive-Content': 'true',
          'X-Local-Before': 'true',
          'X-ISP-ID': '1'
        };
        const legacyPlayerResponse = await fetch('https://cinema.albox.co/api/v4/shows/episodes/player/' + encodeURIComponent(showId), { headers: legacyHeaders });
        const legacyPlayerBody = legacyPlayerResponse.ok ? await legacyPlayerResponse.json() : null;
        result.legacyHostPlayerProbe = {
          status: legacyPlayerResponse.status,
          keys: legacyPlayerBody && typeof legacyPlayerBody === 'object' ? Object.keys(legacyPlayerBody).slice(0, 20) : [],
          videosCount: legacyPlayerBody && Array.isArray(legacyPlayerBody.videos) ? legacyPlayerBody.videos.length : 0,
          filePresent: !!(legacyPlayerBody && legacyPlayerBody.file)
        };
      } catch (detailError) {
        result.details = { status: 'ERROR', error: String(detailError && detailError.message || detailError).slice(0, 160) };
      }
    }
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
    moviesWithEpisodeId: results.filter(x => x.details && x.details.episodeIdPresent).length,
    errors: results.filter(x => x.status === 'ERROR').length
  };
  process.stdout.write('SUMMARY ' + JSON.stringify(summary) + '\n');
  // This is diagnostic, not a release gate: upstream availability can vary.
})().catch(error => {
  process.stderr.write(String(error && error.stack || error) + '\n');
  process.exitCode = 1;
});
