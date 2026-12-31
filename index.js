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
// CinemaBox Library (metadata addon). CinemaBox lists every season of a show only
// to Iraqi networks; the addon runs outside Iraq. When this plugin sees the season
// list it sends the season ids (show id + season ids only, nothing about the user)
// so the addon can list all seasons. The addon verifies every id with CinemaBox.
const LIBRARY_REPORT_URL = 'https://hashimfaisal.github.io/CinemaBox_Library/_cbx/report/';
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
// Shows whose library season list came from an Iraqi report (complete).
var librarySeasonsReported = Object.create(null);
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
  var libraryKnowsAll = librarySeasonsReported[show] === true && Array.isArray(known) && ids.every(function (id) { return known.indexOf(id) !== -1; });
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
// ---- ID map: IMDb / TMDB id -> CinemaBox id ----------------------------------
// The one mapping table of the plugin. Built once, in bulk, from TMDB and the
// CinemaBox catalog by the CinemaBox Library registry (verified links only,
// one CinemaBox title per external id) and published as static shards
// (CinemaBox_Library: scripts/export-idmap.mjs, branch "idmap"). It is a
// static file on GitHub / jsDelivr: no library server is needed to read it.
//
// Lookup order: the IMDb id of the title first, then its TMDB id. A title is
// never searched by its name: an id the map does not know has no stream.
const ID_MAP_BASES = [
  'https://hashimfaisal.github.io/CinemaBox_Library/idmap/',
  'https://raw.githubusercontent.com/HashimFaisal/CinemaBox_Library/idmap/',
  'https://cdn.jsdelivr.net/gh/HashimFaisal/CinemaBox_Library@idmap/'
];
const ID_MAP_TIMEOUT_MS = 2500;
const ID_MAP_TTL_MS = 6 * 60 * 60 * 1000;
var idMapShards = Object.create(null);

function idMapKey(id, type) {
  var value = String(id || '').trim().replace(/^imdb:/i, '');
  var tt = /^(tt\d{5,})$/i.exec(value);
  if (tt) {
    var imdb = tt[1].toLowerCase();
    return { scheme: 'imdb', ext: imdb, path: 'imdb/' + imdb.slice(-2) + '.json' };
  }
  var tmdb = /^(?:tmdb:)?(\d+)$/i.exec(value);
  if (tmdb && Number(tmdb[1]) > 0) {
    var ext = String(Number(tmdb[1]));
    var shard = ('0' + (Number(ext.slice(-2)) % 100)).slice(-2);
    return { scheme: type === 'series' ? 'tmdb:tv' : 'tmdb:movie', ext: ext, path: 'tmdb/' + (type === 'series' ? 'tv' : 'movie') + '/' + shard + '.json' };
  }
  return null;
}

function loadIdMapShard(path, deadline) {
  var hit = idMapShards[path];
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.data);
  if (typeof fetch !== 'function') return Promise.resolve(undefined);
  function from(i) {
    if (i >= ID_MAP_BASES.length) return Promise.resolve(undefined);
    var wait = Math.min(ID_MAP_TIMEOUT_MS, Math.max(0, (deadline || Infinity) - Date.now() - 2000));
    if (!(wait > 0)) return Promise.resolve(undefined);
    var timer = null;
    var timeout = new Promise(function (resolve) {
      if (typeof setTimeout === 'function') timer = setTimeout(function () { resolve(null); }, wait);
    });
    var load = new Promise(function (resolve) { resolve(fetch(ID_MAP_BASES[i] + path)); }).then(function (res) {
      if (!res || !res.ok) return null;
      return res.json();
    }).catch(function () { return null; });
    return Promise.race([load, timeout]).then(function (data) {
      if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        idMapShards[path] = { data: data, expires: Date.now() + ID_MAP_TTL_MS };
        return data;
      }
      return from(i + 1);
    });
  }
  return from(0);
}

// Resolves to { id: 'cbx_<n>', via } on a hit, { id: null, reachable } on a
// miss (reachable: false when no shard could be read at all).
function resolveMappedId(ids, type, deadline) {
  var keys = [];
  ids.forEach(function (id) {
    var key = idMapKey(id, type);
    if (key && !keys.some(function (k) { return k.path === key.path && k.ext === key.ext; })) keys.push(key);
  });
  // IMDb first, then TMDB.
  keys.sort(function (a, b) { return (a.scheme === 'imdb' ? 0 : 1) - (b.scheme === 'imdb' ? 0 : 1); });
  var reachable = false;
  return keys.reduce(function (prev, key) {
    return prev.then(function (found) {
      if (found) return found;
      return loadIdMapShard(key.path, deadline).then(function (shard) {
        if (!shard) return null;
        reachable = true;
        var row = shard[key.ext];
        if (!Array.isArray(row)) return null;
        var cbx = Number(row[0]);
        // imdb rows carry the type; tmdb rows are typed by their shard.
        if (key.scheme === 'imdb' && row[1] !== type) return null;
        return cbx > 0 ? { id: 'cbx_' + cbx, via: key.scheme + ':' + key.ext } : null;
      });
    });
  }, Promise.resolve(null)).then(function (found) {
    return found || { id: null, reachable: reachable };
  });
}

const LIBRARY_XREF_URL = 'https://hashimfaisal.github.io/CinemaBox_Library/_cbx/xref/';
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
          // Older library versions sent only reported lists, without the flag.
          librarySeasonsReported[Number(id.slice(4))] = body.reported !== false;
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

// ---- Name search fallback ----------------------------------------------------
// Titles opened from other libraries (Cinemeta, TMDB, AIOMetadata...) arrive
// with a TMDB / IMDb id that the ID map may not know yet. Before giving up,
// the title is looked up on TMDB (English, original and Arabic names + year)
// and searched on CinemaBox. Only a strict match is accepted: same type, the
// whole title (or one part of an "Original - Arabic" title) equal after
// normalisation, and a compatible year.
const SEARCH_TMDB_KEY = '1c29a5198ee1854bd5eb45dbe8d17d92';
const SEARCH_TMDB = 'https://api.themoviedb.org/3';
var searchCache = Object.create(null);

