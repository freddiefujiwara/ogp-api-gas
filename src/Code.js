import { decodeBody_, headerCharset_, parseOgData_, truncatePairSafe_ } from './htmlMetadata.js';
export { decodeBody_, headerCharset_, parseOgData_, truncatePairSafe_ };
export { OG_DESCRIPTION_LIMIT, OG_SCAN_LIMIT, decodeHtmlEntities_, normalizeCharset_, resolveUrl_, sniffCharset_ } from './htmlMetadata.js';

/**
 * ogp-api-gas: a small OGP lookup service shared by the sites.
 *
 * - GET ?url=<url> returns { url, title, image, description } as JSON.
 *   OG data is referenced by URL (never copied), cached for 6 hours in
 *   CacheService, and fetched in parallel batches under a time budget,
 *   so a slow or hanging host can never stall a caller for long.
 * - warmOgCache() (run every 6 hours by a time trigger) scans the Docs
 *   in the folders listed in the WARM_FOLDER_IDS script property and
 *   pre-resolves every standalone link, keeping the cache warm so
 *   callers such as blog-gas almost always hit the cache.
 * - URLs that appear in the user's own List of stuff data (the
 *   LIST_DATA_URL script property, list-of-stuff-gas) are answered
 *   from that data before any page is fetched: the sheet already
 *   carries the title and image, and the card description is built
 *   from the price, unit count and the user's own comment. That data
 *   is the user's own record (already public on /list-of-stuff), and
 *   images are still only referenced by URL, never copied.
 * - Page bodies are decoded with the charset the page itself declares
 *   (HTTP header first, then the meta tag). Rakuten Ichiba pages are
 *   Shift_JIS while their headers do not say so, and the default
 *   UrlFetch text decoding garbles them (verified 2026-11-06).
 */
export const OG_CACHE_TTL = 21600; // 6 hours: the CacheService maximum
export const OG_FAILURE_CACHE_TTL = 600;
export const OG_FETCH_BATCH_SIZE = 20;
export const OG_API_BUDGET_MS = 40000;
export const OG_WARM_BUDGET_MS = 300000; // stay under the 6-minute trigger cap
export const OG_POST_MAX_URLS = 100;
export const LIST_DATA_CACHE_KEY = 'list-data:map:v2';
export const LIST_DATA_CACHE_TTL = 3600; // list data changes rarely; 1 hour is plenty
// Card descriptions stay glanceable: the property remainder of a
// shop title can run to hundreds of characters, so it is capped.
export const LIST_PROPS_LIMIT = 90;
// Same placeholder the List of stuff front-end uses for items whose
// image is missing, so list cards never render imageless.
export const LIST_FALLBACK_IMAGE = 'https://tshop.r10s.jp/rukusu/cabinet/images/junbi.jpg';

export const log_ = (msg) => {
  console.log(msg);
};

export const json_ = (obj) => ContentService
  .createTextOutput(JSON.stringify(obj))
  .setMimeType(ContentService.MimeType.JSON);

export const jsonError_ = (error) => json_({ error });

// --- UrlFetch consumption metering ---
// Counts UrlFetchApp calls per Pacific-Time day (the daily UrlFetch
// quota resets at midnight Pacific Time) in script properties under
// urlfetch_count_YYYY-MM-DD, keeping the most recent 14 days. Read
// back via action=urlfetch_stats. Metering is best-effort: a failure
// here must never break the main flow, and it uses no UrlFetch itself.
export const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';

export const urlFetchPacificDate_ = (nowMs) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const byType = {};
  parts.forEach((part) => { byType[part.type] = part.value; });
  return `${byType.year}-${byType.month}-${byType.day}`;
};

// Counts are buffered in execution memory and written to script
// properties only on flush: when 50 or more are pending, when the
// next fetch happens 10+ seconds after the first pending count and
// 20 or more are pending, when stats are read (any pending count),
// and at the exit of the main entry points (doGet/doPost and the
// main triggers) when 20 or more are pending. Below 20 pending at
// exit (or on the 10-second check) the counts are discarded without
// touching properties, so a one-fetch execution does no property
// read/write at all. Metering is therefore best-effort and
// under-counts small executions; it must never break the main flow.
// A flush is one getProperty + one setProperty per pending day
// (normally one day), held under the script lock so concurrent
// executions cannot overwrite each other's increments.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSinceMs_ = 0;
let urlFetchPrunedDate_ = '';

const URLFETCH_FLUSH_MIN_PENDING_ = 20;

