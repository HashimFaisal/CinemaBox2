'use strict';

// Bundled provider core: Nuvio loads the manifest's single index.js entrypoint.
var createProviderEngine = (function () {
  'use strict';
  
  const QUALITY = { '2160p': 2160, '1440p': 1440, '1080p': 1080, '720p': 720, '480p': 480, '360p': 360 };
  
  function normalizeQuality(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return 'Video';
    let match = raw.match(/^(?:4\s*k|uhd)(?:\s+(.+))?$/i);
    if (match) return '2160p' + (match[1] ? ' ' + match[1].trim() : '');
    match = raw.match(/^(\d{3,4})\s*p(?:\s+(.+))?$/i) || raw.match(/^(\d{3,4})p$/i);
    return match ? match[1] + 'p' + (match[2] ? ' ' + match[2].trim() : '') : raw;
  }
  
  function qualityRank(value) {
    const match = normalizeQuality(value).match(/^(\d{3,4})p/i);
    return match ? Number(match[1]) : (QUALITY[String(value).toLowerCase()] || -1);
  }
  
  function validHttpUrl(value) {
    if (typeof value !== 'string' || !value || value !== value.trim() || /\s|\\/.test(value)) return false;
    const protocolEnd = value.indexOf('://');
    if (protocolEnd < 0) return false;
    const protocol = value.slice(0, protocolEnd).toLowerCase();
    if (protocol !== 'http' && protocol !== 'https') return false;
    const authority = value.slice(protocolEnd + 3).split(/[/?#]/, 1)[0];
    if (!authority) return false;
    try {
      const parsed = new URL(value);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        Boolean(parsed.hostname) && !parsed.username && !parsed.password;
    } catch (_) { return false; }
  }
  
  function streamRejectionReason(stream) {
    if (!stream || typeof stream !== 'object') return 'invalid-item';
    if (typeof stream.url !== 'string' || !stream.url) return 'missing-url';
    if (!validHttpUrl(stream.url)) return 'invalid-url';
    return null;
  }
  
  function normalizeStream(stream, provider) {
    if (!stream || !validHttpUrl(stream.url)) return null;
    const quality = normalizeQuality(stream.quality || stream.resolution);
    const label = String(provider.name || provider.id) + ' ' + quality;
    const output = {
      name: String(stream.name || label),
      title: String(stream.title || label),
      url: stream.url,
      quality: quality,
      providerId: provider.id
    };
    if (stream.language) output.language = String(stream.language);
    if (Number.isFinite(Number(stream.sizeBytes)) && Number(stream.sizeBytes) > 0) output.sizeBytes = Number(stream.sizeBytes);
    if (Number.isFinite(Number(stream.seeders)) && Number(stream.seeders) >= 0) output.seeders = Number(stream.seeders);
    if (typeof stream.description === 'string' && stream.description.trim()) {
      output.description = stream.description.trim();
    }
    if (stream.behaviorHints && typeof stream.behaviorHints === 'object') {
      var hints = {};
      if (typeof stream.behaviorHints.filename === 'string' && stream.behaviorHints.filename.trim()) {
        hints.filename = stream.behaviorHints.filename.trim();
      }
      var videoSize = Number(stream.behaviorHints.videoSize);
      if (Number.isFinite(videoSize) && videoSize > 0) hints.videoSize = videoSize;
      if (Object.keys(hints).length) output.behaviorHints = hints;
    }
    return output;
  }
  
  function createProviderEngine(options) {
    const config = options || {};
    const providers = Array.isArray(config.providers) ? config.providers.slice() : [];
    const concurrency = Math.max(1, Math.floor(config.maxConcurrency || 3));
    const defaultTimeoutMs = Math.max(100, config.providerTimeoutMs || 8000);
    const failureThreshold = Math.max(1, Math.floor(config.failureThreshold || 2));
    const cooldownMs = Math.max(100, config.cooldownMs || 30000);
    const maxCooldownMs = Math.max(cooldownMs, Number(config.maxCooldownMs) || 300000);
    const now = config.now || Date.now;
    const schedule = config.setTimeout || (typeof setTimeout === 'function' ? setTimeout : function () { return null; });
    const cancel = config.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : function () {});
    const health = new Map();
  
    providers.forEach(provider => {
      if (!provider || !/^[a-z0-9][a-z0-9._-]*$/i.test(String(provider.id || '')) ||
          typeof provider.getStreams !== 'function') throw new TypeError('Invalid provider contract');
      if (!health.has(provider.id)) health.set(provider.id, {
        failures: 0, openUntil: 0, attempts: 0, successes: 0, validStreams: 0,
        emptyResponses: 0, errorCount: 0, timeoutCount: 0, rejectedStreams: 0,
        latencyEwmaMs: null, lastStatus: 'never', lastCooldownMs: 0
      });
    });
  
    async function runOne(provider, context) {
      const state = health.get(provider.id);
      if (provider.enabled === false) return { providerId: provider.id, status: 'disabled', streams: [] };
      if (typeof provider.supports === 'function' && !provider.supports(context)) {
        return { providerId: provider.id, status: 'unsupported', streams: [] };
      }
      if (state.openUntil > now()) return { providerId: provider.id, status: 'circuit-open', streams: [] };
      const providerTimeoutMs = Math.max(100, Number(provider.timeoutMs) || defaultTimeoutMs);
      const deadline = Math.min(Number.isFinite(context.deadline) ? context.deadline : Infinity, now() + providerTimeoutMs);
      if (deadline <= now()) return { providerId: provider.id, status: 'deadline-exceeded', streams: [] };
      const providerStartedAt = now();
      state.attempts += 1;
      console.log('[ENGINE TRACE] provider-start', provider.id, 'at:', providerStartedAt);
  
        let timer;
      let timedOut = false;
      try {
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const providerContext = Object.assign({}, context, {
        providerId: provider.id, deadline: deadline,
        signal: controller ? controller.signal : undefined
      });
      const work = Promise.resolve().then(() => provider.getStreams(providerContext));
        // Embedded runtimes may retain completed timeout handles after clearTimeout.
        let result;
        if (provider.skipTimeoutTimer === true) {
          result = await work;
        } else {
          const timeout = new Promise((_, reject) => {
            timer = schedule(() => {
              timedOut = true;
              if (controller) controller.abort();
              reject(new Error('PROVIDER_TIMEOUT'));
            }, Math.max(1, deadline - now()));
          });
          result = await Promise.race([work, timeout]);
          cancel(timer);
        }
        console.log('[ENGINE TRACE] provider-settled', provider.id, 'elapsedMs:', now() - providerStartedAt, 'timedOut:', timedOut);
        const elapsedMs = Math.max(0, now() - providerStartedAt);
        state.failures = 0;
        state.openUntil = 0;
        state.latencyEwmaMs = state.latencyEwmaMs == null ? elapsedMs : (state.latencyEwmaMs * 0.7) + (elapsedMs * 0.3);
        const raw = Array.isArray(result) ? result : (result && Array.isArray(result.streams) ? result.streams : []);
        const streams = [];
        const rejectionReasons = {};
        raw.forEach(item => {
          const normalized = normalizeStream(item, provider);
          if (normalized) {
            streams.push(normalized);
          } else {
            const reason = streamRejectionReason(item) || 'invalid-stream';
            rejectionReasons[reason] = (rejectionReasons[reason] || 0) + 1;
          }
        });
        const rejectedStreams = raw.length - streams.length;
        state.rejectedStreams += rejectedStreams;
        if (streams.length > 0) state.successes += 1;
        else state.emptyResponses += 1;
        state.lastStatus = streams.length > 0 ? 'ok' : 'empty';
        state.validStreams += streams.length;
        return {
          providerId: provider.id,
          status: state.lastStatus,
          elapsedMs: elapsedMs,
          rawStreams: raw.length,
          rejectedStreams: rejectedStreams,
          rejectionReasons: rejectionReasons,
          streams: streams
        };
      } catch (error) {
        console.error('[ENGINE TRACE] provider-error', provider.id, 'elapsedMs:', now() - providerStartedAt, 'timedOut:', timedOut, 'error:', String(error && error.message || error));
        if (timer !== undefined) cancel(timer);
        const elapsedMs = Math.max(0, now() - providerStartedAt);
        state.failures += 1;
        state.errorCount += 1;
        if (timedOut) state.timeoutCount += 1;
        state.lastStatus = timedOut ? 'timeout' : 'error';
        state.latencyEwmaMs = state.latencyEwmaMs == null ? elapsedMs : (state.latencyEwmaMs * 0.7) + (elapsedMs * 0.3);
        if (state.failures >= failureThreshold) {
          const exponent = Math.min(10, state.failures - failureThreshold);
          state.lastCooldownMs = Math.min(maxCooldownMs, cooldownMs * Math.pow(2, exponent));
          state.openUntil = now() + state.lastCooldownMs;
        }
        return { providerId: provider.id, status: state.lastStatus, elapsedMs: elapsedMs, streams: [] };
      }
    }
  
    async function getStreams(context) {
      const engineStartedAt = now();
      console.log('[ENGINE TRACE] engine-start', 'providers:', providers.length);
      const input = context || {};
      const results = new Array(providers.length);
      const primaryIndexes = [];
      const fallbackIndexes = [];
      providers.forEach((provider, index) => {
        (provider.fallbackOnlyWhenEmpty === true ? fallbackIndexes : primaryIndexes).push(index);
      });
      async function runIndexes(indexes) {
        let cursor = 0;
        async function worker() {
          while (true) {
            const position = cursor++;
            if (position >= indexes.length) return;
            const index = indexes[position];
            results[index] = await runOne(providers[index], input);
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, indexes.length) }, () => worker()));
      }
      await runIndexes(primaryIndexes);
      const primaryHasStreams = primaryIndexes.some(index =>
        results[index] && results[index].streams.length > 0
      );
      if (!primaryHasStreams && fallbackIndexes.length) await runIndexes(fallbackIndexes);
      fallbackIndexes.forEach(index => {
        if (!results[index]) results[index] = {
          providerId: providers[index].id,
          status: 'skipped-primary-success',
          streams: []
        };
      });
      const seen = new Set();
      const streams = [];
      results.forEach(result => result.streams.forEach(stream => {
        if (seen.has(stream.url)) return;
        seen.add(stream.url);
        streams.push(stream);
      }));
      streams.sort((a, b) => {
        const rank = qualityRank(b.quality) - qualityRank(a.quality);
        if (rank) return rank;
        const pa = providers.find(item => item.id === a.providerId);
        const pb = providers.find(item => item.id === b.providerId);
        const priorityDifference = Number(pb && pb.priority || 0) - Number(pa && pa.priority || 0);
        if (priorityDifference) return priorityDifference;
        const ha = health.get(a.providerId);
        const hb = health.get(b.providerId);
        const rateA = ha && ha.attempts ? ha.successes / ha.attempts : 0.5;
        const rateB = hb && hb.attempts ? hb.successes / hb.attempts : 0.5;
        if (rateB !== rateA) return rateB - rateA;
        const latencyA = ha && ha.latencyEwmaMs != null ? ha.latencyEwmaMs : Infinity;
        const latencyB = hb && hb.latencyEwmaMs != null ? hb.latencyEwmaMs : Infinity;
        return latencyA - latencyB;
      });
      return { streams: streams, providers: results };
    }
  
    function getHealth() {
      const snapshot = {};
      health.forEach((state, id) => {
        snapshot[id] = {
          failures: state.failures, circuitOpen: state.openUntil > now(),
          retryAt: state.openUntil > now() ? state.openUntil : null,
          cooldownMs: state.lastCooldownMs,
          attempts: state.attempts, successes: state.successes,
          successRate: state.attempts ? state.successes / state.attempts : null,
          productiveRate: state.attempts ? state.successes / state.attempts : null,
          emptyResponses: state.emptyResponses, errorCount: state.errorCount,
          timeoutCount: state.timeoutCount, rejectedStreams: state.rejectedStreams,
          validStreams: state.validStreams, latencyEwmaMs: state.latencyEwmaMs,
          lastStatus: state.lastStatus
        };
      });
      return snapshot;
    }
    return { getStreams: getStreams, getHealth: getHealth };
  }
  
  return createProviderEngine;
})();

const BASE = 'https://cinema.albox.co/api/v4';
const FALLBACK_BASES = ['https://pucinema.albox.co/api/v4'];
const CINEMETA = 'https://v3-cinemeta.strem.io';
// CinemaBox Library (metadata addon). CinemaBox lists every season of a show only
// to Iraqi networks; the addon runs outside Iraq. When this plugin sees the season
// list it sends the season ids (show id + season ids only, nothing about the user)
// so the addon can list all seasons. The addon verifies every id with CinemaBox.
const LIBRARY_REPORT_URL = 'https://cinemabox-library.pages.dev/_cbx/report/';
const ORIGINAL_CATALOG_REPORT_URL = 'https://original-catalog.hashimxcxc.workers.dev/_oc/report/';
var reportedSeasonLists = Object.create(null);

function seasonCardIds(details) {
  var ids = [];
  (details && Array.isArray(details.sections) ? details.sections : []).forEach(function (section) {
    (section && Array.isArray(section.data) ? section.data : []).forEach(function (item) {
      if (String(item && item.card_type || '').toLowerCase() !== 'seasonposter') return;
      var id = Number(item.id);
      if (Number.isInteger(id) && id > 0 && ids.indexOf(id) === -1) ids.push(id);
    });
  });
  return ids;
}

// Season ids CinemaBox Library already knows, by CinemaBox show id (sent with
// the library xref answer).
var librarySeasonsByShow = Object.create(null);
// Season lists read during a lookup, sent once the streams are ready.
var seasonReportsByDeadline = Object.create(null);

