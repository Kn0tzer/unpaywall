'use strict';

// Paper lookup for the public unpaywall app. Unpaywall's own API was
// retired on 2026-09-18; OpenAlex is its successor from the same team and
// serves the same data. This module identifies the paper across several
// title indexes, gathers every open copy it can find from aggregator APIs,
// verifies PDF links by fetching them, and falls back to an optional
// server-side Cloudflare solver for links this server is bot-walled on. When a paper is closed it assembles author contacts from
// published metadata and from any copy it can actually read. Links that
// cannot be verified are still returned, labelled unverified.
//
// Addresses are tagged `verified` when a source publishes them as metadata,
// and `likely` when they were guessed or parsed out of a PDF. The UI shows
// likely addresses only as "Unverified" and always offers a search link.

const pdfParse = require('pdf-parse');

const OPENALEX = 'https://api.openalex.org/works';
const CROSSREF = 'https://api.crossref.org/works';
const ORCID = 'https://pub.orcid.org/v3.0';
const EUROPEPMC = 'https://www.ebi.ac.uk/europepmc/webservices/rest';
const S2 = 'https://api.semanticscholar.org/graph/v1';
const ARXIV = 'https://export.arxiv.org/api/query';
const OPENAIRE = 'https://api.openaire.eu/search/publications';
const UNPAYWALL_V2 = 'https://api.unpaywall.org/v2';
const ROR = 'https://api.ror.org/organizations';
const CORE_API = 'https://api.core.ac.uk/v3/search/works';
const DOAJ_API = 'https://doaj.org/api/search/articles';
const FATCAT_API = 'https://api.fatcat.wiki/v0/release/lookup';
const BASE_API = 'https://api.base-search.net/cgi-bin/BaseHttpSearchInterface.fcgi';

// Contact address for upstream polite pools (OpenAlex, Crossref). Set
// UNPAYWALL_EMAIL in the deployment env to a real monitored inbox.
const CONTACT_EMAIL = process.env.UNPAYWALL_EMAIL || 'you@example.org';
const S2_KEY = process.env.SEMANTIC_SCHOLAR_API_KEY || '';
const OPENALEX_KEY = process.env.OPENALEX_API_KEY || '';
// CORE works keyless at low volume (100/day); a free personal key raises it.
// BASE needs an approved key and a registered server IP; dormant until set.
const CORE_KEY = process.env.CORE_API_KEY || '';
const BASE_KEY = process.env.BASE_API_KEY || '';
// Optional server-side Cloudflare solver (FlareSolverr). Empty means disabled.
const FLARESOLVERR_URL = (process.env.FLARESOLVERR_URL || '').replace(/\/$/, '');
const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TIMEOUT_MS = 6000;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX = 200;
const MAX_VERIFIED_SOURCES = 12;
const MAX_OA_SOURCES = 30;
const MAX_EMAILS = 3;

// Every URL starts as an unverified candidate. Only verifyPdfUrl() may
// promote one to `pdf`; URL shape is never evidence of a PDF.
const VERIFY_TIMEOUT_MS = 5000;
const VERIFY_MAX_BYTES = 64 * 1024; // hard cap if a server ignores Range
const VERIFY_RANGE = 'bytes=0-2047';
const VERIFY_CONCURRENCY = 8;
const MAX_VERIFY_CANDIDATES = 40;
// One good PDF is enough; a couple give redundancy. Stop probing distant
// candidates once we have them instead of waiting on every slow repository.
const VERIFY_STOP_AFTER = 6;
const VERIFY_CACHE_TTL_MS = 15 * 60 * 1000;
const VERIFY_CACHE_MAX = 300;
const DOWNLOAD_TIMEOUT_MS = 12000;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;

const _progress = new Map();

// Short-lived, human-readable status for the UI progress bar.
function setProgress(id, text) {
  if (!id) return;
  _progress.set(id, { text: String(text), at: Date.now() });
}

function getProgress(id) {
  for (const [key, value] of _progress) {
    if (Date.now() - value.at > 5 * 60 * 1000) _progress.delete(key);
  }
  return id ? _progress.get(id) : null;
}

function cacheKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Small TTL cache with oldest-first eviction. Used for search results and
// URL verifications; both need expiry and a size cap, nothing more.
function makeTtlCache(maxEntries, ttlMs) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit || Date.now() - hit.at > ttlMs) return null;
      return hit.value;
    },
    set(key, value) {
      if (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, { at: Date.now(), value });
    },
  };
}

const _cache = makeTtlCache(CACHE_MAX, CACHE_TTL_MS);
const _verifyCache = makeTtlCache(VERIFY_CACHE_MAX, VERIFY_CACHE_TTL_MS);

// Fetch with a hard timeout. Callers decide what a failure means; this only
// guarantees no request hangs past `timeoutMs`.
async function timedFetch(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

let _openalexKeyRejected = false;

async function request(url, options = {}) {
  const timeoutMs = options.timeoutMs || TIMEOUT_MS;
  let target = url;
  const useKey = OPENALEX_KEY && !_openalexKeyRejected &&
    /^https:\/\/api\.openalex\.org\//i.test(target);
  if (useKey) {
    const u = new URL(target);
    u.searchParams.set('api_key', OPENALEX_KEY);
    target = u.href;
  }
  const headers = {
    'User-Agent': options.browser
      ? BROWSER_UA
      : `unpaywall-wrapper/1.0 (mailto:${CONTACT_EMAIL})`,
    ...(options.headers || {}),
  };
  async function fetchOnce(currentTarget) {
    return timedFetch(currentTarget, { headers }, timeoutMs);
  }

  let response = await fetchOnce(target);
  // A key can be pending activation, malformed, or revoked. Any auth
  // failure must degrade to the keyless path, never silently drop every
  // OpenAlex lookup (which would leave only Crossref landing links).
  if (useKey && (response.status === 401 || response.status === 403)) {
    _openalexKeyRejected = true;
    target = url;
    response = await fetchOnce(target);
  }
  // Bounded exponential backoff for rate-limit/transient upstream errors.
  // This applies to every aggregator (Semantic Scholar, CORE, OpenAlex,
  // DOAJ, Fatcat, BASE) and honours Retry-After, capped at five seconds.
  for (
    let attempt = 0;
    !response.ok && (response.status === 429 || response.status === 503) && attempt < 2;
    attempt++
  ) {
    const retryAfter = Number(response.headers.get('retry-after'));
    const delay = Math.min(
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt,
      5000,
    );
    try {
      await response.body?.cancel();
    } catch {
      /* body already consumed or unavailable */
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    response = await fetchOnce(target);
  }
  if (!response.ok) throw new Error(`upstream ${response.status}`);
  return options.text ? await response.text() : await response.json();
}

// -------------------------------------------------- URL verification core --

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// Read at most `cap` bytes. Used for ranged verification and for capped PDF
// downloads so a server that ignores Range cannot stream us a whole book.
async function readCapped(response, cap) {
  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.subarray(0, cap);
  }
  const chunks = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, cap - total);
      chunks.push(Buffer.from(value.subarray(0, take)));
      total += take;
      if (take < value.length) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* stream already closed */
    }
  }
  return Buffer.concat(chunks);
}

// Manual redirect handling gives us a hop cap and lets TLS verification stay
// on for every hop (Node's fetch verifies certificates by default — we never
// disable that). A certificate mismatch therefore fails the candidate.
async function fetchRedirects(startUrl, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs || VERIFY_TIMEOUT_MS,
  );
  let url = startUrl;
  const visited = new Set([startUrl]);
  // Per-chain cookie jar: many publishers set a cookie on the first redirect
  // and 403 the next hop without it. Cookies never leave this one chain.
  const jar = new Map();
  try {
    for (let hop = 0; hop <= 8; hop++) {
      const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      const response = await fetch(url, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: options.acceptPdf
            ? 'application/pdf, */*'
            : 'text/html,application/pdf,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          // Caller-supplied headers last, so a solver's clearance cookie and
          // user agent win over the defaults above.
          ...(options.headers || {}),
          ...(options.noRange ? {} : { Range: VERIFY_RANGE }),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      const setCookies =
        typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie()
          : response.headers.get('set-cookie')
            ? [response.headers.get('set-cookie')]
            : [];
      for (const raw of setCookies) {
        const pair = String(raw).split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      const location = response.headers.get('location');
      if ([301, 302, 303, 307, 308].includes(response.status) && location) {
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            /* ignore */
          }
        }
        if (hop === 8) return { error: 'too_many_redirects' };
        let next;
        try {
          next = new URL(location, url).href;
        } catch {
          return { error: 'fetch_error' };
        }
        if (visited.has(next)) return { error: 'too_many_redirects' };
        visited.add(next);
        url = next;
        continue;
      }
      return { response, finalUrl: url, hops: hop };
    }
    return { error: 'too_many_redirects' };
  } catch (error) {
    return { error: error && error.name === 'AbortError' ? 'timeout' : 'fetch_error' };
  } finally {
    clearTimeout(timer);
  }
}

// One ranged verification attempt. Retry policy lives in verifyPdfUrl.
async function verifyOnce(url, options) {
  const result = {
    verified: false,
    reason: null,
    finalUrl: url,
    contentType: null,
    bytes: 0,
  };
  const fetched = await fetchRedirects(url, options);
  if (fetched.error) {
    result.reason = fetched.error;
    return result;
  }
  result.finalUrl = fetched.finalUrl;
  result.contentType = fetched.response.headers.get('content-type') || '';
  const status = fetched.response.status;
  result.status = status;
  const buffer = await readCapped(fetched.response, VERIFY_MAX_BYTES);
  result.bytes = buffer.length;
  const head = buffer.subarray(0, 2048).toString('latin1');
  const magic = head.includes('%PDF-');
  const looksHtml = /^\s*<(html|!doctype|head|body|title)/i.test(head);
  if (status === 200 || status === 206) {
    // `%PDF-` anywhere in the head is decisive. A bare application/pdf
    // content type counts too — unless the body is clearly an HTML
    // interstitial wearing a PDF header.
    if (magic || (/application\/pdf/i.test(result.contentType) && !looksHtml)) {
      result.verified = true;
    } else {
      result.reason = 'not_pdf';
    }
  } else {
    result.reason = `http_${status}`;
  }
  return result;
}