const discardUrlFetchPending_ = () => {
  urlFetchPending_ = {};
  urlFetchPendingTotal_ = 0;
  urlFetchPendingSinceMs_ = 0;
};

export const flushUrlFetchCount_ = () => {
  let lock = null;
  let lockAcquired = false;
  try {
    if (!urlFetchPendingTotal_) return true;
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return false;
    // Serialize the get+set below under the script lock so concurrent
    // executions cannot read the same current value and overwrite
    // each other's increments. If this execution already holds the
    // script lock, the flush is already serialized and must not
    // release the outer lock. If the lock cannot be obtained
    // quickly, discard the pending counts (best-effort under-count)
    // rather than block the main flow or write unlocked. Where
    // LockService is unavailable (tests, other environments), flush
    // without it instead of breaking.
    try {
      if (typeof LockService !== 'undefined' && LockService && LockService.getScriptLock) {
        lock = LockService.getScriptLock();
      }
    } catch (err) { lock = null; }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let obtained = false;
        try { obtained = lock.tryLock(1000); } catch (err) { obtained = false; }
        if (!obtained) {
          discardUrlFetchPending_();
          return false;
        }
        lockAcquired = true;
      }
    }
    const properties = PropertiesService.getScriptProperties();
    Object.keys(urlFetchPending_).sort().forEach((date) => {
      const key = 'urlfetch_count_' + date;
      const current = parseInt(properties.getProperty(key) || '0', 10);
      properties.setProperty(key, String((Number.isNaN(current) ? 0 : current) + urlFetchPending_[date]));
      urlFetchPendingTotal_ -= urlFetchPending_[date];
      delete urlFetchPending_[date];
    });
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = 0;
    // Prune keys older than the most recent 14 days (today + 13),
    // at most once per Pacific day per execution.
    const today = urlFetchPacificDate_(Date.now());
    if (urlFetchPrunedDate_ !== today && properties.getProperties && properties.deleteProperty) {
      urlFetchPrunedDate_ = today;
      const cutoffMs = Date.parse(`${today}T00:00:00Z`) - 13 * 24 * 60 * 60 * 1000;
      Object.keys(properties.getProperties() || {}).forEach((k) => {
        const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
        if (match && Date.parse(`${match[1]}T00:00:00Z`) < cutoffMs) {
          properties.deleteProperty(k);
        }
      });
    }
    return !urlFetchPendingTotal_;
  } catch (err) { /* metering must never break the main flow */ return false; } finally {
    if (lockAcquired && lock && typeof lock.releaseLock === 'function') {
      try { lock.releaseLock(); } catch (err) { /* ignore */ }
    }
  }
};

// Entry-point exit flush: only write properties when at least 20
// counts are pending. Smaller pending counts are discarded, so a
// one-fetch execution does no property read/write at all; metering
// is best-effort and under-counts such small executions.
export const flushUrlFetchCountAtExit_ = () => {
  if (urlFetchPendingTotal_ < URLFETCH_FLUSH_MIN_PENDING_) {
    discardUrlFetchPending_();
    return true;
  }
  return flushUrlFetchCount_();
};

export const meterUrlFetch_ = (count) => {
  try {
    const n = Math.floor(Number(count));
    if (!Number.isFinite(n) || n < 1) return;
    const nowMs = Date.now();
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_ && urlFetchPendingSinceMs_
      && nowMs - urlFetchPendingSinceMs_ >= 10000
      && !flushUrlFetchCount_()) {
      // Back off after a failed flush instead of retrying the
      // property write on every following fetch.
      urlFetchPendingSinceMs_ = nowMs;
    }
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = nowMs;
    const date = urlFetchPacificDate_(nowMs);
    urlFetchPending_[date] = (urlFetchPending_[date] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= 50) flushUrlFetchCount_();
  } catch (err) { /* metering must never break the main flow */ }
};

export const urlFetchStats_ = () => {
  flushUrlFetchCount_();
  const counts = {};
  try {
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return counts;
    const all = PropertiesService.getScriptProperties().getProperties() || {};
    Object.keys(all).sort().forEach((k) => {
      const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
      if (match) {
        const n = parseInt(all[k], 10);
        counts[match[1]] = Number.isNaN(n) ? 0 : n;
      }
    });
  } catch (err) { /* return whatever was collected */ }
  return counts;
};

// This app has no user authentication of its own, so the stats
// action is gated by a dedicated script-property token instead and
// fails closed while the property is unset: only a caller holding
// URLFETCH_STATS_TOKEN (the owner / their collector) can read counts.
export const URLFETCH_STATS_TOKEN_PROPERTY_ = 'URLFETCH_STATS_TOKEN';