// Nuvio runs each plugin call in a fresh QuickJS engine whose fetch blocks
// until the answer arrives, and returns the streams only once every pending
// job has finished. Any extra request therefore delays the streams, so a season
// list is only noted here and sent at the end of the lookup, and only when the
// library does not already know all of its seasons.
function reportLibrarySeasons(showId, details, deadline) {
  try {
    var ids = seasonCardIds(details).slice(0, 100);
    var show = Number(showId);
    if (ids.length < 2 || !Number.isInteger(show) || show <= 0) return;
    if (deadline != null) {
      var noted = seasonReportsByDeadline[deadline];
      if (!noted || noted.ids.length < ids.length) seasonReportsByDeadline[deadline] = { show: show, ids: ids };
      return;
    }
    sendSeasonReport(show, ids);
  } catch (e) {
    // ignore
  }
}

function sendSeasonReport(show, ids) {
  if (typeof fetch !== 'function') return;
  var known = librarySeasonsByShow[show];
  var libraryKnowsAll = Array.isArray(known) && ids.every(function (id) { return known.indexOf(id) !== -1; });
  var key = show + ':' + ids.join(',');
  if (reportedSeasonLists[key]) return;
  reportedSeasonLists[key] = true;
  Promise.resolve().then(function () {
    var jobs = [
      fetch(ORIGINAL_CATALOG_REPORT_URL + show + '/' + ids.join(',') + '.json')
    ];
    // Keep the existing CinemaBox Library report working too, but do not spend
    // its request when its own cross-reference already knows every season.
    if (!libraryKnowsAll) jobs.push(fetch(LIBRARY_REPORT_URL + show + '/' + ids.join(',') + '.json'));
    return Promise.all(jobs.map(function (job) {
      return Promise.resolve(job).catch(function () { return null; });
    }));
  }).catch(function () {});
}

function flushSeasonReport(deadline) {
  var noted = seasonReportsByDeadline[deadline];
  delete seasonReportsByDeadline[deadline];
  if (noted) sendSeasonReport(noted.show, noted.ids);
}
// Library id mapping. CinemaBox Library publishes its titles under universal
// ids (IMDb tt..., TMDB) so subtitle addons and other sources work on them.
// Nuvio then hands this plugin that universal id (or the TMDB number it maps
// to). The library knows which CinemaBox title the id belongs to (verified
// links only), so the plugin plays that exact title instead of searching by
// name. One storage read, 1.5 s at most; any miss or error falls back to the
// normal title search.
const LIBRARY_XREF_URL = 'https://cinemabox-library.pages.dev/_cbx/xref/';
const LIBRARY_XREF_TIMEOUT_MS = 1500;
var libraryXrefCache = Object.create(null);

function libraryXrefPath(id, type) {
  var value = String(id || '').trim();
  var tt = /^(tt\d{5,})$/i.exec(value);
  if (tt) return 'imdb/' + tt[1].toLowerCase() + '.json?type=' + (type === 'series' ? 'series' : 'movie');
  var tmdb = /^(?:tmdb:)?(\d+)$/i.exec(value);
  if (tmdb && Number(tmdb[1]) > 0) return 'tmdb/' + (type === 'series' ? 'tv' : 'movie') + '/' + Number(tmdb[1]) + '.json';
  return null;
}

function resolveLibraryId(ids, type, deadline) {
  var paths = ids.map(function (id) { return libraryXrefPath(id, type); }).filter(Boolean);
  if (!paths.length || typeof fetch !== 'function') return Promise.resolve(null);
  var wait = Math.min(LIBRARY_XREF_TIMEOUT_MS, Math.max(0, (deadline || Infinity) - Date.now() - 2000));
  if (!(wait > 0)) return Promise.resolve(null);
  function lookup(path) {
    if (path in libraryXrefCache) return Promise.resolve(libraryXrefCache[path]);
    return new Promise(function (resolve) { resolve(fetch(LIBRARY_XREF_URL + path)); }).then(function (res) {
      if (res && res.status === 404) { libraryXrefCache[path] = null; return null; }
      if (!res || !res.ok) return null;
      return res.json().then(function (body) {
        var id = body && /^cbx_\d+$/.test(String(body.id || '')) && body.type === type ? body.id : null;
        if (id && Array.isArray(body.seasons)) {
          librarySeasonsByShow[Number(id.slice(4))] = body.seasons.map(Number).filter(function (n) { return Number.isInteger(n) && n > 0; });
        }
        libraryXrefCache[path] = id;
        return id;
      });
    }).catch(function () { return null; });
  }
  var timer = null;
  var timeout = new Promise(function (resolve) {
    if (typeof setTimeout === 'function') timer = setTimeout(function () { resolve(null); }, wait);
  });
  // One id after the other, stopping at the first hit: Nuvio's fetch blocks,
  // so asking every id at once would only add requests.
  var found = paths.reduce(function (prev, path) {
    return prev.then(function (hit) { return hit || lookup(path); });
  }, Promise.resolve(null));
  return Promise.race([found, timeout]).catch(function () { return null; }).then(function (hit) {
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
    return hit;
  });
}

var requestHeadersByDeadline = Object.create(null);

function configureRequestHeaders(args) {
  var configured = Object.create(null);
  var source = args && args.headers && typeof args.headers === 'object' ? args.headers : {};
  var aliases = {
    'Device-Id': ['Device-Id', 'deviceId', 'device_id'],
    'Device-Model': ['Device-Model', 'deviceModel', 'device_model'],
    'Device-OS-Version': ['Device-OS-Version', 'deviceOsVersion', 'device_os_version'],
    'App-Version': ['App-Version', 'appVersion', 'app_version'],
    'JWT': ['JWT', 'jwt'],
    'Authorization': ['Authorization', 'authorization']
  };
  Object.keys(aliases).forEach(function (headerName) {
    var keys = aliases[headerName];
    var value;
    for (var i = 0; i < keys.length; i++) {
      if (source[keys[i]] != null && source[keys[i]] !== '') { value = source[keys[i]]; break; }
      if (args && args[keys[i]] != null && args[keys[i]] !== '') { value = args[keys[i]]; break; }
    }
    if (value != null && String(value).trim()) configured[headerName] = String(value).trim();
  });
  return configured;
}

function shouldTryFallbackHost(error) {
  var message = String(error && error.message || error);
  // cinema.albox.co answers every path with a plain-text "Not Found" page outside
  // Iraqi networks; that is a host-level miss, not a missing title.
  return /HTTP (?:408|425|429|500|502|503|504)\b/.test(message) ||
    /HTTP 404\b[^|]*\| BODY: Not Found\s*$/i.test(message) ||
    /network|fetch failed|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message);
}

function redactSensitive(value) {
  var text = String(value == null ? '' : value)
    .replace(/([?&]api_key=)[^&]*/gi, '$1[REDACTED]');
  var key = typeof TMDB_API_KEY !== 'undefined' ? String(TMDB_API_KEY || '') : '';
  if (key) text = text.split(key).join('[REDACTED]');
  return text;
}

const cache = new Map();
const CACHE_MAX_ENTRIES = 500;
const DETAILS_CACHE_TTL_MS = 300000;
const PLAYER_CACHE_TTL_MS = 30000;
const SEARCH_CACHE_TTL_MS = 600000;
const METADATA_CACHE_TTL_MS = 600000;
const PROVIDER_BUDGET_MS = 45000;
const SEARCH_MAX_PAGES = 3;

function ensureBudget(deadline, stage) {
  if (deadline && Date.now() >= deadline) {
    throw new Error('CinemaBox time budget exceeded before ' + stage);
  }
}