function plainFetchJson(url) {
  return new Promise(function (resolve) { resolve(fetch(url, { headers: { Accept: 'application/json' } })); })
    .then(function (res) { return res && res.ok ? res.json() : null; })
    .catch(function () { return null; });
}

// Names (and year) of a title from any id a library may send: IMDb, TMDB,
// TVDB, Kitsu, MyAnimeList, AniList. CinemaBox is then searched by name.
function idOfScheme(candidates, re) {
  for (var i = 0; i < candidates.length; i++) {
    var m = re.exec(String(candidates[i]));
    if (m) return m[1];
  }
  return null;
}

function tmdbFind(ext, source, kind) {
  return plainFetchJson(SEARCH_TMDB + '/find/' + ext + '?external_source=' + source + '&api_key=' + SEARCH_TMDB_KEY).then(function (d) {
    var list = d && (kind === 'tv' ? d.tv_results : d.movie_results);
    return list && list[0] ? list[0].id : null;
  });
}

// "Title Season 2" / "Title 2nd Season" / "Title Part 2" -> 2 (anime entries).
function seasonFromName(name) {
  var m = /\b(?:season|s)\s*(\d{1,2})\b/i.exec(name) || /\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/i.exec(name) || /\bpart\s*(\d{1,2})\b/i.exec(name);
  return m ? Number(m[1]) : null;
}

function stripSeason(name) {
  return String(name || '').replace(/\s*[:\-]?\s*(?:season\s*\d{1,2}|\d{1,2}(?:st|nd|rd|th)\s+season|part\s*\d{1,2})\b.*$/i, '').trim();
}

function animeNamesFor(candidates) {
  var kitsu = idOfScheme(candidates, /^kitsu:(\d+)$/i);
  var mal = idOfScheme(candidates, /^mal:(\d+)$/i);
  var anilist = idOfScheme(candidates, /^anilist:(\d+)$/i);
  function pack(list, year, kindHint) {
    var names = [], season = null;
    list.forEach(function (n) {
      if (!n) return;
      season = season || seasonFromName(n);
      [n, stripSeason(n)].forEach(function (x) { if (x && names.indexOf(x) < 0) names.push(x); });
    });
    // A later season is dated by that season: the show itself started earlier.
    return { names: names, year: season > 1 ? null : (year || null), season: season, kindHint: kindHint };
  }
  if (kitsu) {
    return new Promise(function (resolve) {
      resolve(fetch('https://kitsu.app/api/edge/anime/' + kitsu, { headers: { Accept: 'application/vnd.api+json' } }));
    }).then(function (res) { return res && res.ok ? res.json() : null; }).catch(function () { return null; }).then(function (d) {
      var a = d && d.data && d.data.attributes;
      if (!a) return null;
      var t = a.titles || {};
      return pack([t.en, a.canonicalTitle, t.en_jp, t.en_us].concat(a.abbreviatedTitles || []), Number(String(a.startDate || '').slice(0, 4)) || null,
        a.subtype === 'movie' ? 'movie' : 'series');
    });
  }
  function aniList(field, id) {
    return new Promise(function (resolve) {
      resolve(fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: 'query($id:Int){Media(' + field + ':$id,type:ANIME){title{english romaji} synonyms startDate{year} format}}', variables: { id: Number(id) } })
      }));
    }).then(function (res) { return res && res.ok ? res.json() : null; }).then(function (d) {
      var a = d && d.data && d.data.Media;
      if (!a) return null;
      return pack([a.title && a.title.english, a.title && a.title.romaji].concat((a.synonyms || []).slice(0, 2)),
        a.startDate && a.startDate.year, a.format === 'MOVIE' ? 'movie' : 'series');
    }).catch(function () { return null; });
  }
  if (anilist) return aniList('id', anilist);
  if (mal) {
    // AniList knows MAL ids; Jikan (the MAL API) as a second source.
    return aniList('idMal', mal).then(function (hit) {
      if (hit) return hit;
      return plainFetchJson('https://api.jikan.moe/v4/anime/' + mal).then(function (d) {
        var a = d && d.data;
        if (!a) return null;
        return pack([a.title_english, a.title].concat((a.title_synonyms || []).slice(0, 2)),
          a.year || Number(String(a.aired && a.aired.from || '').slice(0, 4)) || null, a.type === 'Movie' ? 'movie' : 'series');
      });
    });
  }
  return Promise.resolve(null);
}

function tmdbNamesFor(candidates, type, suppliedMeta) {
  var kind = type === 'series' ? 'tv' : 'movie';
  var tmdbId = null, imdbId = null;
  candidates.forEach(function (c) {
    var v = String(c);
    if (!imdbId && /^tt\d{5,}$/i.test(v)) imdbId = v.toLowerCase();
    var m = /^(?:tmdb:)?(\d+)$/i.exec(v);
    if (!tmdbId && m && Number(m[1]) > 0) tmdbId = Number(m[1]);
  });
  var tvdbId = idOfScheme(candidates, /^tvdb:(\d+)$/i);
  var idPromise = tmdbId ? Promise.resolve(tmdbId)
    : imdbId ? tmdbFind(imdbId, 'imdb_id', kind)
    : tvdbId ? tmdbFind(tvdbId, 'tvdb_id', kind)
    : Promise.resolve(null);
  return idPromise.then(function (id) {
    var names = [];
    var year = suppliedMeta ? Number(yearOf(suppliedMeta.year)) || null : null;
    function add(n) { if (n && names.indexOf(n) < 0) names.push(n); }
    if (suppliedMeta) { add(suppliedMeta.name); add(suppliedMeta.original_name); }
    if (!id) {
      return animeNamesFor(candidates).then(function (anime) {
        if (!anime) return { names: names, year: year };
        anime.names.forEach(add);
        return { names: names, year: anime.year || year, season: anime.season };
      });
    }
    var base = SEARCH_TMDB + '/' + kind + '/' + id + '?api_key=' + SEARCH_TMDB_KEY;
    return Promise.all([
      plainFetchJson(base + '&append_to_response=alternative_titles,translations'),
      plainFetchJson(base + '&language=ar')
    ]).then(function (r) {
      var en = r[0] || {}, ar = r[1] || {};
      add(en.title || en.name); add(en.original_title || en.original_name); add(ar.title || ar.name);
      // Other official names (alternative titles and translations) catch the
      // titles CinemaBox lists under another English, Turkish or Arabic name.
      var alt = en.alternative_titles && (en.alternative_titles.titles || en.alternative_titles.results) || [];
      alt.forEach(function (a) { if (/^(US|GB|TR|EG|SA|AE|IQ|KR|JP|CN)$/.test(a.iso_3166_1 || '')) add(a.title); });
      var tr = en.translations && en.translations.translations || [];
      tr.forEach(function (t) { if (/^(en|ar|tr)$/.test(t.iso_639_1 || '') && t.data) add(t.data.title || t.data.name); });
      year = Number(yearOf(en.release_date || en.first_air_date)) || year;
      return { names: names.slice(0, 14), year: year };
    });
  });
}