export const hasValidUrlFetchStatsToken_ = (provided) => {
  try {
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return false;
    const expected = PropertiesService.getScriptProperties()
      .getProperty(URLFETCH_STATS_TOKEN_PROPERTY_);
    return Boolean(expected) && typeof provided === 'string' && provided === expected;
  } catch (err) { return false; }
};

export const fetchMetered_ = (...args) => {
  meterUrlFetch_(1);
  return UrlFetchApp.fetch(...args);
};

export const fetchAllMetered_ = (requests) => {
  // fetchAll consumes one UrlFetch quota unit per request.
  meterUrlFetch_(Array.isArray(requests) ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
};

/** -----------------------------
 *  OG data resolution (cache + batched fetch)
 *  ----------------------------- */
export const ogCacheKey_ = (url) => {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, Utilities.newBlob(url).getBytes())
    .map((b) => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
  // v2: card titles/descriptions changed shape (short product name,
  // price + properties), so entries written by the old shape — some
  // still carrying item comments in the description — are abandoned
  // rather than served until their TTL runs out.
  return `og:v2:${digest}`;
};

/** -----------------------------
 *  List of stuff data source: the user's own possessions list,
 *  served as JSON by list-of-stuff-gas (LIST_DATA_URL property).
 *  ----------------------------- */
// Boundary coercion for values that arrive from outside this app
// (the list feed's JSON, POST bodies): scalars read as they did
// through String()/Number(), anything else reads as empty / NaN.
// A bare String() throws on values whose toString is not a function
// (producible from JSON), and a bare Number() invents values from
// booleans and arrays (true -> 1, [500] -> 500).
export const outsideText_ = (v) => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
};

export const outsideNumber_ = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim()) return Number(v);
  return NaN;
};

export const listDataDescription_ = (item) => {
  // Price plus the title's property remainder (model number, size,
  // compatibility...), as prepared by list-of-stuff-gas's splitTitle.
  // The item's comment is never included: the article generator
  // prints it as text below the card, and a card description is the
  // wrong place for it.
  const parts = [];
  const price = outsideNumber_(item && item.price);
  if (price > 0) {
    let head = `¥${price.toLocaleString('ja-JP')}`;
    const unit = outsideNumber_(item && item.unit);
    if (unit > 1) head += ` ×${unit}`;
    parts.push(head);
  }
  const props = outsideText_(item && item.props).trim();
  if (props) {
    parts.push(
      props.length > LIST_PROPS_LIMIT ? `${truncatePairSafe_(props, LIST_PROPS_LIMIT)}…` : props
    );
  }
  return parts.join(' ');
};