function cached(key, loader, ttl) {
  if (ttl == null) ttl = DETAILS_CACHE_TTL_MS;
  var now = Date.now();
  var old = cache.get(key);

  if (old && (old.pending || now < old.expiresAt)) {
    // Share in-flight work and refresh LRU order for every cache hit.
    console.log('[CACHE]', 'hit', 'kind:', String(key).split('-')[0], 'pending:', old.pending);
    cache.delete(key);
    cache.set(key, old);
    return old.value;
  }
  if (old) {
    console.log('[CACHE]', 'expired', 'kind:', String(key).split('-')[0]);
    cache.delete(key);
  } else {
    console.log('[CACHE]', 'miss', 'kind:', String(key).split('-')[0]);
  }

  var entry = { time: now, expiresAt: 0, pending: true, value: null };
  var value = Promise.resolve().then(loader).then(function (result) {
    // Start the TTL after successful completion, not when a slow request began.
    if (cache.get(key) === entry) {
      entry.time = Date.now();
      entry.expiresAt = entry.time + Math.max(0, ttl);
      entry.pending = false;
    }
    return result;
  }).catch(function (error) {
    // A late failure must never evict a newer entry for the same key.
    if (cache.get(key) === entry) cache.delete(key);
    throw error;
  });

  entry.value = value;
  cache.set(key, entry);
  while (cache.size > CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
  return value;
}

function isLikelyEmbedPage(value) {
  try {
    var parsed = new URL(value);
    var host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    var path = parsed.pathname.toLowerCase();
    var knownEmbedHosts = [
      'vidsrc.to', 'vidsrc.me', 'vidsrc.xyz', 'vidsrc.cc', 'vidsrc.net',
      'vidlink.pro', 'autoembed.cc', '2embed.cc', 'smashystream.com', 'multiembed.mov'
    ];
    if (knownEmbedHosts.some(function (domain) { return host === domain || host.endsWith('.' + domain); })) return true;
    return /\/(?:embed|iframe)(?:\/|$)/.test(path);
  } catch (error) {
    return false;
  }
}

function validateStreamUrl(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() ||
      value.indexOf('\\') !== -1 || /\s/.test(value)) return false;
  // Reject empty authorities before WHATWG URL parsing normalizes malformed slashes.
  var protocolEnd = value.indexOf('://');
  if (protocolEnd < 0) return false;
  var protocol = value.slice(0, protocolEnd).toLowerCase();
  if (protocol !== 'http' && protocol !== 'https') return false;
  var authority = value.slice(protocolEnd + 3).split(/[/?#]/, 1)[0];
  if (!authority) return false;
  try {
    var parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    return !isLikelyEmbedPage(value);
  } catch (error) {
    return false;
  }
}

function uniqueStreamVideos(videos) {
  var seen = new Set();
  return (Array.isArray(videos) ? videos : []).filter(function (video) {
    if (!video || !validateStreamUrl(video.url)) return false;
    // Keep the original URL untouched: signed query strings may be order-sensitive.
    // A repeated URL is one endpoint, not an additional quality.
    if (seen.has(video.url)) return false;
    seen.add(video.url);
    return true;
  });
}

function normalizeQuality(value) {
  if (value == null || value === '') return 'Video';
  var quality = String(value).trim();
  if (!quality) return 'Video';

  // Normalize common UHD labels into Nuvio's canonical 2160p quality.
  // Preserve HDR/Dolby Vision suffixes instead of silently discarding them.
  var suffix = '';
  var match = quality.match(/^(?:4\s*k|uhd)(?:\s+(.+))?$/i);
  if (match) {
    suffix = match[1] ? ' ' + match[1].trim() : '';
    return '2160p' + suffix;
  }

  match = quality.match(/^(?:3840|4096)\s*[x×]\s*2160(?:p)?(?:\s+(.+))?$/i);
  if (match) {
    suffix = match[1] ? ' ' + match[1].trim() : '';
    return '2160p' + suffix;
  }

  match = quality.match(/^(\d{3,4})\s*p(?:\s+(.+))?$/i);
  if (match) {
    suffix = match[2] ? ' ' + match[2].trim() : '';
    return match[1] + 'p' + suffix;
  }

  // Bare heights ("1080") and resolutions ("1920x1080") become the p label
  // badge packs (Fusion) match on, like 1080p.
  match = quality.match(/^(?:\d{3,4}\s*[x×]\s*)?(2160|1440|1080|720|576|480|360|240)(?:\s+(.+))?$/i);
  if (match) {
    suffix = match[2] ? ' ' + match[2].trim() : '';
    return match[1] + 'p' + suffix;
  }

  // Named qualities.
  match = quality.match(/^(full\s*hd|fhd|qhd|2k|hd|sd)(?:\s+(.+))?$/i);
  if (match) {
    var named = { fullhd: '1080p', fhd: '1080p', qhd: '1440p', '2k': '1440p', hd: '720p', sd: '480p' };
    suffix = match[2] ? ' ' + match[2].trim() : '';
    return named[match[1].toLowerCase().replace(/\s+/g, '')] + suffix;
  }
  return quality;
}

// Height written in the stream URL ("/1080/", "_720p.mp4", "1080.m3u8"), used
// when the player gives no quality label. null when there is none.
function qualityFromUrl(url) {
  var path = String(url || '').split(/[?#]/)[0];
  var match = path.match(/(?:^|[\/._-])(2160|1440|1080|720|480|360)p?(?=[\/._-]|$)/i);
  if (match) return match[1] + 'p';
  if (/(?:^|[\/._-])(?:4k|uhd)(?=[\/._-]|$)/i.test(path)) return '2160p';
  return null;
}

// Quality label of a player video: its own label, or the height in its URL.
function videoQuality(video) {
  var quality = normalizeQuality(video && video.quality);
  if (quality !== 'Video') return quality;
  return qualityFromUrl(video && video.url) || quality;
}
function diagnostic(stage, code, type, id, error) {
  var message = error && error.message ? error.message : (error == null ? '' : String(error));
  var detail = {
    stage: stage,
    code: code,
    type: type || 'unknown',
    id: id || 'unknown'
  };
  if (message) detail.message = redactSensitive(message);
  console.error('[CINEMABOX DIAGNOSTIC]', JSON.stringify(detail));
}

function request(url, deadline) {
  ensureBudget(deadline, 'HTTP request');
  var requestStart = Date.now();
  var timingLogged = false;
  var requestLabel = 'unknown';
  try {
    var parsedUrl = new URL(url);
    requestLabel = parsedUrl.hostname + parsedUrl.pathname;
  } catch (error) { requestLabel = 'invalid-url'; }
  var requestOrigin = 'https://cinema.albox.co';
  try { requestOrigin = new URL(url).origin; } catch (_) {}
  var headers = Object.assign({
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
    'Referer': requestOrigin + '/',
    'Origin': requestOrigin,
    'Accept-Language': 'en-US,en;q=0.9'
  }, requestHeadersByDeadline[deadline] || {});

  // Nuvio's embedded timer implementation can retain cleared timeout handles
  // and keep a completed scraper invocation alive until the 45s deadline.
  // Enforce the shared budget at request/stage boundaries without scheduling
  // a per-request timer; this mirrors the timer-free embedded provider engine.
  return fetch(url, { headers: headers }).then(function (response) {
    return response.text().then(function (body) {
      ensureBudget(deadline, 'HTTP response body');
      timingLogged = true;
      console.log('[HTTP TIMING]', requestLabel, 'status:', response.status,
        'ms:', Date.now() - requestStart, 'bytes:', body.length);
      if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + redactSensitive(url) + ' | BODY: ' + redactSensitive(body.slice(0, 700)));
      try { return JSON.parse(body); }
      catch (e) { throw new Error('Invalid JSON from ' + redactSensitive(url) + ': ' + redactSensitive(body.slice(0, 300))); }
    });
  }).catch(function (error) {
    if (!timingLogged) console.log('[HTTP TIMING]', requestLabel, 'status: failed', 'ms:', Date.now() - requestStart);
    throw error;
  });
}

function requestWithRetry(url, deadline, maxRetries) {
  var retries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 1;

  function attempt(index) {
    ensureBudget(deadline, 'retryable HTTP request');
    return request(url, deadline).catch(function (error) {
      var message = String(error && error.message || error);
      var retryable = /HTTP (?:408|425|429|500|502|503|504)\b/.test(message) ||
        /network|fetch failed|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message);
      if (!retryable || index >= retries) throw error;

      var delay = 200 * (index + 1);
      console.log('[HTTP RETRY]', 'attempt:', index + 2,
        'maxAttempts:', retries + 1, 'delayMs:', delay,
        'reason:', /HTTP \d+/.test(message) ? message.match(/HTTP \d+/)[0] : 'network');
      return new Promise(function (resolve) {
        setTimeout(resolve, delay);
      }).then(function () {
        ensureBudget(deadline, 'HTTP retry');
        return attempt(index + 1);
      });
    });
  }

  return attempt(0);
}

function api(path, deadline, maxRetries) {
  var primaryUrl = BASE + '/' + path;
  var retries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 1;
  return requestWithRetry(primaryUrl, deadline, retries).catch(function (primaryError) {
    if (!shouldTryFallbackHost(primaryError)) throw primaryError;
    var fallbackIndex = 0;
    function tryNext() {
      if (fallbackIndex >= FALLBACK_BASES.length) throw primaryError;
      var fallbackUrl = FALLBACK_BASES[fallbackIndex++] + '/' + path;
      console.log('[API HOST FALLBACK]', 'host:', fallbackUrl.split('/')[2],
        'reason:', /HTTP \d+/.test(String(primaryError.message || primaryError))
          ? String(primaryError.message).match(/HTTP \d+/)[0] : 'network');
      return requestWithRetry(fallbackUrl, deadline, 0).catch(function (fallbackError) {
        if (shouldTryFallbackHost(fallbackError)) return tryNext();
        throw fallbackError;
      });
    }
    return tryNext();
  });
}

function normalizeType(value) {
  var type = String(value || '').toUpperCase();
  if (type === 'MOVIE' || type === 'FILM') return 'movie';
  if (type === 'TV' || type === 'SERIES' || type === 'SHOW') return 'series';
  return null;
}

// دالة آمنة لتنظيف النصوص تدعم العربية بدون استخدام normalize
function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function titleScore(a, b) {
  var x = normalizeTitle(a);
  var y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;

  var xs = new Set(x.split(' '));
  var ys = new Set(y.split(' '));
  var common = 0;
  xs.forEach(function (word) { if (ys.has(word)) common++; });
  return (2 * common) / (xs.size + ys.size);
}

function releaseYear(value) {
  if (!value) return undefined;
  var number = Number(value);
  if (Number.isFinite(number) && number > 1000000000) {
    return String(new Date(number).getFullYear());
  }
  var match = String(value).match(/\b(19|20)\d{2}\b/);
  return match ? match[0] : undefined;
}

// Movie show id -> playback (episode) id. A movie keeps the same playback id,
// so a title opened again skips the details request entirely.
const movieEpisodes = new Map();
const MOVIE_EPISODE_TTL_MS = 12 * 60 * 60 * 1000;
const MOVIE_EPISODES_MAX = 2000;

function rememberMovieEpisode(showId, episodeId, title) {
  if (showId == null || episodeId == null || episodeId === '') return;
  var key = String(showId);
  movieEpisodes.delete(key);
  if (movieEpisodes.size >= MOVIE_EPISODES_MAX) movieEpisodes.delete(movieEpisodes.keys().next().value);
  movieEpisodes.set(key, { episodeId: episodeId, title: title || '', at: Date.now() });
}

function rememberedMovieEpisode(showId) {
  var entry = movieEpisodes.get(String(showId));
  if (!entry) return null;
  if (Date.now() - entry.at > MOVIE_EPISODE_TTL_MS) { movieEpisodes.delete(String(showId)); return null; }
  return entry;
}

function getDetails(id, seasonId, deadline) {
  var suffix = seasonId ? '?season_id=' + encodeURIComponent(seasonId) : '';
  var key = 'details-' + id + '-' + (seasonId || 'default');
  return cached(key, function () {
    console.log('[DETAILS FETCH]', 'show:', id, 'seasonId:', seasonId || 'default');
    return api('shows/shows/dynamic/' + encodeURIComponent(id) + suffix, deadline).then(function (details) {
      reportLibrarySeasons(id, details, deadline);
      return details;
    });
  }, DETAILS_CACHE_TTL_MS);
}

function getSeasonPlayer(seasonId, deadline) {
  return cached('season-player-' + seasonId, function () {
    console.log('[SEASON PLAYER FETCH]', 'seasonId:', seasonId);
    return api('shows/seasons/player/' + encodeURIComponent(seasonId), deadline);
  }, DETAILS_CACHE_TTL_MS);
}

function getPlayer(episodeId, deadline) {
  return cached('player-' + episodeId, function () {
    return api('shows/episodes/player/' + encodeURIComponent(episodeId), deadline);
  }, PLAYER_CACHE_TTL_MS);
}

// Episode videos already included in season player payloads, keyed by episode id.
// Used when /shows/episodes/player/{id} is unavailable on the answering host.
const seasonEpisodeVideos = new Map();
const SEASON_EPISODE_VIDEOS_MAX = 5000;

function rememberSeasonEpisodeVideos(item) {
  var id = item && (item.id || item.episode_id);
  if (id == null || id === '' || !Array.isArray(item.videos) || !item.videos.length) return;
  if (seasonEpisodeVideos.size >= SEASON_EPISODE_VIDEOS_MAX) seasonEpisodeVideos.delete(seasonEpisodeVideos.keys().next().value);
  seasonEpisodeVideos.set(String(id), item.videos);
}

function getEpisodePlayer(episodeId, deadline) {
  var known = seasonEpisodeVideos.get(String(episodeId));
  return getPlayer(episodeId, deadline).then(function (player) {
    var hasVideos = player && ((Array.isArray(player.videos) && player.videos.length) || player.file);
    if (!hasVideos && known) {
      console.log('[PLAYER FALLBACK]', 'source: season-player', 'episode:', episodeId);
      return { videos: known };
    }
    return player;
  }, function (error) {
    if (!known) throw error;
    console.log('[PLAYER FALLBACK]', 'source: season-player', 'episode:', episodeId,
      'reason:', redactSensitive(error && error.message || error));
    return { videos: known };
  });
}

function normalizeSeasonPlayerPayload(payload) {
  var candidates = [];
  if (Array.isArray(payload)) candidates.push(payload);
  if (payload && Array.isArray(payload.episodes)) candidates.push(payload.episodes);
  if (payload && Array.isArray(payload.data)) candidates.push(payload.data);
  if (payload && payload.data && Array.isArray(payload.data.episodes)) candidates.push(payload.data.episodes);
  if (payload && payload.result && Array.isArray(payload.result.episodes)) candidates.push(payload.result.episodes);
  if (payload && Array.isArray(payload.results)) candidates.push(payload.results);
  if (payload && Array.isArray(payload.items)) candidates.push(payload.items);
  if (payload && Array.isArray(payload.sections)) {
    payload.sections.forEach(function (section) {
      if (section && Array.isArray(section.data)) candidates.push(section.data);
    });
  }
  var episodes = [];
  var seen = Object.create(null);
  candidates.forEach(function (items) {
    items.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      rememberSeasonEpisodeVideos(item);
      var id = item.id || item.episode_id;
      if (id == null || id === '') return;
      var key = String(id);
      if (seen[key]) return;
      seen[key] = true;
      var normalized = Object.assign({}, item, {
        id: id,
        card_type: 'episode',
        description: item.episode_number != null ? String(item.episode_number) :
          (item.episodeNumber != null ? String(item.episodeNumber) : item.description)
      });
      episodes.push(normalized);
    });
  });
  if (!episodes.length) return null;
  return {
    post_info: payload && payload.post_info ? payload.post_info : {},
    sections: [{ section_type: 'episodes', data: episodes }]
  };
}

function getExternalMeta(type, id, deadline) {
  return cached('external-' + type + '-' + id, function () {
    return requestWithRetry(CINEMETA + '/meta/' + type + '/' + encodeURIComponent(id) + '.json', deadline, 1).then(function (data) {
      if (!data.meta || !data.meta.name) throw new Error('No external metadata for ' + id);
      return data.meta;
    });
  }, METADATA_CACHE_TTL_MS);
}