// The only function allowed to decide that a URL is a PDF from this server.
// Both the content type and the PDF magic bytes are checked; a URL's shape
// is irrelevant. A solver pass must earn the same bytes check before it
// counts as verified.
async function verifyPdfUrl(url, options = {}) {
  const cacheKey = `${url}|${options.acceptPdf ? 'negotiation' : 'plain'}`;
  const cached = _verifyCache.get(cacheKey);
  if (cached) return cached;

  let result = await verifyOnce(url, options);

  // Some servers reject Range requests outright (400/405/416). One plain
  // retry costs little and rescues those candidates.
  if (
    !result.verified &&
    !options.noRange &&
    ['http_400', 'http_405', 'http_416'].includes(result.reason)
  ) {
    result = await verifyOnce(url, { ...options, noRange: true });
  }
  // 202 is usually a bot queue ("please wait") or a generation-in-progress
  // response. Give it one short second chance with a plain GET.
  if (!result.verified && result.reason === 'http_202') {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    result = await verifyOnce(url, { ...options, noRange: true });
  }

  _verifyCache.set(cacheKey, result);
  return result;
}

function httpHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function decodeEntities(s) {
  let out = String(s || '');
  // Aggregators sometimes double-encode (&amp;amp;), so decode until stable.
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    if (next === out) break;
    out = next;
  }
  return out;
}

function versionLabel(version) {
  if (version === 'acceptedVersion') return 'Accepted manuscript';
  if (version === 'submittedVersion') return 'Author manuscript';
  if (version === 'publishedVersion') return 'Published version';
  return null;
}

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDoi(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, '')
    .replace(/^doi:\s*/, '')
    .replace(/[.,;]+$/, '');
}

// Aggregator indexes are fuzzy: a DOI or title query can return a different
// paper. When both titles are known they must agree — even a DOI match is
// rejected if the titles are clearly different papers (seen in the wild in
// CORE results). A DOI match still counts when no candidate title exists.
// similarTitle is defined below but hoisted (function declaration), so it
// is safe to call here at runtime.
function sameWork(candidateDoi, candidateTitle, doi, title) {
  if (title && candidateTitle) return similarTitle(candidateTitle, title);
  const cd = normalizeDoi(candidateDoi);
  if (doi && cd && cd === normalizeDoi(doi)) return true;
  return false;
}

function detectId(query) {
  const doi = query.match(/10\.\d{4,9}\/[^\s"'<>]+/i);
  if (doi) return { type: 'doi', value: doi[0].replace(/[.,;]+$/, '') };
  const arxiv = query.match(/(?:arxiv:\s*|arxiv\.org\/(?:abs|pdf)\/)?(\d{4}\.\d{4,5})(v\d+)?/i);
  if (arxiv) return { type: 'arxiv', value: arxiv[1] };
  const openalex = query.match(/W\d{6,}/i);
  if (openalex) return { type: 'openalex', value: openalex[0] };
  return null;
}

function stem(t) {
  return String(t || '').replace(/(ing|ed|ly|es|s)$/, '');
}

function stemTokens(s) {
  return normalize(s)
    .split(' ')
    .map(stem)
    .filter((t) => t.length > 2);
}

function bigrams(s) {
  const text = normalize(s).replace(/ /g, '_');
  const set = new Set();
  for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2));
  return set;
}

// Token overlap handles reordered words; character bigrams tolerate typos.
// Using both makes garbled titles match the right paper without any
// paper-specific rules.
function titleSim(a, b) {
  const x = stemTokens(a);
  const y = stemTokens(b);
  if (!x.length || !y.length) return 0;
  const setY = new Set(y);
  let hit = 0;
  for (const t of x) if (setY.has(t)) hit++;
  // Divide by the query length: a short candidate that merely shares a few
  // words with a long query must not score as a perfect match.
  const token = hit / x.length;
  const bx = bigrams(a);
  const by = bigrams(b);
  let bh = 0;
  for (const g of bx) if (by.has(g)) bh++;
  const chars = by.size ? bh / by.size : 0;
  return Math.max(token, chars * 0.55);
}

// Pure symmetric bigram Dice (no containment shortcut). Query picking uses
// this plus token F1: containment scoring divides by the query length, so a
// short query title contained inside a long wrong title scored a perfect
// 1.0 and beat the true record ("Strickland v. Washington" losing to a long
// article whose title merely ends with those words).
function bigramDice(a, b) {
  const bx = bigrams(a);
  const by = bigrams(b);
  if (!bx.size || !by.size) return 0;
  let bh = 0;
  for (const g of bx) if (by.has(g)) bh++;
  return (2 * bh) / (bx.size + by.size);
}

function tokenF1(a, b) {
  const x = new Set(stemTokens(a));
  const y = new Set(stemTokens(b));
  if (!x.size || !y.size) return 0;
  let hit = 0;
  for (const t of x) if (y.has(t)) hit++;
  return (2 * hit) / (x.size + y.size);
}

// Crossref splits title and subtitle into separate fields. Scoring or
// displaying only title[0] throws away half the title for exactly the
// book/chapter records that are hardest to match.
function crossrefTitle(item) {
  if (!item) return '';
  const parts = [
    ...((item.title || []).filter(Boolean)),
    ...((item.subtitle || []).filter(Boolean)),
  ];
  return parts.join(': ');
}

// Symmetric match score for picking the paper a typed title refers to.
function matchScore(query, title, relevance) {
  if (!title) return 0;
  const rel = Math.min(1, Math.max(0, Number(relevance) || 0));
  return 0.6 * tokenF1(query, title) + 0.35 * bigramDice(query, title) + 0.05 * rel;
}

// Symmetric same-work test for accepting a resolved record (for example an
// OpenAlex work fetched by DOI) as the paper a title refers to. Containment
// scoring must not be used here: a short wrong title living inside a long
// query title ("Public Defender" inside "Statewide Public Defender
// Organizations: An Appealing Alternative") scores high on containment and
// low on both symmetric measures below, which is exactly the trap.
function looksLikeWork(a, b) {
  const titleOf = (v) => (typeof v === 'string' ? v : v && (v.display_name || v.title)) || '';
  const ta = titleOf(a);
  const tb = titleOf(b);
  if (!ta || !tb) return false;
  if (normalize(ta) === normalize(tb)) return true;
  return tokenF1(ta, tb) >= 0.55 && bigramDice(ta, tb) >= 0.4;
}

// Sibling records (working papers, preprints) often have much shorter titles,
// so overlap against the shorter title is the useful test here. Query picking
// uses the length-aware titleSim above, so a short false match cannot win.
function similarTitle(a, b) {
  const x = stemTokens(a);
  const y = stemTokens(b);
  if (!x.length || !y.length) return false;
  const setY = new Set(y);
  let hit = 0;
  for (const t of x) if (setY.has(t)) hit++;
  return hit / Math.min(x.length, y.length) >= 0.7;
}

// Tiny attribute reader for the structured HTML signals below (handles either
// quote style and attributes in any order).
function htmlAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match;
  while ((match = re.exec(tag))) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] || match[3] || match[4] || '');
  }
  return attrs;
}

function pickWork(query, results) {
  let best = null;
  let bestScore = -1;
  for (const work of results) {
    const title = work.display_name || work.title || '';
    const relevance =
      typeof work.relevance_score === 'number'
        ? Math.min(1, work.relevance_score / 100)
        : typeof work.score === 'number'
          ? Math.min(1, work.score / 100)
          : 0;
    let score = matchScore(query, title, relevance);
    if (normalize(title) === normalize(query)) score += 1;
    if (score > bestScore) {
      best = work;
      bestScore = score;
    }
  }
  return bestScore >= 0.35 ? best : results[0] || null;
}

async function searchOpenAlex(query, options = {}) {
  async function fetchWorks(params) {
    const url = new URL(OPENALEX);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    url.searchParams.set('per-page', '15');
    url.searchParams.set('mailto', CONTACT_EMAIL);
    try {
      const data = await request(url.href);
      return Array.isArray(data.results) ? data.results : [];
    } catch {
      return [];
    }
  }
  if (!options.broadOnly) {
    const titled = await fetchWorks({ filter: `title.search:${query}` });
    if (titled.length) return titled;
  }
  return fetchWorks({ search: query });
}


// Crossref's title search has no daily budget and is the reliable way to
// identify a paper from a typed title. OpenAlex singleton lookups by DOI are
// also free; its search endpoint is budget-limited, so it runs keyed and in
// parallel with the other title indexes rather than alone.
function crossrefTitleSearch(query, rows = 20, mode = 'title') {
  const param = mode === 'query' ? 'query' : 'query.title';
  const url = `${CROSSREF}?${param}=${encodeURIComponent(query)}&rows=${rows}&mailto=${encodeURIComponent(CONTACT_EMAIL)}`;
  return request(url)
    .then((data) => (data && data.message && data.message.items) || [])
    .catch(() => []);
}

function crossrefToWork(item) {
  if (!item) return null;
  const title = crossrefTitle(item);
  const year =
    item.published && item.published['date-parts'] && item.published['date-parts'][0]
      ? item.published['date-parts'][0][0]
      : null;
  return {
    id: null,
    doi: item.DOI ? `https://doi.org/${item.DOI}` : null,
    display_name: title,
    title,
    publication_year: year || null,
    authorships: (Array.isArray(item.author) ? item.author : []).map((a) => ({
      author: { display_name: `${a.given || ''} ${a.family || ''}`.trim() },
    })),
    open_access: { is_oa: false },
    locations: [],
    best_oa_location: null,
  };
}

