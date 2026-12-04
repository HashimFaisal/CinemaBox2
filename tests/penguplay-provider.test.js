'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const MOVIE_ID = 'tt1375666';
const SERIES_ID = 'tt0903747';

function response(data) {
  return {
    ok: true,
    status: 200,
    json: async function () { return data; },
    text: async function () { return JSON.stringify(data); }
  };
}

async function runPlugin(mockFetch, input) {
  const originalFetch = global.fetch;
  const originalError = console.error;
  const originalLog = console.log;
  const calls = [];
  global.fetch = async function (url, options) {
    calls.push({ url: String(url), options: options || {} });
    return mockFetch(String(url), options || {});
  };
  // Keep runtime diagnostics visible in CI when an upstream adapter rejects a result.
  const modulePath = require.resolve('../index.js');
  delete require.cache[modulePath];
  try {
    const plugin = require('../index.js');
    return { streams: await plugin.getStreams(input), calls: calls };
  } finally {
    delete require.cache[modulePath];
    global.fetch = originalFetch;
    console.error = originalError;
    console.log = originalLog;
  }
}

function emptyCinemaBox(url) {
  if (/^https:\/\/(?:cinema|pucinema)\.albox\.co\/api\/v4\/search\?/.test(url)) {
    return response({ results: [] });
  }
  if (/^https:\/\/v3-cinemeta\.strem\.io\//.test(url)) {
    return response({ meta: { name: 'Test title', year: '2010' } });
  }
  return null;
}

test('PenguPlay movie provider exposes 4K and lower qualities with Nuvio stream hints', async function () {
  const result = await runPlugin(function (url) {
    const primary = emptyCinemaBox(url);
    if (primary) return primary;
    if (/\/stream\/movie\//.test(url)) {
      return response({ streams: [
        { name: '✨ support project', externalUrl: 'https://pengu.uk/donate' },
        {
          name: '🐧 PenguPlay 4K • Arctic',
          description: 'Inception (2010) • 4K • HLS • HDR',
          url: 'https://pengu.uk/play/movie-4k?sig=abc',
          behaviorHints: {
            notWebReady: true,
            filename: 'Inception.2160p.HDR.mkv',
            bingeGroup: 'penguplay-arctic-4k',
            proxyHeaders: { request: { Referer: 'https://media.example/', Origin: 'https://media.example' } }
          }
        },
        {
          name: '🐧 PenguPlay 1080p • Arctic',
          description: 'Inception (2010) • 1080p',
          type: 'hls',
          url: 'https://pengu.uk/play/movie-1080?sig=def',
          behaviorHints: { notWebReady: true, filename: 'Inception.1080p.mkv' }
        }
      ] });
    }
    throw new Error('Unexpected URL: ' + url);
  }, {
    tmdbId: MOVIE_ID,
    mediaType: 'movie',
    meta: { name: 'Inception', original_name: 'Inception', year: '2010' }
  });

  assert.deepEqual(result.streams.map(function (stream) { return stream.quality; }), ['2160p HDR', '1080p'], JSON.stringify(result.calls));
  assert.equal(result.streams[0].url, 'https://pengu.uk/play/movie-4k?sig=abc');
  assert.equal(result.streams[0].behaviorHints.notWebReady, true);
  assert.equal(result.streams[0].behaviorHints.bingeGroup, 'penguplay-arctic-4k');
  assert.deepEqual(result.streams[0].headers, {
    Referer: 'https://media.example/',
    Origin: 'https://media.example'
  }, 'Stremio proxyHeaders.request must become Nuvio plugin playback headers');
  assert.equal(result.streams[0].type, undefined, 'do not infer HLS from addon display text when the original addon omits type');
  assert.equal(result.streams[1].type, 'hls', 'preserve an explicit upstream stream type');
  assert.ok(result.calls.some(function (call) { return /\/stream\/movie\/tt1375666\.json$/.test(call.url); }));
});

test('PenguPlay series provider requests the selected episode and preserves 2160p output', async function () {
  const result = await runPlugin(function (url) {
    const primary = emptyCinemaBox(url);
    if (primary) return primary;
    if (/\/stream\/series\//.test(url)) {
      return response({ streams: [{
        name: '🐧 PenguPlay 4K • 2Peckle',
        description: 'Breaking Bad S01E01 • 2160p • HLS',
        url: 'https://pengu.uk/play/series-4k?sig=xyz',
        behaviorHints: { notWebReady: true, videoSize: 1863319552 }
      }] });
    }
    throw new Error('Unexpected URL: ' + url);
  }, {
    tmdbId: SERIES_ID,
    mediaType: 'tv',
    season: 1,
    episode: 1,
    meta: { name: 'Breaking Bad', original_name: 'Breaking Bad', year: '2008' }
  });

  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].quality, '2160p');
  assert.ok(result.calls.some(function (call) { return /\/stream\/series\/tt0903747:1:1\.json$/.test(call.url); }));
});

test('PenguPlay skips series requests when the Nuvio episode has not been selected', async function () {
  const result = await runPlugin(function (url) {
    const primary = emptyCinemaBox(url);
    if (primary) return primary;
    if (url.includes('/stream/series/')) throw new Error('PenguPlay must not be queried without a selected episode');
    throw new Error('Unexpected URL: ' + url);
  }, {
    tmdbId: SERIES_ID,
    mediaType: 'tv',
    season: -1,
    episode: -1,
    meta: { name: 'Breaking Bad', original_name: 'Breaking Bad', year: '2008' }
  });

  assert.deepEqual(result.streams, []);
  assert.equal(result.calls.some(function (call) { return call.url.includes('/stream/series/'); }), false);
});


test('PenguPlay results return when the CinemaBox API stalls past its provider deadline', async function () {
  const startedAt = Date.now();
  const result = await runPlugin(function (url, options) {
    if (/^https:\/\/(?:cinema|pucinema)\.albox\.co\/api\/v4\/search\?/.test(url)) {
      return new Promise(function (_, reject) {
        const signal = options && options.signal;
        if (!signal) return reject(new Error('CinemaBox request did not receive an AbortSignal'));
        if (signal.aborted) return reject(new Error('CinemaBox request was already aborted'));
        signal.addEventListener('abort', function () {
          reject(new Error('CinemaBox request aborted at provider deadline'));
        }, { once: true });
      });
    }
    if (/\/stream\/movie\//.test(url)) {
      return response({ streams: [{
        name: 'PenguPlay 4K',
        description: 'Test movie 2160p',
        url: 'https://pengu.uk/play/fast-result?sig=test'
      }] });
    }
    throw new Error('Unexpected URL: ' + url);
  }, {
    tmdbId: MOVIE_ID,
    mediaType: 'movie',
    meta: { name: 'Inception', original_name: 'Inception', year: '2010' }
  });

  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].providerId, 'penguplay');
  assert.ok(Date.now() - startedAt < 10000, 'slow CinemaBox must not hold the result for the global 45s budget');
});