function searchCinemaBox(title, type, year, deadline) {
  return cached('search-' + type + '-' + normalizeTitle(title) + '-' + (year || ''), function () {
    var foundItems = new Map();
    var failedPageCount = 0;

    function rankItems(items) {
      var queryTitle = normalizeTitle(title);
      var ranked = [];
      items.forEach(function (item) {
        var candidateTitle = normalizeTitle(item.title);
        var rawTitleScore = titleScore(title, item.title);
        var score = rawTitleScore;
        var resultYear = releaseYear(item.year);

        if (queryTitle !== candidateTitle && queryTitle.split(' ').length === 1 && candidateTitle.split(' ').length > 1) {
          score = 0;
        }

        if (year && resultYear && resultYear !== '1900') {
          if (year === resultYear) score += 0.1;
          else score -= 0.1;
        }
        ranked.push({ item: item, score: score, titleScore: rawTitleScore, resultYear: resultYear });
      });
      ranked.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        if (b.titleScore !== a.titleScore) return b.titleScore - a.titleScore;
        var aYearMatch = year && a.resultYear === year ? 1 : 0;
        var bYearMatch = year && b.resultYear === year ? 1 : 0;
        if (bYearMatch !== aYearMatch) return bYearMatch - aYearMatch;
        return String(a.item.id).localeCompare(String(b.item.id));
      });
      return ranked[0] || null;
    }

    var pageRequests = new Map();

    function fetchSearchPage(term, pageNum) {
      ensureBudget(deadline, 'search page ' + pageNum);
      var requestKey = String(term) + '::' + pageNum;
      if (pageRequests.has(requestKey)) return pageRequests.get(requestKey);
      var queryStr = 'page_size=25&page_number=' + pageNum + '&term=' + encodeURIComponent(term);
      var pending = api('search?' + queryStr, deadline).catch(function (error) {
        failedPageCount++;
        console.log('[SEARCH PAGE ERROR]', term, 'page', pageNum,
          error && error.message ? redactSensitive(error.message) : redactSensitive(error));
        return null;
      });
      pageRequests.set(requestKey, pending);
      return pending;
    }

    function addResults(data, termItems) {
      var pageResults = Array.isArray(data && data.results) ? data.results : [];
      pageResults.filter(function (item) {
        return normalizeType(item.type) === type;
      }).forEach(function (item) {
        if (item.id) {
          foundItems.set(String(item.id), item);
          if (termItems) termItems.set(String(item.id), item);
        }
      });
      return pageResults.length;
    }

    // ابدأ ببحث الاسم فقط؛ استخدم الاسم مع السنة كاحتياط عند غياب التطابق القوي.
    function fetchFirstPage(term) {
      var termItems = new Map();
      return fetchSearchPage(term, 1).then(function (data) {
        console.log('[SEARCH TRACE] first-page-json-ready', 'term:', term, 'hasData:', Boolean(data), 'at:', Date.now());
        var before = foundItems.size;
        var count = data ? addResults(data, termItems) : 0;
        var best = rankItems(Array.from(termItems.values()));
        console.log('[SEARCH PAGE]', 'term:', term, 'page:', 1, 'returned:', count,
          'newUnique:', foundItems.size - before,
          'best:', best ? best.item.title : 'none',
          'titleScore:', best ? best.titleScore.toFixed(2) : 'n/a',
          'score:', best ? best.score.toFixed(2) : 'n/a',
          'year:', best ? (best.resultYear || 'unknown') : 'n/a');
        return { count: count, best: best };
      });
    }

    function fetchMorePages(term, pageNum) {
      if (pageNum > SEARCH_MAX_PAGES) return Promise.resolve();

      // Fetch two adjacent pages together to avoid serial network round trips.
      // Keep the same five-page ceiling and the same strong-match stop rule.
      var pageNumbers = [pageNum, pageNum + 1].filter(function (number) {
        return number <= SEARCH_MAX_PAGES;
      });

      return Promise.all(pageNumbers.map(function (number) {
        return fetchSearchPage(term, number);
      })).then(function (pages) {
        // Merge in page order so equal-score tie-breaking remains deterministic.
        var counts = pages.map(function (data, index) {
          var before = foundItems.size;
          var count = data ? addResults(data) : 0;
          var bestOnPage = rankItems(Array.from(foundItems.values()));
          console.log('[SEARCH PAGE]', 'term:', term, 'page:', pageNumbers[index],
            'returned:', count, 'newUnique:', foundItems.size - before,
            'best:', bestOnPage ? bestOnPage.item.title : 'none',
            'titleScore:', bestOnPage ? bestOnPage.titleScore.toFixed(2) : 'n/a',
            'score:', bestOnPage ? bestOnPage.score.toFixed(2) : 'n/a',
            'year:', bestOnPage ? (bestOnPage.resultYear || 'unknown') : 'n/a');
          return count;
        });
        var best = rankItems(Array.from(foundItems.values()));
        if (best && best.titleScore >= 0.75 && best.score >= 0.75) {
          console.log('[SEARCH STOP]', 'reason: strong-score', 'score:', best.score.toFixed(2));
          return;
        }
        var hadPageFailure = pages.some(function (data) { return data === null; });
        if (!hadPageFailure && counts.some(function (count) { return count < 25; })) {
          console.log('[SEARCH STOP]', 'reason: last-page', 'returned:', counts);
          return;
        }
        if (hadPageFailure) {
          console.log('[SEARCH PAGINATION]', 'reason: continue-after-page-error', 'pages:', pageNumbers);
        }
        return fetchMorePages(term, pageNum + pageNumbers.length);
      });
    }

    return fetchFirstPage(title).then(function (firstPage) {
      var firstCount = firstPage.count;
      var firstBest = firstPage.best;
      var best = rankItems(Array.from(foundItems.values()));
      if (best && best.titleScore >= 0.75 && best.score >= 0.75) {
        console.log('[SEARCH STOP]', 'reason: first-page-strong-match', 'title:', best.item.title,
          'titleScore:', best.titleScore.toFixed(2), 'score:', best.score.toFixed(2));
        return;
      }

      console.log('[SEARCH FALLBACK]', 'reason:', best ? 'best-score-below-0.95' : 'no-results',
        'query:', title, 'year:', year || 'none',
        'best:', best ? best.item.title : 'none',
        'titleScore:', best ? best.titleScore.toFixed(2) : 'n/a',
        'score:', best ? best.score.toFixed(2) : 'n/a');
      var fallbackTerm = year ? title + ' ' + year : null;
      var fallbackSearch = fallbackTerm ? fetchFirstPage(fallbackTerm) : Promise.resolve({ count: 0, best: null });

      return fallbackSearch.then(function (fallbackPage) {
        var fallbackCount = fallbackPage.count;
        best = rankItems(Array.from(foundItems.values()));
        if (best && best.titleScore >= 0.75 && best.score >= 0.75) {
          console.log('[SEARCH STOP]', 'reason: fallback-strong-match', 'title:', best.item.title,
            'titleScore:', best.titleScore.toFixed(2), 'score:', best.score.toFixed(2));
          return;
        }

        console.log('[SEARCH PAGINATION]', 'reason: no-strong-match-after-first-pages',
          'best:', best ? best.item.title : 'none',
          'titleScore:', best ? best.titleScore.toFixed(2) : 'n/a',
          'score:', best ? best.score.toFixed(2) : 'n/a');
        // Paginate only the first-page query that produced the better candidate.
        // This avoids expanding both the plain-title and year-fallback searches.
        var useFallback = fallbackTerm && fallbackCount >= 25 && fallbackPage.best &&
          (!firstBest || fallbackPage.best.score > firstBest.score);
        var paginationTerm = useFallback ? fallbackTerm : title;
        var paginationCount = useFallback ? fallbackCount : firstCount;
        if (paginationCount >= 25) return fetchMorePages(paginationTerm, 2);
        return Promise.resolve();
      });
    }).then(function () {
      var best = rankItems(Array.from(foundItems.values()));
      if (best && best.titleScore >= 0.75 && best.score >= 0.75) {
        console.log('[MATCH]', title, '=>', best.item.title, 'ID:', best.item.id, 'score:', best.score.toFixed(2));
        return best.item;
      }
      if (failedPageCount > 0) {
        throw new Error('CinemaBox search incomplete: ' + failedPageCount + ' page request(s) failed');
      }
      console.log('[NOT FOUND]', title, year, type);
      return null;
    });
  }, SEARCH_CACHE_TTL_MS);
}

function searchCinemaBoxTitles(primaryTitle, alternateTitle, type, year, deadline) {
  var titles = [String(primaryTitle || '').trim()];
  var alternate = String(alternateTitle || '').trim();
  if (alternate && normalizeTitle(alternate) !== normalizeTitle(titles[0])) {
    titles.push(alternate);
  }

  // Run title variants concurrently. Return an exact alternate immediately,
  // but do not let a merely fuzzy alternate beat a potentially exact primary match.
  // Avoid timer-based arbitration because embedded Nuvio runtimes may delay timers.
  var completed = false;
  var settled = 0;
  var firstError = null;
  var bestCandidate = null;
  var bestTitle = '';
  var bestConfidence = -Infinity;

  function confidenceFor(item) {
    var confidence = Math.max(titleScore(primaryTitle, item.title),
      alternate ? titleScore(alternate, item.title) : 0);
    var itemYear = releaseYear(item.year);
    if (year && itemYear && itemYear !== '1900') {
      confidence += itemYear === String(year) ? 0.1 : -0.1;
    }
    return confidence;
  }

  function finish(item, title, reason, confidence) {
    if (completed) return item;
    completed = true;
    console.log('[SEARCH PARALLEL MATCH]', 'query:', title,
      'title:', item.title, 'strategy:', reason,
      'confidence:', confidence.toFixed(2),
      'completedQueries:', settled, 'totalQueries:', titles.length);
    return item;
  }

  return new Promise(function (resolve, reject) {
    function settleIfComplete() {
      if (completed || settled !== titles.length) return;
      if (bestCandidate) {
        resolve(finish(bestCandidate, bestTitle, 'best-completed-candidate', bestConfidence));
      } else if (firstError) {
        completed = true;
        reject(firstError);
      } else {
        completed = true;
        resolve(null);
      }
    }

    titles.forEach(function (title, index) {
      console.log('[SEARCH PARALLEL]', 'query:', title, 'index:', index);
      searchCinemaBox(title, type, year, deadline).then(function (item) {
        settled++;
        console.log('[SEARCH TRACE] query-settled', 'query:', title,
          'hasItem:', Boolean(item), 'hasError:', false, 'at:', Date.now());
        if (completed || !item) {
          settleIfComplete();
          return;
        }

        var confidence = confidenceFor(item);
        if (confidence > bestConfidence) {
          bestCandidate = item;
          bestTitle = title;
          bestConfidence = confidence;
        }

        // The primary query is authoritative. An alternate may short-circuit only
        // when its candidate is an exact title match (year bonus may raise it to 1.1).
        var exactAlternate = index > 0 && titleScore(title, item.title) >= 1;
        if (index === 0 || exactAlternate) {
          resolve(finish(item, title,
            index === 0 ? 'primary-title-match' : 'exact-alternate-match',
            confidence));
          return;
        }

        console.log('[SEARCH PARALLEL DEFER]', 'query:', title,
          'confidence:', confidence.toFixed(2),
          'reason: fuzzy-alternate-await-primary');
        settleIfComplete();
      }).catch(function (error) {
        settled++;
        console.log('[SEARCH TRACE] query-settled', 'query:', title,
          'hasItem:', false, 'hasError:', true, 'at:', Date.now());
        if (completed) return;
        if (!firstError) firstError = error;
        settleIfComplete();
      });
    });
  });
}

function parseExternalId(id) {
  var value = String(id || '');
  var match = value.match(/^(tt\d+)(?::(\d+):(\d+))?$/i);
  if (match) {
    return {
      imdbId: match[1],
      season: match[2] ? Number(match[2]) : null,
      episode: match[3] ? Number(match[3]) : null
    };
  }
  match = value.match(/^tmdb:(\d+)(?::(\d+):(\d+))?$/i);
  if (match) {
    return {
      imdbId: null,
      tmdbId: match[1],
      season: match[2] ? Number(match[2]) : null,
      episode: match[3] ? Number(match[3]) : null
    };
  }
  match = value.match(/^cbx_(\d+)(?::(\d+):(\d+))?$/i);
  if (!match) return null;
  return {
    imdbId: null,
    tmdbId: null,
    sourceId: match[1],
    season: match[2] ? Number(match[2]) : null,
    episode: match[3] ? Number(match[3]) : null
  };
}

function findEpisode(details, showId, seasonNumber, episodeNumber, deadline) {
  var postInfo = details && details.post_info || {};
  var seasonId = null;
  var currentSeasonValue = postInfo.season_number;
  var currentSeason = currentSeasonValue == null || currentSeasonValue === '' ? NaN : Number(currentSeasonValue);
  if (Number.isInteger(currentSeason) && currentSeason === seasonNumber && postInfo.current_season_id) {
    seasonId = postInfo.current_season_id;
  }
  if (!seasonId && Array.isArray(details && details.sections)) {
    details.sections.some(function (section) {
      return (section.data || []).some(function (item) {
        if (String(item.card_type || '').toLowerCase() !== 'seasonposter' || !item.id) return false;
        var label = String(item.title || '').trim();
        var match = label.match(/\d+/);
        var number = /^specials?$/i.test(label) ? 0 : (match ? Number(match[0]) : null);
        if (number === seasonNumber) { seasonId = item.id; return true; }
        return false;
      });
    });
  }
  if (seasonId) {
    ensureBudget(deadline, 'season player');
    return getSeasonPlayer(seasonId, deadline).then(function (payload) {
      var normalized = normalizeSeasonPlayerPayload(payload);
      if (normalized) {
        console.log('[SEASON PLAYER]', 'seasonId:', seasonId,
          'episodes:', normalized.sections[0].data.length);
        return findEpisodeFromSeasonDetails(normalized, seasonNumber, episodeNumber);
      }
      console.log('[SEASON PLAYER FALLBACK]', 'reason: no-recognized-episodes', 'seasonId:', seasonId);
      return null;
    }).catch(function (error) {
      console.log('[SEASON PLAYER FALLBACK]', 'seasonId:', seasonId,
        'reason:', redactSensitive(error && error.message || error));
      return null;
    }).then(function (episodeId) {
      if (episodeId) return episodeId;
      return findEpisodeFromLegacyDetails(details, showId, seasonNumber, episodeNumber, deadline);
    });
  }
  return findEpisodeFromLegacyDetails(details, showId, seasonNumber, episodeNumber, deadline);
}

function hasSeasonCard(details, seasonNumber) {
  return (details && Array.isArray(details.sections) ? details.sections : []).some(function (section) {
    return (section.data || []).some(function (item) {
      if (String(item.card_type || '').toLowerCase() !== 'seasonposter' || !item.id) return false;
      var label = String(item.title || '').trim();
      var match = label.match(/\d+/);
      var number = /^specials?$/i.test(label) ? 0 : (match ? Number(match[0]) : null);
      return number === seasonNumber;
    });
  });
}

// CinemaBox Library lists episode_number 0 entries of the current season as
// season 0 (specials), numbered 1..n in their original order.
function findLibrarySpecial(details, specialNumber, deadline) {
  var seasonId = details && details.post_info && details.post_info.current_season_id;
  if (!seasonId || !Number.isInteger(specialNumber) || specialNumber < 1) return Promise.resolve(null);
  ensureBudget(deadline, 'season player');
  return getSeasonPlayer(seasonId, deadline).then(function (payload) {
    var normalized = normalizeSeasonPlayerPayload(payload);
    var episodes = normalized && normalized.sections[0].data || [];
    var specials = episodes.filter(function (item) { return Number(item.episode_number) === 0 && item.id; });
    var match = specials[specialNumber - 1];
    return match ? match.id : null;
  }).catch(function () { return null; });
}