async function openAlexByDoi(doi) {
  if (!doi) return null;
  try {
    const work = await request(`${OPENALEX}/https://doi.org/${encodeURIComponent(doi)}`);
    return work && (work.display_name || work.title) ? work : null;
  } catch {
    return null;
  }
}

// Returns the chosen work. Title queries run a merged pool across four
// indexes (see the title branch below) with a widening round when nothing
// scores confidently.
async function findWork(query) {
  const id = detectId(query);
  if (id && id.type === 'doi') {
    const work = (await openAlexByDoi(id.value)) || crossrefToWork(await fetchCrossref(null, id.value));
    return { work };
  }
  if (id && id.type === 'openalex') {
    let work = null;
    try {
      work = await request(`${OPENALEX}/${encodeURIComponent(id.value)}`);
    } catch {
      /* fall through */
    }
    if (!work) {
      const ranked = (await crossrefTitleSearch(query)).map((item) => ({
        item,
        score: titleSim(query, crossrefTitle(item)),
      }));
      work = ranked.length ? crossrefToWork(ranked[0].item) : null;
      return { work };
    }
    return { work };
  }

  // Search four title indexes in parallel and rank one merged pool:
  // Crossref, OpenAlex, Semantic Scholar, and CORE. Crossref alone missed
  // book/chapter records below its top results, and its relevance ranking
  // happily returned same-topic papers whose titles merely share words
  // with the query. The extra indexes cost a few seconds in parallel.
  // Identification accuracy is worth that latency, so all four always run.
  const [items, oaResults, s2TitleResults, coreTitleResults] = await Promise.allSettled([
    crossrefTitleSearch(query),
    searchOpenAlex(query),
    s2ByTitle(query),
    coreResult(null, query),
  ]).then((settled) =>
    settled.map((s) => (s.status === 'fulfilled' && s.value ? s.value : [])),
  );
  // One entry shape for every index, so the first round and the widening
  // round below share a single builder per source.
  const crossrefEntry = (item) => {
    const title = crossrefTitle(item);
    if (!title) return null;
    return {
      title,
      doi: item.DOI || null,
      relevance: Math.min(1, (Number(item.score) || 0) / 100),
      item,
      work: null,
    };
  };
  const openAlexEntry = (work) => {
    const title = work && (work.display_name || work.title);
    if (!title) return null;
    return {
      title,
      doi: normalizeDoi(work.doi),
      relevance: Math.min(1, (Number(work.relevance_score) || 0) / 100),
      item: null,
      work,
    };
  };
  // Semantic Scholar and CORE expose no usable relevance score here, so
  // they enter with a modest prior. Title agreement dominates the score.
  const pool = [
    ...items.map(crossrefEntry),
    ...oaResults.map(openAlexEntry),
    ...s2TitleResults
      .filter((record) => record && record.title)
      .map((record) => ({
        title: record.title,
        doi: normalizeDoi(record.externalIds && record.externalIds.DOI),
        relevance: 0.25,
        item: null,
        work: null,
      })),
    ...coreTitleResults
      .filter((record) => record && record.title)
      .map((record) => ({
        title: record.title,
        doi: normalizeDoi(record.doi),
        relevance: 0.25,
        item: null,
        work: null,
      })),
  ].filter(Boolean);
  const scorePool = () => {
    for (const candidate of pool) {
      candidate.score = matchScore(query, candidate.title, candidate.relevance);
      // An exact normalized title match beats every relevance signal.
      if (normalize(candidate.title) === normalize(query)) candidate.score += 1;
    }
    pool.sort((a, b) => b.score - a.score);
  };
  scorePool();

  // No confident winner yet: widen the net before settling. A bibliographic
  // Crossref query and an OpenAlex broad search rank differently from the
  // title searches above and often surface the exact record both buried.
  if (!pool[0] || pool[0].score < 0.75) {
    const [moreItems, moreOa] = await Promise.allSettled([
      crossrefTitleSearch(query, 50, 'query'),
      searchOpenAlex(query, { broadOnly: true }),
    ]).then((settled) =>
      settled.map((s) => (s.status === 'fulfilled' && s.value ? s.value : [])),
    );
    if (moreItems.length || moreOa.length) {
      const seen = new Set(pool.map((c) => `${normalize(c.title)}|${c.doi || ''}`));
      const extra = [...moreItems.map(crossrefEntry), ...moreOa.map(openAlexEntry)];
      for (const entry of extra) {
        if (!entry) continue;
        const key = `${normalize(entry.title)}|${entry.doi || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pool.push(entry);
      }
      scorePool();
    }
  }

  const best = pool[0];
  if (best && best.score >= 0.35) {
    let work = best.work;
    if (!work && best.doi) {
      const oa = await openAlexByDoi(best.doi);
      // Symmetric guard: a DOI can resolve to a different work whose short
      // title merely sits inside the query. Never let that replace the
      // record the pool actually picked.
      if (oa && looksLikeWork(query, oa)) work = oa;
    }
    if (!work && best.item) work = crossrefToWork(best.item);
    if (!work) {
      // Semantic Scholar / CORE pick with no resolvable record: keep the
      // title (and DOI when known) so the search still proceeds with the
      // aggregator fan-out downstream.
      work = {
        id: null,
        doi: best.doi ? `https://doi.org/${best.doi}` : null,
        display_name: best.title,
        title: best.title,
        publication_year: null,
        authorships: [],
        open_access: { is_oa: false },
        locations: [],
        best_oa_location: null,
      };
    }
    return { work };
  }

  const work = pickWork(query, oaResults);
  return { work };
}

// --------------------------------------------------- candidate discovery --