export const fetchListDataMap_ = () => {
  const base = PropertiesService.getScriptProperties().getProperty('LIST_DATA_URL');
  if (!base) return null;
  const cache = CacheService.getScriptCache();
  try {
    const raw = cache.get(LIST_DATA_CACHE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) { /* fall through and fetch */ }
  const res = fetchMetered_(base, { muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) throw new Error(`List data returned ${code}`);
  const items = JSON.parse(res.getContentText());
  const map = {};
  (Array.isArray(items) ? items : []).forEach((item) => {
    if (!item || !item.url || !item.title) return;
    const url = outsideText_(item.url);
    const title = outsideText_(item.title);
    if (!url || !title) return;
    map[url] = {
      title: outsideText_(item.shortTitle || item.title),
      image: outsideText_(item.image || '') || LIST_FALLBACK_IMAGE,
      description: listDataDescription_(item),
    };
  });
  try {
    cache.put(LIST_DATA_CACHE_KEY, JSON.stringify(map), LIST_DATA_CACHE_TTL);
  } catch (e) { /* map can exceed the cache value limit; use it uncached */ }
  return map;
};

export const resolveOgData_ = (urls, budgetMs = OG_API_BUDGET_MS) => {
  const result = {};
  try {
    if (!urls.length) return result;
    const cache = CacheService.getScriptCache();
    const keys = urls.map(ogCacheKey_);
    const cached = cache.getAll(keys) || {};
    const misses = [];
    urls.forEach((url, idx) => {
      const raw = cached[keys[idx]];
      if (raw) {
        try {
          result[url] = JSON.parse(raw);
          return;
        } catch (e) { /* fall through and refetch */ }
      }
      misses.push(url);
    });
    if (!misses.length) return result;

    // Fetch in batches under an overall time budget. One fetchAll over
    // every miss makes the caller hostage to the slowest or hanging
    // host, and when a giant batch throws, the per-URL fallback turns
    // serial (hundreds of links then blow the execution limit — seen
    // 2026-11-06 with a 203-link article). Batching contains a failure
    // to its batch; once the budget is spent the rest are
    // failure-cached without fetching, so this always finishes.
    const deadline = Date.now() + budgetMs;
    const storeResult_ = (url, data) => {
      if (data && (data.title || data.image)) {
        result[url] = data;
        try { cache.put(ogCacheKey_(url), JSON.stringify(data), OG_CACHE_TTL); } catch (e) { /* ignore */ }
      } else {
        // No usable OG data (or the fetch failed / was skipped):
        // remember briefly so repeated lookups do not refetch at once.
        try { cache.put(ogCacheKey_(url), JSON.stringify({}), OG_FAILURE_CACHE_TTL); } catch (e) { /* ignore */ }
      }
    };
    // The user's own List of stuff data answers first: exact URL
    // matches resolve instantly, with no page fetch at all. Anything
    // not in the list falls through to the batched page fetch below.
    let fetchMisses = misses;
    try {
      const listMap = fetchListDataMap_();
      if (listMap) {
        fetchMisses = [];
        misses.forEach((url) => {
          let d = listMap[url];
          if (!d) {
            // Article URLs are percent-encoded, while the map is keyed
            // by the raw sheet URLs — try the decoded form too.
            try { d = listMap[decodeURIComponent(url)]; } catch (e) { /* keep undefined */ }
          }
          if (d && (d.title || d.image)) {
            storeResult_(url, d);
          } else {
            fetchMisses.push(url);
          }
        });
        if (!fetchMisses.length) return result;
      }
    } catch (e) {
      log_(`List data lookup failed: ${e.message}`);
      fetchMisses = misses;
    }
    for (let b = 0; b < fetchMisses.length; b += OG_FETCH_BATCH_SIZE) {
      const batch = fetchMisses.slice(b, b + OG_FETCH_BATCH_SIZE);
      if (Date.now() > deadline) {
        log_(`OG resolve budget exceeded: skipping ${batch.length} URL(s)`);
        batch.forEach((url) => storeResult_(url, null));
        continue;
      }
      const requests = batch.map((url) => ({
        url,
        headers: {
          Range: 'bytes=0-65535',
          'User-Agent': 'Mozilla/5.0 (compatible; ogp-api link-card)',
        },
        muteHttpExceptions: true,
        followRedirects: true,
      }));
      let responses = [];
      try {
        responses = fetchAllMetered_(requests) || [];
      } catch (e) {
        // One unreachable URL can make the whole batch throw. Fall
        // back to per-URL fetches for this batch only, still budgeted.
        log_(`OG fetchAll failed: ${e.message}`);
        responses = requests.map((req) => {
          if (Date.now() > deadline) return null;
          try {
            return fetchMetered_(req.url, req);
          } catch (fetchError) {
            log_(`OG fetch failed: ${req.url} (${fetchError.message})`);
            return null;
          }
        });
      }
      batch.forEach((url, i) => {
        let data = null;
        try {
          const res = responses[i];
          if (res && res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
            data = parseOgData_(decodeBody_(res.getBlob(), headerCharset_(res)), url);
            if (data && !data.title && !data.image) log_(`OG no data: ${url}`);
          } else if (res) {
            log_(`OG fetch status ${res.getResponseCode()}: ${url}`);
          }
        } catch (e) {
          data = null;
        }
        storeResult_(url, data);
      });
    }
    return result;
  } catch (e) {
    log_(`OG resolve failed: ${e.message}`);
    return result;
  }
};

/** -----------------------------
 *  Cache warming: scan the configured folders' Docs for standalone
 *  links and resolve them all, every 6 hours (the cache TTL).
 *  ----------------------------- */
/**
 * The warmer reads Docs through the Docs web export endpoint
 * (docs.google.com/document/d/<id>/export?format=txt), called with
 * the script's own OAuth token. That endpoint is served by the
 * Docs app itself, not by the Docs API, so it works under
 * drive.readonly without any API enablement. The alternatives do
 * not work for this project (all verified 2026-11-07 on staging):
 * DocumentApp.openById demands the full documents scope; the Docs
 * API REST endpoints return 403 because the API is not enabled in
 * the project's Cloud project; and Drive's File.getAs refuses the
 * conversion for Google Docs in both text/html and text/plain.
 * Plain text loses link targets whose anchor text differs from the
 * URL — but those are not standalone links anyway. A paragraph that
 * is just a URL (linked or not) exports as a line holding exactly
 * that URL, which is precisely what the warmer needs.
 */
export const collectDocUrlsFromText_ = (text) => {
  const urls = [];
  String(text || '').split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (/^https?:\/\/\S+$/.test(trimmed) && !urls.includes(trimmed)) urls.push(trimmed);
  });
  return urls;
};