function findEpisodeFromSeasonDetails(sd, seasonNumber, episodeNumber) {
  var rawSeason = sd && sd.post_info && sd.post_info.season_number;
  if (rawSeason != null && rawSeason !== '' && Number(rawSeason) !== seasonNumber) return null;
  var episodes = sd && sd.sections && sd.sections[0] && sd.sections[0].data || [];
  for (var i = 0; i < episodes.length; i++) {
    var item = episodes[i];
    var rawNumber = item.episode_number != null ? item.episode_number :
      (item.episodeNumber != null ? item.episodeNumber : item.description);
    var number = Number(rawNumber);
    if (!Number.isSafeInteger(number) || number < 1) {
      var description = String(item.description == null ? '' : item.description).trim();
      var labelled = description.match(/\b(?:episode|ep|e|special)\s*0*(\d+)\b/i) ||
        description.match(/\bs\s*0*\d+\s*e\s*0*(\d+)\b/i);
      number = labelled ? Number(labelled[1]) : NaN;
    }
    var itemSeason = item.seasonNumber != null ? Number(item.seasonNumber) :
      (item.season_number != null ? Number(item.season_number) : seasonNumber);
    if (itemSeason === seasonNumber && number === episodeNumber) return item.id;
  }
  return null;
}
function findEpisodeFromLegacyDetails(details, showId, seasonNumber, episodeNumber, deadline) {
  var seasonDetails = details;
  var rawCurrentSeason = details.post_info && details.post_info.season_number;
  var parsedCurrentSeason = rawCurrentSeason == null || rawCurrentSeason === ''
    ? NaN : Number(rawCurrentSeason);
  // Season 0 is valid (specials); only absent or invalid metadata is unknown.
  var currentSeason = Number.isInteger(parsedCurrentSeason) && parsedCurrentSeason >= 0
    ? parsedCurrentSeason : null;
  var seasonPromise = Promise.resolve(seasonDetails);

  console.log('[SEASON RESOLVE]', 'requested:', seasonNumber,
    'current:', currentSeason == null ? 'unknown' : currentSeason,
    'requiresSeasonFetch:', currentSeason !== seasonNumber);

  if (currentSeason !== seasonNumber) {
    var seasonCards = [];
    (details.sections || []).forEach(function (section) {
      (section.data || []).forEach(function (item) {
        if (String(item.card_type || '').toLowerCase() === 'seasonposter' && item.id) {
          seasonCards.push(item);
        }
      });
    });

    var seasonCard = null;
    for (var i = 0; i < seasonCards.length; i++) {
      var seasonTitle = String(seasonCards[i].title || '').trim();
      var match = seasonTitle.match(/\d+/);
      var cardSeason = /^specials?$/i.test(seasonTitle)
        ? 0 : (match ? Number(match[0]) : null);
      if (cardSeason === seasonNumber) {
        seasonCard = seasonCards[i];
        break;
      }
    }

    if (!seasonCard) {
      console.log('[SEASON NOT AVAILABLE]', 'requested:', seasonNumber,
        'reason:', currentSeason == null ? 'season-metadata-missing' : 'season-card-missing');
      return Promise.resolve(null);
    }

    var seasonLoadStart = Date.now();
    ensureBudget(deadline, 'season details');
    seasonPromise = getDetails(showId, seasonCard.id, deadline).then(function (loaded) {
      console.log('[TIMING] season details:', Date.now() - seasonLoadStart,
        'ms', 'season:', seasonNumber, 'seasonId:', seasonCard.id);
      var rawLoadedSeason = loaded && loaded.post_info && loaded.post_info.season_number;
      var loadedSeason = rawLoadedSeason == null || rawLoadedSeason === ''
        ? NaN : Number(rawLoadedSeason);
      if (!Number.isInteger(loadedSeason) || loadedSeason < 0 || loadedSeason !== seasonNumber) {
        console.log('[SEASON LOAD MISMATCH]', 'requested:', seasonNumber,
          'loaded:', Number.isInteger(loadedSeason) ? loadedSeason : 'unknown');
        return null;
      }
      return loaded;
    });
  }

  return seasonPromise.then(function (sd) {
    if (!sd) return null;
    var section = null;
    (sd.sections || []).forEach(function (s) {
      if (s.section_type === 'episodes' || (s.data || []).some(function (item) {
        return String(item.card_type || '').toLowerCase() === 'episode';
      })) {
        if (!section) section = s;
      }
    });

    var episodes = [];
    if (section) {
      (section.data || []).forEach(function (item) {
        if (item.id && String(item.card_type || '').toLowerCase() === 'episode') {
          episodes.push(item);
        }
      });
    }

    function explicitEpisodeNumber(item) {
      var description = String(item.description == null ? '' : item.description).trim();
      if (/^\d+$/.test(description)) {
        var numeric = Number(description);
        return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
      }
      var labelled = description.match(/\b(?:episode|ep|e|special)\s*0*(\d+)\b/i) ||
        description.match(/\bs\s*0*\d+\s*e\s*0*(\d+)\b/i);
      if (!labelled) return null;
      var labelledNumber = Number(labelled[1]);
      return Number.isSafeInteger(labelledNumber) && labelledNumber > 0 ? labelledNumber : null;
    }

    var numbered = episodes.map(function (item) {
      return { item: item, number: explicitEpisodeNumber(item) };
    });
    var hasExplicitNumbers = numbered.some(function (entry) { return entry.number != null; });

    for (var idx = 0; idx < numbered.length; idx++) {
      // Positional fallback is safe only when the entire list has no explicit numbering.
      var number = hasExplicitNumbers ? numbered[idx].number : idx + 1;
      if (number === episodeNumber) return numbered[idx].item.id;
    }
    return null;
  });
}
function resolveImdbId(id, mediaType, deadline) {
  var value = String(id || '').replace(/^imdb:/i, '');
  if (/^tt\d+$/i.test(value)) return Promise.resolve(value);

  var kind = (String(mediaType).toLowerCase() === 'tv' || String(mediaType).toLowerCase() === 'series') ? 'tv' : 'movie';
  var detailsUrl = 'https://api.themoviedb.org/3/' + kind + '/' + encodeURIComponent(value);
  var key = typeof TMDB_API_KEY !== 'undefined' ? TMDB_API_KEY : '';

  if (!key) {
    console.error('[TMDB] API key is unavailable in plugin runtime');
    return Promise.resolve(null);
  }

  var auth = '?api_key=' + encodeURIComponent(key);

  return request(detailsUrl + auth, deadline).then(function (data) {
    if (data && data.imdb_id) return data.imdb_id;

    return request(detailsUrl + '/external_ids' + auth, deadline)
      .then(function (external) {
        return external && external.imdb_id ? external.imdb_id : null;
      });
  });
}

var MP4_META_CACHE = new Map();
var MP4_META_CACHE_MAX = 100;
var MP4_RANGE_BYTES = 1024 * 1024;

function mp4ReadBoxes(view, start, end) {
  var boxes = [];
  var offset = start;
  while (offset + 8 <= end) {
    var size = view.getUint32(offset);
    var type = String.fromCharCode(view.getUint8(offset + 4), view.getUint8(offset + 5),
      view.getUint8(offset + 6), view.getUint8(offset + 7));
    var header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      var high = view.getUint32(offset + 8);
      var low = view.getUint32(offset + 12);
      size = high * 4294967296 + low;
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (!Number.isFinite(size) || size < header || offset + size > end) break;
    boxes.push({ type: type, start: offset, data: offset + header, end: offset + size });
    offset += size;
  }
  return boxes;
}

function mp4Child(boxes, type) {
  for (var i = 0; i < boxes.length; i++) if (boxes[i].type === type) return boxes[i];
  return null;
}

function inspectMp4Bytes(buffer, totalBytes) {
  var view = new DataView(buffer);
  var root = mp4ReadBoxes(view, 0, view.byteLength);
  var moov = mp4Child(root, 'moov');
  // A suffix Range response begins in the middle of the file, not at byte 0.
  // Locate the complete moov atom by its four-byte type and preceding size.
  if (!moov) {
    for (var scan = 4; scan + 4 <= view.byteLength; scan++) {
      if (view.getUint8(scan) !== 109 || view.getUint8(scan + 1) !== 111 ||
          view.getUint8(scan + 2) !== 111 || view.getUint8(scan + 3) !== 118) continue;
      var atomStart = scan - 4;
      var atomSize = view.getUint32(atomStart);
      var atomHeader = 8;
      if (atomSize === 1 && atomStart + 16 <= view.byteLength) {
        atomSize = view.getUint32(atomStart + 8) * 4294967296 + view.getUint32(atomStart + 12);
        atomHeader = 16;
      }
      if (atomSize >= atomHeader && atomStart + atomSize <= view.byteLength) {
        moov = { type: 'moov', start: atomStart, data: atomStart + atomHeader, end: atomStart + atomSize };
        break;
      }
    }
  }
  if (!moov) return null;
  var result = { sizeBytes: Number(totalBytes) > 0 ? Number(totalBytes) : null };
  var tracks = mp4ReadBoxes(view, moov.data, moov.end);
  tracks.forEach(function (trak) {
    if (trak.type !== 'trak') return;
    var trakBoxes = mp4ReadBoxes(view, trak.data, trak.end);
    var mdia = mp4Child(trakBoxes, 'mdia');
    if (!mdia) return;
    var mdiaBoxes = mp4ReadBoxes(view, mdia.data, mdia.end);
    var hdlr = mp4Child(mdiaBoxes, 'hdlr');
    if (!hdlr || hdlr.data + 12 > hdlr.end) return;
    var handler = String.fromCharCode(view.getUint8(hdlr.data + 8), view.getUint8(hdlr.data + 9),
      view.getUint8(hdlr.data + 10), view.getUint8(hdlr.data + 11));
    var minf = mp4Child(mdiaBoxes, 'minf');
    if (!minf) return;
    var minfBoxes = mp4ReadBoxes(view, minf.data, minf.end);
    var stbl = mp4Child(minfBoxes, 'stbl');
    if (!stbl) return;
    var stblBoxes = mp4ReadBoxes(view, stbl.data, stbl.end);
    var stsd = mp4Child(stblBoxes, 'stsd');
    if (!stsd || stsd.data + 8 > stsd.end) return;
    var entries = mp4ReadBoxes(view, stsd.data + 8, stsd.end);
    if (!entries.length) return;
    var entry = entries[0];
    var codec = entry.type;
    if (handler === 'vide') {
      if (entry.data + 28 <= entry.end) {
        var width = view.getUint16(entry.data + 24);
        var height = view.getUint16(entry.data + 26);
        if (width && height) {
          result.width = width;
          result.height = height;
          // Use encoded width for common widescreen films (e.g. 1920x800
          // is a 1080-class source, not 720p merely because it is letterboxed).
          var heightLabel = width >= 3500 ? '2160p' : width >= 2500 ? '1440p' :
            width >= 1800 ? '1080p' : width >= 1200 ? '720p' :
            width >= 800 ? '480p' : width >= 600 ? '360p' :
            (height >= 2000 ? '2160p' : height >= 1300 ? '1440p' :
            height >= 950 ? '1080p' : height >= 650 ? '720p' :
            height >= 430 ? '480p' : height >= 300 ? '360p' : '');
          if (heightLabel) result.quality = heightLabel;
        }
      }
      if (codec === 'avc1' || codec === 'avc3') result.codec = 'AVC';
      else if (codec === 'hvc1' || codec === 'hev1') result.codec = 'HEVC';
      else if (codec === 'vp09') result.codec = 'VP9';
      else if (codec === 'av01') result.codec = 'AV1';
    } else if (handler === 'soun') {
      if (codec === 'mp4a') result.audio = 'AAC';
      else if (codec === 'ac-3') result.audio = 'AC3';
      else if (codec === 'ec-3') result.audio = 'EAC3';
      else if (codec === 'Opus') result.audio = 'Opus';
      else if (codec === 'alac') result.audio = 'ALAC';
      if (entry.data + 18 <= entry.end) {
        var channels = view.getUint16(entry.data + 16);
        if (channels > 0) result.channels = String(channels) + '.0';
      }
    }
  });
  return Object.keys(result).length > 1 ? result : null;
}

function inspectMp4Stream(video) {
  if (!video || !validateStreamUrl(video.url) || typeof fetch !== 'function') return Promise.resolve(null);
  if (MP4_META_CACHE.has(video.url)) return Promise.resolve(MP4_META_CACHE.get(video.url));
  function rangeRequest(range) {
    return fetch(video.url, { method: 'GET', headers: { Range: range } }).then(function (response) {
      if (response.status !== 206) {
        if (response.body && typeof response.body.cancel === 'function') response.body.cancel().catch(function () {});
        return null;
      }
      var contentRange = response.headers && response.headers.get ? response.headers.get('content-range') : '';
      var match = String(contentRange || '').match(/\/(\d+)$/);
      var total = match ? Number(match[1]) : null;
      return response.arrayBuffer().then(function (buffer) {
        return { buffer: buffer, total: total };
      });
    }).catch(function () { return null; });
  }
  return rangeRequest('bytes=0-' + (MP4_RANGE_BYTES - 1)).then(function (first) {
    if (!first) return null;
    var parsed = inspectMp4Bytes(first.buffer, first.total);
    if (parsed) return parsed;
    if (!first.total || first.total <= MP4_RANGE_BYTES) return null;
    return rangeRequest('bytes=' + Math.max(0, first.total - MP4_RANGE_BYTES) + '-' + (first.total - 1))
      .then(function (last) { return last ? inspectMp4Bytes(last.buffer, last.total) : null; });
  }).then(function (metadata) {
    if (metadata) {
      MP4_META_CACHE.set(video.url, metadata);
      while (MP4_META_CACHE.size > MP4_META_CACHE_MAX) MP4_META_CACHE.delete(MP4_META_CACHE.keys().next().value);
    }
    return metadata;
  }).catch(function () {
    // Metadata probing must never make an otherwise valid stream disappear.
    return null;
  });
}

function buildStream(video, displayTitle) {
  if (!video || !validateStreamUrl(video.url)) return null;
  function firstValue(keys) {
    for (var i = 0; i < keys.length; i++) {
      var value = video[keys[i]];
      if (value == null || typeof value === 'object') continue;
      var text = String(value).trim();
      if (text) return text;
    }
    return '';
  }

  var quality = videoQuality(video);
  var streamLabel = 'CinemaBox (' + displayTitle + ')';
  // Only publish technical details explicitly supplied by CinemaBox. Nuvio
  // parses these labels (and behaviorHints.filename) into its source badges.
  var source = firstValue(['source', 'sourceName', 'releaseSource', 'qualitySource', 'release']);
  var codec = firstValue(['codec', 'videoCodec', 'video_codec', 'encoding']);
  var hdr = firstValue(['hdr', 'hdrFormat', 'hdr_format', 'dynamicRange', 'dynamic_range']);
  var audio = firstValue(['audio', 'audioCodec', 'audio_codec']);
  var channels = firstValue(['channels', 'audioChannels', 'audio_channels']);
  var language = firstValue(['language', 'audioLanguage', 'audio_language', 'lang']);
  var filename = firstValue(['filename', 'fileName', 'file_name']);
  var details = [quality, source, codec, hdr, audio, channels, language].filter(Boolean);
  var detailText = details.join(' • ');
  var output = {
    name: streamLabel,
    // Nuvio's badge matcher evaluates the stream text/filename. Keep the
    // provider's verified technical labels in title, not only description.
    title: detailText ? streamLabel + ' • ' + detailText : streamLabel,
    url: video.url,
    quality: quality
  };
  if (detailText) output.description = detailText;
  if (filename) {
    output.behaviorHints = { filename: filename };
  }
  var size = Number(video.videoSize != null ? video.videoSize :
    (video.sizeBytes != null ? video.sizeBytes : video.size_bytes));
  if (Number.isFinite(size) && size > 0) {
    output.behaviorHints = output.behaviorHints || {};
    output.behaviorHints.videoSize = size;
  }
  return output;
}