// `hint` is a ranking preference only. It is never a label: every URL enters
// as kind:'candidate' and must pass verifyPdfUrl() before it can be a PDF.
function addCandidate(list, url, source, hint, version) {
  if (typeof url !== 'string') return;
  const clean = decodeEntities(url).trim();
  if (!/^https?:\/\//i.test(clean)) return;
  if (/[\s<>"{}]/.test(clean)) return;
  if (list.some((s) => s.url === clean)) return;
  list.push({
    url: clean,
    kind: 'candidate',
    hint: hint || 'link',
    source: source || httpHost(clean) || 'source',
    version: version || null,
    verified: false,
  });
}

function mergeCandidates(target, incoming) {
  for (const c of incoming) {
    const existing = target.find((s) => s.url === c.url);
    if (!existing) target.push(c);
    // A pre-verified candidate (DOI negotiation) outranks a plain guess.
    else if (c.preVerified && !existing.preVerified) Object.assign(existing, c);
  }
}

function openAlexSources(work) {
  const list = [];
  if (!work) return list;
  // Only the chosen work's own locations. Sibling records matched by title
  // similarity caused repeated confusion: most were other papers, and the
  // few useful ones are outweighed by the junk (blank forms, wrong PDFs).
  const locations = [];
  if (work.best_oa_location) locations.push(work.best_oa_location);
  if (Array.isArray(work.locations)) locations.push(...work.locations);
  for (const loc of locations) {
    if (!loc) continue;
    // Published-version journal locations that OpenAlex itself marks as not
    // open access are paywall pages (for example a Cambridge Core purchase
    // page). They are not copies a reader can open, so skip them.
    // Manuscripts and repository copies stay regardless of the OA flag,
    // because that flag is often wrong and verification decides.
    const sourceType = loc.source && loc.source.type;
    if (loc.is_oa === false && loc.version === 'publishedVersion' && sourceType === 'journal') {
      continue;
    }
    const name = (loc.source && loc.source.display_name) || null;
    const version = versionLabel(loc.version);
    const label = version ? `${name || 'Repository'}, ${version}` : name;
    addCandidate(list, loc.pdf_url, label, 'pdf', version);
    addCandidate(list, loc.landing_page_url, label, 'landing', version);
  }
  const oa = work.open_access || {};
  addCandidate(list, oa.oa_url, 'OpenAlex', 'landing');
  return list;
}

function crossrefSources(message) {
  const list = [];
  if (!message) return list;
  // Crossref's `link` array is a full-text link list, but its content-type is
  // often "unspecified", so treat every entry as an unverified candidate.
  for (const link of Array.isArray(message.link) ? message.link : []) {
    if (link && typeof link.URL === 'string') addCandidate(list, link.URL, 'Crossref', 'link');
  }
  for (const r of Array.isArray(message.resource) ? message.resource : []) {
    if (r && typeof r.URL === 'string') addCandidate(list, r.URL, 'Crossref', 'landing');
  }
  addCandidate(list, message.URL, 'Crossref', 'landing');
  return list;
}

function s2Sources(record) {
  const list = [];
  if (record) {
    addCandidate(list, record.openAccessPdf && record.openAccessPdf.url, 'Semantic Scholar', 'pdf');
    addCandidate(list, record.url, 'Semantic Scholar', 'landing');
  }
  return list;
}

function europePmcSources(result) {
  const list = [];
  const urls =
    result && result.fullTextUrlList && Array.isArray(result.fullTextUrlList.fullTextUrl)
      ? result.fullTextUrlList.fullTextUrl
      : [];
  for (const entry of urls) {
    if (!entry || typeof entry.url !== 'string') continue;
    const style = String(entry.documentStyle || '').toLowerCase();
    addCandidate(list, entry.url, 'Europe PMC', style === 'pdf' ? 'pdf' : 'landing');
  }
  if (result && result.pmcid) {
    addCandidate(list, `${EUROPEPMC}/${encodeURIComponent(result.pmcid)}/fullTextXML`, 'Europe PMC', 'landing');
  }
  return list;
}

function arxivSources(xml) {
  const list = [];
  // arXiv's explicit type/title attributes make a good candidate signal, but
  // they still do not certify that the bytes are a PDF.
  for (const tag of String(xml).match(/<link\b[^>]*>/gi) || []) {
    if (!/title=["']pdf["']/i.test(tag) && !/type=["']application\/pdf["']/i.test(tag)) continue;
    const href = tag.match(/href=["']([^"']+)["']/i);
    if (href) addCandidate(list, href[1].replace(/&amp;/g, '&'), 'arXiv', 'pdf');
  }
  const id = String(xml).match(/<entry>[\s\S]*?<id>([^<]+)<\/id>/i);
  if (id) addCandidate(list, id[1].trim(), 'arXiv', 'landing');
  return list;
}

// OpenAIRE is structured JSON; read its instance/webresource URL fields
// rather than regexing the response for strings that happen to end in .pdf.
function openaireSources(payload) {
  const list = [];
  let data = payload;
  if (typeof payload === 'string') {
    try {
      data = JSON.parse(payload);
    } catch {
      return list;
    }
  }
  const found = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const value of node) walk(value);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'url' || key === 'URL') && value && typeof value.$ === 'string') {
        if (/^https?:\/\//i.test(value.$) && !found.includes(value.$)) found.push(value.$);
      } else if (value && typeof value === 'object') {
        walk(value);
      }
    }
  }
  walk(data);
  for (const url of found.slice(0, 6)) addCandidate(list, url, 'OpenAIRE', 'link');
  return list;
}

// Unpaywall v2 is still served for free with a contact email. It aggregates
// repository copies that OpenAlex sometimes misses, so it is a useful extra
// source even though its `evidence` field is now marked deprecated.
function unpaywallV2Sources(payload) {
  const list = [];
  if (!payload || typeof payload !== 'object') return list;
  const locations = [];
  if (payload.best_oa_location) locations.push(payload.best_oa_location);
  if (Array.isArray(payload.oa_locations)) locations.push(...payload.oa_locations);
  for (const loc of locations.slice(0, 6)) {
    if (!loc) continue;
    const name = loc.repository_institution || loc.host_type || 'Unpaywall';
    const version = versionLabel(loc.version);
    addCandidate(list, loc.url_for_pdf, name, 'pdf', version);
    addCandidate(list, loc.url_for_landing_page, name, 'landing', version);
    addCandidate(list, loc.url, name, 'landing', version);
  }
  return list;
}

// CORE (core.ac.uk) aggregates repository full texts OpenAlex sometimes
// misses. Keyless use works at low volume; CORE_API_KEY raises the limit.
async function coreResult(doi, title) {
  const q = doi ? `doi:"${doi}"` : `title:"${title}"`;
  const url = `${CORE_API}?q=${encodeURIComponent(q)}&limit=5`;
  const data = await request(url, {
    timeoutMs: 10000,
    ...(CORE_KEY ? { headers: { Authorization: `Bearer ${CORE_KEY}` } } : {}),
  }).catch(() => null);
  return data && Array.isArray(data.results) ? data.results : [];
}

function coreSources(results, doi, title) {
  const list = [];
  for (const r of (results || []).slice(0, 3)) {
    if (!r || !sameWork(r.doi, r.title, doi, title)) continue;
    addCandidate(list, r.downloadUrl, 'CORE', 'pdf');
    for (const link of Array.isArray(r.links) ? r.links : []) {
      if (!link || typeof link.url !== 'string') continue;
      if (link.type === 'download') addCandidate(list, link.url, 'CORE', 'pdf');
      else if (link.type === 'display') addCandidate(list, link.url, 'CORE', 'landing');
    }
    const sources = r.sourceFulltextUrls || r.sourceFullTextUrls || [];
    for (const u of Array.isArray(sources) ? sources : []) {
      addCandidate(list, u, 'CORE (source repository)', /\.pdf($|[?#])/i.test(String(u)) ? 'pdf' : 'link');
    }
  }
  return list;
}

// DOAJ indexes open-access journals only — a smaller but very clean source,
// strong for humanities titles the big indexes miss.
async function doajResult(doi, title) {
  const q = doi ? `doi:${normalizeDoi(doi)}` : title;
  const url = `${DOAJ_API}/${encodeURIComponent(q)}?pageSize=3`;
  const data = await request(url, { timeoutMs: 8000 }).catch(() => null);
  return data && Array.isArray(data.results) ? data.results : [];
}

function doajSources(results, doi, title) {
  const list = [];
  for (const r of (results || []).slice(0, 3)) {
    const bib = r && r.bibjson;
    if (!bib) continue;
    const candidateDoi = (Array.isArray(bib.identifier) ? bib.identifier : [])
      .find((i) => i && i.type === 'doi')
      ?.id;
    if (!sameWork(candidateDoi, bib.title, doi, title)) continue;
    for (const link of Array.isArray(bib.link) ? bib.link : []) {
      if (!link || typeof link.url !== 'string') continue;
      const hint =
        link.type === 'fulltext' || /\.pdf($|[?#])/i.test(link.url) ? 'pdf' : 'landing';
      addCandidate(list, link.url, 'DOAJ', hint);
    }
  }
  return list;
}

// Fatcat / Internet Archive Scholar: archived copies (web.archive.org and
// publisher files preserved in the archive). Archive.org hosting verifies
// reliably and rarely bot-walls anyone.
async function fatcatResult(doi) {
  if (!doi) return null;
  const url =
    `${FATCAT_API}?doi=${encodeURIComponent(normalizeDoi(doi))}` +
    '&expand=files,webcaptures&hide=abstracts,refs';
  return request(url, { timeoutMs: 9000 }).catch(() => null);
}

function fatcatSources(release, doi, title) {
  const list = [];
  if (!release || typeof release !== 'object') return list;
  if (!sameWork(release.doi, release.title, doi, title)) return list;
  for (const file of Array.isArray(release.files) ? release.files : []) {
    for (const u of (file && Array.isArray(file.urls) ? file.urls : [])) {
      if (!u || typeof u.url !== 'string') continue;
      const hint =
        /pdf/i.test(u.mimetype || '') || /\.pdf($|[?#])/i.test(u.url) ? 'pdf' : 'link';
      addCandidate(list, u.url, 'Internet Archive Scholar', hint);
    }
  }
  for (const capture of Array.isArray(release.webcaptures) ? release.webcaptures : []) {
    const cdx = capture && Array.isArray(capture.cdx) ? capture.cdx : [];
    for (const row of cdx) {
      const url = row && row.original;
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
        addCandidate(list, url, 'Internet Archive Scholar', /\.pdf($|[?#])/i.test(url) ? 'pdf' : 'link');
      }
    }
  }
  return list;
}

// BASE (Bielefeld) needs an approved API key and a registered server IP, so
// it stays dormant until BASE_API_KEY is set. Response shape per the BASE
// HTTP interface document blocks carries Dublin Core title/identifier tags.
async function baseResult(doi, title) {
  if (!BASE_KEY) return '';
  const q = doi ? normalizeDoi(doi) : title;
  const url =
    `${BASE_API}?func=PerformSearch&apikey=${encodeURIComponent(BASE_KEY)}` +
    `&query=${encodeURIComponent(q)}&boost=oa&hits=3&offset=0`;
  return request(url, { text: true, timeoutMs: 8000, browser: true }).catch(() => '');
}

function baseSources(xml, doi, title) {
  const list = [];
  const text = String(xml || '');
  if (!text || /<error>/i.test(text)) return list;
  // Split into document blocks when the interface provides them; otherwise
  // treat the whole response as one block.
  const blocks = text.match(/<document[\s\S]*?<\/document>/gi) || [text];
  for (const block of blocks.slice(0, 3)) {
    const titleMatch = block.match(/<(?:dc:)?title[^>]*>([^<]+)</i);
    const ids = [...block.matchAll(/<(?:dc:)?identifier[^>]*>([^<]+)</gi)].map((m) =>
      decodeEntities(m[1].trim()),
    );
    const doiHit = ids.find((i) => /^https?:\/\/doi\.org\/|10\.\d{4,9}\//i.test(i));
    if (!sameWork(doiHit, titleMatch ? decodeEntities(titleMatch[1]) : '', doi, title)) continue;
    const urls = block.match(/https?:\/\/[^\s<"'\\]+/gi) || [];
    for (const u of urls.slice(0, 4)) {
      addCandidate(
        list,
        decodeEntities(u),
        'BASE',
        /\.pdf($|[?#])/i.test(u) ? 'pdf' : 'link',
      );
    }
  }
  return list;
}

// Semantic Scholar by title, for papers with no DOI yet. Fail-soft: the
// keyless endpoint rate-limits aggressively.
async function s2ByTitle(title) {
  const url =
    `${S2}/paper/search?query=${encodeURIComponent(title)}&limit=10` +
    '&fields=title,openAccessPdf,url,externalIds';
  const data = await request(url, {
    timeoutMs: 8000,
    ...(S2_KEY ? { headers: { 'x-api-key': S2_KEY } } : {}),
  }).catch(() => null);
  return data && Array.isArray(data.data) ? data.data : [];
}

// DOI content negotiation: follow the Accept:application/pdf redirect chain
// ourselves so we can keep the final, working URL as a candidate. The
// verification result is carried along so the main pass need not repeat it.
async function doiNegotiationCandidates(doi) {
  if (!doi) return [];
  const url = `https://doi.org/${encodeURIComponent(doi)}`;
  const result = await verifyPdfUrl(url, { acceptPdf: true });
  if (!result.verified) return [];
  const finalUrl = result.finalUrl || url;
  return [
    {
      url: finalUrl,
      kind: 'candidate',
      hint: 'pdf',
      source: 'DOI content negotiation',
      version: null,
      verified: true,
      reason: null,
      resolvedUrl: finalUrl,
      contentType: result.contentType,
      preVerified: result,
    },
  ];
}

// Fetch a landing page through the same redirect-aware, TLS-safe path used for
// verification. We need the *final* URL so relative links resolve against the
// real page instead of a DOI resolver that merely redirected there.
async function fetchLandingHtml(startUrl) {
  const fetched = await fetchRedirects(startUrl, { noRange: true });
  if (fetched.error || !fetched.response || !fetched.response.ok) return null;
  const contentType = fetched.response.headers.get('content-type') || '';
  if (!/text\/html|application\/xhtml/i.test(contentType)) return null;
  const buffer = await readCapped(fetched.response, 200 * 1024);
  return { html: buffer.toString('utf8'), url: fetched.finalUrl };
}

// PDF hrefs hiding in structured HTML: citation_pdf_url meta tags, and
// anchors that read like a file download. Used for landing pages read by
// this server and for pages the solver solved; both only ever produce
// unverified candidates.
function citationPdfUrls(html) {
  const urls = [];
  for (const tag of String(html).match(/<meta\b[^>]*>/gi) || []) {
    const attrs = htmlAttrs(tag);
    if (attrs.name === 'citation_pdf_url' && attrs.content) urls.push(attrs.content);
  }
  return urls;
}

function anchorPdfHrefs(html) {
  const hrefs = [];
  for (const tag of String(html).match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || []) {
    const attrs = htmlAttrs(tag);
    if (!attrs.href) continue;
    const text = tag.replace(/<[^>]*>/g, ' ');
    if (
      /\bpdf\b|download|full text/i.test(text) ||
      /\.pdf(?:\?|#|$)|download|viewcontent\.cgi|sol3\/delivery|bitstreams/i.test(attrs.href)
    ) {
      hrefs.push(attrs.href);
    }
  }
  return hrefs;
}

// Structured HTML signals from landing pages we can actually read. They are
// candidates only; verification decides whether any of them is a PDF.
async function candidatesFromLanding(candidates) {
  const list = [];
  // Landing pages, plus "PDF" URLs that turned out to serve HTML (a common
  // publisher redirect to an abstract page with a real PDF link on it).
  const landings = candidates
    .filter((c) => c.hint === 'landing' || (c.hint === 'pdf' && c.reason === 'not_pdf'))
    .slice(0, 6);
  const pages = await mapLimit(landings, 3, async (c) => {
    try {
      return await fetchLandingHtml(c.url);
    } catch {
      return null;
    }
  });
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page) continue;
    const { html, url: base } = page;
    const { source } = landings[i];
    const raw = [];
    raw.push(...citationPdfUrls(html));
    for (const tag of String(html).match(/<meta\b[^>]*>/gi) || []) {
      const attrs = htmlAttrs(tag);
      if (attrs['http-equiv'] && /refresh/i.test(attrs['http-equiv']) && attrs.content) {
        const refresh = attrs.content.match(/url\s*=\s*([^;]+)/i);
        if (refresh) raw.push(refresh[1].trim());
      }
    }
    for (const tag of String(html).match(/<(embed|iframe|object)\b[^>]*>/gi) || []) {
      const attrs = htmlAttrs(tag);
      const src = attrs.src || attrs.data;
      if (src && /\.pdf(?:\?|#|$)/i.test(src)) raw.push(src);
    }
    // Some publishers only expose the file URL inside JSON/JS config blobs.
    for (const match of String(html).matchAll(/"[^"]*?\.pdf(?:\?[^"]*)?"/gi)) {
      raw.push(match[0].slice(1, -1));
      if (raw.length > 40) break;
    }
    for (const tag of String(html).match(/<link\b[^>]*>/gi) || []) {
      const attrs = htmlAttrs(tag);
      if (
        attrs.href &&
        /application\/pdf/i.test(attrs.type || '') &&
        /alternate|citation_pdf/i.test(attrs.rel || '')
      ) {
        raw.push(attrs.href);
      }
    }
    raw.push(...anchorPdfHrefs(html));
    let added = 0;
    for (const href of raw) {
      const rawUrl = decodeEntities(href).trim();
      let full;
      try {
        // Some pages emit a bare "www.example.org/..." link. Treat it as
        // absolute rather than resolving it into a path on the current host.
        full = /^www\./i.test(rawUrl) ? `https://${rawUrl}` : new URL(rawUrl, base).href;
      } catch {
        continue;
      }
      if (!/^https?:\/\//i.test(full)) continue;
      addCandidate(list, full, source, 'pdf');
      if (++added >= 8) break;
    }
  }
  return list;
}

// ------------------------------------------------ verification and ranking --

async function verifyCandidates(candidates, stopAfter = Infinity) {
  let verifiedCount = 0;
  await mapLimit(candidates, VERIFY_CONCURRENCY, async (candidate) => {
    if (verifiedCount >= stopAfter) return;
    if (candidate.preVerified) {
      candidate.verified = !!candidate.preVerified.verified;
      candidate.reason = candidate.preVerified.reason;
      candidate.resolvedUrl = candidate.preVerified.finalUrl || candidate.url;
      candidate.contentType = candidate.preVerified.contentType;
      if (candidate.verified) verifiedCount++;
      return;
    }
    const result = await verifyPdfUrl(candidate.url);
    candidate.verified = result.verified;
    candidate.reason = result.reason;
    candidate.resolvedUrl = result.finalUrl;
    candidate.contentType = result.contentType;
    if (candidate.verified) verifiedCount++;
  });
  return candidates;
}

// Reasons that mean "this server was refused or misled" rather than "no
// such file". Those candidates are worth one try in a real browser.
const BROWSER_RESCUE_REASON =
  /^(http_400|http_401|http_403|http_405|http_406|http_409|http_418|http_425|http_429|http_202|fetch_error|timeout|too_many_redirects|not_pdf)$/;

// Rescue order, shared by the solver and browser passes: file-shaped
// links and repository/aggregator hosts first, DOI resolver links last
// (a browser usually lands on a paywalled abstract page from those).
function rescueRank(c) {
  // OpenAIRE and similar indexes label every link "link", including direct
  // file downloads. A file-shaped URL ranks as a file link, not a landing.
  let rank = 10;
  if (c.hint === 'pdf') rank = 0;
  else if (c.hint === 'link' && /(viewcontent|\.pdf($|[?#]))/i.test(c.url)) rank = 2;
  const host = httpHost(c.url) || '';
  if (/(^|\.)core\.ac\.uk$|archive\.org$|arxiv\.org$|europepmc\.org$|semanticscholar\.org$/.test(host)) {
    rank -= 6;
  } else if (/\.edu$/.test(host)) {
    rank -= 3;
  }
  if (host === 'doi.org') rank += 8;
  // Rescue priority is about what a browser can actually open, which is a
  // different question from display priority. JSTOR walls even real
  // browsers without an account, so it gets no rescue bonus here.
  {
    const src = String(c.source || '').toLowerCase();
    if (src.includes('semantic scholar') || src.includes('openaire')) rank -= 4;
  }
  if (c.reason === 'wrong_content') rank += 20;
  if (!c.reason) rank += 2;
  else if (!BROWSER_RESCUE_REASON.test(c.reason)) rank += 4;
  return rank;
}

// Server-side Cloudflare solver (FlareSolverr). It drives a headless Chrome
// on this host and returns the clearance cookies plus user agent it earned.
// We then re-verify the PDF link from this server with those credentials, so
// promotion still requires real PDF magic bytes. Private/loopback targets
// are refused: candidate URLs come from third-party indexes.
function isBlockedSolveHost(rawUrl) {
  let host;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return true;
  }
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.includes(':')) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

async function flareSolve(url) {
  if (!FLARESOLVERR_URL || isBlockedSolveHost(url)) return null;
  try {
    const response = await timedFetch(
      `${FLARESOLVERR_URL}/v1`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'request.get', url, maxTimeout: 30000 }),
      },
      40000,
    );
    if (!response.ok) return null;
    const data = await response.json();
    const solution = data && data.solution;
    if (!solution || typeof solution !== 'object') return null;
    return {
      finalUrl: solution.url || url,
      status: solution.status || null,
      userAgent: solution.userAgent || '',
      cookies: Array.isArray(solution.cookies) ? solution.cookies : [],
      html: typeof solution.response === 'string' ? solution.response : '',
    };
  } catch {
    return null;
  }
}

function cookieHeaderFor(cookies, targetUrl) {
  let host = '';
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
  const pairs = [];
  for (const cookie of cookies || []) {
    if (!cookie || !cookie.name) continue;
    const domain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
    if (domain && !(host === domain || host.endsWith(`.${domain}`))) continue;
    pairs.push(`${cookie.name}=${cookie.value || ''}`);
  }
  return pairs.join('; ');
}

// The two best failed candidates for a rescue pass, in rescue order.
function rescueTargets(candidates) {
  return candidates
    .filter((c) => !c.verified && (c.hint === 'pdf' || c.hint === 'landing' || c.hint === 'link'))
    .sort((a, b) => rescueRank(a) - rescueRank(b))
    .slice(0, 2);
}

// Promote a candidate the solver path just proved is a PDF.
function markSolverVerified(candidate, result) {
  candidate.verified = true;
  candidate.reason = null;
  candidate.solverVerified = true;
  candidate.resolvedUrl = result.finalUrl;
  candidate.contentType = result.contentType;
  candidate.hint = 'pdf';
}

async function rescueWithFlare(candidates, setProgressFn, jobId) {
  if (!FLARESOLVERR_URL) return false;
  const failed = rescueTargets(candidates);
  for (const candidate of failed) {
    // No progress stage here: the bar stays on link checking while the
    // server solver works.
    const solved = await flareSolve(candidate.url);
    if (process.env.UNPAYWALL_DEBUG) {
      console.error('[flare]', candidate.url.slice(0, 90), solved ? `status=${solved.status} cookies=${solved.cookies.length} html=${solved.html.length}` : 'null');
    }
    if (!solved) continue;
    const headers = {};
    const cookie = cookieHeaderFor(solved.cookies, solved.finalUrl);
    if (cookie) headers.Cookie = cookie;
    if (solved.userAgent) headers['User-Agent'] = solved.userAgent;
    for (const target of [...new Set([solved.finalUrl, candidate.url])]) {
      if (isBlockedSolveHost(target)) continue;
      const result = await verifyPdfUrl(target, {
        headers: { ...headers, Referer: candidate.url },
        noRange: true,
        timeoutMs: 15000,
      });
      if (result.verified) {
        markSolverVerified(candidate, result);
        return true;
      }
    }
    // Landing page solved: harvest its PDF links for the normal verify path.
    const html = solved.html || '';
    if (html && /<html|<!doctype/i.test(html)) {
      const links = [...citationPdfUrls(html), ...anchorPdfHrefs(html)];
      for (const href of links.slice(0, 6)) {
        let full;
        try {
          full = /^www\./i.test(href)
            ? `https://${href}`
            : new URL(decodeEntities(href), solved.finalUrl).href;
        } catch {
          continue;
        }
        if (!/^https?:\/\//i.test(full) || isBlockedSolveHost(full)) continue;
        addCandidate(candidates, full, candidate.source, 'pdf', candidate.version);
        // Verify the first harvested link right away with the solver's
        // clearance while it is fresh.
        const harvested = candidates.find((c) => c.url === full);
        if (harvested && !harvested.verified) {
          const result = await verifyPdfUrl(full, {
            headers: { ...headers, Referer: solved.finalUrl },
            noRange: true,
            timeoutMs: 15000,
          });
          if (result.verified) {
            markSolverVerified(harvested, result);
            return true;
          }
        }
      }
    }
  }
  return false;
}

function isPrioritySource(c) {
  const src = String(c.source || '').toLowerCase();
  const host = httpHost(c.url) || '';
  return (
    src.includes('semantic scholar') ||
    src.includes('openaire') ||
    src.includes('jstor') ||
    src.includes('researchgate') ||
    host === 'jstor.org' ||
    host.endsWith('.jstor.org')
  );
}

function candidateScore(c) {
  // Wrong-content links are dropped before display; keep them sunk here
  // too so no ranking path can float them back up.
  if (c.reason === 'wrong_content') return -50;
  let score = c.verified ? 1000 : 0;
  if (c.hint === 'pdf') score += 20;
  else if (c.hint === 'landing') score += 5;
  if (c.version === 'Published version') score += 8;
  else if (c.version === 'Accepted manuscript') score += 6;
  else if (c.version === 'Author manuscript') score += 4;
  // Semantic Scholar, OpenAIRE, and JSTOR copies go first among equals.
  if (isPrioritySource(c)) score += 30;
  return score;
}

function dedupeByResolved(candidates) {
  const groups = new Map();
  for (const c of candidates) {
    let key = (c.resolvedUrl || c.url).replace(/#.*$/, '').replace(/\/$/, '');
    // CORE serves the same record as works/, reader/, and download/ URLs.
    // Collapse those onto the record id so one CORE entry survives.
    const coreMatch = key.match(/^https?:\/\/core\.ac\.uk\/(?:works|reader|download)\/(\d+)/i);
    if (coreMatch) key = `core:${coreMatch[1]}`;
    // Semantic Scholar indexes the same paper under several record ids,
    // each with its own /paper/<hash> page. One entry is enough.
    if (/^https?:\/\/www\.semanticscholar\.org\/paper\//i.test(key)) key = 's2paper';
    const previous = groups.get(key);
    if (!previous || candidateScore(c) > candidateScore(previous)) groups.set(key, c);
  }
  return [...groups.values()];
}

function rankCandidates(candidates) {
  return candidates
    .map((c, i) => ({ c, i }))
    .sort((a, b) => candidateScore(b.c) - candidateScore(a.c) || a.i - b.i)
    .map((entry) => entry.c);
}

// ------------------------------------------------------------- email help --

function emailRe(text) {
  const found = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  const bad = /example\.(com|org|net)|domain\.com|noreply|no-reply|@sentry|@wix|example\.edu/i;
  return found.map((e) => e.toLowerCase()).filter((e) => !bad.test(e));
}

function addEmail(list, address, trust, source) {
  if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return;
  if (list.some((e) => e.address === address)) {
    const existing = list.find((e) => e.address === address);
    if (trust === 'verified') existing.trust = 'verified';
    return;
  }
  if (list.length >= MAX_EMAILS) return;
  list.push({ address, trust, source });
}

function surname(name) {
  return String(name || '').split(/\s+/).pop().toLowerCase();
}

const _rorCache = new Map();
async function rorDomains(rorUrl) {
  if (!rorUrl) return [];
  const id = String(rorUrl).split('/').filter(Boolean).pop();
  if (_rorCache.has(id)) return _rorCache.get(id);
  const data = await request(`${ROR}/${encodeURIComponent(id)}`).catch(() => null);
  const domains = Array.isArray(data && data.domains) ? data.domains.slice(0, 3) : [];
  _rorCache.set(id, domains);
  return domains;
}

function nameAddressParts(name) {
  const parts = String(name || '')
    .toLowerCase()
    .split(/\s+/)
    .map((p) => p.replace(/[^a-z]/g, ''))
    .filter(Boolean);
  if (parts.length < 2) return [];
  const first = parts[0];
  const last = parts[parts.length - 1];
  return [
    `${first}.${last}`,
    `${first}${last}`,
    `${first[0]}.${last}`,
    `${first[0]}${last}`,
  ];
}

// When no address is published as metadata, a likely institutional address
// can still be offered. These are always tagged `likely` so the UI shows
// them only as "Unverified"; they are never presented as verified.
async function likelyEmailsFromInstitutions(work, targetName) {
  const list = [];
  if (!work || !Array.isArray(work.authorships) || !targetName) return list;
  for (const a of work.authorships.slice(0, 4)) {
    if (!a || !a.author) continue;
    const name = a.raw_author_name || a.author.display_name || '';
    if (surname(name) !== surname(targetName)) continue;
    const institutions = [
      ...(Array.isArray(a.institutions) ? a.institutions : []),
      ...(Array.isArray(a.author.last_known_institutions) ? a.author.last_known_institutions : []),
    ];
    for (const inst of institutions.slice(0, 2)) {
      const domains = await rorDomains(inst && inst.ror);
      for (const domain of domains) {
        for (const local of nameAddressParts(name)) {
          addEmail(list, `${local}@${domain}`, 'likely', `Domain pattern from ${inst.display_name || domain}`);
          if (list.length >= MAX_EMAILS) return list;
        }
      }
    }
  }
  return list;
}

function fetchCrossref(query, doi) {
  const url = doi
    ? `${CROSSREF}/${encodeURIComponent(doi)}`
    : `${CROSSREF}?query.title=${encodeURIComponent(query)}&rows=3`;
  return request(url)
    .then((data) => (data && data.message) || null)
    .catch(() => null);
}

function crossrefEmails(message, name) {
  const list = [];
  const authors = (message && message.author) || [];
  const target = surname(name);
  const ordered = [
    ...authors.filter((a) => a && a.email && surname(a.family) === target),
    ...authors.filter((a) => a && a.email && surname(a.family) !== target),
  ];
  for (const a of ordered) addEmail(list, String(a.email).toLowerCase(), 'verified', 'Crossref');
  return list;
}

async function orcidEmails(orcid) {
  const list = [];
  if (!orcid) return { emails: list, links: [], orcid: null };
  const id = String(orcid).split('/').filter(Boolean).pop();
  const links = [{ url: `https://orcid.org/${id}`, label: 'ORCID profile' }];
  const emails = await request(`${ORCID}/${encodeURIComponent(id)}/email`, {
    headers: { Accept: 'application/json' },
  })
    .then((data) => (Array.isArray(data.email) ? data.email : []))
    .catch(() => []);
  for (const e of emails) {
    if (e && e.email && /public/i.test(e.visibility || '')) {
      addEmail(list, e.email.toLowerCase(), 'verified', 'ORCID');
    }
  }
  const record = await request(`${ORCID}/${encodeURIComponent(id)}`, {
    headers: { Accept: 'application/json' },
  }).catch(() => null);
  const researcherUrls =
    (record && record.person && record.person.researcherUrls &&
      record.person.researcherUrls.researcherUrl) ||
    [];
  for (const r of researcherUrls.slice(0, 2)) {
    if (r && r.url) links.push({ url: r.url, label: 'Personal / institutional page' });
  }
  return { emails: list, links, orcid: id };
}

async function findOrcId(name, institution) {
  if (!name) return null;
  const query = `${name} ${institution || ''}`.trim();
  const data = await request(
    `${ORCID}/expanded-search/?q=${encodeURIComponent(query)}&rows=1`,
    { headers: { Accept: 'application/json' } },
  ).catch(() => null);
  const result =
    data && Array.isArray(data['expanded-result']) ? data['expanded-result'][0] : null;
  return result && result['orcid-id'] ? result['orcid-id'] : null;
}

function europePmcEmails(result) {
  const list = [];
  const authors = (result.authorList && result.authorList.author) || [];
  for (const a of authors) {
    const text = a && a.affiliation ? JSON.stringify(a.affiliation) : '';
    for (const email of emailRe(text)) addEmail(list, email, 'verified', 'Europe PMC');
  }
  return list;
}

async function europePmcResult(doi, title) {
  const term = doi ? `DOI:"${doi}"` : `TITLE:"${title}"`;
  const data = await request(
    `${EUROPEPMC}/search?query=${encodeURIComponent(term)}&format=json&resultType=core&pageSize=1`,
  ).catch(() => null);
  const results = data && data.resultList && data.resultList.result;
  return Array.isArray(results) && results.length ? results[0] : null;
}

// Only called for candidates that already passed verification. Still capped
// so a huge PDF cannot exhaust memory during email extraction.
async function fetchBuffer(url, cap = MAX_DOWNLOAD_BYTES) {
  try {
    const response = await timedFetch(
      url,
      { headers: { 'User-Agent': BROWSER_UA } },
      DOWNLOAD_TIMEOUT_MS,
    );
    if (!response.ok) return null;
    if (!/application\/pdf/i.test(response.headers.get('content-type') || '')) return null;
    return await readCapped(response, cap);
  } catch {
    return null;
  }
}

// Content check for verified PDFs. Magic bytes prove a file is a PDF, not
// that it is this paper. Indexes attach junk PDFs (blank forms, wrong
// records) to some works, and one junk verification otherwise blocks every
// rescue path. Downloaded text must mention the title or an author.
// Textless scans and links this server cannot fetch are kept verified:
// no evidence either way. Proven wrong content is dropped from the page.
const _contentPassed = new WeakSet();

async function demoteWrongContent(candidates, paper) {
  const targets = candidates.filter((c) => c.verified && !_contentPassed.has(c));
  if (!targets.length) return 0;
  let demoted = 0;
  const titleTokens = new Set(stemTokens(paper.title || ''));
  const surnames = (paper.authors || []).map((n) => surname(n)).filter(Boolean);
  // Proven wrong content: demote so rescues reopen, then drop from the page.
  const demote = (candidate) => {
    candidate.verified = false;
    candidate.solverVerified = false;
    candidate.reason = 'wrong_content';
    candidate.hint = 'pdf';
    demoted++;
  };
  await mapLimit(targets.slice(0, 12), 4, async (candidate) => {
    const targetUrl = candidate.resolvedUrl || candidate.url;
    // Generic form PDFs (author document, copyright transfer, blank data
    // forms) are never the paper, whatever their text happens to contain.
    let pathOnly = targetUrl;
    try {
      pathOnly = decodeURIComponent(new URL(targetUrl).pathname);
    } catch {
      /* keep the raw URL */
    }
    if (/(copyright[-_]?transfer|data[-_]?filed|blank[-_]?form|author[-_]?document|transfer[-_]?agreement)/i.test(pathOnly)) {
      demote(candidate);
      return;
    }
    let text = '';
    try {
      const response = await timedFetch(
        targetUrl,
        { headers: { 'User-Agent': BROWSER_UA } },
        DOWNLOAD_TIMEOUT_MS,
      );
      if (!response.ok) return;
      const buffer = await readCapped(response, MAX_DOWNLOAD_BYTES);
      if (!buffer || !buffer.subarray(0, 1024).toString('latin1').includes('%PDF-')) return;
      const parsed = await pdfParse(buffer, { max: 2 });
      text = String(parsed.text || '').slice(0, 12000);
    } catch {
      return;
    }
    const words = normalize(text).split(' ').filter(Boolean);
    if (words.length < 50) {
      _contentPassed.add(candidate);
      return;
    }
    const wordSet = new Set(words.map((w) => stem(w)));
    let hits = 0;
    for (const t of titleTokens) if (wordSet.has(t)) hits++;
    const titleHitRate = titleTokens.size ? hits / titleTokens.size : 0;
    const lower = text.toLowerCase();
    const authorHit = surnames.some((s) => s.length > 2 && lower.includes(s));
    if (titleHitRate >= 0.34 || authorHit) {
      _contentPassed.add(candidate);
      return;
    }
    demote(candidate);
  });
  return demoted;
}

async function likelyEmailsFromCopies(sources) {
  const list = [];
  const tried = new Set();
  // Only verified PDFs are downloaded; landing pages are never parsed as PDFs.
  for (const candidate of sources.filter((s) => s.kind === 'pdf' && s.verified).slice(0, 3)) {
    if (tried.has(candidate.url)) continue;
    tried.add(candidate.url);
    let text = '';
    try {
      const buffer = await fetchBuffer(candidate.url);
      if (!buffer) continue;
      const parsed = await pdfParse(buffer, { max: 2 });
      text = String(parsed.text || '').slice(0, 12000);
    } catch {
      continue;
    }
    const mailto = text.match(/mailto:([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi) || [];
    for (const m of mailto) {
      const email = m.replace(/^mailto:/i, '').toLowerCase();
      addEmail(list, email, 'likely', `Copy from ${candidate.source}`);
    }
    for (const email of emailRe(text)) {
      addEmail(list, email, 'likely', `Copy from ${candidate.source}`);
    }
    // Papers often print a shared domain once: {alice, bob}@uni.edu
    const grouped = String(text).match(/\{[^{}@]{1,200}\}\s*@\s*[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
    for (const group of grouped) {
      const parts = group.match(/\{([^{}]+)\}\s*@\s*([A-Z0-9.-]+\.[A-Z]{2,})/i);
      if (!parts) continue;
      const domain = parts[2].toLowerCase();
      for (const local of parts[1].split(',')) {
        const clean = local.trim().replace(/[^A-Z0-9._%+-]/gi, '');
        if (clean) addEmail(list, `${clean.toLowerCase()}@${domain}`, 'likely', `Copy from ${candidate.source}`);
      }
    }
    if (list.length >= MAX_EMAILS) break;
  }
  return list;
}

function contactLinks(name, institution, orcidInfo) {
  const q = encodeURIComponent(`"${name}" "${institution}"`.trim());
  const links = [];
  if (orcidInfo && orcidInfo.links) links.push(...orcidInfo.links);
  links.push({ url: `https://scholar.google.com/scholar?q=${q}`, label: 'Google Scholar' });
  links.push({ url: `https://www.semanticscholar.org/search?q=${q}`, label: 'Semantic Scholar' });
  // The UI renders a single prominent "Search for their email" button from
  // its own emailSearchUrl field, so do not also emit a duplicate here.
  const seen = new Set();
  return links.filter((l) => {
    if (!l || !l.url || seen.has(l.url)) return false;
    seen.add(l.url);
    return true;
  });
}

// ----------------------------------------------------------------- route --

function registerUnpaywallRoutes(app, { rateLimit }) {
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Polled by the UI while a search is running. No rate limit: it is cheap and
  // polling it must not consume the caller's search allowance.
  app.get('/unpaywall/api/progress', (req, res) => {
    const id = typeof req.query.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(req.query.id)
      ? req.query.id
      : '';
    const status = getProgress(id);
    return res.json(status ? { text: status.text } : {});
  });

  app.post('/unpaywall/api/search', limiter, async (req, res) => {
    const query =
      req.body && typeof req.body.title === 'string'
        ? req.body.title.trim().slice(0, 300)
        : '';
    if (query.length < 3) return res.status(400).json({ error: 'Enter a paper title.' });

    const rawJobId = req.body && typeof req.body.jobId === 'string' ? req.body.jobId : '';
    const jobId = /^[A-Za-z0-9_-]{1,64}$/.test(rawJobId) ? rawJobId : '';

    const key = cacheKey(query);
    const cached = _cache.get(key);
    if (cached) {
      setProgress(jobId, 'Almost done');
      return res.json(cached);
    }

    setProgress(jobId, 'Finding the right paper');
    const found = await findWork(query);
    const work = found && found.work;
    if (!work) {
      const empty = {
        status: 'no_results',
        paper: null,
        oaSources: [],
        contacts: [],
      };
      setProgress(jobId, 'Almost done');
      _cache.set(key, empty);
      return res.json(empty);
    }

    const detectedId = detectId(query);
    const paper = {
      title: work.display_name || work.title || query,
      year: work.publication_year || null,
      authors: (work.authorships || [])
        .map((a) => a && a.author && a.author.display_name)
        .filter(Boolean),
      doi: work.doi || null,
      arxivId: detectedId && detectedId.type === 'arxiv' ? detectedId.value : null,
      openalexId: work.id ? String(work.id).split('/').pop() : null,
    };
    const isOa = !!(work.open_access && work.open_access.is_oa);
    setProgress(jobId, 'Reading the paper details');

    // Fetch the Crossref record once; it feeds links, emails and DOI recovery.
    const crossrefMessage = await fetchCrossref(query, paper.doi);
    if (!paper.doi && crossrefMessage && crossrefMessage.DOI) paper.doi = crossrefMessage.DOI;

    // Every source emits kind:'candidate'. Nothing is a PDF until verification.
    const candidates = [
      ...openAlexSources(work),
      ...crossrefSources(crossrefMessage),
    ];

    setProgress(jobId, 'Searching for free copies');

    // Parallel fan-out across every aggregator, each fail-soft with its own
    // timeout. Aggregator hits are title/DOI-validated before use (CORE and
    // DOAJ search fuzzily; a wrong paper's PDF must never be presented).
    const doi = paper.doi ? normalizeDoi(paper.doi) : null;
    const [s2, s2Title, epmc, arxiv, openaire, negotiated, unpaywallV2, core, doaj, fatcat, base] =
      await Promise.allSettled([
        doi
          ? request(
              `${S2}/paper/DOI:${encodeURIComponent(doi)}?fields=title,openAccessPdf,url,externalIds`,
              S2_KEY ? { headers: { 'x-api-key': S2_KEY } } : {},
            ).catch(() => null)
          : Promise.resolve(null),
        doi ? Promise.resolve([]) : s2ByTitle(paper.title),
        europePmcResult(doi, paper.title),
        request(
          `${ARXIV}?search_query=${encodeURIComponent(`ti:"${paper.title}"`)}&max_results=1`,
          { text: true },
        ).catch(() => null),
        doi
          ? request(`${OPENAIRE}?doi=${encodeURIComponent(doi)}&format=json`).catch(() => null)
          : Promise.resolve(null),
        doiNegotiationCandidates(doi),
        doi
          ? request(`${UNPAYWALL_V2}/${encodeURIComponent(doi)}?email=${encodeURIComponent(CONTACT_EMAIL)}`).catch(
              () => null,
            )
          : Promise.resolve(null),
        coreResult(doi, paper.title),
        doajResult(doi, paper.title),
        fatcatResult(doi),
        baseResult(doi, paper.title),
      ]);

    // The fan-out is fail-soft per source; this unwraps each settled result.
    const settledValue = (result) => (result.status === 'fulfilled' ? result.value : null);
    if (settledValue(s2)) mergeCandidates(candidates, s2Sources(s2.value));
    if (Array.isArray(settledValue(s2Title))) {
      for (const record of s2Title.value) {
        if (record && sameWork(record.externalIds?.DOI, record.title, doi, paper.title)) {
          mergeCandidates(candidates, s2Sources(record));
        }
      }
    }
    if (settledValue(epmc)) mergeCandidates(candidates, europePmcSources(epmc.value));
    if (settledValue(arxiv)) mergeCandidates(candidates, arxivSources(arxiv.value));
    if (settledValue(openaire)) mergeCandidates(candidates, openaireSources(openaire.value));
    if (settledValue(negotiated)) mergeCandidates(candidates, negotiated.value);
    if (settledValue(unpaywallV2)) mergeCandidates(candidates, unpaywallV2Sources(unpaywallV2.value));
    if (settledValue(core)) mergeCandidates(candidates, coreSources(core.value, doi, paper.title));
    if (settledValue(doaj)) mergeCandidates(candidates, doajSources(doaj.value, doi, paper.title));
    if (settledValue(fatcat)) mergeCandidates(candidates, fatcatSources(fatcat.value, doi, paper.title));
    if (settledValue(base)) mergeCandidates(candidates, baseSources(base.value, doi, paper.title));

    // JSTOR stable pages have a direct PDF form. Add it explicitly so the
    // verifier and rescues get the file link, not only the landing page.
    {
      const jstorIds = new Set();
      if (doi && doi.startsWith('10.2307/')) jstorIds.add(doi.slice('10.2307/'.length));
      for (const c of candidates) {
        const m = c.url.match(/jstor\.org\/stable\/([^/?#]+)/i);
        if (m) jstorIds.add(m[1]);
      }
      for (const id of jstorIds) {
        addCandidate(candidates, `https://www.jstor.org/stable/pdf/${id}.pdf`, 'JSTOR', 'pdf');
      }
    }

    // ResearchGate often holds an author-uploaded full text that no index
    // here exposes as a direct PDF link. Its publication search for the
    // exact title reliably puts the paper first, so include it as a
    // labelled landing candidate for the reader to open.
    addCandidate(
      candidates,
      `https://www.researchgate.net/search/publication?q=${encodeURIComponent(paper.title)}`,
      'ResearchGate',
      'landing',
    );

    // Verify metadata candidates first. Landing-page scraping is expensive,
    // so only do it when no metadata candidate turned out to be a real PDF.
    const priority = (c) => (c.hint === 'pdf' ? 0 : c.hint === 'link' ? 1 : 2);
    const ordered = candidates
      .map((c, i) => ({ c, i }))
      .sort((a, b) => priority(a.c) - priority(b.c) || a.i - b.i);
    const toVerify = ordered.slice(0, MAX_VERIFY_CANDIDATES).map((entry) => entry.c);
    setProgress(jobId, 'Checking the links work');
    await verifyCandidates(toVerify, VERIFY_STOP_AFTER);
    // A verified junk PDF must not block the steps below. Demotion can also
    // hit rescued candidates (verified by content type alone), so the
    // scrape and rescue steps run in a loop that reopens whenever the
    // content check demotes the only verified candidate.
    await demoteWrongContent(toVerify, paper).catch(() => {});

    for (let round = 0; round < 2; round++) {
      if (candidates.some((c) => c.verified)) break;

      // Landing-page scraping (this server) first: cheap and parallel.
      // First round only; scraped links are already candidates after that.
      if (round === 0 && !toVerify.some((c) => c.verified)) {
        const scraped = await candidatesFromLanding(candidates);
        mergeCandidates(candidates, scraped);
        if (scraped.length) {
          // Verify only the new arrivals, not the whole list again.
          const fresh = candidates.filter((c) => scraped.includes(c));
          await verifyCandidates(fresh.length ? fresh : scraped, 2);
          await demoteWrongContent(scraped, paper).catch(() => {});
        }
      }

      // Still no PDF: the remaining failures are almost all bot walls
      // (403/202/loops) against this server. The optional server-side solver
      // gets one try; it runs only when nothing verified yet.
      if (!candidates.some((c) => c.verified)) {
        await rescueWithFlare(candidates, setProgress, jobId).catch(() => false);
      }
      const demotedNow = await demoteWrongContent(candidates, paper).catch(() => 0);
      if (!demotedNow) break;
    }

    // Cap verified PDFs hard, then fill every remaining slot with the best
    // unverified candidates. A link we could not verify from this server is
    // often still openable by hand in the reader's own browser, so it must
    // never be crowded out of the list by verified duplicates.
    const rankedAll = rankCandidates(dedupeByResolved(candidates));
    const picked = [];
    let verifiedPicked = 0;
    for (const candidate of rankedAll) {
      // Wrong-content links are proven junk (a form or another paper).
      // They are dropped from the page entirely instead of demoted.
      if (candidate.reason === 'wrong_content') continue;
      if (candidate.verified && verifiedPicked >= MAX_VERIFIED_SOURCES) continue;
      // Dead or machine-only links are dropped instead of shown. A 400 here
      // is a broken or API-key-only URL (for example a publisher text-mining
      // link) that also fails in a normal browser. Bot-wall responses
      // (403, 406, 202) stay: those often open fine by hand.
      if (['http_400', 'http_404', 'http_410'].includes(candidate.reason)) continue;
      picked.push(candidate);
      if (candidate.verified) verifiedPicked++;
      if (picked.length >= MAX_OA_SOURCES) break;
    }
    const deduped = picked
      .map((c) => ({
        url: c.verified && c.resolvedUrl ? c.resolvedUrl : c.url,
        kind: c.verified ? 'pdf' : 'landing',
        source: c.source,
        version: c.version,
        hint: c.hint,
        verified: c.verified,
        ...(c.solverVerified ? { solverVerified: true } : {}),
        ...(c.reason ? { reason: c.reason } : {}),
      }));

    const pdfUrl = (deduped.find((s) => s.kind === 'pdf') || {}).url || null;
    // Prefer a real landing page belonging to the paper itself over a failed
    // PDF guess, while keeping the old response shape.
    const primaryLanding =
      deduped.find((s) => s.kind === 'landing' && s.hint === 'landing') ||
      deduped.find((s) => s.kind === 'landing');
    const oaUrl = (primaryLanding || {}).url || null;
    const primarySource = (deduped[0] || {}).source || null;

    if (!isOa) setProgress(jobId, 'Looking for author contact');

    let response;
    // OpenAlex's is_oa flag is often wrong. If link verification found a real
    // PDF, show it as an open copy even when OpenAlex calls the work closed.
    const verifiedPdf = deduped.some((s) => s.kind === 'pdf' && s.verified);
    if ((isOa || verifiedPdf) && deduped.length) {
      response = {
        status: 'oa',
        paper,
        oaSources: deduped,
        pdfUrl,
        oaUrl,
        source: primarySource,
        contacts: [],
      };
    } else {
      const authorships = Array.isArray(work.authorships) ? work.authorships : [];
      const chosen =
        authorships.find((a) => a && a.is_corresponding) || authorships[0] || {};
      const author = chosen.author || {};
      const institutions = Array.isArray(chosen.institutions) ? chosen.institutions : [];
      const known = Array.isArray(author.last_known_institutions)
        ? author.last_known_institutions
        : [];
      const institution = institutions[0] || known[0] || {};
      const name = author.display_name || 'the corresponding author';
      const institutionName = institution.display_name || '';
      const epmcResult = settledValue(epmc);

      let orcidInfo = author.orcid
        ? await orcidEmails(author.orcid)
        : { emails: [], links: [], orcid: null };
      if (!orcidInfo.orcid) {
        const found = await findOrcId(name, institutionName);
        if (found) orcidInfo = await orcidEmails(found);
      }

      const emails = [
        ...crossrefEmails(crossrefMessage, name),
        ...orcidInfo.emails,
        ...(epmcResult ? europePmcEmails(epmcResult) : []),
      ];
      const verifiedCount = emails.length;
      if (verifiedCount < MAX_EMAILS) {
        const institutional = await likelyEmailsFromInstitutions(work, name);
        for (const e of institutional) addEmail(emails, e.address, 'likely', e.source);
      }
      if (emails.length < MAX_EMAILS && deduped.length) {
        const likely = await likelyEmailsFromCopies(deduped);
        for (const e of likely) addEmail(emails, e.address, 'likely', e.source);
      }

      const searchQuery = encodeURIComponent(
        `"${name}" "${institutionName}" email contact`.replace(/\s+/g, ' '),
      );
      const emailSearchUrl = `https://www.google.com/search?q=${searchQuery}`;

      response = {
        status: 'email',
        paper,
        oaSources: deduped,
        pdfUrl,
        oaUrl,
        source: primarySource,
        contacts: [
          {
            name,
            institution: institutionName,
            emails,
            contactLinks: contactLinks(name, institutionName, orcidInfo),
            emailSearchUrl,
          },
        ],
      };
    }

    setProgress(jobId, 'Almost done');
    _cache.set(key, response);
    return res.json(response);
  });
}

module.exports = { registerUnpaywallRoutes };