function titleParts(title) {
  var t = String(title || '').replace(/\s*(مترجم|مدبلج)\s*$/, '');
  var parts = [t];
  t.replace(/([^\s\u0600-\u06ff])\s*-\s*([\u0600-\u06ff])/g, '$1 - $2').replace(/([\u0600-\u06ff])\s*-\s*([^\s\u0600-\u06ff])/g, '$1 - $2').split(/\s+-\s+/).forEach(function (p) { if (p && p !== t) parts.push(p); });
  return parts.map(matchKey).filter(Boolean);
}

// Normalized title without a leading article ("The Blood on Satan's Claw").
function matchKey(value) {
  return normalizeTitle(value).replace(/^(?:the|a|an)\s+/, '');
}

// Title before a subtitle ("Blades of the Guardians: Wind Rises..." -> "blades of the guardians").
function mainKey(value) {
  var t = String(value || '');
  var i = t.search(/\s*[:：]\s*/);
  return i > 2 ? matchKey(t.slice(0, i)) : '';
}

// Every CinemaBox result that is this title, best first. Exact names score
// highest; "same main title + same year" (one side has a subtitle) is weaker.
function searchMatches(results, names, year, type) {
  var want = type === 'series' ? 'SERIES' : 'MOVIE';
  var wanted = names.map(matchKey).filter(Boolean);
  var wantedMain = names.map(mainKey).filter(Boolean);
  var found = [];
  (results || []).forEach(function (r) {
    if (String(r.type || '').toUpperCase() !== want) return;
    var parts = titleParts(r.title);
    var exact = parts.some(function (p) { return wanted.indexOf(p) >= 0; });
    var ry = Number(r.year) > 1900 ? Number(r.year) : null;
    var loose = false;
    if (!exact) {
      var rMain = mainKey(r.title);
      loose = !!(year && ry === year) && parts.some(function (p) { return wantedMain.indexOf(p) >= 0; }) ||
        !!(year && ry === year && rMain) && (wanted.indexOf(rMain) >= 0 || wantedMain.indexOf(rMain) >= 0);
      if (!loose) return;
    }
    if (year && ry) {
      // Series are often dated by a later season on CinemaBox.
      if (type === 'series' ? ry < year - 1 : Math.abs(ry - year) > 1) return;
    }
    var score = (exact ? (parts[0] && wanted.indexOf(parts[0]) >= 0 ? 4 : 3) : 1) + (year && ry === year ? 1 : 0) - (/مدبلج/.test(r.title || '') ? 1 : 0);
    if (Number(r.id) > 0) found.push({ score: score, id: Number(r.id) });
  });
  found.sort(function (a, b) { return b.score - a.score; });
  return found;
}

function searchMatch(results, names, year, type) {
  return searchMatches(results, names, year, type)[0] || null;
}

// CinemaBox search answers 500 now and then: try again before giving up.
function searchCinemaBox(term, deadline) {
  var tries = 0;
  function attempt() {
    return api('search?page_size=25&page_number=1&term=' + encodeURIComponent(term), deadline, 1).catch(function (error) {
      tries++;
      if (tries >= 3 || deadline - Date.now() < 12000) return null;
      return new Promise(function (r) { setTimeout(r, 500 * tries); }).then(attempt);
    });
  }
  return attempt();
}

// All CinemaBox copies of a title (ids "cbx_N"), best first; [] when none.
function resolveAllBySearch(candidates, type, suppliedMeta, deadline) {
  var key = type + ':' + candidates.join(',');
  if (key in searchCache) return Promise.resolve(searchCache[key]);
  return tmdbNamesFor(candidates, type, suppliedMeta).then(function (info) {
    if (!info.names.length) return [];
    // Search by the main names first; the match itself uses every name.
    var terms = [];
    info.names.forEach(function (n) {
      [n, stripSeason(n)].forEach(function (x) { if (x && terms.indexOf(x) < 0) terms.push(x); });
    });
    terms = terms.slice(0, 5);
    var found = {}, exact = false;
    return terms.reduce(function (prev, term) {
      return prev.then(function () {
        // Stop at the first exact name match; a loose one keeps searching.
        if (exact || deadline - Date.now() < 15000) return;
        return searchCinemaBox(term, deadline).then(function (d) {
          searchMatches(d && d.results, info.names, info.year, type).forEach(function (m) {
            if (m.score >= 3) exact = true;
            if (!found[m.id] || found[m.id] < m.score) found[m.id] = m.score;
          });
        });
      });
    }, Promise.resolve()).then(function () {
      var ids = Object.keys(found).sort(function (a, b) { return found[b] - found[a]; }).map(function (id) { return 'cbx_' + id; });
      if (info.season) ids.season = info.season;
      return ids;
    });
  }).then(function (ids) {
    if (ids.length) searchCache[key] = ids;
    return ids;
  }).catch(function () { return []; });
}