export const fetchDocumentText_ = (file) => {
  const res = fetchMetered_(
    `https://docs.google.com/document/d/${encodeURIComponent(file.getId())}/export?format=txt`,
    {
      headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` },
      muteHttpExceptions: true,
    },
  );
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) throw new Error(`Doc export returned ${code} for doc ${file.getId()}`);
  return res.getContentText();
};

export const warmFolderIds_ = () => {
  const raw = PropertiesService.getScriptProperties().getProperty('WARM_FOLDER_IDS') || '';
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
};

export const collectWarmUrls_ = () => {
  const urls = [];
  warmFolderIds_().forEach((folderId) => {
    const files = DriveApp.getFolderById(folderId).getFilesByType(MimeType.GOOGLE_DOCS);
    while (files.hasNext()) {
      const file = files.next();
      try {
        collectDocUrlsFromText_(fetchDocumentText_(file)).forEach((url) => {
          if (!urls.includes(url)) urls.push(url);
        });
      } catch (e) {
        log_(`Warm scan failed for doc ${file.getId()}: ${e.message}`);
      }
    }
  });
  return urls;
};

export const warmOgCache = () => {
  try {
    const urls = collectWarmUrls_();
    log_(`Warm targets: ${urls.length}`);
    const resolved = resolveOgData_(urls, OG_WARM_BUDGET_MS);
    log_(`Warm resolved: ${Object.keys(resolved).length}/${urls.length}`);
  } finally {
    flushUrlFetchCountAtExit_();
  }
};

export const setupWarmTrigger = () => {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach((t) => {
    if (t.getHandlerFunction() === 'warmOgCache') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('warmOgCache').timeBased().everyHours(6).create();
  log_('Warm trigger installed (every 6 hours)');
};

/** -----------------------------
 *  Web API: GET ?url=<url>  or  GET ?urls=<url>|<url>|...
 *  ----------------------------- */
const doGetInner_ = (e) => {
  const params = (e && e.parameter) || {};
  if (params.action === 'urlfetch_stats') {
    if (!hasValidUrlFetchStatsToken_(params.token)) {
      return json_({ ok: false, status: 401, error: 'unauthorized' });
    }
    return json_({ ok: true, counts: urlFetchStats_() });
  }
  if (params.urls) {
    const urls = [...new Set(String(params.urls).split('|').map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(0, OG_POST_MAX_URLS);
    if (!urls.length) return jsonError_('urls parameter is required');
    const data = resolveOgData_(urls);
    const results = {};
    Object.keys(data).forEach((url) => {
      const d = data[url];
      if (d && (d.title || d.image)) {
        results[url] = { title: d.title || '', image: d.image || '', description: d.description || '' };
      }
    });
    return json_({ results });
  }
  const url = String(params.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return jsonError_('url parameter is required');
  const data = resolveOgData_([url])[url] || {};
  return json_({ url, title: data.title || '', image: data.image || '', description: data.description || '' });
};

export const doGet = (e) => {
  try {
    return doGetInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
};

/**
 * Batch lookup for callers converting documents with many links:
 * POST a JSON body { "urls": ["https://...", ...] } and get back
 * { "results": { url: { title, image, description } } }.
 * One HTTP round trip per batch keeps GAS-to-GAS overhead low, and
 * URLs with no usable OG data are simply absent from the results.
 */
export const doPost = (e) => {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'urlfetch_stats') {
      if (!hasValidUrlFetchStatsToken_(body.token)) {
        return json_({ ok: false, status: 401, error: 'unauthorized' });
      }
      return json_({ ok: true, counts: urlFetchStats_() });
    }
    const urls = (Array.isArray(body.urls) ? body.urls : [])
      .map((u) => outsideText_(u).trim())
      .filter((u) => /^https?:\/\//i.test(u));
    if (!urls.length) return jsonError_('urls array is required');
    const data = resolveOgData_([...new Set(urls)].slice(0, OG_POST_MAX_URLS));
    const results = {};
    Object.keys(data).forEach((url) => {
      const d = data[url];
      if (d && (d.title || d.image)) {
        results[url] = { title: d.title || '', image: d.image || '', description: d.description || '' };
      }
    });
    return json_({ results });
  } catch (err) {
    return jsonError_(`invalid request: ${err.message}`);
  } finally {
    flushUrlFetchCountAtExit_();
  }
};