function fetchStreams(type, id, suppliedMeta, deadline, throwOnError) {
  var timingStart = Date.now();
  var stageStart = timingStart;
  var episodeId = null;
  var displayTitle = '';
  var failureStage = 'metadata';
  var external = parseExternalId(id);
  var openedShowId = null;

  if (!external) {
    diagnostic('input', 'UNSUPPORTED_ID', type, id);
    return Promise.resolve({ streams: [] });
  }

  function episodeSuffix() {
    if (type !== 'series' || external.season == null || external.episode == null) return '';
    return ' S' + String(external.season).padStart(2, '0') + 'E' + String(external.episode).padStart(2, '0');
  }

  // CinemaBox Library ids (cbx_<showId>) already are CinemaBox show ids:
  // open the show directly, no metadata or title search needed.
  var resolveShow = external.sourceId ? Promise.resolve().then(function () {
    if (suppliedMeta && (suppliedMeta.name || suppliedMeta.original_name)) {
      displayTitle = String(suppliedMeta.name || suppliedMeta.original_name) + episodeSuffix();
    }
    console.log('[FETCH TRACE] direct-library-id', 'show:', external.sourceId);
    return { id: external.sourceId, direct: true };
  }) : (suppliedMeta
    ? Promise.resolve(suppliedMeta)
    : getExternalMeta(type, external.imdbId, deadline)
  ).then(function (meta) {
    console.log('[FETCH TRACE] metadata-ready', 'elapsedMs:', Date.now() - timingStart);
    if (!meta || (!meta.name && !meta.original_name)) {
      diagnostic('metadata', 'METADATA_INCOMPLETE', type, id);
      return null;
    }
    displayTitle = String(meta.name || meta.original_name || external.imdbId);
    if (type === 'series' && external.season != null && external.episode != null) {
      var seasonLabel = String(external.season).padStart(2, '0');
      var episodeLabel = String(external.episode).padStart(2, '0');
      displayTitle += ' S' + seasonLabel + 'E' + episodeLabel;
    }
    console.log('[TIMING] metadata:', Date.now() - stageStart, 'ms');
    stageStart = Date.now();
    var year = releaseYear(meta.year);
    
    failureStage = 'search';
    ensureBudget(deadline, 'primary title search');
    console.log('[FETCH TRACE] search-start', 'at:', Date.now());
    return searchCinemaBoxTitles(
      meta.name || meta.original_name,
      meta.original_name,
      type,
      year,
      deadline
    ).then(function (found) {
      console.log('[FETCH TRACE] search-finish', 'elapsedMs:', Date.now() - stageStart, 'found:', Boolean(found));
      console.log('[TIMING] search:', Date.now() - stageStart, 'ms');
      stageStart = Date.now();
      return found;
    });
  });

  return resolveShow.then(function (found) {
    if (!found) {
      diagnostic('search', 'TITLE_NOT_FOUND', type, id);
      return null;
    }
    failureStage = 'details';
    ensureBudget(deadline, 'show details');
    openedShowId = found.id;
    var knownMovie = type === 'movie' ? rememberedMovieEpisode(found.id) : null;
    if (knownMovie) {
      // The playback id of a movie never changes: go straight to the player.
      console.log('[FETCH TRACE] movie-episode-cache', 'show:', found.id);
      if (!displayTitle) displayTitle = knownMovie.title;
      return knownMovie.episodeId;
    }
    console.log('[FETCH TRACE] details-start', 'at:', Date.now());
    return getDetails(found.id, null, deadline).then(function (details) {
      console.log('[FETCH TRACE] details-finish', 'elapsedMs:', Date.now() - stageStart);
      console.log('[TIMING] details:', Date.now() - stageStart, 'ms');
      stageStart = Date.now();
      var post = details && details.post_info;
      if (!post) {
        diagnostic('details', 'DETAILS_PAYLOAD_INCOMPLETE', type, id);
        return null;
      }
      if (found.direct) {
        var postType = String(post.type || '').toUpperCase();
        if (postType && postType !== (type === 'movie' ? 'MOVIE' : 'SERIES')) {
          diagnostic('details', 'LIBRARY_TYPE_MISMATCH', type, id);
          return null;
        }
        if (!displayTitle) displayTitle = String(post.title || ('CinemaBox ' + external.sourceId)).trim() + episodeSuffix();
      }

      if (type === 'movie') {
        episodeId = post.episode_id;
        if (episodeId) rememberMovieEpisode(found.id, episodeId, displayTitle || String(post.title || '').trim());
        return episodeId;
      }

      if (external.season == null || external.episode == null) {
        diagnostic('episode', 'EPISODE_NOT_SELECTED', type, id);
        return null;
      }
      failureStage = 'episode';
      var episodeLookup = found.direct && external.season === 0 && !hasSeasonCard(details, 0)
        ? findLibrarySpecial(details, external.episode, deadline)
        : findEpisode(details, found.id, external.season, external.episode, deadline);
      return episodeLookup.then(function (resolved) {
        if (!resolved) diagnostic('episode', 'EPISODE_NOT_FOUND', type, id);
        return resolved;
      });
    });
  })
  .then(function (resolvedEpisodeId) {
    episodeId = resolvedEpisodeId;
    if (!episodeId) {
      console.log('[NO EPISODE ID]', type, id);
      return { streams: [] };
    }

    failureStage = 'player';
    ensureBudget(deadline, 'player lookup');
    console.log('[FETCH TRACE] player-start', 'episode:', episodeId, 'at:', Date.now());
    return getEpisodePlayer(episodeId, deadline).then(function (player) {
      console.log('[FETCH TRACE] player-finish', 'elapsedMs:', Date.now() - stageStart);
      console.log('[TIMING] player:', Date.now() - stageStart, 'ms');
      var streams = [];
      var playerVideos = player && Array.isArray(player.videos) ? player.videos : [];
      if (!playerVideos.length && player && player.file) {
        var fileItems = Array.isArray(player.file) ? player.file : [player.file];
        playerVideos = fileItems.map(function (file) {
          if (typeof file === 'string') return { url: file, quality: player.quality };
          return Object.assign({}, file, { url: file.url || file.file || file.src });
        });
      }
      if ((!player || !playerVideos.length) && type === 'movie' && openedShowId) {
        // A remembered playback id that stopped answering is read again next time.
        movieEpisodes.delete(String(openedShowId));
      }
      if (!player || !playerVideos.length) {
        console.error('[CINEMABOX QUALITY AUDIT]', JSON.stringify({
          stage: 'player_response', status: 'invalid', rawVideos: null,
          validUniqueStreams: 0, qualities: [], has2160p: null
        }));
        diagnostic('player', 'PLAYER_PAYLOAD_INVALID', type, id,
          new Error('Expected videos array; received ' + (player && typeof player.videos)));
        return { streams: [] };
      }
      if (playerVideos.length === 0) {
        diagnostic('player', 'PLAYER_EMPTY', type, id);
      }
      if (player.parental_access != null) {
        console.log('[PLAYER ACCESS]', 'parentalAccessFieldPresent:', true);
      }
      console.log('[PLAYER DIAGNOSTICS]', type, id,
        'playerKeys:', Object.keys(player || {}),
        'videosType:', Array.isArray(player && player.videos) ? 'array' : typeof (player && player.videos),
        'videosCount:', playerVideos.length);
      var qualityCounts = Object.create(null);
      playerVideos.forEach(function (video, index) {
        var videoUrl = video && video.url;
        var validUrl = validateStreamUrl(videoUrl);
        var quality = videoQuality(video);
        console.log('[PLAYER VIDEO]', 'index:', index,
          'urlValid:', validUrl,
          'quality:', quality);
        // Preview-only schema audit: log field names and metadata presence, never
        // stream URLs, filenames, tokens, or raw provider values.
        var videoKeys = video && typeof video === 'object' ? Object.keys(video).sort() : [];
        console.log('[PLAYER VIDEO META AUDIT]', JSON.stringify({
          index: index,
          keys: videoKeys,
          hasSource: ['source', 'sourceName', 'releaseSource', 'qualitySource', 'release'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasCodec: ['codec', 'videoCodec', 'video_codec', 'encoding'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasHdr: ['hdr', 'hdrFormat', 'hdr_format', 'dynamicRange', 'dynamic_range'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasAudio: ['audio', 'audioCodec', 'audio_codec'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasChannels: ['channels', 'audioChannels', 'audio_channels'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasLanguage: ['language', 'audioLanguage', 'audio_language', 'lang'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasFilename: ['filename', 'fileName', 'file_name'].some(function (key) { return video && video[key] != null && String(video[key]).trim() !== ''; }),
          hasSize: ['videoSize', 'sizeBytes', 'size_bytes'].some(function (key) { return video && video[key] != null && Number(video[key]) > 0; })
        }));
      });
      return Promise.all(uniqueStreamVideos(playerVideos).map(function (video, index) {
        return inspectMp4Stream(video).then(function (metadata) {
          // Preview-only audit: report extracted fields, never URLs or filenames.
          console.error('[MP4 RANGE META]', JSON.stringify({
            index: index,
            extracted: Boolean(metadata),
            keys: metadata ? Object.keys(metadata).sort() : [],
            quality: metadata && metadata.quality || null,
            codec: metadata && metadata.codec || null,
            audio: metadata && metadata.audio || null,
            channels: metadata && metadata.channels || null,
            dimensions: metadata && metadata.width && metadata.height
              ? String(metadata.width) + 'x' + String(metadata.height) : null,
            sizePresent: Boolean(metadata && Number(metadata.sizeBytes) > 0)
          }));
          var enrichedVideo = metadata ? Object.assign({}, video, metadata) : video;
          var stream = buildStream(enrichedVideo, displayTitle);
          if (!stream) return null;
          console.error('[STREAM BADGE AUDIT]', JSON.stringify({
            index: index,
            titleHasCodec: /\\b(?:AVC|HEVC|VP9|AV1)\\b/i.test(stream.title || ''),
            titleHasAudio: /\\b(?:AAC|AC3|EAC3|Opus|ALAC)\\b/i.test(stream.title || ''),
            titleHasChannels: /\\b\\d+(?:\\.0)?\\b/.test(stream.title || ''),
            quality: stream.quality
          }));
          streams.push(stream);
          qualityCounts[stream.quality] = (qualityCounts[stream.quality] || 0) + 1;
          return stream;
        });
      })).then(function () {
      console.log('[STREAM QUALITY SUMMARY]', JSON.stringify(qualityCounts));
      var rawQualities = [];
      var seenQualities = new Set();
      playerVideos.forEach(function (video) {
        var quality = videoQuality(video);
        if (!seenQualities.has(quality)) {
          seenQualities.add(quality);
          rawQualities.push(quality);
        }
      });
      var has2160p = rawQualities.some(function (quality) {
        return /^2160p(?:\b|$)/i.test(String(quality).trim());
      });
      console.error('[CINEMABOX QUALITY AUDIT]', JSON.stringify({
        stage: 'player_response',
        status: 'ok',
        rawVideos: playerVideos.length,
        validUniqueStreams: streams.length,
        qualities: rawQualities,
        has2160p: has2160p
      }));
      if (playerVideos.length > 0 && streams.length === 0) {
        diagnostic('player', 'NO_VALID_STREAM_URLS', type, id);
      }
      console.log('[STREAMS]', type, id, 'episode:', episodeId,
        'rawVideos:', playerVideos.length, 'uniqueValid:', streams.length,
        'total:', Date.now() - timingStart, 'ms');
      return { streams: streams };
      });
    });
  })
  .catch(function (error) {
    var message = String(error && error.message || error);
    var code = /time budget exceeded/i.test(message) ? 'TIME_BUDGET_EXCEEDED' :
      (/HTTP (401|403)\b/.test(message) ? 'UPSTREAM_AUTH_ERROR' :
      (/HTTP (429)\b/.test(message) ? 'UPSTREAM_RATE_LIMIT' :
      (/HTTP (5\d\d)\b/.test(message) ? 'UPSTREAM_SERVER_ERROR' :
      (/HTTP (4\d\d)\b/.test(message) ? 'UPSTREAM_CLIENT_ERROR' :
      (/network|fetch failed|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message) ? 'NETWORK_ERROR' :
      (/Invalid JSON/i.test(message) ? 'INVALID_UPSTREAM_JSON' : 'UNEXPECTED_ERROR'))))));
    console.error('[CINEMABOX QUALITY AUDIT]', JSON.stringify({
      stage: failureStage,
      status: 'error',
      errorCode: code,
      rawVideos: null,
      validUniqueStreams: 0,
      qualities: [],
      has2160p: null
    }));
    diagnostic(failureStage, code, type, id, error);
    if (throwOnError) throw error;
    return { streams: [] };
  });
}

// Internet Archive adapter: only explicit Public Domain / CC0 records are eligible.
// Search follows a Torrentio-inspired discovery pattern (multiple indexed queries,
// candidate ranking, short negative cache) without requiring a separate backend.
function normalize(value) {
  return normalizeTitle(value);
}

function yearOf(value) {
  const match = String(value || '').match(/\b(19|20)\d{2}\b/);
  return match ? match[0] : '';
}

function titleSimilarity(left, right) {
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length > 8 && (b.indexOf(a + ' ') === 0 || a.indexOf(b + ' ') === 0)) return 0.86;
  const aWords = Array.from(new Set(a.split(' ')));
  const bWords = Array.from(new Set(b.split(' ')));
  const common = aWords.filter(function (word) { return bWords.indexOf(word) !== -1; }).length;
  return (2 * common) / (aWords.length + bWords.length);
}

function isPermittedLicense(metadata) {
  const license = String(metadata && (metadata.licenseurl || metadata.license_url) || '').toLowerCase();
  const rights = String(metadata && metadata.rights || '').toLowerCase();
  return /creativecommons\.org\/publicdomain\/(?:mark|zero)\/1\.0/.test(license) ||
    /public domain/.test(rights);
}

function qualityOf(filename) {
  const match = String(filename || '').match(/(?:^|[._\s-])(2160|1440|1080|720|480|360)p(?:[._\s-]|$)/i);
  return match ? match[1] + 'p' : 'Video';
}

const INTERNET_ARCHIVE_CACHE = new Map();
const INTERNET_ARCHIVE_CACHE_MAX = 200;
const INTERNET_ARCHIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const INTERNET_ARCHIVE_EMPTY_CACHE_TTL_MS = 45 * 1000;

function createInternetArchiveProvider(options) {
  const config = options || {};
  const fetchImpl = config.fetch || (typeof fetch === 'function' ? fetch : null);
  const maxResults = Math.max(1, Math.min(5, Number(config.maxResults) || 3));
  const maxCandidates = Math.max(maxResults, Math.min(10, Number(config.maxCandidates) || 8));
  const maxSearchQueries = Math.max(1, Math.min(5, Number(config.maxSearchQueries) || 4));
  const logger = config.console || console;

  function trace(stage, details) {
    const payload = Object.assign({ stage: stage, provider: 'internet-archive' }, details || {});
    const message = '[INTERNET ARCHIVE DIAGNOSTIC] ' + JSON.stringify(payload);
    if (logger && typeof logger.error === 'function') logger.error(message);
    else if (logger && typeof logger.warn === 'function') logger.warn(message);
    else if (logger && typeof logger.log === 'function') logger.log(message);
  }

  async function getJson(url, deadline) {
    ensureBudget(deadline, 'Internet Archive request');
    if (!fetchImpl) throw new Error('Internet Archive fetch is unavailable');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const remainingMs = Number.isFinite(deadline) ? deadline - Date.now() : Infinity;
    if (remainingMs <= 0) throw new Error('Internet Archive request timeout');
    let timer = null;
    let timeoutPromise = null;
    if (Number.isFinite(remainingMs) && typeof setTimeout === 'function') {
      timeoutPromise = new Promise(function (_, reject) {
        timer = setTimeout(function () {
          if (controller) controller.abort();
          reject(new Error('Internet Archive request timeout'));
        }, Math.max(1, remainingMs));
      });
    }
    const options = { headers: { Accept: 'application/json' } };
    if (controller) options.signal = controller.signal;
    let response;
    try {
      const work = Promise.resolve().then(function () { return fetchImpl(url, options); });
      response = timeoutPromise ? await Promise.race([work, timeoutPromise]) : await work;
    } finally { if (timer !== null) clearTimeout(timer); }
    if (!response || !response.ok) throw new Error('Internet Archive HTTP ' + (response && response.status || 'error'));
    const data = response.json ? await response.json() : JSON.parse(await response.text());
    ensureBudget(deadline, 'Internet Archive response processing');
    return data;
  }

  function getTitleVariants(meta, title) {
    const values = [
      title, meta.original_title, meta.original_name, meta.title,
      meta.alternative_title, meta.alternate_title, meta.aka
    ];
    [meta.alternate_titles, meta.aliases, meta.alt_titles].forEach(function (list) {
      if (Array.isArray(list)) values.push.apply(values, list);
    });
    const seen = new Set();
    return values.map(function (value) { return String(value || '').trim(); })
      .filter(function (value) {
        const key = normalize(value);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, maxSearchQueries);
  }

  function cacheKey(type, variants, year) {
    return 'movie|' + variants.map(normalize).sort().join('|') + '|' + (year || '');
  }

  function cacheResult(key, loader) {
    const existing = INTERNET_ARCHIVE_CACHE.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      trace('cache-hit', { cacheStatus: existing.streams.length ? 'hit' : 'negative-hit', streams: existing.streams.length });
      return Promise.resolve(existing.streams.slice());
    }
    if (existing && existing.pending) {
      trace('cache-hit', { cacheStatus: 'in-flight' });
      return existing.pending.then(function (streams) { return streams.slice(); });
    }
    const entry = { expiresAt: 0, streams: [], pending: null };
    entry.pending = Promise.resolve().then(loader).then(function (streams) {
      entry.streams = Array.isArray(streams) ? streams.slice() : [];
      entry.expiresAt = Date.now() + (entry.streams.length ? INTERNET_ARCHIVE_CACHE_TTL_MS : INTERNET_ARCHIVE_EMPTY_CACHE_TTL_MS);
      entry.pending = null;
      while (INTERNET_ARCHIVE_CACHE.size > INTERNET_ARCHIVE_CACHE_MAX) {
        const oldestKey = INTERNET_ARCHIVE_CACHE.keys().next().value;
        if (oldestKey === key && INTERNET_ARCHIVE_CACHE.size === 1) break;
        INTERNET_ARCHIVE_CACHE.delete(oldestKey);
      }
      return entry.streams.slice();
    }).catch(function (error) {
      if (INTERNET_ARCHIVE_CACHE.get(key) === entry) INTERNET_ARCHIVE_CACHE.delete(key);
      throw error;
    });
    INTERNET_ARCHIVE_CACHE.set(key, entry);
    return entry.pending;
  }

  async function discoverCandidates(variants, year, deadline) {
    const found = new Map();
    const querySummaries = [];
    const rawSampleDocs = [];
    let rawResultCount = 0;
    let missingIdentifierCount = 0;
    let firstSearchShape = null;
    const escaped = variants.map(function (value) {
      return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    });
    const requests = escaped.map(function (value, index) {
      const query = 'mediatype:movies AND title:"' + value + '"';
      const url = 'https://archive.org/advancedsearch.php?q=' + encodeURIComponent(query) +
        '&fl[]=identifier&fl[]=title&fl[]=year&fl[]=licenseurl&fl[]=downloads&rows=25&page=1&output=json';
      return getJson(url, deadline).then(function (search) {
        const responseObject = search && search.response && typeof search.response === 'object' ? search.response : null;
        const docs = responseObject && Array.isArray(responseObject.docs) ? responseObject.docs : [];
        rawResultCount += docs.length;
        if (rawSampleDocs.length < 5) rawSampleDocs.push.apply(rawSampleDocs, docs.slice(0, 5 - rawSampleDocs.length).map(function (doc) {
          return { identifier: doc && doc.identifier ? String(doc.identifier) : null,
            title: doc && doc.title ? String(doc.title) : null, year: doc && doc.year ? String(doc.year) : null };
        }));
        if (!firstSearchShape) firstSearchShape = {
          topLevelKeys: search && typeof search === 'object' ? Object.keys(search).slice(0, 12) : [],
          responseKeys: responseObject ? Object.keys(responseObject).slice(0, 16) : [],
          docsFieldType: Array.isArray(responseObject && responseObject.docs) ? 'array' :
            (responseObject && responseObject.docs == null ? 'missing-or-null' : typeof (responseObject && responseObject.docs)),
          responseError: search && (search.error || search.errors || search.exception) ?
            String(search.error || search.errors || search.exception).slice(0, 200) : null,
          responseMessage: responseObject && (responseObject.message || responseObject.error) ?
            String(responseObject.message || responseObject.error).slice(0, 200) : null
        };
        querySummaries.push({
          queryIndex: index,
          queryTitle: variants[index],
          reportedTotal: responseObject && Number.isFinite(Number(responseObject.numFound)) ? Number(responseObject.numFound) : null,
          rawResults: docs.length,
          responseError: search && (search.error || search.errors || search.exception)
            ? String(search.error || search.errors || search.exception).slice(0, 200) : null
        });
        docs.forEach(function (doc) {
          if (!doc || !doc.identifier) { missingIdentifierCount += 1; return; }
          const id = String(doc.identifier);
          const previous = found.get(id);
          const score = variants.reduce(function (best, variant) {
            return Math.max(best, titleSimilarity(variant, doc.title));
          }, 0);
          const candidate = { doc: doc, score: score, queryIndex: index };
          if (!previous || candidate.score > previous.score) found.set(id, candidate);
        });
      }).catch(function (error) {
        querySummaries.push({
          queryIndex: index,
          queryTitle: variants[index],
          rawResults: 0,
          requestError: String(error && error.message || error).slice(0, 200)
        });
      });
    });
    await Promise.all(requests);
    if (querySummaries.length && querySummaries.every(function (item) { return Boolean(item.requestError); })) {
      throw new Error('All Internet Archive search queries failed');
    }

    const filtered = { missingIdentifier: missingIdentifierCount, titleMismatch: 0, yearMismatch: 0 };
    const candidates = [];
    const docs = Array.from(found.values());
    docs.forEach(function (entry) {
      const doc = entry.doc;
      if (!doc || !doc.identifier) { filtered.missingIdentifier += 1; return; }
      if (entry.score < 0.82) { filtered.titleMismatch += 1; return; }
      const candidateYear = yearOf(doc.year);
      if (year && candidateYear && candidateYear !== '1900' && year !== candidateYear) {
        filtered.yearMismatch += 1;
        return;
      }
      candidates.push({
        doc: doc,
        score: entry.score,
        yearMatch: year && candidateYear === year ? 1 : 0,
        downloads: Number(doc.downloads) || 0
      });
    });
    candidates.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (b.yearMatch !== a.yearMatch) return b.yearMatch - a.yearMatch;
      return b.downloads - a.downloads;
    });
    trace('search-complete', {
      queryCount: variants.length,
      queries: querySummaries,
      reportedTotal: querySummaries.reduce(function (sum, item) { return sum + (Number(item.reportedTotal) || 0); }, 0),
      rawResults: rawResultCount,
      searchShape: firstSearchShape,
      sampleDocs: rawSampleDocs,
      candidates: candidates.length,
      filtered: filtered
    });

    const selected = candidates.slice(0, maxCandidates).map(function (entry) { return entry.doc; });
    selected.rawResults = rawResultCount;
    return selected;
  }

  async function loadStreams(input, title, variants, year) {
    const startedAt = Date.now();
    const deadline = Number.isFinite(input.deadline) ? input.deadline : Infinity;
    const selectedCandidates = await discoverCandidates(variants, year, deadline);
    const streams = [];
    const rejected = {
      metadataUnavailable: 0,
      licenseNotPermitted: 0,
      metadataTitleMismatch: 0,
      metadataYearMismatch: 0,
      noFiles: 0,
      invalidFileName: 0,
      unsupportedMedia: 0,
      privateOrMetadataFile: 0,
      invalidFileSize: 0
    };
    let metadataRecords = 0;
    let filesInspected = 0;
    let playableFiles = 0;

    for (const doc of selectedCandidates) {
      ensureBudget(deadline, 'Internet Archive metadata');
      const metadataUrl = 'https://archive.org/metadata/' + encodeURIComponent(doc.identifier);
      let record;
      try {
        record = await getJson(metadataUrl, deadline);
        metadataRecords += 1;
      } catch (error) {
        rejected.metadataUnavailable += 1;
        trace('metadata-error', { identifier: String(doc.identifier), recordsFetched: metadataRecords,
          message: String(error && error.message || error).slice(0, 200) });
        continue;
      }
      const metadata = record && record.metadata || {};
      trace('metadata-inspected', { identifier: String(doc.identifier), metadataTitle: String(metadata.title || doc.title || ''), licensePresent: Boolean(metadata.licenseurl || metadata.license_url || metadata.rights), year: yearOf(metadata.year || metadata.date || doc.year) });
      if (!isPermittedLicense(metadata)) { rejected.licenseNotPermitted += 1; trace('candidate-rejected', { identifier: String(doc.identifier), reason: 'license-not-permitted' }); continue; }
      const metadataTitle = metadata.title || doc.title || '';
      const metadataScore = variants.reduce(function (best, variant) {
        return Math.max(best, titleSimilarity(variant, metadataTitle));
      }, 0);
      if (metadataScore < 0.82) { rejected.metadataTitleMismatch += 1; trace('candidate-rejected', { identifier: String(doc.identifier), reason: 'metadata-title-mismatch', titleScore: Number(metadataScore.toFixed(2)) }); continue; }
      const recordYear = yearOf(metadata.year || metadata.date || doc.year);
      if (year && recordYear && recordYear !== '1900' && year !== recordYear) {
        rejected.metadataYearMismatch += 1;
        trace('candidate-rejected', { identifier: String(doc.identifier), reason: 'metadata-year-mismatch', expectedYear: year, actualYear: recordYear });
        continue;
      }

      const files = Array.isArray(record.files) ? record.files : [];
      if (!files.length) rejected.noFiles += 1;
      filesInspected += files.length;
      const eligible = [];
      files.forEach(function (file) {
        if (!file || typeof file.name !== 'string' || /[\\/]/.test(file.name) || file.name.indexOf('..') !== -1) {
          rejected.invalidFileName += 1;
          return;
        }
        if (!/\.(?:mp4|m4v|webm|ogv)$/i.test(file.name)) {
          rejected.unsupportedMedia += 1;
          return;
        }
        if (file.source === 'metadata' || file.private === true || file.private === 'true') {
          rejected.privateOrMetadataFile += 1;
          return;
        }
        if (!(Number(file.size) > 0)) {
          rejected.invalidFileSize += 1;
          return;
        }
        eligible.push(file);
      });
      const playable = eligible.sort(function (a, b) {
        return Number(b.size || 0) - Number(a.size || 0);
      }).slice(0, 3);
      playableFiles += playable.length;
      playable.forEach(function (file) {
        const quality = qualityOf(file.name);
        const url = 'https://archive.org/download/' + encodeURIComponent(doc.identifier) + '/' + encodeURIComponent(file.name);
        streams.push({
          name: 'Internet Archive (' + title + ') ' + quality,
          title: 'Internet Archive (' + title + ') ' + quality,
          url: url,
          quality: quality
        });
      });
      if (streams.length >= 3) break;
    }
    const result = streams.slice(0, 3);
    trace('complete', {
      rawResults: Number(selectedCandidates.rawResults) || 0,
      candidates: selectedCandidates.length,
      metadataRecords: metadataRecords,
      filesInspected: filesInspected,
      playableFiles: playableFiles,
      streams: result.length,
      rejected: rejected,
      elapsedMs: Date.now() - startedAt
    });
    return result;
  }

  async function getStreams(context) {
    const input = context || {};
    if (String(input.type || '').toLowerCase() !== 'movie') {
      trace('skipped', { reason: 'unsupported-media-type', mediaType: String(input.type || 'unknown') });
      return [];
    }
    const meta = input.meta || {};
    const title = String(meta.name || meta.title || meta.original_name || '').trim();
    if (!title) {
      trace('skipped', { reason: 'missing-title' });
      return [];
    }
    const year = yearOf(meta.year || meta.release_date);
    const variants = getTitleVariants(meta, title);
    const key = cacheKey('movie', variants, year);
    trace('search-start', { year: year || null, queryCount: variants.length, maxCandidates: maxCandidates });
    try {
      return await cacheResult(key, function () { return loadStreams(input, title, variants, year); });
    } catch (error) {
      trace('error', { stage: 'search-or-metadata', message: String(error && error.message || error).slice(0, 250) });
      throw error;
    }
  }

  return {
    id: 'internet-archive',
    name: 'Internet Archive',
    supports: function (context) {
      return String(context && context.type || '').toLowerCase() === 'movie';
    },
    getStreams: getStreams
  };
}

var ENABLE_INTERNET_ARCHIVE_PROVIDER = false;

var cinemaBoxProviderEngine = createProviderEngine({
  providers: [{
    id: 'cinemabox',
    name: 'CinemaBox',
    priority: 100,
    // Nuvio's embedded timer implementation can retain completed timers.
    // fetchStreams enforces the shared deadline before each network stage.
    skipTimeoutTimer: true,
    getStreams: function (context) {
      var adapterStartedAt = Date.now();
      console.log('[ENGINE TRACE] adapter-start', 'at:', adapterStartedAt);
      return fetchStreams(context.type, context.id, context.meta, context.deadline, true)
        .then(function (result) {
          console.log('[ENGINE TRACE] adapter-finish', 'elapsedMs:', Date.now() - adapterStartedAt, 'streams:', Array.isArray(result && result.streams) ? result.streams.length : 0);
          return Array.isArray(result && result.streams) ? result.streams : [];
        });
    }
  }, Object.assign(createInternetArchiveProvider(), {
    priority: 50,
    timeoutMs: 12000,
    fallbackOnlyWhenEmpty: true,
    enabled: ENABLE_INTERNET_ARCHIVE_PROVIDER
  })],
  maxConcurrency: 2,
  providerTimeoutMs: PROVIDER_BUDGET_MS,
  failureThreshold: 3,
  cooldownMs: 10000
});

function getTmdbMetadata(tmdbId, mediaType, deadline) {
  var kind = (String(mediaType).toLowerCase() === 'tv' || String(mediaType).toLowerCase() === 'series') ? 'tv' : 'movie';
  var key = typeof TMDB_API_KEY !== 'undefined' ? TMDB_API_KEY : '';
  if (!key) return Promise.reject(new Error('TMDB API key is unavailable'));

  var url = 'https://api.themoviedb.org/3/' + kind + '/' +
    encodeURIComponent(String(tmdbId)) + '?api_key=' + encodeURIComponent(key) +
    '&append_to_response=external_ids';

  return cached('tmdb-meta-' + kind + '-' + tmdbId, function () {
    return requestWithRetry(url, deadline, 1).then(function (data) {
      var name = data && (data.title || data.name);
      if (!name) throw new Error('TMDB metadata is incomplete for ' + tmdbId);

      var imdbId = data.imdb_id || (data.external_ids && data.external_ids.imdb_id);
      if (imdbId) {
        return {
          imdbId: imdbId,
          meta: {
            name: name,
            original_name: data.original_title || data.original_name || name,
            year: data.release_date || data.first_air_date || ''
          }
        };
      }

      // Some TMDB responses omit external_ids from append_to_response.
      // Retry the dedicated endpoint before abandoning this title.
      var externalUrl = 'https://api.themoviedb.org/3/' + kind + '/' +
        encodeURIComponent(String(tmdbId)) + '/external_ids?api_key=' + encodeURIComponent(key);
      return requestWithRetry(externalUrl, deadline, 1).then(function (external) {
        var resolvedImdbId = external && external.imdb_id;
        // IMDb IDs are optional: CinemaBox can be searched by TMDB titles.
        return {
          imdbId: resolvedImdbId || null,
          meta: {
            name: name,
            original_name: data.original_title || data.original_name || name,
            year: data.release_date || data.first_air_date || '',
            tmdbId: String(tmdbId),
            mediaType: kind
          }
        };
      });
    });
  }, METADATA_CACHE_TTL_MS);
}
function getStreamsForNuvio(input, mediaType, season, episode) {
  var requestStart = Date.now();
  var deadline = requestStart + PROVIDER_BUDGET_MS;
  return Promise.resolve().then(function () {
    var args = input && typeof input === 'object'
      ? input
      : { tmdbId: input, mediaType: mediaType, season: season, episode: episode };

    requestHeadersByDeadline[deadline] = configureRequestHeaders(args);
    var rawType = String(args.mediaType || 'movie').toLowerCase();
    var oldType = rawType === 'tv' ? 'series' : rawType;
    var rawId = String(args.tmdbId || args.id || '').replace(/^imdb:/i, '');
    // Error-level marker makes plugin invocation distinguishable from player-only logs.
    console.error('[CINEMABOX RUNTIME]', JSON.stringify({
      stage: 'start',
      mediaType: rawType,
      id: rawId || 'unknown',
      season: args.season == null ? null : Number(args.season),
      episode: args.episode == null ? null : Number(args.episode)
    }));

    // لا تنفذ أي طلب metadata لمسلسل قبل تحديد حلقة صالحة.
    // Nuvio قد يرسل -1:-1 عند فتح صفحة المسلسل دون اختيار حلقة.
    if (oldType === 'series') {
      var requestedSeason = Number(args.season);
      var requestedEpisode = Number(args.episode);
      if (!Number.isInteger(requestedSeason) || requestedSeason < 0 ||
          !Number.isInteger(requestedEpisode) || requestedEpisode < 1) {
        console.log('[SKIP STREAMS]', 'reason: episode-not-selected',
          'season:', args.season, 'episode:', args.episode);
        return [];
      }
    }

    function run(imdbId, meta) {
      // Prefer IMDb when available; otherwise preserve the TMDB identity so
      // fetchStreams can search by the title metadata without Cinemeta.
      var id = imdbId || (/^cbx_\d+$/i.test(rawId) ? rawId : 'tmdb:' + rawId);
      if (oldType === 'series') {
        if (args.season == null || args.episode == null) return [];
        id += ':' + Number(args.season) + ':' + Number(args.episode);
      }
      return cinemaBoxProviderEngine.getStreams({
        type: oldType,
        id: id,
        meta: meta,
        deadline: deadline
      }).then(function (result) {
        console.log('[ENGINE TRACE] entry-engine-result', 'elapsedMs:', Date.now() - requestStart, 'at:', Date.now());
        var streams = result.streams.map(function (stream) {
          // Preserve the exact public stream shape expected by Nuvio.
          var mappedStream = {
            name: stream.name,
            title: stream.title,
            url: stream.url,
            quality: stream.quality
          };
          if (stream.description) mappedStream.description = stream.description;
          if (stream.behaviorHints) mappedStream.behaviorHints = stream.behaviorHints;
          return mappedStream;
        });
        var providerHealth = cinemaBoxProviderEngine.getHealth();
        console.log('[PROVIDER ENGINE]', JSON.stringify({
          providers: result.providers.map(function (provider) {
            var health = providerHealth[provider.providerId] || {};
            return {
              id: provider.providerId,
              status: provider.status,
              streams: provider.streams.length,
              rawStreams: provider.rawStreams == null ? 0 : provider.rawStreams,
              rejectedStreams: provider.rejectedStreams == null ? 0 : provider.rejectedStreams,
              rejectionReasons: provider.rejectionReasons || {},
              elapsedMs: provider.elapsedMs == null ? null : provider.elapsedMs,
              attempts: health.attempts == null ? 0 : health.attempts,
              successes: health.successes == null ? 0 : health.successes,
              productiveRate: health.productiveRate,
              emptyResponses: health.emptyResponses == null ? 0 : health.emptyResponses,
              errorCount: health.errorCount == null ? 0 : health.errorCount,
              timeoutCount: health.timeoutCount == null ? 0 : health.timeoutCount,
              rejectedStreams: health.rejectedStreams == null ? 0 : health.rejectedStreams,
              validStreams: health.validStreams == null ? 0 : health.validStreams,
              latencyEwmaMs: health.latencyEwmaMs,
              lastStatus: health.lastStatus || provider.status,
              circuitOpen: health.circuitOpen === true,
              retryAt: health.retryAt
            };
          }),
          totalStreams: streams.length
        }));
        console.log('[TIMING] getStreams total:', Date.now() - requestStart, 'ms');
        return streams;
      });
    }

    var suppliedMeta = args.meta && typeof args.meta === 'object' &&
      (args.meta.name || args.meta.title || args.meta.original_name) ? {
        name: args.meta.name || args.meta.title || args.meta.original_name,
        original_name: args.meta.original_name || args.meta.name || args.meta.title,
        year: args.meta.year || args.meta.releaseInfo || args.meta.release_date || ''
      } : null;
    if (!suppliedMeta && (args.title || args.name || args.originalTitle || args.original_name)) {
      suppliedMeta = {
        name: args.title || args.name || args.original_name || args.originalTitle,
        original_name: args.originalTitle || args.original_name || args.title || args.name,
        year: args.year || args.releaseDate || args.release_date || ''
      };
    }
    if (!/^cbx_\d+$/i.test(rawId)) {
      // Titles of CinemaBox Library arrive with their universal id: play the
      // exact CinemaBox title when the library knows it.
      var candidates = [args.imdbId, args.imdb_id, rawId].filter(function (v, i, all) { return v && all.indexOf(v) === i; });
      return resolveLibraryId(candidates, oldType, deadline).then(function (libraryId) {
        if (libraryId) {
          console.log('[LIBRARY XREF]', rawId, '->', libraryId);
          rawId = libraryId;
          return run(null, null);
        }
        return resolveExternal();
      });
    }
    return resolveExternal();

    function resolveExternal() {
    if (/^tt\d+$/i.test(rawId)) {
      if (suppliedMeta) return run(rawId, suppliedMeta);
      return getExternalMeta(oldType, rawId, deadline).then(function (meta) {
        return run(rawId, meta);
      });
    }
    // Use metadata already supplied by Nuvio when TMDB authentication is unavailable.
    if (suppliedMeta) return run(null, suppliedMeta);
    // CinemaBox Library ids need no external metadata.
    if (/^cbx_\d+$/i.test(rawId)) return run(null, null);
    var tmdbStart = Date.now();
    ensureBudget(deadline, 'TMDB metadata');
    return getTmdbMetadata(rawId, rawType, deadline).then(function (resolved) {
      console.log('[TIMING] TMDB metadata:', Date.now() - tmdbStart, 'ms');
      return run(resolved.imdbId, resolved.meta);
    }).catch(function (error) {
      var message = String(error && error.message || error);
      var code = /time budget exceeded/i.test(message) ? 'TIME_BUDGET_EXCEEDED' :
        (/HTTP (401|403)\b/.test(message) ? 'UPSTREAM_AUTH_ERROR' :
        (/HTTP 429\b/.test(message) ? 'UPSTREAM_RATE_LIMIT' :
        (/HTTP 5\d\d\b/.test(message) ? 'UPSTREAM_SERVER_ERROR' :
        (/HTTP 4\d\d\b/.test(message) ? 'UPSTREAM_CLIENT_ERROR' :
        (/network|fetch failed|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message) ? 'NETWORK_ERROR' :
        (/Invalid JSON/i.test(message) ? 'INVALID_UPSTREAM_JSON' : 'UNEXPECTED_ERROR'))))));
      diagnostic('tmdb_metadata', code, rawType, rawId, error);
      return [];
    });
    }
  }).catch(function (error) {
    diagnostic('entry', 'UNEXPECTED_ERROR', 'unknown', 'unknown', error);
    return [];
  }).finally(function () {
    delete requestHeadersByDeadline[deadline];
    // Streams are ready: send the season list only now (and only if needed).
    flushSeasonReport(deadline);
  });
}

module.exports = { getStreams: getStreamsForNuvio };