function resolveBySearch(candidates, type, suppliedMeta, deadline) {
  return resolveAllBySearch(candidates, type, suppliedMeta, deadline).then(function (ids) { return ids[0] || null; });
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
const PROVIDER_BUDGET_MS = 45000;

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

// cinema.albox.co answers every path with "Not Found" outside Iraqi networks.
// Once it did, the rest of this lookup goes straight to the host that answers
// instead of paying the miss again on every request.
var primaryHostMissing = false;

function api(path, deadline, maxRetries) {
  var primaryUrl = BASE + '/' + path;
  var retries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 1;
  var primary = primaryHostMissing
    ? Promise.reject(new Error('HTTP 404: primary host | BODY: Not Found'))
    : requestWithRetry(primaryUrl, deadline, retries);
  return primary.catch(function (primaryError) {
    if (!shouldTryFallbackHost(primaryError)) throw primaryError;
    if (/HTTP 404\b[^|]*\| BODY: Not Found\s*$/i.test(String(primaryError && primaryError.message || ''))) {
      primaryHostMissing = true;
    }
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

// دالة آمنة لتنظيف النصوص تدعم العربية بدون استخدام normalize
// Latin letters with diacritics (Turkish, French, Spanish...) folded by hand:
// some plugin runtimes have no String.prototype.normalize. Without this,
// "Kız Babası" became "k z babas" and never matched CinemaBox.
var LATIN_FOLD = {
  'ı': 'i', 'İ': 'i', 'ş': 's', 'Ş': 's', 'ğ': 'g', 'Ğ': 'g', 'ç': 'c', 'Ç': 'c',
  'ö': 'o', 'Ö': 'o', 'ü': 'u', 'Ü': 'u', 'â': 'a', 'Â': 'a', 'î': 'i', 'Î': 'i', 'û': 'u', 'Û': 'u',
  'á': 'a', 'à': 'a', 'ä': 'a', 'ã': 'a', 'å': 'a', 'Á': 'a', 'À': 'a', 'Ä': 'a', 'Ã': 'a', 'Å': 'a',
  'é': 'e', 'è': 'e', 'ê': 'e', 'ë': 'e', 'É': 'e', 'È': 'e', 'Ê': 'e', 'Ë': 'e',
  'í': 'i', 'ì': 'i', 'ï': 'i', 'Í': 'i', 'Ì': 'i', 'Ï': 'i',
  'ó': 'o', 'ò': 'o', 'ô': 'o', 'õ': 'o', 'ø': 'o', 'Ó': 'o', 'Ò': 'o', 'Ô': 'o', 'Õ': 'o', 'Ø': 'o',
  'ú': 'u', 'ù': 'u', 'Ú': 'u', 'Ù': 'u', 'ñ': 'n', 'Ñ': 'n', 'ý': 'y', 'ÿ': 'y', 'Ý': 'y',
  'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe', 'ł': 'l', 'Ł': 'l', 'ž': 'z', 'Ž': 'z',
  'š': 's', 'Š': 's', 'č': 'c', 'Č': 'c', 'ć': 'c', 'ř': 'r', 'ō': 'o', 'ū': 'u', 'ā': 'a', 'ē': 'e', 'ī': 'i'
};
var LATIN_FOLD_RE = new RegExp('[' + Object.keys(LATIN_FOLD).join('') + ']', 'g');

function normalizeTitle(value) {
  return String(value || '')
    .replace(LATIN_FOLD_RE, function (ch) { return LATIN_FOLD[ch]; })
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['\u2019`]/g, '')
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

var TITLE_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'at', 'to', 'for', 'from', 'with', 'by']);

// CinemaBox labels some uploads "مترجم" (subtitled) or "مدبلج" (dubbed);
// these tags are not part of the title.
// CinemaBox writes many works as "Original - Arabic" (Gecenin Ucunda - على
// مشارف الليل, Kız Babası-من أجل ابنتي). Global catalogs send one of the two
// parts only, so each part is compared on its own:
//   - the Latin part counts as the full title;
//   - the Arabic part is often a generic translation (الخيانة), so even an
//     exact match only scores 0.8: it passes alone, but a wrong year rejects it.
var ARABIC_CHARS = /[\u0600-\u06ff]/;
var LATIN_CHARS = /[a-z]/;
// Best comparison between a query and a CinemaBox title: { score, matched },
// matched being the (normalized) title or title part that was compared.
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

  function legacy() {
    return findEpisodeFromLegacyDetails(details, showId, seasonNumber, episodeNumber, deadline);
  }

  function playSeason(id) {
    ensureBudget(deadline, 'season player');
    return getSeasonPlayer(id, deadline).then(function (payload) {
      var normalized = normalizeSeasonPlayerPayload(payload);
      if (normalized) {
        console.log('[SEASON PLAYER]', 'seasonId:', id,
          'episodes:', normalized.sections[0].data.length);
        return findEpisodeFromSeasonDetails(normalized, seasonNumber, episodeNumber);
      }
      console.log('[SEASON PLAYER FALLBACK]', 'reason: no-recognized-episodes', 'seasonId:', id);
      return null;
    }).catch(function (error) {
      console.log('[SEASON PLAYER FALLBACK]', 'seasonId:', id,
        'reason:', redactSensitive(error && error.message || error));
      return null;
    }).then(function (episodeId) {
      return episodeId || legacy();
    });
  }

  if (seasonId) return playSeason(seasonId);
  // CinemaBox hides the season cards outside Iraqi networks (and sometimes
  // omits them): use the season ids CinemaBox Library knows for this show.
  // The library is only a shortcut: without it (or when it does not know the
  // season) the plugin looks for the season id on CinemaBox itself.
  return findLibrarySeasonId(showId, seasonNumber, postInfo.current_season_id, deadline).then(function (id) {
    return id || probeOwnSeasons(showId, seasonNumber, postInfo, deadline);
  }).then(function (id) {
    return id ? playSeason(id) : legacy();
  });
}

// Season ids of a show uploaded together are consecutive (season 1 = 23578,
// season 2 = 23579 ...). Starting from the id CinemaBox opens by default, the
// most likely id of the wanted season is tried first, then its neighbours;
// every candidate is verified by CinemaBox (/shows/dynamic/{show}?season_id=
// answers with that season's number only when the id belongs to the show).
// Bounded so a missing season never holds the streams back for long.
var OWN_SEASON_PROBE_MAX = 12;
var OWN_SEASON_PROBE_WAVE = 4;
function ownSeasonCandidates(currentId, currentNumber, seasonNumber) {
  var base = Number(currentId);
  if (!(base > 0)) return [];
  var guess = Number.isInteger(currentNumber) ? base + (seasonNumber - currentNumber) : base + seasonNumber - 1;
  var out = [];
  function add(id) { if (id > 0 && id !== base && out.indexOf(id) === -1) out.push(id); }
  add(guess);
  for (var step = 1; out.length < OWN_SEASON_PROBE_MAX && step <= OWN_SEASON_PROBE_MAX; step++) {
    // Later seasons are uploaded after earlier ones: look ahead first.
    if (seasonNumber >= (currentNumber || 1)) { add(guess + step); add(guess - step); }
    else { add(guess - step); add(guess + step); }
  }
  return out.slice(0, OWN_SEASON_PROBE_MAX);
}

function probeOwnSeasons(showId, seasonNumber, postInfo, deadline) {
  if (!Number.isInteger(seasonNumber) || seasonNumber < 1) return Promise.resolve(null);
  var raw = postInfo && postInfo.season_number;
  var currentNumber = raw == null || raw === '' ? NaN : Number(raw);
  if (Number.isInteger(currentNumber) && currentNumber === seasonNumber) return Promise.resolve(null);
  var ids = ownSeasonCandidates(postInfo && postInfo.current_season_id,
    Number.isInteger(currentNumber) ? currentNumber : null, seasonNumber);
  var checked = 0;
  var seen = Object.create(null);
  function wave(start) {
    var batch = ids.slice(start, start + OWN_SEASON_PROBE_WAVE).filter(function (id) { return !seen[id]; });
    if (!batch.length) return start < ids.length ? wave(start + OWN_SEASON_PROBE_WAVE) : Promise.resolve(null);
    try { ensureBudget(deadline - 8000, 'own season probe'); } catch (e) { return Promise.resolve(null); }
    checked += batch.length;
    var anchors = [];
    return Promise.all(batch.map(function (id) {
      seen[id] = true;
      return getDetails(showId, id, deadline).then(function (sd) {
        var info = sd && sd.post_info || {};
        if (String(info.current_season_id) !== String(id)) return null;
        var n = info.season_number;
        if (n == null || n === '') return null;
        if (Number(n) === seasonNumber) return id;
        // Another season of the same show: its neighbours are better guesses.
        anchors.push(id + (seasonNumber - Number(n)));
        return null;
      }).catch(function () { return null; });
    })).then(function (hits) {
      var hit = hits.filter(Boolean)[0] || null;
      if (hit) return hit;
      var next = start + OWN_SEASON_PROBE_WAVE;
      if (anchors.length && checked < OWN_SEASON_PROBE_MAX) {
        var front = [];
        anchors.forEach(function (a) { [a, a + 1, a - 1].forEach(function (id) { if (id > 0 && !seen[id] && front.indexOf(id) === -1) front.push(id); }); });
        ids = ids.slice(0, next).concat(front, ids.slice(next).filter(function (id) { return front.indexOf(id) === -1; }))
          .slice(0, next + OWN_SEASON_PROBE_MAX - checked);
      }
      return wave(next);
    });
  }
  return wave(0).then(function (hit) {
    console.log('[OWN SEASONS]', 'show:', showId, 'season:', seasonNumber, 'checked:', checked, 'seasonId:', hit);
    return hit;
  });
}

// Season ids from the library cross-reference, verified one by one with
// CinemaBox: /shows/dynamic/{show}?season_id={id} answers with that season's
// number when the id belongs to the show.
var LIBRARY_SEASON_PROBE_MAX = 40;
// Season list of a show the plugin reached without an IMDb/TMDB xref (title
// opened from CinemaBox Library itself, or found by name search). Asked only
// when CinemaBox hides the wanted season, so normal plays cost nothing extra.
function loadLibrarySeasons(showId, deadline) {
  var show = Number(showId);
  if (Array.isArray(librarySeasonsByShow[show])) return Promise.resolve(librarySeasonsByShow[show]);
  if (!(show > 0) || typeof fetch !== 'function') return Promise.resolve(null);
  var wait = Math.min(LIBRARY_XREF_TIMEOUT_MS, Math.max(0, (deadline || Infinity) - Date.now() - 2000));
  if (!(wait > 0)) return Promise.resolve(null);
  var timer = null;
  var timeout = new Promise(function (resolve) {
    if (typeof setTimeout === 'function') timer = setTimeout(function () { resolve(null); }, wait);
  });
  var load = new Promise(function (resolve) { resolve(fetch(LIBRARY_XREF_URL + 'cbx/' + show + '.json')); }).then(function (res) {
    if (!res || !res.ok) return null;
    return res.json().then(function (body) {
      if (!body || !Array.isArray(body.seasons)) { librarySeasonsByShow[show] = []; return []; }
      librarySeasonsByShow[show] = body.seasons.map(Number).filter(function (n) { return Number.isInteger(n) && n > 0; });
      librarySeasonsReported[show] = body.reported === true;
      return librarySeasonsByShow[show];
    });
  }).catch(function () { return null; });
  return Promise.race([load, timeout]).then(function (list) {
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
    return list;
  });
}

function findLibrarySeasonId(showId, seasonNumber, currentSeasonId, deadline) {
  if (!Number.isInteger(seasonNumber)) return Promise.resolve(null);
  return loadLibrarySeasons(showId, deadline).then(function () {
    return probeLibrarySeasons(showId, seasonNumber, currentSeasonId, deadline);
  });
}

function probeLibrarySeasons(showId, seasonNumber, currentSeasonId, deadline) {
  var known = librarySeasonsByShow[Number(showId)];
  if (!Array.isArray(known) || !known.length) return Promise.resolve(null);
  var ids = known.filter(function (id) { return String(id) !== String(currentSeasonId || ''); })
    .slice(0, LIBRARY_SEASON_PROBE_MAX);
  if (!ids.length) return Promise.resolve(null);
  try { ensureBudget(deadline, 'library seasons'); } catch (e) { return Promise.resolve(null); }
  return Promise.all(ids.map(function (id) {
    return getDetails(showId, id, deadline).then(function (sd) {
      var info = sd && sd.post_info || {};
      if (String(info.current_season_id) !== String(id)) return null;
      var raw = info.season_number;
      return raw != null && raw !== '' && Number(raw) === seasonNumber ? id : null;
    }).catch(function () { return null; });
  })).then(function (hits) {
    var hit = hits.filter(Boolean)[0] || null;
    console.log('[LIBRARY SEASONS]', 'show:', showId, 'season:', seasonNumber, 'checked:', ids.length, 'seasonId:', hit);
    return hit;
  });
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
function streamInfoLabel(video) {
  if (!video || typeof video !== 'object') return '';
  function firstText(keys) {
    for (var i = 0; i < keys.length; i++) {
      var value = video[keys[i]];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 32);
    }
    return '';
  }
  var parts = [];
  var audio = firstText(['audioLanguage', 'audio_language', 'audioLang', 'audio_lang']);
  var subtitles = firstText(['subtitleLanguage', 'subtitle_language', 'subtitlesLanguage', 'subtitles_language']);
  var videoCodec = firstText(['videoCodec', 'video_codec', 'codec']);
  var audioCodec = firstText(['audioCodec', 'audio_codec']);
  if (audio) parts.push('Audio ' + audio);
  if (subtitles) parts.push('Subs ' + subtitles);
  if (videoCodec) parts.push(videoCodec);
  if (audioCodec) parts.push(audioCodec);
  var size = Number(video.sizeBytes || video.size_bytes || video.fileSizeBytes);
  if (Number.isFinite(size) && size > 0) {
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var amount = size;
    var unit = 0;
    while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
    parts.push((unit === 0 ? String(Math.round(amount)) : amount.toFixed(1)) + ' ' + units[unit]);
  }
  var bitrate = Number(video.bitrate || video.bit_rate);
  if (Number.isFinite(bitrate) && bitrate > 0) {
    parts.push((bitrate >= 1000000 ? (bitrate / 1000000).toFixed(1) + ' Mbps' :
      (bitrate >= 1000 ? Math.round(bitrate / 1000) + ' kbps' : bitrate + ' bps')));
  }
  return parts.length ? ' [' + parts.join(' · ') + ']' : '';
}

function buildStream(video, displayTitle) {
  if (!video || !validateStreamUrl(video.url)) return null;
  var quality = videoQuality(video);
  var streamLabel = 'CinemaBox (' + displayTitle + ')' + streamInfoLabel(video);
  var output = {
    name: streamLabel,
    title: streamLabel,
    url: video.url,
    quality: quality
  };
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
  }) : Promise.resolve().then(function () {
    // Only CinemaBox ids are played. getStreams turns IMDb / TMDB ids into
    // CinemaBox ids with the ID map; nothing is matched by title.
    diagnostic('id_map', 'NOT_A_CINEMABOX_ID', type, id);
    return null;
  });

  return resolveShow.then(function (found) {
    if (!found) {
      diagnostic('resolve', 'NO_CINEMABOX_TITLE', type, id);
      return null;
    }
    console.log('[RESOLVED SHOW]', 'id:', found.id, 'title:', found.title || '', 'direct:', Boolean(found.direct));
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
        var videoUrl = video && (video.url || video.file || video.src);
        var validUrl = validateStreamUrl(videoUrl);
        var quality = videoQuality(video);
        var urlText = typeof videoUrl === 'string' ? videoUrl.split('?')[0].split('#')[0] : '';
        var extensionMatch = urlText.match(/\.([a-z0-9]{2,5})$/i);
        var nestedKeys = {};
        ['source', 'sources', 'files', 'streams', 'qualities', 'variants', 'playlist', 'hls', 'dash'].forEach(function (key) {
          var value = video && video[key];
          if (value && typeof value === 'object') nestedKeys[key] = Array.isArray(value) ? 'array:' + value.length : Object.keys(value).slice(0, 20);
          else if (typeof value === 'string') nestedKeys[key] = 'string';
        });
        console.log('[PLAYER VIDEO SHAPE]', JSON.stringify({
          index: index,
          keys: video && typeof video === 'object' ? Object.keys(video).slice(0, 40) : [],
          urlValid: validUrl,
          urlExtension: extensionMatch ? extensionMatch[1].toLowerCase() : 'unknown',
          quality: quality,
          nested: nestedKeys
        }));
      });
      uniqueStreamVideos(playerVideos).forEach(function (video) {
        var stream = buildStream(video, displayTitle);
        if (!stream) return;
        streams.push(stream);
        qualityCounts[stream.quality] = (qualityCounts[stream.quality] || 0) + 1;
      });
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

// Normalize catalog metadata from different Nuvio-compatible catalog addons.
// Catalog providers do not all use the same property names; keep the original
// payload intact and expose the common identifiers/title fields to the resolver.
function normalizeCatalogInput(input, mediaType, season, episode) {
  // Nuvio local scrapers call getStreams(tmdbId, mediaType, season, episode).
  // Object input is also accepted for hosts/adapters that pass full catalog meta.
  var source = input && typeof input === 'object'
    ? input
    : { tmdbId: input, mediaType: mediaType, season: season, episode: episode };
  var args = Object.assign({}, source);
  var meta = source.meta && typeof source.meta === 'object' ? Object.assign({}, source.meta) : {};
  // Some catalog adapters wrap the content type in their metadata object.
  var declaredType = source.mediaType || source.media_type || source.type ||
    source.contentType || source.content_type || meta.mediaType || meta.media_type || meta.type;
  if (declaredType != null && String(declaredType).trim()) {
    args.mediaType = String(declaredType).trim();
  }
  var idGroups = [
    source.ids, source.externalIds, source.external_ids,
    meta.ids, meta.externalIds, meta.external_ids,
    source.external_ids && source.external_ids.ids
  ];

  function firstValue(object, keys) {
    if (!object || typeof object !== 'object') return null;
    for (var i = 0; i < keys.length; i++) {
      var value = object[keys[i]];
      if (value != null && String(value).trim()) return value;
    }
    return null;
  }

  var imdb = firstValue(source, ['imdbId', 'imdb_id', 'imdb', 'imdbID']) ||
    firstValue(meta, ['imdbId', 'imdb_id', 'imdb', 'imdbID']);
  var tmdb = firstValue(source, ['tmdbId', 'tmdb_id', 'tmdb']) ||
    firstValue(meta, ['tmdbId', 'tmdb_id', 'tmdb']);
  var tvdb = firstValue(source, ['tvdbId', 'tvdb_id', 'tvdb']) ||
    firstValue(meta, ['tvdbId', 'tvdb_id', 'tvdb']);

  idGroups.forEach(function (group) {
    if (!group || typeof group !== 'object') return;
    imdb = imdb || firstValue(group, ['imdb', 'imdbId', 'imdb_id', 'imdbID']);
    tmdb = tmdb || firstValue(group, ['tmdb', 'tmdbId', 'tmdb_id']);
    tvdb = tvdb || firstValue(group, ['tvdb', 'tvdbId', 'tvdb_id']);
  });

  var rawId = String(
    source.id || source.videoId || source.video_id || source.contentId ||
    source.tmdbId || source.tmdb_id || meta.id || ''
  ).trim();

  // Catalogs commonly encode a series episode as {showId}:{season}:{episode}.
  var embeddedEpisode = /^(.*):(\d+):(\d+)$/i.exec(rawId);
  if (embeddedEpisode && /^(?:(?:imdb:)?tt\d{5,}|(?:tmdb:)?(?:(?:movie|tv|series):)?\d+|tvdb:\d+|cbx_\d+)$/i.test(embeddedEpisode[1])) {
    if (args.season == null) args.season = Number(embeddedEpisode[2]);
    if (args.episode == null) args.episode = Number(embeddedEpisode[3]);
    rawId = embeddedEpisode[1];
  } else {
    var animeEpisode = /^((?:kitsu|mal|anilist):\d+):(\d+)$/i.exec(rawId);
    if (animeEpisode) {
      if (args.episode == null) args.episode = Number(animeEpisode[2]);
      if (args.season == null) args.season = 1;
      args.animeSeason = args.season === 1;
      rawId = animeEpisode[1];
    }
  }

  // Accept common namespace spellings without assuming that every catalog
  // uses the same ID scheme.
  var imdbMatch = /^(?:imdb:)?(tt\d{5,})$/i.exec(rawId);
  var tmdbMatch = /^(?:tmdb:)?(?:(?:movie|tv|series):)?(\d+)$/i.exec(rawId);
  var tvdbMatch = /^tvdb:(\d+)$/i.exec(rawId);
  if (!imdb && imdbMatch) imdb = imdbMatch[1];
  if (!tmdb && tmdbMatch) tmdb = tmdbMatch[1];
  if (!tvdb && tvdbMatch) tvdb = tvdbMatch[1];

  if (imdb) {
    args.imdbId = String(imdb).replace(/^imdb:/i, '');
    args.imdb_id = args.imdb_id || args.imdbId;
  }
  if (tmdb) {
    args.tmdbId = String(tmdb).replace(/^tmdb:(?:movie|tv|series):/i, '').replace(/^tmdb:/i, '');
    args.tmdb_id = args.tmdb_id || args.tmdbId;
  }
  if (tvdb) {
    args.tvdbId = String(tvdb).replace(/^tvdb:/i, '');
    args.tvdb_id = args.tvdb_id || args.tvdbId;
  }

  // Some adapters provide episode coordinates inside the video object.
  var video = source.video && typeof source.video === 'object' ? source.video : {};
  if (args.season == null) args.season = firstValue(video, ['season', 'seasonNumber', 'season_number']);
  if (args.episode == null) args.episode = firstValue(video, ['episode', 'episodeNumber', 'episode_number']);
  if (args.season == null && source.season_number != null) args.season = source.season_number;
  if (args.episode == null && source.episode_number != null) args.episode = source.episode_number;

  var title = firstValue(source, ['title', 'name', 'originalTitle', 'original_title', 'original_name']) ||
    firstValue(meta, ['name', 'title', 'original_name', 'originalTitle', 'original_title']);
  var original = firstValue(source, ['originalTitle', 'original_title', 'original_name']) ||
    firstValue(meta, ['original_name', 'originalTitle', 'original_title', 'originalName']);
  var year = firstValue(source, ['year', 'releaseYear', 'releaseInfo', 'releaseInfoYear', 'release_date', 'releaseDate', 'first_air_date']) ||
    firstValue(meta, ['year', 'releaseInfo', 'releaseInfoYear', 'release_date', 'releaseDate', 'released', 'first_air_date']);
  if (title || original || year) {
    meta.name = meta.name || title || original;
    meta.title = meta.title || title || original;
    meta.original_name = meta.original_name || original || title;
    meta.year = meta.year || year || '';
    args.meta = meta;
  }
  return args;
}

function normalizeMediaType(value) {
  var raw = String(value || 'movie').trim().toLowerCase().replace(/[ -]+/g, '_');
  if (raw === 'movie' || raw === 'film' || raw === 'feature_film') return 'movie';
  if (raw === 'tv' || raw === 'show' || raw === 'series' ||
      raw === 'tvshow' || raw === 'tv_show' || raw === 'anime' ||
      raw === 'animated_series') return 'series';
  return raw;
}

function getStreamsForNuvio(input, mediaType, season, episode) {
  var requestStart = Date.now();
  var deadline = requestStart + PROVIDER_BUDGET_MS;
  return Promise.resolve().then(function () {
    var args = normalizeCatalogInput(input, mediaType, season, episode);

    requestHeadersByDeadline[deadline] = configureRequestHeaders(args);
    var rawType = String(args.mediaType || args.media_type || args.type || 'movie').toLowerCase();
    var oldType = normalizeMediaType(rawType);
    var rawId = String(args.tmdbId || args.contentId || args.id || '').trim().replace(/^imdb:/i, '');
    // Accept standard Nuvio/Stremio IDs (and CinemaBox Library cbx_ IDs) with
    // an embedded season:episode suffix.
    var embeddedEpisode = rawId.match(/^(tmdb:\d+|tt\d+|cbx_\d+):(\d+):(\d+)$/i);
    if (embeddedEpisode) {
      if (args.season == null) args.season = Number(embeddedEpisode[2]);
      if (args.episode == null) args.episode = Number(embeddedEpisode[3]);
      rawId = embeddedEpisode[1];
    }
    // tvdb:N:S:E, and anime ids with only an episode: kitsu:N:E / mal:N:E / anilist:N:E.
    var otherEpisode = rawId.match(/^(tvdb:\d+):(\d+):(\d+)$/i);
    if (otherEpisode) {
      if (args.season == null) args.season = Number(otherEpisode[2]);
      if (args.episode == null) args.episode = Number(otherEpisode[3]);
      rawId = otherEpisode[1];
    }
    var animeEpisode = rawId.match(/^((?:kitsu|mal|anilist):\d+):(\d+)$/i);
    if (animeEpisode) {
      if (args.episode == null) args.episode = Number(animeEpisode[2]);
      rawId = animeEpisode[1];
      args.animeSeason = args.season == null;
      if (args.season == null) args.season = 1;
    }
    if (/^(?:kitsu|mal|anilist):\d+$/i.test(rawId) && args.season == null && args.episode != null) {
      args.season = 1;
      args.animeSeason = true;
    }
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
      var id = imdbId || (/^cbx_\d+$/i.test(rawId) ? rawId.toLowerCase() : (/^tmdb:/i.test(rawId) ? rawId : 'tmdb:' + rawId));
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
        year: args.meta.year || args.meta.releaseInfo || args.meta.release_date || '',
        runtime: args.meta.runtime || ''
      } : null;
    if (!suppliedMeta && (args.title || args.name || args.originalTitle || args.original_name)) {
      suppliedMeta = {
        name: args.title || args.name || args.original_name || args.originalTitle,
        original_name: args.originalTitle || args.original_name || args.title || args.name,
        year: args.year || args.releaseDate || args.release_date || ''
      };
    }
    // Several CinemaBox copies of one title: the next copy when one has no streams.
    function runCopies(ids, skip) {
      var list = ids.filter(function (id) { return id !== skip; }).slice(0, 3);
      return list.reduce(function (prev, id, i) {
        return prev.then(function (streams) {
          if (streams && streams.length) return streams;
          if (i > 0 && deadline - Date.now() < 15000) return streams || [];
          if (i > 0) console.log('[NEXT COPY]', id);
          rawId = id;
          return run(null, suppliedMeta);
        });
      }, Promise.resolve(null)).then(function (streams) { return streams || []; });
    }
    function otherCopies(triedId) {
      if (deadline - Date.now() < 20000) return [];
      return resolveAllBySearch(candidates, oldType, suppliedMeta, deadline).then(function (ids) {
        return ids.some(function (id) { return id !== triedId; }) ? runCopies(ids, triedId) : [];
      });
    }
    if (/^cbx_\d+$/i.test(rawId)) return run(null, suppliedMeta);

    // Match by id only: the ID map (IMDb id, then TMDB id), then the live
    // library registry for titles linked after the last map export. A title is
    // never matched by its name.
    var candidates = [args.imdbId, args.imdb_id, rawId, args.tmdbId, args.tmdb_id,
      args.tvdbId ? 'tvdb:' + String(args.tvdbId).replace(/^tvdb:/i, '') : null,
      args.tvdb_id ? 'tvdb:' + String(args.tvdb_id).replace(/^tvdb:/i, '') : null]
      .map(function (v) { return v == null ? '' : String(v).trim().replace(/^imdb:/i, ''); })
      .filter(function (v, i, all) { return v && all.indexOf(v) === i; });
    return resolveMappedId(candidates, oldType, deadline).then(function (mapped) {
      if (mapped.id) {
        console.log('[ID MAP]', mapped.via, '->', mapped.id);
        rawId = mapped.id;
        return run(null, suppliedMeta).then(function (streams) { return streams.length ? streams : otherCopies(mapped.id); });
      }
      return resolveLibraryId(candidates, oldType, deadline).then(function (libraryId) {
        if (libraryId) {
          console.log('[LIBRARY XREF]', candidates.join(','), '->', libraryId);
          rawId = libraryId;
          return run(null, suppliedMeta).then(function (streams) { return streams.length ? streams : otherCopies(libraryId); });
        }
        return resolveAllBySearch(candidates, oldType, suppliedMeta, deadline).then(function (ids) {
          if (ids.length) {
            console.log('[NAME SEARCH]', candidates.join(','), '->', ids.join(','));
            // Anime ids name one season ("... Season 2"): use it when the app sent none.
            if (args.animeSeason && ids.season) args.season = ids.season;
            return runCopies(ids);
          }
          diagnostic('id_map', mapped.reachable ? 'NOT_ON_CINEMABOX' : 'ID_MAP_UNAVAILABLE', oldType, candidates.join(','));
          console.log('[SKIP STREAMS]', 'reason: id-not-in-map', 'ids:', candidates.join(','));
          return [];
        });
      });
    });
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
